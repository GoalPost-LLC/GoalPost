import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { QueryResult } from 'neo4j-driver'
import { driver } from '@/lib/neo4j/driver'
import { getPulseSeriesForPulse } from '@/lib/pulse-series/pulse-series'
import { importWxrPost, importWxrPosts } from './wxr-import-service'
import { parseWxr, selectWxrPosts } from './wxr-parser'
import type { WxrPostInput } from './wxr-import'

/**
 * ADR-023 — WordPress import writes, against Neo4j from DOTENV_CONFIG_PATH.
 * When Neo4j is unreachable every case degrades to a no-op pass. Run against a
 * LOCAL or throwaway database only: the cases seed and delete nodes, all under
 * a run-unique id prefix. No embedding or model calls are made by this path.
 */

const runId = `wxrtest_${randomUUID().slice(0, 8)}`
let neo4jAvailable = false

const ids = {
  owner: `${runId}_owner`,
  member: `${runId}_member`,
  guest: `${runId}_guest`,
  outsider: `${runId}_outsider`,
  space: `${runId}_space`,
  ctx: `${runId}_ctx`,
  otherCtx: `${runId}_other_ctx`,
  deletedCtx: `${runId}_deleted_ctx`,
}

async function runCypher(query: string, params: Record<string, unknown> = {}): Promise<QueryResult> {
  const session = driver.session()
  try {
    return await session.run(query, params)
  } finally {
    await session.close()
  }
}

const para = (n: number) => `<p>${'A sentence about our family weekend. '.repeat(n)}</p>`

function post(key: string, overrides: Partial<WxrPostInput> = {}): WxrPostInput {
  return {
    key: `wxr:${runId}:${key}`,
    postType: 'post',
    title: `Post ${key}`,
    link: `https://family.example/${key}/`,
    contentHtml: '<p>Short and sweet.</p>',
    publishedAt: '2021-07-04T12:00:00.000Z',
    authorName: 'Grandma Rose',
    categories: ['Holidays'],
    tags: ['beach'],
    ...overrides,
  }
}

const longPost = (key: string) =>
  post(key, {
    title: 'Our summer',
    contentHtml: `${para(5)}<h2>June</h2>${para(40)}<h2>July</h2>${para(40)}<h2>August</h2>${para(40)}`,
  })

async function pulsesFor(ctx: string, key: string) {
  const res = await runCypher(
    `MATCH (:FieldContext {id: $ctx})-[:HAS_PULSE]->(p:FieldPulse {wxrImportKey: $key})
     OPTIONAL MATCH (p)-[:INITIATED_BY]->(a:Person)
     RETURN p {.*, labels: labels(p), author: a.id} AS p ORDER BY p.wxrPart`,
    { ctx, key: `wxr:${runId}:${key}` }
  )
  return res.records.map((r) => r.get('p'))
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
    console.warn('Neo4j unavailable — WordPress import DB cases degrade to no-op')
    return
  }
  await runCypher(
    `
    CREATE (o:Person:User {id: $owner, firstName: 'Ola', createdAt: datetime()})
    CREATE (m:Person:User {id: $member, firstName: 'Jen', createdAt: datetime()})
    CREATE (g:Person:User {id: $guest, firstName: 'Gia', createdAt: datetime()})
    CREATE (x:Person:User {id: $outsider, firstName: 'Oz', createdAt: datetime()})
    CREATE (ws:Space:WeSpace {id: $space, name: 'Family', createdAt: datetime()})
    CREATE (o)-[:OWNS]->(ws)
    CREATE (ws)-[:HAS_MEMBER]->(:SpaceMembership {id: $space + '_sm_m', role: 'MEMBER'})-[:IS_MEMBER]->(m)
    CREATE (ws)-[:HAS_MEMBER]->(:SpaceMembership {id: $space + '_sm_g', role: 'GUEST'})-[:IS_MEMBER]->(g)
    CREATE (ws)-[:HAS_CONTEXT]->(:FieldContext {id: $ctx, title: 'Family blog', createdAt: datetime()})
    CREATE (ws)-[:HAS_CONTEXT]->(:FieldContext {id: $otherCtx, title: 'Another field', createdAt: datetime()})
    CREATE (ws)-[:HAS_DELETED_CONTEXT]->(:FieldContext {id: $deletedCtx, title: 'Gone', createdAt: datetime(), deletedAt: datetime()})
    `,
    ids
  )
})

