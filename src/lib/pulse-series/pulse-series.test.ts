import { randomUUID } from 'node:crypto'
import type { Driver, QueryResult } from 'neo4j-driver'
import { driver } from '@/lib/neo4j/driver'
import { purgeDeletedFieldContexts } from '@/lib/field-context/purge-deleted-field-contexts'
import { createMemoryBlobStore } from '@/lib/ingest/blob-store'
import {
  appendPulseSeriesParts,
  createPulseSeries,
  getPulseSeriesForPulse,
  MAX_SERIES_PARTS,
  removePulseFromSeries,
  reorderPulseSeries,
  type PulseSeriesResult,
} from './pulse-series'

/**
 * ADR-022 — ordered pulse series orchestrator tests.
 *
 * Two layers, same convention as sub-context.test.ts:
 *
 * 1. Driver-free validation tests — always assert. They pass a driver whose
 *    `session()` throws, proving the early returns fire before any session.
 * 2. Integration tests against Neo4j from DOTENV_CONFIG_PATH. When Neo4j is
 *    unreachable every DB-backed case degrades to a no-op pass. Run them
 *    against a LOCAL or throwaway database: they seed and delete nodes.
 *
 * Every seeded id starts with the run-unique `seriestest_<runId>` prefix.
 * Series ids are server-generated (`series_<uuid>`), so every one created is
 * collected and swept explicitly; Logs are swept by the prefix in metadata.
 */

const runId = `seriestest_${randomUUID().slice(0, 8)}`
let neo4jAvailable = false
const createdSeriesIds: string[] = []

const ids = {
  owner: `${runId}_owner`,
  member: `${runId}_member`,
  guest: `${runId}_guest`,
  outsider: `${runId}_outsider`,
  space: `${runId}_space`,
  otherSpace: `${runId}_other_space`,
  ctx: `${runId}_ctx`,
  otherCtx: `${runId}_other_ctx`,
  deletedCtx: `${runId}_deleted_ctx`,
  outsiderCtx: `${runId}_outsider_ctx`,
}

const untouchableDriver = {
  session: () => {
    throw new Error('driver must not be touched — validation must return first')
  },
} as unknown as Driver

async function runCypher(
  query: string,
  params: Record<string, unknown> = {}
): Promise<QueryResult> {
  const session = driver.session()
  try {
    return await session.run(query, params)
  } finally {
    await session.close()
  }
}

let pulseCounter = 0
/** Seed `n` live StoryPulses in a context; returns their ids in order. */
async function seedPulses(ctxId: string, n: number): Promise<string[]> {
  const pulseIds = Array.from({ length: n }, () => `${runId}_pulse_${++pulseCounter}`)
  await runCypher(
    `
    MATCH (c:FieldContext {id: $ctxId})
    UNWIND $pulseIds AS pid
    CREATE (p:FieldPulse:StoryPulse {id: pid, title: 'Section ' + pid, content: 'x', createdAt: datetime()})
    CREATE (c)-[:HAS_PULSE]->(p)
    `,
    { ctxId, pulseIds }
  )
  return pulseIds
}

function expectOk(result: PulseSeriesResult) {
  if (!result.ok) throw new Error(`expected ok, got ${result.reason}: ${result.error}`)
  createdSeriesIds.push(result.series.seriesId)
  return result.series
}

async function positions(seriesId: string): Promise<number[]> {
  const res = await runCypher(
    `MATCH (:PulseSeries {id: $seriesId})-[r:HAS_PART]->() RETURN r.position AS pos ORDER BY pos`,
    { seriesId }
  )
  return res.records.map((r) => Number(r.get('pos')))
}

