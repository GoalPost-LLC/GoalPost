import { randomUUID } from 'node:crypto'
import type { QueryResult } from 'neo4j-driver'
import { driver } from '@/lib/neo4j/driver'
import { validateCypher } from './validate'
import { ALLOWED_LABELS, ALLOWED_RELATIONSHIPS, SCHEMA_DOC } from './schema-context'
import { NODE_STYLE, lightColorFor, styleFor } from './node-style'
import { executeForBloom } from './execute'

/**
 * ADR-022 / GOAL-388 — PulseSeries in the assistant's vocabulary (kb/07 Rule 9).
 *
 * The assistant may SEE and MENTION a series; it never creates or edits one.
 * These tests pin both halves:
 *
 * 1. Driver-free: the label and both edges are whitelisted and documented, a
 *    read over them validates, and every write shape against a series is
 *    refused by the validator.
 * 2. Against Neo4j from DOTENV_CONFIG_PATH (no-op when unreachable — run on a
 *    LOCAL or throwaway database, it seeds and deletes nodes): the post-execute
 *    Space filter anchors a series ONLY through HAS_SERIES, so a non-member,
 *    a member of a Space that merely shares one of the parts, and anyone
 *    looking at a soft-deleted field all get nothing back.
 */

function mockSession() {
  return {
    executeRead: async (fn: (tx: unknown) => unknown) =>
      fn({
        run: async () => ({
          summary: { plan: { operatorType: 'ProduceResults', children: [] } },
        }),
      }),
  } as unknown as Parameters<typeof validateCypher>[1]
}

const READ_SERIES = `
MATCH (user:Person {id: $userId})-[owns:OWNS]->(sp:Space)-[hc:HAS_CONTEXT]->(c:FieldContext)-[hs:HAS_SERIES]->(s:PulseSeries)
OPTIONAL MATCH (s)-[hp:HAS_PART]->(p:FieldPulse)
WITH owns, sp, hc, c, hs, s, hp, p ORDER BY hp.position ASC
RETURN owns, sp, hc, c, hs, s, hp, p
LIMIT 25
`

describe('PulseSeries vocabulary (driver-free)', () => {
  it('whitelists the label and both edges', () => {
    expect(ALLOWED_LABELS).toContain('PulseSeries')
    expect(ALLOWED_RELATIONSHIPS).toEqual(expect.arrayContaining(['HAS_SERIES', 'HAS_PART']))
  })

  it('documents the node and its edge directions for the generator', () => {
    expect(SCHEMA_DOC).toContain('PulseSeries { id, title, sourceUrl, createdAt, modifiedAt }')
    expect(SCHEMA_DOC).toContain('(FieldContext)-[:HAS_SERIES]->(PulseSeries)')
    expect(SCHEMA_DOC).toContain('(PulseSeries)-[:HAS_PART {position}]->(FieldPulse)')
  })

  it('accepts a read over a series and its parts', async () => {
    await expect(validateCypher(READ_SERIES, mockSession())).resolves.toEqual({ ok: true })
  })

  it.each([
    ['create', `MATCH (c:FieldContext {id: 'x'}) CREATE (c)-[:HAS_SERIES]->(:PulseSeries {id: 'y'})`],
    ['merge', `MATCH (s:PulseSeries {id: 'y'}), (p:FieldPulse {id: 'z'}) MERGE (s)-[:HAS_PART {position: 3}]->(p)`],
    ['reorder', `MATCH (:PulseSeries {id: 'y'})-[hp:HAS_PART]->(:FieldPulse) SET hp.position = 1`],
    ['delete', `MATCH (s:PulseSeries {id: 'y'}) DETACH DELETE s`],
    ['remove a part', `MATCH (:PulseSeries {id: 'y'})-[hp:HAS_PART]->(:FieldPulse) DELETE hp`],
  ])('refuses a %s against a series (read-only)', async (_name, cypher) => {
    const result = await validateCypher(cypher, mockSession())
    expect(result.ok).toBe(false)
  })

  it('paints a series in its own colour with a light-mode repaint', () => {
    expect(styleFor(['PulseSeries'])).toBe(NODE_STYLE.PulseSeries)
    expect(lightColorFor(NODE_STYLE.PulseSeries.color)).not.toBe(NODE_STYLE.PulseSeries.color)
  })
})

