/**
 * The routes that keep an import's files: who may call them, what they refuse,
 * and what they hand back. The graph and storage are stubbed; the record's own
 * behaviour is pinned against a real database in `import-source-store.test.ts`.
 */
jest.mock('@/app/api/auth/utils', () => ({
  resolveAuthenticatedUserId: jest.fn(),
}))
jest.mock('@/lib/neo4j/driver', () => ({ driver: {} }))
jest.mock('@/modules/graph', () => ({ initGraph: jest.fn(async () => ({})) }))
jest.mock('@/lib/auth/rate-limit', () => ({
  rateLimit: jest.fn(),
  rateLimited: (retryAfter: number) =>
    new Response('{}', { status: 429, headers: { 'Retry-After': String(retryAfter) } }),
}))
jest.mock('@/lib/imports/article-import-service', () => ({
  loadEditableContext: jest.fn(),
}))
jest.mock('@/lib/imports/article-import-queue', () => ({
  IMPORT_FORBIDDEN_MESSAGE: 'forbidden',
}))
const presignPut = jest.fn()
jest.mock('@/lib/ingest/resolve-blob-store', () => ({
  resolveIngestBlobStore: () => ({ presignPut }),
}))
jest.mock('@/lib/imports/import-source-store', () => ({
  ...jest.requireActual('@/lib/imports/import-source-store'),
  createImportSourceUpload: jest.fn(),
  markImportSourceFilesStored: jest.fn(),
}))

import { POST } from '@/app/api/import/source-files/route'
import { PATCH } from '@/app/api/import/source-files/[uploadId]/route'
import { resolveAuthenticatedUserId } from '@/app/api/auth/utils'
import { rateLimit } from '@/lib/auth/rate-limit'
import { loadEditableContext } from '@/lib/imports/article-import-service'
import {
  createImportSourceUpload,
  markImportSourceFilesStored,
} from '@/lib/imports/import-source-store'
import { rejectedOutcome } from '@/lib/imports/import-source'

const auth = resolveAuthenticatedUserId as jest.Mock
const limit = rateLimit as jest.Mock
const context = loadEditableContext as jest.Mock
const create = createImportSourceUpload as jest.Mock
const markStored = markImportSourceFilesStored as jest.Mock

const outcome = rejectedOutcome('No blog posts were found in these files.', 'wordpress-jsonl')
const body = (overrides: Record<string, unknown> = {}) => ({
  fieldContextId: 'ctx_1',
  entry: 'articles',
  files: [
    { name: 'posts.jsonl', sizeBytes: 1234 },
    { name: 'users.jsonl', sizeBytes: 56 },
  ],
  picked: [{ name: 'export.zip', sizeBytes: 99999 }],
  outcome,
  ...overrides,
})
const post = (payload: unknown) =>
  POST(
    new Request('http://localhost/api/import/source-files', {
      method: 'POST',
      body: typeof payload === 'string' ? payload : JSON.stringify(payload),
    })
  )

beforeEach(() => {
  jest.clearAllMocks()
  jest.spyOn(console, 'error').mockImplementation(() => undefined)
  auth.mockReturnValue('user_1')
  limit.mockResolvedValue({ allowed: true, retryAfter: 0 })
  context.mockResolvedValue({ found: true, allowed: true, title: 'Field' })
  create.mockResolvedValue({ created: true, keepFiles: true })
  presignPut.mockImplementation(async ({ key }: { key: string }) => `https://storage.test/${key}`)
})