async function logCount(action: string, seriesId: string): Promise<number> {
  const res = await runCypher(
    `MATCH (log:Log) WHERE log.metadata CONTAINS $action AND log.metadata CONTAINS $seriesId
     RETURN count(log) AS c`,
    { action, seriesId }
  )
  return Number(res.records[0].get('c'))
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
    console.warn('Neo4j unavailable — pulse series DB cases degrade to no-op')
    return
  }
  await runCypher(
    `
    CREATE (o:Person:User {id: $owner, firstName: 'Ola', lastName: 'Owner', createdAt: datetime()})
    CREATE (m:Person:User {id: $member, firstName: 'Mo', lastName: 'Member', createdAt: datetime()})
    CREATE (g:Person:User {id: $guest, firstName: 'Gia', lastName: 'Guest', createdAt: datetime()})
    CREATE (x:Person:User {id: $outsider, firstName: 'Oz', lastName: 'Outsider', createdAt: datetime()})
    CREATE (ws:Space:WeSpace {id: $space, name: 'Series WeSpace', createdAt: datetime()})
    CREATE (o)-[:OWNS]->(ws)
    CREATE (ws)-[:HAS_MEMBER]->(:SpaceMembership {id: $space + '_sm_m', role: 'MEMBER'})-[:IS_MEMBER]->(m)
    CREATE (ws)-[:HAS_MEMBER]->(:SpaceMembership {id: $space + '_sm_g', role: 'GUEST'})-[:IS_MEMBER]->(g)
    CREATE (ws)-[:HAS_CONTEXT]->(:FieldContext {id: $ctx, title: 'Blog', createdAt: datetime()})
    CREATE (ws)-[:HAS_CONTEXT]->(:FieldContext {id: $otherCtx, title: 'Other field', createdAt: datetime()})
    CREATE (ws)-[:HAS_DELETED_CONTEXT]->(:FieldContext {id: $deletedCtx, title: 'Gone', createdAt: datetime(), deletedAt: datetime()})
    CREATE (os:Space:MeSpace {id: $otherSpace, name: 'Outsider MeSpace', createdAt: datetime()})
    CREATE (x)-[:OWNS]->(os)
    CREATE (os)-[:HAS_CONTEXT]->(:FieldContext {id: $outsiderCtx, title: 'Outsider field', createdAt: datetime()})
    `,
    ids
  )
})

afterAll(async () => {
  if (neo4jAvailable) {
    await runCypher(`MATCH (log:Log) WHERE log.metadata CONTAINS $prefix DETACH DELETE log`, {
      prefix: runId,
    })
    await runCypher(`MATCH (s:PulseSeries) WHERE s.id IN $ids DETACH DELETE s`, {
      ids: createdSeriesIds,
    })
    await runCypher(`MATCH (n) WHERE n.id STARTS WITH $prefix DETACH DELETE n`, { prefix: runId })
  }
  await driver.close()
})

const db = (name: string, fn: () => Promise<void>) =>
  it(name, async () => {
    if (!neo4jAvailable) return
    await fn()
  })

