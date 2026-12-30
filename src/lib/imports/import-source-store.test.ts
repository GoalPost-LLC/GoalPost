import { randomUUID } from 'node:crypto'
import { driver } from '@/lib/neo4j/driver'
import { createMemoryBlobStore } from '@/lib/ingest/blob-store'
import { parsedOutcome } from './import-source'
import {
  IMPORT_SOURCE_STATUS,
  MAX_IMPORT_SOURCE_BYTES_PER_DAY,
  buildImportSourceFiles,
  createImportSourceUpload,
  linkImportSourceJob,
  listImportSourceUploads,
  loadImportSourceUpload,
  markImportSourceFilesStored,
  purgeExpiredImportSources,
} from './import-source-store'

/**
 * Integration test for the kept import files' record, against the real Neo4j
 * driver, the same shape as `article-import-queue.test.ts`: it skips itself
 * when Neo4j is unreachable, every fixture id carries a per-run prefix, the
 * retention sweep is confined to that prefix, and teardown removes everything.
 *
 *     npm test -- src/lib/imports/import-source-store.test.ts
 */

let neo4jAvailable = false
const prefix = `test_iss_${randomUUID().slice(0, 8)}_`
const ids = {
  user: `${prefix}user`,
  otherUser: `${prefix}other`,
  space: `${prefix}space`,
  context: `${prefix}ctx`,
  deletedContext: `${prefix}ctx_deleted`,
}
const outcome = parsedOutcome({
  parser: 'wordpress-jsonl',
  validRows: 0,
  invalidRows: 12,
  topErrors: [{ message: 'Date is required.', count: 12 }],
  fieldNames: ['ID', 'post_title', 'mystery_when'],
})

async function run(cypher: string, params: Record<string, unknown> = {}) {
  const session = driver.session()
  try {
    return await session.run(cypher, params)
  } finally {
    await session.close()
  }
}

async function createUpload(key: string, overrides: { fieldContextId?: string; names?: string[] } = {}) {
  const uploadId = `${prefix}${key}`
  const files = buildImportSourceFiles(
    uploadId,
    (overrides.names ?? ['posts.jsonl', 'users.jsonl']).map((name) => ({ name, sizeBytes: 100 }))
  )
  const result = await createImportSourceUpload(driver, {
    uploadId,
    fieldContextId: overrides.fieldContextId ?? ids.context,
    requesterUserId: ids.user,
    entry: 'articles',
    files,
    picked: [{ name: 'export.zip', sizeBytes: 5000 }],
    outcome,
  })
  return { uploadId, files, created: result.created, keepFiles: result.keepFiles }
}

beforeAll(async () => {
  try {
    await run('RETURN 1')
    neo4jAvailable = true
  } catch {
    neo4jAvailable = false
    return
  }
  await run(
    `
    CREATE (u:Person:User {id: $user, firstName: 'Test', lastName: 'Importer', email: $email, createdAt: datetime()})
    CREATE (o:Person:User {id: $otherUser, firstName: 'Other', lastName: 'Member', createdAt: datetime()})
    CREATE (s:Space:MeSpace {id: $space, name: 'Test MeSpace', visibility: 'PRIVATE', createdAt: datetime()})
    CREATE (c:FieldContext {id: $context, title: 'Kept Files', createdAt: datetime()})
    CREATE (dc:FieldContext {id: $deletedContext, title: 'Retired', createdAt: datetime(), deletedAt: datetime()})
    CREATE (u)-[:OWNS]->(s)
    CREATE (s)-[:HAS_CONTEXT]->(c)
    CREATE (s)-[:HAS_DELETED_CONTEXT]->(dc)
    `,
    { ...ids, email: `${prefix}importer@example.test` }
  )
})

afterAll(async () => {
  if (neo4jAvailable) {
    await run(`MATCH (n) WHERE n.id STARTS WITH $prefix DETACH DELETE n`, { prefix })
    const left = await run(
      `MATCH (n) WHERE n.id STARTS WITH $prefix RETURN count(n) AS left`,
      { prefix }
    )
    expect(Number(left.records[0].get('left'))).toBe(0)
  }
  await driver.close()
})

function ready(): boolean {
  if (!neo4jAvailable) {
    console.warn('[import-source-store.test] Skipping — Neo4j unreachable')
  }
  return neo4jAvailable
}