// ── Post-execute Space filter ────────────────────────────────────────────────

const runId = `seriesvocab_${randomUUID().slice(0, 8)}`
let neo4jAvailable = false

const ids = {
  owner: `${runId}_owner`,
  guest: `${runId}_guest`,
  outsider: `${runId}_outsider`,
  space: `${runId}_space`,
  otherSpace: `${runId}_other_space`,
  ctx: `${runId}_ctx`,
  deletedCtx: `${runId}_deleted_ctx`,
  outsiderCtx: `${runId}_outsider_ctx`,
  a: `${runId}_a`,
  b: `${runId}_b`,
  c: `${runId}_c`,
  d: `${runId}_d`,
  series: `${runId}_series`,
  untitled: `${runId}_untitled`,
  deletedSeries: `${runId}_deleted_series`,
}

async function runCypher(query: string, params: Record<string, unknown> = {}): Promise<QueryResult> {
  const session = driver.session()
  try {
    return await session.run(query, params)
  } finally {
    await session.close()
  }
}

beforeAll(async () => {
  try {
    const s = driver.session()
    await s.run('RETURN 1')
    await s.close()
    neo4jAvailable = true
  } catch {
    neo4jAvailable = false
  }
  if (!neo4jAvailable) {
    console.warn('Neo4j unavailable — PulseSeries vocabulary DB cases degrade to no-op')
    return
  }
  // Owner's Space holds a titled series a→b and an untitled one c→d. Pulse `a`
  // is ALSO held by the outsider's field, so a part is reachable from a Space
  // the series does not belong to. A third series sits in a soft-deleted field.
  await runCypher(
    `
    CREATE (o:Person:User {id: $owner, firstName: 'Ola', lastName: 'Owner', createdAt: datetime()})
    CREATE (x:Person:User {id: $outsider, firstName: 'Oz', lastName: 'Outsider', createdAt: datetime()})
    CREATE (ws:Space:WeSpace {id: $space, name: 'Vocab WeSpace', createdAt: datetime()})
    CREATE (o)-[:OWNS]->(ws)
    CREATE (g:Person:User {id: $guest, firstName: 'Gia', lastName: 'Guest', createdAt: datetime()})
    CREATE (ws)-[:HAS_MEMBER]->(:SpaceMembership {id: $space + '_sm_g', role: 'GUEST'})-[:IS_MEMBER]->(g)
    CREATE (ws)-[:HAS_CONTEXT]->(c:FieldContext {id: $ctx, title: 'Blog', createdAt: datetime()})
    CREATE (ws)-[:HAS_DELETED_CONTEXT]->(dc:FieldContext {id: $deletedCtx, title: 'Gone', createdAt: datetime(), deletedAt: datetime()})
    CREATE (os:Space:MeSpace {id: $otherSpace, name: 'Outsider MeSpace', createdAt: datetime()})
    CREATE (x)-[:OWNS]->(os)
    CREATE (os)-[:HAS_CONTEXT]->(oc:FieldContext {id: $outsiderCtx, title: 'Outsider field', createdAt: datetime()})
    CREATE (pa:FieldPulse:StoryPulse {id: $a, title: 'Part one', createdAt: datetime()})
    CREATE (pb:FieldPulse:StoryPulse {id: $b, title: 'Part two', createdAt: datetime()})
    CREATE (pc:FieldPulse:StoryPulse {id: $c, title: 'Untitled one', createdAt: datetime()})
    CREATE (pd:FieldPulse:StoryPulse {id: $d, title: 'Untitled two', createdAt: datetime()})
    CREATE (c)-[:HAS_PULSE]->(pa), (c)-[:HAS_PULSE]->(pb), (c)-[:HAS_PULSE]->(pc), (c)-[:HAS_PULSE]->(pd)
    CREATE (oc)-[:HAS_PULSE]->(pa)
    CREATE (c)-[:HAS_SERIES]->(s1:PulseSeries {id: $series, title: 'Long read', createdAt: datetime(), modifiedAt: datetime()})
    CREATE (s1)-[:HAS_PART {position: 1}]->(pa), (s1)-[:HAS_PART {position: 2}]->(pb)
    CREATE (c)-[:HAS_SERIES]->(s2:PulseSeries {id: $untitled, createdAt: datetime(), modifiedAt: datetime()})
    CREATE (s2)-[:HAS_PART {position: 1}]->(pc), (s2)-[:HAS_PART {position: 2}]->(pd)
    CREATE (dc)-[:HAS_SERIES]->(s3:PulseSeries {id: $deletedSeries, title: 'Deleted', createdAt: datetime(), modifiedAt: datetime()})
    CREATE (s3)-[:HAS_PART {position: 1}]->(pa)
    `,
    ids
  )
})