describe('input validation (no database)', () => {
  const deps = { driver: untouchableDriver }

  it('rejects a missing caller as forbidden', async () => {
    const r = await createPulseSeries(deps, { currentUserId: '', contextId: 'c', pulseIds: ['a', 'b'] })
    expect(r).toMatchObject({ ok: false, reason: 'forbidden' })
  })

  it('needs at least two pulses', async () => {
    const r = await createPulseSeries(deps, { currentUserId: 'u', contextId: 'c', pulseIds: ['a'] })
    expect(r).toMatchObject({ ok: false, reason: 'invalid_input' })
  })

  it('rejects a pulse listed twice', async () => {
    const r = await createPulseSeries(deps, { currentUserId: 'u', contextId: 'c', pulseIds: ['a', 'b', 'a'] })
    expect(r).toMatchObject({ ok: false, reason: 'invalid_input' })
  })

  it('caps the number of parts', async () => {
    const many = Array.from({ length: MAX_SERIES_PARTS + 1 }, (_, i) => `p${i}`)
    const r = await createPulseSeries(deps, { currentUserId: 'u', contextId: 'c', pulseIds: many })
    expect(r).toMatchObject({ ok: false, reason: 'invalid_input' })
  })

  it('rejects an over-long title', async () => {
    const r = await createPulseSeries(deps, {
      currentUserId: 'u',
      contextId: 'c',
      pulseIds: ['a', 'b'],
      title: 'x'.repeat(301),
    })
    expect(r).toMatchObject({ ok: false, reason: 'invalid_input' })
  })

  it('needs a series id and pulses to append, reorder or remove', async () => {
    expect(await appendPulseSeriesParts(deps, { currentUserId: 'u', seriesId: '', pulseIds: ['a'] })).toMatchObject({ reason: 'invalid_input' })
    expect(await appendPulseSeriesParts(deps, { currentUserId: 'u', seriesId: 's', pulseIds: [] })).toMatchObject({ reason: 'invalid_input' })
    expect(await reorderPulseSeries(deps, { currentUserId: 'u', seriesId: 's', pulseIds: ['a', 'a'] })).toMatchObject({ reason: 'invalid_input' })
    expect(await removePulseFromSeries(deps, { currentUserId: 'u', seriesId: 's', pulseId: '' })).toMatchObject({ reason: 'invalid_input' })
  })

  it('reads nothing without a caller or a pulse', async () => {
    expect(await getPulseSeriesForPulse(deps, { currentUserId: '', pulseId: 'p' })).toBeNull()
    expect(await getPulseSeriesForPulse(deps, { currentUserId: 'u', pulseId: '' })).toBeNull()
  })
})

describe('happy path', () => {
  db('creates a series, reads Part N of M with previous and next, and logs it', async () => {
    const [a, b, c] = await seedPulses(ids.ctx, 3)
    const series = expectOk(
      await createPulseSeries(
        { driver },
        {
          currentUserId: ids.member,
          contextId: ids.ctx,
          pulseIds: [a, b, c],
          title: 'Our first month',
          sourceUrl: 'https://example.org/2026/our-first-month',
        }
      )
    )
    expect(series.parts.map((p) => p.id)).toEqual([a, b, c])
    expect(series.parts[0].pulseType).toBe('StoryPulse')
    expect(await positions(series.seriesId)).toEqual([1, 2, 3])
    expect(await logCount('pulse_series_created', series.seriesId)).toBe(1)

    const middle = await getPulseSeriesForPulse({ driver }, { currentUserId: ids.guest, pulseId: b })
    expect(middle).toMatchObject({
      seriesId: series.seriesId,
      title: 'Our first month',
      sourceUrl: 'https://example.org/2026/our-first-month',
      position: 2,
      total: 3,
    })
    expect(middle?.previous?.id).toBe(a)
    expect(middle?.next?.id).toBe(c)

    const first = await getPulseSeriesForPulse({ driver }, { currentUserId: ids.owner, pulseId: a })
    expect(first?.previous).toBeNull()
    const last = await getPulseSeriesForPulse({ driver }, { currentUserId: ids.owner, pulseId: c })
    expect(last?.next).toBeNull()
  })

  db('appends parts to the end', async () => {
    const [a, b, c, d] = await seedPulses(ids.ctx, 4)
    const created = expectOk(
      await createPulseSeries({ driver }, { currentUserId: ids.owner, contextId: ids.ctx, pulseIds: [a, b] })
    )
    const after = expectOk(
      await appendPulseSeriesParts({ driver }, { currentUserId: ids.member, seriesId: created.seriesId, pulseIds: [c, d] })
    )
    expect(after.parts.map((p) => p.id)).toEqual([a, b, c, d])
    expect(await positions(created.seriesId)).toEqual([1, 2, 3, 4])
    expect(await logCount('pulse_series_appended', created.seriesId)).toBe(1)
  })

  db('reorders parts', async () => {
    const [a, b, c] = await seedPulses(ids.ctx, 3)
    const created = expectOk(
      await createPulseSeries({ driver }, { currentUserId: ids.owner, contextId: ids.ctx, pulseIds: [a, b, c] })
    )
    const after = expectOk(
      await reorderPulseSeries({ driver }, { currentUserId: ids.owner, seriesId: created.seriesId, pulseIds: [c, a, b] })
    )
    expect(after.parts.map((p) => p.id)).toEqual([c, a, b])
    const read = await getPulseSeriesForPulse({ driver }, { currentUserId: ids.owner, pulseId: c })
    expect(read).toMatchObject({ position: 1, total: 3 })
    expect(await logCount('pulse_series_reordered', created.seriesId)).toBe(1)
  })

  db('removes a part and closes the gap', async () => {
    const [a, b, c] = await seedPulses(ids.ctx, 3)
    const created = expectOk(
      await createPulseSeries({ driver }, { currentUserId: ids.owner, contextId: ids.ctx, pulseIds: [a, b, c] })
    )
    const r = await removePulseFromSeries({ driver }, { currentUserId: ids.owner, seriesId: created.seriesId, pulseId: b })
    expect(r).toMatchObject({ ok: true, dissolved: false })
    expect(await positions(created.seriesId)).toEqual([1, 2])
    expect(await getPulseSeriesForPulse({ driver }, { currentUserId: ids.owner, pulseId: b })).toBeNull()
    // The removed pulse is free to join another series.
    const [d] = await seedPulses(ids.ctx, 1)
    expectOk(await createPulseSeries({ driver }, { currentUserId: ids.owner, contextId: ids.ctx, pulseIds: [b, d] }))
  })

  db('dissolves a series when fewer than two parts would be left', async () => {
    const [a, b] = await seedPulses(ids.ctx, 2)
    const created = expectOk(
      await createPulseSeries({ driver }, { currentUserId: ids.owner, contextId: ids.ctx, pulseIds: [a, b] })
    )
    const r = await removePulseFromSeries({ driver }, { currentUserId: ids.member, seriesId: created.seriesId, pulseId: a })
    expect(r).toMatchObject({ ok: true, dissolved: true, series: null })
    const left = await runCypher(`MATCH (s:PulseSeries {id: $id}) RETURN count(s) AS c`, { id: created.seriesId })
    expect(Number(left.records[0].get('c'))).toBe(0)
    expect(await logCount('pulse_series_dissolved', created.seriesId)).toBe(1)
    // Both pulses survive.
    const pulses = await runCypher(`MATCH (p:FieldPulse) WHERE p.id IN [$a, $b] RETURN count(p) AS c`, { a, b })
    expect(Number(pulses.records[0].get('c'))).toBe(2)
  })
})