describe('the record of a kept pick', () => {
  it('ties the files to the field, the member, the time and the parse outcome', async () => {
    if (!ready()) return
    const { uploadId, created } = await createUpload('record')
    expect(created).toBe(true)

    const record = await loadImportSourceUpload(driver, uploadId)
    expect(record).toMatchObject({
      id: uploadId,
      entry: 'articles',
      status: IMPORT_SOURCE_STATUS.uploading,
      fieldContextId: ids.context,
      fieldContextTitle: 'Kept Files',
      fieldDeleted: false,
      requesterUserId: ids.user,
      requesterName: 'Test Importer',
      picked: [{ name: 'export.zip', sizeBytes: 5000 }],
      jobIds: [],
    })
    expect(record?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(record?.outcome).toEqual(outcome)
    expect(record?.files.map((file) => file.blobKey)).toEqual([
      `import-sources/${uploadId}/0-posts.jsonl`,
      `import-sources/${uploadId}/1-users.jsonl`,
    ])
    expect(record?.files.every((file) => !file.stored)).toBe(true)
  })

  it('records a pick with nothing to keep, and refuses a deleted field', async () => {
    if (!ready()) return
    const empty = await createUpload('nofiles', { names: [] })
    expect((await loadImportSourceUpload(driver, empty.uploadId))?.status).toBe(IMPORT_SOURCE_STATUS.noFiles)

    const deleted = await createUpload('deleted', { fieldContextId: ids.deletedContext })
    expect(deleted.created).toBe(false)
    expect(await loadImportSourceUpload(driver, deleted.uploadId)).toBeNull()
  })

  it('marks which files arrived, only for the member who picked them', async () => {
    if (!ready()) return
    const { uploadId } = await createUpload('stored')

    expect(
      await markImportSourceFilesStored(driver, { uploadId, requesterUserId: ids.otherUser, storedIndexes: [0, 1] })
    ).toBe(false)
    expect((await loadImportSourceUpload(driver, uploadId))?.status).toBe(IMPORT_SOURCE_STATUS.uploading)

    expect(
      await markImportSourceFilesStored(driver, { uploadId, requesterUserId: ids.user, storedIndexes: [0] })
    ).toBe(true)
    const record = await loadImportSourceUpload(driver, uploadId)
    expect(record?.status).toBe(IMPORT_SOURCE_STATUS.stored)
    expect(record?.files.map((file) => file.stored)).toEqual([true, false])

    // Taken once: a replayed report cannot flip the record afterwards.
    await markImportSourceFilesStored(driver, { uploadId, requesterUserId: ids.user, storedIndexes: [] })
    expect((await loadImportSourceUpload(driver, uploadId))?.status).toBe(IMPORT_SOURCE_STATUS.stored)

    const none = await createUpload('none_stored')
    await markImportSourceFilesStored(driver, { uploadId: none.uploadId, requesterUserId: ids.user, storedIndexes: [] })
    expect((await loadImportSourceUpload(driver, none.uploadId))?.status).toBe(IMPORT_SOURCE_STATUS.uploadFailed)
  })

  it('records a pick without files once the account is over its daily bytes', async () => {
    if (!ready()) return
    await run(
      `MATCH (u:Person {id: $user})
       CREATE (s:ImportSourceUpload {id: $id, createdAt: datetime(), filesJson: '[]', totalBytes: $bytes})
       CREATE (s)-[:REQUESTED_BY]->(u)`,
      { user: ids.user, id: `${prefix}heavy`, bytes: MAX_IMPORT_SOURCE_BYTES_PER_DAY }
    )
    const over = await createUpload('over_bytes')
    expect(over).toMatchObject({ created: true, keepFiles: false })
    const record = await loadImportSourceUpload(driver, over.uploadId)
    expect(record?.status).toBe(IMPORT_SOURCE_STATUS.noFiles)
    expect(record?.files).toEqual([])
    expect(record?.outcome).toEqual(outcome)
    await run(`MATCH (s:ImportSourceUpload {id: $id}) DETACH DELETE s`, { id: `${prefix}heavy` })
  })

  it('notes the job a pick became, once, and never on someone else’s record', async () => {
    if (!ready()) return
    const { uploadId } = await createUpload('job')
    const mine = { uploadId, requesterUserId: ids.user, fieldContextId: ids.context }
    await linkImportSourceJob(driver, { ...mine, requesterUserId: ids.otherUser, jobId: 'import_x' })
    // A job queued into some other field is not this pick's.
    await linkImportSourceJob(driver, { ...mine, fieldContextId: ids.deletedContext, jobId: 'import_y' })
    await linkImportSourceJob(driver, { ...mine, jobId: 'import_a' })
    await linkImportSourceJob(driver, { ...mine, jobId: 'import_a' })
    const record = await loadImportSourceUpload(driver, uploadId)
    expect(record?.jobIds).toEqual(['import_a'])
    expect(record?.retriedAt).toBeNull()

    await linkImportSourceJob(driver, { ...mine, jobId: 'import_b', bySupport: true })
    expect((await loadImportSourceUpload(driver, uploadId))?.retriedAt).toMatch(/^\d{4}-/)
  })

  it('lists a member’s picks newest first', async () => {
    if (!ready()) return
    const list = await listImportSourceUploads(driver, {
      email: `${prefix}IMPORTER@example.test`,
      limit: 50,
    })
    expect(list.length).toBeGreaterThanOrEqual(3)
    expect(list.every((record) => record.requesterUserId === ids.user)).toBe(true)
    const times = list.map((record) => record.createdAt)
    expect([...times].sort().reverse()).toEqual(times)
  })
})

describe('retention', () => {
  it('deletes files and record after 30 days, and leaves younger ones alone', async () => {
    if (!ready()) return
    const blobStore = createMemoryBlobStore()
    const old = await createUpload('old')
    const young = await createUpload('young')
    for (const file of [...old.files, ...young.files]) {
      await blobStore.put({ key: file.blobKey, contentType: file.contentType, buffer: Buffer.from('x') })
    }
    await run(
      `MATCH (s:ImportSourceUpload) WHERE s.id IN [$old, $young]
       SET s.createdAt = datetime() - duration({days: CASE s.id WHEN $old THEN 31 ELSE 29 END})`,
      { old: old.uploadId, young: young.uploadId }
    )

    const result = await purgeExpiredImportSources({ driver, blobStore }, { idPrefix: prefix })

    expect(result).toEqual({ purged: 1, blobFailures: 0 })
    expect(await loadImportSourceUpload(driver, old.uploadId)).toBeNull()
    expect(await blobStore.get(old.files[0].blobKey)).toBeNull()
    expect(await blobStore.get(old.files[1].blobKey)).toBeNull()
    expect(await loadImportSourceUpload(driver, young.uploadId)).not.toBeNull()
    expect(await blobStore.get(young.files[0].blobKey)).not.toBeNull()
  })

  it('keeps the record when a file could not be deleted, so the next run retries', async () => {
    if (!ready()) return
    const stuck = await createUpload('stuck')
    await run(
      `MATCH (s:ImportSourceUpload {id: $id}) SET s.createdAt = datetime() - duration({days: 40})`,
      { id: stuck.uploadId }
    )
    const failing = {
      ...createMemoryBlobStore(),
      delete: async () => {
        throw new Error('storage down')
      },
    }
    const failed = await purgeExpiredImportSources({ driver, blobStore: failing }, { idPrefix: prefix })
    expect(failed).toEqual({ purged: 0, blobFailures: 2 })
    expect(await loadImportSourceUpload(driver, stuck.uploadId)).not.toBeNull()

    // Not tried again straight away, so stuck records cannot block the sweep.
    const tooSoon = await purgeExpiredImportSources(
      { driver, blobStore: createMemoryBlobStore() },
      { idPrefix: prefix }
    )
    expect(tooSoon.purged).toBe(0)
    await run(
      `MATCH (s:ImportSourceUpload {id: $id}) SET s.purgeAttemptedAt = datetime() - duration({hours: 2})`,
      { id: stuck.uploadId }
    )

    const retried = await purgeExpiredImportSources(
      { driver, blobStore: createMemoryBlobStore() },
      { idPrefix: prefix }
    )
    expect(retried.purged).toBe(1)
  })
})

describe('the hourly cap', () => {
  it('holds inside the write when requests race', async () => {
    if (!ready()) return
    // Fill the hour to two short of the cap, then race five more.
    await run(
      `MATCH (u:Person {id: $user})
       OPTIONAL MATCH (existing:ImportSourceUpload)-[:REQUESTED_BY]->(u)
       WHERE existing.createdAt > datetime() - duration({hours: 1})
       WITH u, count(existing) AS have
       UNWIND range(1, 28 - have) AS n
       CREATE (s:ImportSourceUpload {id: $prefix + 'fill_' + toString(n), createdAt: datetime(), filesJson: '[]'})
       CREATE (s)-[:REQUESTED_BY]->(u)`,
      { user: ids.user, prefix }
    )
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, index) => createUpload(`race_${index}`))
    )
    expect(results.filter((result) => result.created)).toHaveLength(2)
  })
})