afterAll(async () => {
  if (neo4jAvailable) {
    await runCypher(
      `MATCH (n:Person|Space|SpaceMembership|FieldContext|FieldPulse|PulseSeries) WHERE n.id STARTS WITH $prefix DETACH DELETE n`,
      { prefix: runId }
    )
  }
  await driver.close()
})

const db = (name: string, fn: () => Promise<void>) =>
  it(name, async () => {
    if (!neo4jAvailable) return
    await fn()
  })

const SERIES_WITH_PARTS = `MATCH (s:PulseSeries {id: $sid})-[hp:HAS_PART]->(p:FieldPulse) RETURN s, hp, p`

async function bloom(userId: string, sid: string) {
  const result = await executeForBloom({ cypher: SERIES_WITH_PARTS, userId, params: { sid } })
  if (!result.ok) throw new Error(`executeForBloom failed: ${result.reason}`)
  return result
}

describe('PulseSeries on the assistant canvas (post-execute Space filter)', () => {
  db('a member sees the series, its parts and the HAS_PART edges, captioned by title', async () => {
    const result = await bloom(ids.owner, ids.series)
    const series = result.nodes.find((n) => n.id === ids.series)
    expect(series).toMatchObject({ caption: 'Long read', color: NODE_STYLE.PulseSeries.color })
    expect(result.nodes.map((n) => n.id)).toEqual(expect.arrayContaining([ids.a, ids.b]))
    expect(result.relationships.filter((r) => r.caption === 'HAS_PART')).toHaveLength(2)
  })

  db('a GUEST of the Space sees the series too (view, not edit)', async () => {
    const result = await bloom(ids.guest, ids.series)
    expect(result.nodes.map((n) => n.id)).toEqual(expect.arrayContaining([ids.series, ids.a, ids.b]))
  })

  db('an untitled series is captioned "Series", never by its raw label', async () => {
    const result = await bloom(ids.owner, ids.untitled)
    expect(result.nodes.find((n) => n.id === ids.untitled)?.caption).toBe('Series')
  })

  db('a non-member gets nothing back', async () => {
    const result = await bloom(ids.outsider, ids.untitled)
    expect(result.nodes).toHaveLength(0)
  })

  db('sharing a part does not reveal the series it belongs to in another Space', async () => {
    const result = await bloom(ids.outsider, ids.series)
    const kept = result.nodes.map((n) => n.id)
    // The outsider may see the part their own field holds, but not the series
    // or the part only the owner's field holds.
    expect(kept).not.toContain(ids.series)
    expect(kept).not.toContain(ids.b)
    expect(result.relationships).toHaveLength(0)
  })

  db('a series in a soft-deleted field is dropped even for the owner', async () => {
    const result = await bloom(ids.owner, ids.deletedSeries)
    expect(result.nodes.map((n) => n.id)).not.toContain(ids.deletedSeries)
  })
})