describe('deleting a part', () => {
  db('a hard-deleted middle part leaves Part N of M correct and the next write compacts', async () => {
    const [a, b, c, d] = await seedPulses(ids.ctx, 4)
    const created = expectOk(
      await createPulseSeries({ driver }, { currentUserId: ids.owner, contextId: ids.ctx, pulseIds: [a, b, c] })
    )
    // As the generated delete*Pulses mutation would.
    await runCypher(`MATCH (p:FieldPulse {id: $b}) DETACH DELETE p`, { b })
    expect(await positions(created.seriesId)).toEqual([1, 3])

    const read = await getPulseSeriesForPulse({ driver }, { currentUserId: ids.owner, pulseId: c })
    expect(read).toMatchObject({ position: 2, total: 2 })
    expect(read?.previous?.id).toBe(a)

    const after = expectOk(
      await appendPulseSeriesParts({ driver }, { currentUserId: ids.owner, seriesId: created.seriesId, pulseIds: [d] })
    )
    expect(after.parts.map((p) => p.id)).toEqual([a, c, d])
    expect(await positions(created.seriesId)).toEqual([1, 2, 3])
  })

  db('a series left with one live part is not shown', async () => {
    const [a, b] = await seedPulses(ids.ctx, 2)
    expectOk(await createPulseSeries({ driver }, { currentUserId: ids.owner, contextId: ids.ctx, pulseIds: [a, b] }))
    await runCypher(`MATCH (p:FieldPulse {id: $b}) DETACH DELETE p`, { b })
    expect(await getPulseSeriesForPulse({ driver }, { currentUserId: ids.owner, pulseId: a })).toBeNull()
  })

  db('a pulse moved out of the field leaves the series', async () => {
    const [a, b, c] = await seedPulses(ids.ctx, 3)
    expectOk(await createPulseSeries({ driver }, { currentUserId: ids.owner, contextId: ids.ctx, pulseIds: [a, b, c] }))
    await runCypher(
      `MATCH (:FieldContext {id: $ctx})-[r:HAS_PULSE]->(p:FieldPulse {id: $b})
       MATCH (o:FieldContext {id: $other}) DELETE r CREATE (o)-[:HAS_PULSE]->(p)`,
      { ctx: ids.ctx, other: ids.otherCtx, b }
    )
    expect(await getPulseSeriesForPulse({ driver }, { currentUserId: ids.owner, pulseId: b })).toBeNull()
    expect(await getPulseSeriesForPulse({ driver }, { currentUserId: ids.owner, pulseId: c })).toMatchObject({ position: 2, total: 2 })
  })
})