afterAll(async () => {
  if (neo4jAvailable) {
    await runCypher(`MATCH (log:Log) WHERE log.metadata CONTAINS $prefix DETACH DELETE log`, { prefix: runId })
    await runCypher(
      `MATCH (c:FieldContext)-[:HAS_SERIES]->(s:PulseSeries) WHERE c.id STARTS WITH $prefix DETACH DELETE s`,
      { prefix: runId }
    )
    await runCypher(
      `MATCH (c:FieldContext)-[:HAS_PULSE]->(p:FieldPulse) WHERE c.id STARTS WITH $prefix DETACH DELETE p`,
      { prefix: runId }
    )
    await runCypher(`MATCH (n) WHERE n.id STARTS WITH $prefix DETACH DELETE n`, { prefix: runId })
  }
  await driver.close()
})

const db = (name: string, fn: () => Promise<void>) =>
  it(name, async () => {
    if (!neo4jAvailable) return
    await fn()
  })

describe('importWxrPost', () => {
  db('imports a short post as one ResourcePulse authored by the importer, with source metadata and a Log', async () => {
    const outcome = await importWxrPost({ driver }, { userId: ids.member, fieldContextId: ids.ctx, post: post('short') })
    expect(outcome).toMatchObject({ status: 'imported', parts: 1, series: false })
    const [pulse] = await pulsesFor(ids.ctx, 'short')
    expect(pulse.labels).toEqual(expect.arrayContaining(['FieldPulse', 'ResourcePulse']))
    expect(pulse).toMatchObject({
      title: 'Post short',
      content: 'Short and sweet.',
      resourceType: 'blog post',
      sourceUrl: 'https://family.example/short/',
      location: 'https://family.example/short/',
      time: '2021-07-04',
      sourceAuthorName: 'Grandma Rose',
      sourceCategories: ['Holidays'],
      sourceTags: ['beach'],
      author: ids.member,
    })
    expect(pulse.embedding).toBeUndefined()
    const logs = await runCypher(
      `MATCH (log:Log)-[:LOGGED_FOR]->(:FieldPulse {id: $id}) MATCH (log)-[:CREATED_BY]->(u) RETURN log.metadata AS m, u.id AS by`,
      { id: pulse.id }
    )
    expect(logs.records).toHaveLength(1)
    expect(logs.records[0].get('by')).toBe(ids.member)
    expect(JSON.parse(logs.records[0].get('m'))).toMatchObject({ source: 'wordpress-import', partCount: 1 })
  })

  db('splits a long post into parts linked, in order, as one PulseSeries', async () => {
    const outcome = await importWxrPost({ driver }, { userId: ids.member, fieldContextId: ids.ctx, post: longPost('long') })
    expect(outcome).toMatchObject({ status: 'imported', parts: 3, series: true })
    const parts = await pulsesFor(ids.ctx, 'long')
    expect(parts.map((p) => p.title)).toEqual(['Our summer', 'Our summer — July', 'Our summer — August'])
    const view = await getPulseSeriesForPulse({ driver }, { currentUserId: ids.member, pulseId: parts[1].id })
    expect(view).toMatchObject({ position: 2, total: 3, title: 'Our summer', sourceUrl: 'https://family.example/long/' })
  })

  db('re-importing the same posts duplicates nothing', async () => {
    const again = await importWxrPosts({ driver }, { userId: ids.owner, fieldContextId: ids.ctx, posts: [post('short'), longPost('long')] })
    expect(again.map((o) => o.status)).toEqual(['skipped_existing', 'skipped_existing'])
    expect(again[1]).toMatchObject({ parts: 3, series: true })
    expect(await pulsesFor(ids.ctx, 'short')).toHaveLength(1)
    expect(await pulsesFor(ids.ctx, 'long')).toHaveLength(3)
    const series = await runCypher(`MATCH (:FieldContext {id: $ctx})-[:HAS_SERIES]->(s) RETURN count(s) AS n`, { ctx: ids.ctx })
    expect(Number(series.records[0].get('n'))).toBe(1)
  })

  db('keys idempotency per field: the same post imports again into another field', async () => {
    const outcome = await importWxrPost({ driver }, { userId: ids.member, fieldContextId: ids.otherCtx, post: post('short') })
    expect(outcome.status).toBe('imported')
  })

  db('links parts left unlinked by an earlier failed series write when the file is imported again', async () => {
    await importWxrPost({ driver }, { userId: ids.member, fieldContextId: ids.ctx, post: longPost('repair') })
    await runCypher(
      `MATCH (:FieldContext {id: $ctx})-[:HAS_PULSE]->(p {wxrImportKey: $key})<-[:HAS_PART]-(s:PulseSeries) DETACH DELETE s`,
      { ctx: ids.ctx, key: `wxr:${runId}:repair` }
    )
    const again = await importWxrPost({ driver }, { userId: ids.member, fieldContextId: ids.ctx, post: longPost('repair') })
    expect(again).toMatchObject({ status: 'skipped_existing', parts: 3, series: true })
  })

  db('two concurrent imports of the same post write it once', async () => {
    const outcomes = await Promise.all([
      importWxrPost({ driver }, { userId: ids.member, fieldContextId: ids.ctx, post: longPost('race') }),
      importWxrPost({ driver }, { userId: ids.owner, fieldContextId: ids.ctx, post: longPost('race') }),
    ])
    expect(outcomes.map((o) => o.status).sort()).toEqual(['imported', 'skipped_existing'])
    expect(await pulsesFor(ids.ctx, 'race')).toHaveLength(3)
    const logs = await runCypher(
      `MATCH (log:Log)-[:LOGGED_FOR]->(p:FieldPulse {wxrImportKey: $key}) WHERE log.metadata CONTAINS 'wxr_post_imported'
       RETURN count(DISTINCT log) AS n`,
      { key: `wxr:${runId}:race` }
    )
    expect(Number(logs.records[0].get('n'))).toBe(1)
  })

  db('refuses a GUEST, an outsider and a deleted field, writing nothing', async () => {
    for (const [userId, ctx] of [
      [ids.guest, ids.ctx],
      [ids.outsider, ids.ctx],
      [ids.owner, ids.deletedCtx],
      [ids.owner, `${runId}_missing`],
    ]) {
      const outcome = await importWxrPost({ driver }, { userId, fieldContextId: ctx, post: post('denied') })
      expect(outcome).toMatchObject({ status: 'failed', parts: 0 })
    }
    const res = await runCypher(`MATCH (p:FieldPulse {wxrImportKey: $key}) RETURN count(p) AS n`, { key: `wxr:${runId}:denied` })
    expect(Number(res.records[0].get('n'))).toBe(0)
  })

  db('imports the fictional sample end to end and stores no commenter email or IP', async () => {
    const parsed = parseWxr(readFileSync(join(__dirname, '__fixtures__', 'wxr-sample.xml'), 'utf8'))
    if (!parsed.ok) throw new Error(parsed.error)
    const posts = selectWxrPosts(parsed.document).posts.map((p) => ({ ...p, key: `wxr:${runId}:sample:${p.key}` }))
    const outcomes = await importWxrPosts({ driver }, { userId: ids.member, fieldContextId: ids.otherCtx, posts })
    expect(outcomes.map((o) => o.status)).toEqual(['imported', 'imported'])
    const res = await runCypher(
      `MATCH (:FieldContext {id: $ctx})-[:HAS_PULSE]->(p:FieldPulse) WHERE p.wxrImportKey STARTS WITH $prefix
       RETURN p {.*} AS p`,
      { ctx: ids.otherCtx, prefix: `wxr:${runId}:sample:` }
    )
    const serialized = JSON.stringify(res.records.map((r) => r.get('p')))
    expect(serialized).not.toMatch(/priya\.n@|promo@spam|192\.0\.2\.14|198\.51\.100/)
  })
})