describe('POST /api/import/source-files', () => {
  it('records a pick that failed in the browser and returns one upload URL per file', async () => {
    const res = await post(body())
    expect(res.status).toBe(201)
    const json = await res.json()
    expect(json.uploadId).toMatch(/^importsrc_[0-9a-f-]{36}$/)
    expect(json.uploads).toHaveLength(2)
    expect(json.uploads[0]).toMatchObject({
      index: 0,
      contentType: 'application/x-ndjson',
      uploadUrl: `https://storage.test/import-sources/${json.uploadId}/0-posts.jsonl`,
    })

    // Each URL is bound to the exact size that was checked.
    expect(presignPut).toHaveBeenCalledWith(
      expect.objectContaining({ contentLength: 1234, contentType: 'application/x-ndjson' })
    )
    const recorded = create.mock.calls[0][1]
    expect(recorded).toMatchObject({
      uploadId: json.uploadId,
      fieldContextId: 'ctx_1',
      requesterUserId: 'user_1',
      entry: 'articles',
      outcome,
      picked: [{ name: 'export.zip', sizeBytes: 99999 }],
    })
    expect(recorded.files).toHaveLength(2)
  })

  it('records a pick that has no file worth keeping', async () => {
    const res = await post(body({ files: [] }))
    expect(res.status).toBe(201)
    expect((await res.json()).uploads).toEqual([])
    expect(presignPut).not.toHaveBeenCalled()
    expect(create).toHaveBeenCalled()
  })

  it('requires sign-in', async () => {
    auth.mockReturnValue(null)
    expect((await post(body())).status).toBe(401)
    expect(create).not.toHaveBeenCalled()
  })

  it('is rate limited per account', async () => {
    limit.mockResolvedValue({ allowed: false, retryAfter: 120 })
    const res = await post(body())
    expect(res.status).toBe(429)
    expect(limit).toHaveBeenCalledWith({ policy: 'import-source-upload', key: 'user_1' })
    expect(create).not.toHaveBeenCalled()
  })

  it.each([
    ['not found', { found: false, allowed: false }],
    ['not editable', { found: true, allowed: false }],
  ])('answers the same 403 for a field that is %s, and stores nothing', async (_label, verdict) => {
    context.mockResolvedValue({ ...verdict, title: '' })
    const res = await post(body())
    expect(res.status).toBe(403)
    expect(presignPut).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
  })

  it.each([
    ['media', { files: [{ name: 'photo.jpg', sizeBytes: 10 }] }],
    ['a file over its import limit', { files: [{ name: 'sheet.csv', sizeBytes: 6 * 1024 * 1024 }] }],
    ['an unknown dialog', { entry: 'contacts' }],
    ['an outcome with unbounded text', { outcome: { ...outcome, message: 'x'.repeat(5000) } }],
  ])('refuses %s', async (_label, overrides) => {
    expect((await post(body(overrides))).status).toBe(400)
    expect(create).not.toHaveBeenCalled()
  })

  it('refuses a body that is not JSON', async () => {
    expect((await post('nope')).status).toBe(400)
  })

  it('still records the pick when storage is down, with no files promised', async () => {
    presignPut.mockRejectedValue(new Error('S3_BUCKET is not set'))
    const res = await post(body())
    expect(res.status).toBe(201)
    expect((await res.json()).uploads).toEqual([])
    expect(create.mock.calls[0][1].files).toEqual([])
    expect(create.mock.calls[0][1].outcome).toEqual(outcome)
  })

  it('answers 429 when the in-write cap refuses the record', async () => {
    create.mockResolvedValue({ created: false, keepFiles: false })
    expect((await post(body())).status).toBe(429)
  })

  it('hands out no upload URLs once the account is over its daily bytes', async () => {
    create.mockResolvedValue({ created: true, keepFiles: false })
    const res = await post(body())
    expect(res.status).toBe(201)
    expect((await res.json()).uploads).toEqual([])
  })
})

describe('PATCH /api/import/source-files/<uploadId>', () => {
  const id = 'importsrc_3f2b0c1e-0000-4000-8000-000000000000'
  const patch = (uploadId: string, payload: unknown) =>
    PATCH(
      new Request(`http://localhost/api/import/source-files/${uploadId}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }),
      { params: Promise.resolve({ uploadId }) }
    )

  it('marks the files that arrived, as the signed-in member', async () => {
    markStored.mockResolvedValue(true)
    const res = await patch(id, { storedIndexes: [0, 1] })
    expect(res.status).toBe(200)
    expect(markStored).toHaveBeenCalledWith({}, { uploadId: id, requesterUserId: 'user_1', storedIndexes: [0, 1] })
  })

  it('answers 404 for a record that is not theirs', async () => {
    markStored.mockResolvedValue(false)
    expect((await patch(id, { storedIndexes: [0] })).status).toBe(404)
  })

  it('requires sign-in and a well-formed request', async () => {
    expect((await patch('nope', { storedIndexes: [0] })).status).toBe(400)
    expect((await patch(id, { storedIndexes: [99] })).status).toBe(400)
    auth.mockReturnValue(null)
    expect((await patch(id, { storedIndexes: [0] })).status).toBe(401)
    expect(markStored).not.toHaveBeenCalled()
  })
})