describe('permissions', () => {
  db('a GUEST cannot create, append, reorder or remove', async () => {
    const [a, b, c] = await seedPulses(ids.ctx, 3)
    expect(
      await createPulseSeries({ driver }, { currentUserId: ids.guest, contextId: ids.ctx, pulseIds: [a, b] })
    ).toMatchObject({ ok: false, reason: 'forbidden' })
    const created = expectOk(
      await createPulseSeries({ driver }, { currentUserId: ids.owner, contextId: ids.ctx, pulseIds: [a, b] })
    )
    const s = created.seriesId
    expect(await appendPulseSeriesParts({ driver }, { currentUserId: ids.guest, seriesId: s, pulseIds: [c] })).toMatchObject({ reason: 'forbidden' })
    expect(await reorderPulseSeries({ driver }, { currentUserId: ids.guest, seriesId: s, pulseIds: [b, a] })).toMatchObject({ reason: 'forbidden' })
    expect(await removePulseFromSeries({ driver }, { currentUserId: ids.guest, seriesId: s, pulseId: a })).toMatchObject({ reason: 'forbidden' })
    expect(await positions(s)).toEqual([1, 2])
  })

  db('an outsider can neither write nor read, and a missing series looks the same', async () => {
    const [a, b] = await seedPulses(ids.ctx, 2)
    expect(
      await createPulseSeries({ driver }, { currentUserId: ids.outsider, contextId: ids.ctx, pulseIds: [a, b] })
    ).toMatchObject({ reason: 'forbidden' })
    const created = expectOk(
      await createPulseSeries({ driver }, { currentUserId: ids.owner, contextId: ids.ctx, pulseIds: [a, b] })
    )
    expect(await getPulseSeriesForPulse({ driver }, { currentUserId: ids.outsider, pulseId: a })).toBeNull()
    expect(
      await reorderPulseSeries({ driver }, { currentUserId: ids.outsider, seriesId: created.seriesId, pulseIds: [b, a] })
    ).toMatchObject({ reason: 'forbidden' })
    expect(
      await reorderPulseSeries({ driver }, { currentUserId: ids.owner, seriesId: `${runId}_no_such`, pulseIds: [b, a] })
    ).toMatchObject({ reason: 'forbidden' })
  })

  db('a soft-deleted field cannot get a series', async () => {
    const [a, b] = await seedPulses(ids.deletedCtx, 2)
    expect(
      await createPulseSeries({ driver }, { currentUserId: ids.owner, contextId: ids.deletedCtx, pulseIds: [a, b] })
    ).toMatchObject({ reason: 'forbidden' })
  })

  db('a series in a soft-deleted field is hidden and frees its pulses', async () => {
    const [a, b] = await seedPulses(ids.otherCtx, 2)
    expectOk(await createPulseSeries({ driver }, { currentUserId: ids.owner, contextId: ids.otherCtx, pulseIds: [a, b] }))
    // Share pulse `a` into the live field too, then soft-delete the other field.
    await runCypher(
      `MATCH (c:FieldContext {id: $ctx}), (p:FieldPulse {id: $a}) CREATE (c)-[:HAS_PULSE]->(p)`,
      { ctx: ids.ctx, a }
    )
    await runCypher(
      `MATCH (s:Space)-[r:HAS_CONTEXT]->(c:FieldContext {id: $other})
       DELETE r CREATE (s)-[:HAS_DELETED_CONTEXT]->(c) SET c.deletedAt = datetime()`,
      { other: ids.otherCtx }
    )
    expect(await getPulseSeriesForPulse({ driver }, { currentUserId: ids.owner, pulseId: a })).toBeNull()
    const [d] = await seedPulses(ids.ctx, 1)
    expectOk(await createPulseSeries({ driver }, { currentUserId: ids.owner, contextId: ids.ctx, pulseIds: [a, d] }))
    // Restore the field for later tests.
    await runCypher(
      `MATCH (s:Space)-[r:HAS_DELETED_CONTEXT]->(c:FieldContext {id: $other})
       DELETE r CREATE (s)-[:HAS_CONTEXT]->(c) REMOVE c.deletedAt`,
      { other: ids.otherCtx }
    )
  })
})

