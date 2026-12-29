/**
 * The browser half of keeping an import's files: record, upload, report. And
 * the contract that matters most: it can never get in an import's way.
 */
jest.mock('@/lib/simulation/conversation-thread-client', () => ({
  chatApiAuthHeaders: jest.fn(async () => ({ Authorization: 'Bearer t' })),
}))

import { rejectedOutcome } from './import-source'
import {
  keepImportSourceFiles,
  resetKeptImportSources,
} from './keep-import-source-files'

const outcome = rejectedOutcome('No blog posts were found in these files.', 'wordpress-jsonl')
const makeFile = (name: string, text = 'x') => new File([text], name, { lastModified: 1 })
const fetchMock = jest.fn()
const calls = () =>
  fetchMock.mock.calls.map(([url, init]) => ({
    url: String(url),
    method: (init as RequestInit).method,
    body: (init as RequestInit).body,
  }))
const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

function respond(uploads: { index: number }[], options: { putOk?: (url: string) => boolean } = {}) {
  fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
    if (init.method === 'POST') {
      return new Response(
        JSON.stringify({
          uploadId: 'importsrc_1',
          uploads: uploads.map(({ index }) => ({
            index,
            uploadUrl: `https://storage.test/${index}`,
            contentType: 'application/x-ndjson',
          })),
        }),
        { status: 201 }
      )
    }
    if (init.method === 'PUT') {
      return new Response(null, { status: (options.putOk?.(url) ?? true) ? 200 : 403 })
    }
    return new Response('{"ok":true}', { status: 200 })
  })
}

beforeEach(() => {
  resetKeptImportSources()
  fetchMock.mockReset()
  global.fetch = fetchMock as unknown as typeof fetch
})

it('records the pick with its outcome, uploads only the source files, then reports what landed', async () => {
  respond([{ index: 0 }, { index: 1 }])
  const zip = makeFile('export.zip')
  const posts = makeFile('posts.jsonl', '{"a":1}')
  const users = makeFile('users.jsonl', '{"b":2}')
  const photo = makeFile('photo.jpg')

  const id = await keepImportSourceFiles({
    fieldContextId: 'ctx_1',
    entry: 'articles',
    files: [photo, users, posts],
    picked: [zip],
    outcome,
  })
  await settle()

  expect(id).toBe('importsrc_1')
  const [register, ...rest] = calls()
  expect(register).toMatchObject({ url: '/api/import/source-files', method: 'POST' })
  expect(JSON.parse(register.body as string)).toEqual({
    fieldContextId: 'ctx_1',
    entry: 'articles',
    // In the order picked, media left out.
    files: [
      { name: 'users.jsonl', sizeBytes: users.size },
      { name: 'posts.jsonl', sizeBytes: posts.size },
    ],
    picked: [{ name: 'export.zip', sizeBytes: zip.size }],
    outcome,
  })
  const puts = rest.filter((call) => call.method === 'PUT')
  expect(puts.map((call) => call.url).sort()).toEqual(['https://storage.test/0', 'https://storage.test/1'])
  expect(puts.find((call) => call.url.endsWith('/0'))?.body).toBe(users)
  expect(puts.find((call) => call.url.endsWith('/1'))?.body).toBe(posts)
  const report = rest.find((call) => call.method === 'PATCH')
  expect(report?.url).toBe('/api/import/source-files/importsrc_1')
  expect(JSON.parse(report?.body as string)).toEqual({ storedIndexes: [0, 1] })
})

it('reports only the uploads that succeeded', async () => {
  respond([{ index: 0 }, { index: 1 }], { putOk: (url) => url.endsWith('/1') })
  await keepImportSourceFiles({
    fieldContextId: 'ctx_1',
    entry: 'articles',
    files: [makeFile('posts.jsonl'), makeFile('users.jsonl')],
    picked: [makeFile('posts.jsonl')],
    outcome,
  })
  await settle()
  const report = calls().find((call) => call.method === 'PATCH')
  expect(JSON.parse(report?.body as string)).toEqual({ storedIndexes: [1] })
})

it('keeps the extension of a very long file name, so the pick is still recorded', async () => {
  respond([{ index: 0 }])
  const long = makeFile(`${'p'.repeat(300)}-posts.jsonl`)
  await keepImportSourceFiles({ fieldContextId: 'ctx_1', entry: 'articles', files: [long], picked: [long], outcome })
  await settle()
  const sent = JSON.parse(calls()[0].body as string)
  expect(sent.files[0].name).toHaveLength(200)
  expect(sent.files[0].name.endsWith('.jsonl')).toBe(true)
})

it('lets the same pick be tried again when none of its uploads landed', async () => {
  respond([{ index: 0 }], { putOk: () => false })
  const picked = [makeFile('posts.jsonl')]
  const input = { fieldContextId: 'ctx_1', entry: 'articles' as const, files: picked, picked, outcome }
  await keepImportSourceFiles(input)
  await settle()
  await keepImportSourceFiles(input)
  await settle()
  expect(calls().filter((call) => call.method === 'POST')).toHaveLength(2)
})

it('records a pick with nothing to keep and uploads nothing', async () => {
  respond([])
  const id = await keepImportSourceFiles({
    fieldContextId: 'ctx_1',
    entry: 'wordpress',
    files: [makeFile('photo.jpg')],
    picked: [makeFile('photo.jpg')],
    outcome,
  })
  await settle()
  expect(id).toBe('importsrc_1')
  expect(calls()).toHaveLength(1)
})

it('does not send the same pick twice', async () => {
  respond([{ index: 0 }])
  const picked = [makeFile('posts.jsonl')]
  const input = { fieldContextId: 'ctx_1', entry: 'articles' as const, files: picked, picked, outcome }
  const first = await keepImportSourceFiles(input)
  const second = await keepImportSourceFiles(input)
  await settle()
  expect(second).toBe(first)
  expect(calls().filter((call) => call.method === 'POST')).toHaveLength(1)
})

it.each([
  ['the server refuses', () => fetchMock.mockResolvedValue(new Response('{}', { status: 429 }))],
  ['the network is down', () => fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))],
])('resolves to null and never throws when %s, and may be tried again', async (_label, arrange) => {
  arrange()
  const picked = [makeFile('posts.jsonl')]
  const input = { fieldContextId: 'ctx_1', entry: 'articles' as const, files: picked, picked, outcome }
  await expect(keepImportSourceFiles(input)).resolves.toBeNull()

  respond([{ index: 0 }])
  await expect(keepImportSourceFiles(input)).resolves.toBe('importsrc_1')
})