describe('integrity', () => {
  db('a pulse can be part of only one series', async () => {
    const [a, b, c, d] = await seedPulses(ids.ctx, 4)
    expectOk(
      await createPulseSeries({ driver }, { currentUserId: ids.owner, contextId: ids.ctx, pulseIds: [a, b] })
    )
    expect(
      await createPulseSeries({ driver }, { currentUserId: ids.owner, contextId: ids.ctx, pulseIds: [b, c] })
    ).toMatchObject({ ok: false, reason: 'already_in_series' })
    const second = expectOk(
      await createPulseSeries({ driver }, { currentUserId: ids.owner, contextId: ids.ctx, pulseIds: [c, d] })
    )
    expect(
      await appendPulseSeriesParts({ driver }, { currentUserId: ids.owner, seriesId: second.seriesId, pulseIds: [a] })
    ).toMatchObject({ ok: false, reason: 'already_in_series' })
  })

  db('parts must be live pulses of the same field', async () => {
    const [a] = await seedPulses(ids.ctx, 1)
    const [x] = await seedPulses(ids.otherCtx, 1)
    expect(
      await createPulseSeries({ driver }, { currentUserId: ids.owner, contextId: ids.ctx, pulseIds: [a, x] })
    ).toMatchObject({ ok: false, reason: 'invalid_target' })
    expect(
      await createPulseSeries({ driver }, { currentUserId: ids.owner, contextId: ids.ctx, pulseIds: [a, `${runId}_missing`] })
    ).toMatchObject({ ok: false, reason: 'invalid_target' })
  })

  db('reorder must list every part exactly once', async () => {
    const [a, b, c] = await seedPulses(ids.ctx, 3)
    const created = expectOk(
      await createPulseSeries({ driver }, { currentUserId: ids.owner, contextId: ids.ctx, pulseIds: [a, b, c] })
    )
    const s = created.seriesId
    expect(await reorderPulseSeries({ driver }, { currentUserId: ids.owner, seriesId: s, pulseIds: [c, a] })).toMatchObject({ reason: 'invalid_input' })
    const [z] = await seedPulses(ids.ctx, 1)
    expect(await reorderPulseSeries({ driver }, { currentUserId: ids.owner, seriesId: s, pulseIds: [c, a, z] })).toMatchObject({ reason: 'invalid_input' })
    expect(await positions(s)).toEqual([1, 2, 3])
  })

  db('removing a pulse that is not a part fails', async () => {
    const [a, b, c] = await seedPulses(ids.ctx, 3)
    const created = expectOk(
      await createPulseSeries({ driver }, { currentUserId: ids.owner, contextId: ids.ctx, pulseIds: [a, b] })
    )
    expect(
      await removePulseFromSeries({ driver }, { currentUserId: ids.owner, seriesId: created.seriesId, pulseId: c })
    ).toMatchObject({ ok: false, reason: 'invalid_target' })
  })

  db('concurrent creates cannot both claim the same pulse', async () => {
    const [a, b, c] = await seedPulses(ids.ctx, 3)
    const results = await Promise.all([
      createPulseSeries({ driver }, { currentUserId: ids.owner, contextId: ids.ctx, pulseIds: [a, b] }),
      createPulseSeries({ driver }, { currentUserId: ids.member, contextId: ids.ctx, pulseIds: [b, c] }),
    ])
    const ok = results.filter((r) => r.ok)
    for (const r of ok) if (r.ok) createdSeriesIds.push(r.series.seriesId)
    expect(ok).toHaveLength(1)
    expect(results.find((r) => !r.ok)).toMatchObject({ reason: 'already_in_series' })
  })

  db('concurrent appends get distinct positions', async () => {
    const [a, b, c, d] = await seedPulses(ids.ctx, 4)
    const created = expectOk(
      await createPulseSeries({ driver }, { currentUserId: ids.owner, contextId: ids.ctx, pulseIds: [a, b] })
    )
    await Promise.all([
      appendPulseSeriesParts({ driver }, { currentUserId: ids.owner, seriesId: created.seriesId, pulseIds: [c] }),
      appendPulseSeriesParts({ driver }, { currentUserId: ids.member, seriesId: created.seriesId, pulseIds: [d] }),
    ])
    expect(await positions(created.seriesId)).toEqual([1, 2, 3, 4])
  })
})

describe('field purge', () => {
  db('purging a deleted field removes its series and keeps shared pulses', async () => {
    const purgeCtx = `${runId}_purge_ctx`
    await runCypher(
      `MATCH (s:Space {id: $space})
       CREATE (s)-[:HAS_CONTEXT]->(:FieldContext {id: $purgeCtx, title: 'Old blog', createdAt: datetime()})`,
      { space: ids.space, purgeCtx }
    )
    const [a, b] = await seedPulses(purgeCtx, 2)
    const created = expectOk(
      await createPulseSeries({ driver }, { currentUserId: ids.owner, contextId: purgeCtx, pulseIds: [a, b] })
    )
    // Pulse `a` is shared into a live field, so the purge must keep it.
    await runCypher(
      `MATCH (c:FieldContext {id: $ctx}), (p:FieldPulse {id: $a}) CREATE (c)-[:HAS_PULSE]->(p)`,
      { ctx: ids.ctx, a }
    )
    await runCypher(
      `MATCH (s:Space)-[r:HAS_CONTEXT]->(c:FieldContext {id: $purgeCtx})
       DELETE r CREATE (s)-[:HAS_DELETED_CONTEXT]->(c)
       SET c.deletedAt = datetime() - duration({days: 120})`,
      { purgeCtx }
    )
    await purgeDeletedFieldContexts(
      { driver, blobStore: createMemoryBlobStore() },
      { retentionDays: 90 }
    )
    const left = await runCypher(
      `OPTIONAL MATCH (s:PulseSeries {id: $id}) OPTIONAL MATCH (p:FieldPulse {id: $a})
       RETURN count(DISTINCT s) AS series, count(DISTINCT p) AS shared`,
      { id: created.seriesId, a }
    )
    expect(Number(left.records[0].get('series'))).toBe(0)
    expect(Number(left.records[0].get('shared'))).toBe(1)
  })
})

describe('review fixes', () => {
  db('a series left with one live part does not block that pulse (it is dissolved and logged)', async () => {
    const [a, b, c] = await seedPulses(ids.ctx, 3)
    const stale = expectOk(
      await createPulseSeries({ driver }, { currentUserId: ids.owner, contextId: ids.ctx, pulseIds: [a, b] })
    )
    await runCypher(`MATCH (p:FieldPulse {id: $b}) DETACH DELETE p`, { b })
    expectOk(await createPulseSeries({ driver }, { currentUserId: ids.member, contextId: ids.ctx, pulseIds: [a, c] }))
    const left = await runCypher(`MATCH (s:PulseSeries {id: $id}) RETURN count(s) AS c`, { id: stale.seriesId })
    expect(Number(left.records[0].get('c'))).toBe(0)
    expect(await logCount('pulse_series_dissolved', stale.seriesId)).toBe(1)
    expect(await getPulseSeriesForPulse({ driver }, { currentUserId: ids.owner, pulseId: a })).toMatchObject({ position: 1, total: 2 })
  })

  db('a series in another Space neither blocks nor is revealed', async () => {
    const [a, b] = await seedPulses(ids.ctx, 2)
    const [x] = await seedPulses(ids.outsiderCtx, 1)
    // Share `a` into the outsider's field and let them make a series with it there.
    await runCypher(
      `MATCH (c:FieldContext {id: $oc}), (p:FieldPulse {id: $a}) CREATE (c)-[:HAS_PULSE]->(p)`,
      { oc: ids.outsiderCtx, a }
    )
    expectOk(await createPulseSeries({ driver }, { currentUserId: ids.outsider, contextId: ids.outsiderCtx, pulseIds: [x, a] }))
    // The owner can still put `a` in a series in their own Space.
    const mine = expectOk(
      await createPulseSeries({ driver }, { currentUserId: ids.owner, contextId: ids.ctx, pulseIds: [a, b] })
    )
    // Each side reads only the series in its own Space.
    expect((await getPulseSeriesForPulse({ driver }, { currentUserId: ids.owner, pulseId: a }))?.seriesId).toBe(mine.seriesId)
    expect((await getPulseSeriesForPulse({ driver }, { currentUserId: ids.outsider, pulseId: a }))?.parts.map((p) => p.id)).toEqual([x, a])
    // The owner's Log is not attached to the shared pulse, so the outsider cannot read it.
    const shared = await runCypher(
      `MATCH (log:Log)-[:LOGGED_FOR]->(:FieldPulse {id: $a})
       WHERE log.metadata CONTAINS $sid RETURN count(log) AS c`,
      { a, sid: mine.seriesId }
    )
    expect(Number(shared.records[0].get('c'))).toBe(0)
  })

  db('a rejected reorder leaves the series untouched', async () => {
    const [a, b, c] = await seedPulses(ids.ctx, 3)
    const created = expectOk(
      await createPulseSeries({ driver }, { currentUserId: ids.owner, contextId: ids.ctx, pulseIds: [a, b, c] })
    )
    await runCypher(`MATCH (p:FieldPulse {id: $b}) DETACH DELETE p`, { b })
    expect(await reorderPulseSeries({ driver }, { currentUserId: ids.owner, seriesId: created.seriesId, pulseIds: [c] })).toMatchObject({ reason: 'invalid_input' })
    expect(await positions(created.seriesId)).toEqual([1, 3])
  })

  it('refuses a non-http sourceUrl', async () => {
    const r = await createPulseSeries(
      { driver: untouchableDriver },
      { currentUserId: 'u', contextId: 'c', pulseIds: ['a', 'b'], sourceUrl: 'javascript:alert(1)' }
    )
    expect(r).toMatchObject({ ok: false, reason: 'invalid_input' })
  })

  db('appending a pulse already in this series fails', async () => {
    const [a, b] = await seedPulses(ids.ctx, 2)
    const created = expectOk(
      await createPulseSeries({ driver }, { currentUserId: ids.owner, contextId: ids.ctx, pulseIds: [a, b] })
    )
    expect(
      await appendPulseSeriesParts({ driver }, { currentUserId: ids.owner, seriesId: created.seriesId, pulseIds: [b] })
    ).toMatchObject({ ok: false, reason: 'invalid_input' })
  })
})
