import { readFileSync } from 'node:fs'
import path from 'node:path'
import * as XLSX from 'xlsx'
import type { Driver } from 'neo4j-driver'

const createArticleImportJob = jest.fn()
jest.mock('./article-import-queue', () => ({
  createArticleImportJob: (...args: unknown[]) => createArticleImportJob(...args),
}))
const createArticleImportThread = jest.fn()
jest.mock('./article-import-thread', () => ({
  createArticleImportThread: (...args: unknown[]) =>
    createArticleImportThread(...args),
}))
const linkImportSourceJob = jest.fn()
jest.mock('./import-source-store', () => ({
  linkImportSourceJob: (...args: unknown[]) => linkImportSourceJob(...args),
}))
const importWxrPosts = jest.fn()
jest.mock('./wxr/wxr-import-service', () => ({
  importWxrPosts: (...args: unknown[]) => importWxrPosts(...args),
}))

import { createMemoryBlobStore } from '@/lib/ingest/blob-store'
import {
  enqueueSavedArticleImport,
  importSavedWxrPosts,
  loadSavedImportFiles,
  reparseSavedImport,
} from './import-source-retry'
import type { ImportSourceRecord } from './import-source-store'

const driver = {} as Driver
const file = (name: string, text: string) => ({
  name,
  buffer: Buffer.from(text, 'utf8'),
})
const jsonl = (records: object[]) =>
  records.map((record) => JSON.stringify(record)).join('\n')

const record = (
  overrides: Partial<ImportSourceRecord> = {}
): ImportSourceRecord => ({
  id: 'importsrc_1',
  entry: 'articles',
  status: 'STORED',
  createdAt: '2026-12-29T10:00:00Z',
  files: [],
  picked: [],
  outcome: null,
  jobIds: [],
  retriedAt: null,
  fieldContextId: 'ctx_1',
  fieldContextTitle: 'Family blog',
  fieldDeleted: false,
  requesterUserId: 'user_1',
  requesterName: 'Robert',
  requesterEmail: 'robert@example.org',
  ...overrides,
})

beforeEach(() => jest.clearAllMocks())

describe('reparseSavedImport', () => {
  it('reports an export with no dates the way the dialog did: zero rows, why, and the field names', () => {
    const posts = jsonl([
      { ID: 1, post_title: 'One', guid: 'https://blog.example/one', post_status: 'publish', post_type: 'post', mystery_when: 'last spring', author_name: 'Robert' },
      { ID: 2, post_title: 'Two', guid: 'https://blog.example/two', post_status: 'publish', post_type: 'post', mystery_when: 'autumn', author_name: 'Robert' },
    ])
    const result = reparseSavedImport('articles', [file('posts.jsonl', posts)])

    expect(result.outcome.status).toBe('parsed')
    expect(result.outcome.parser).toBe('wordpress-jsonl')
    expect(result.outcome.validRows).toBe(0)
    expect(result.outcome.invalidRows).toBe(2)
    expect(result.outcome.topErrors[0]).toEqual({ message: 'Date is required.', count: 2 })
    expect(result.outcome.fieldNames).toContain('mystery_when')
    expect(result.outcome.stats.missingDate).toBe(2)
    expect(result.articleParts).toEqual([])
  })

  it('reads a WordPress export with its users file and splits a long blog into parts', () => {
    const posts = jsonl(
      Array.from({ length: 320 }, (_, index) => ({
        id: index + 1,
        title: { rendered: `Post ${index + 1}` },
        link: `https://blog.example/post-${index + 1}`,
        status: 'publish',
        type: 'post',
        date: `2024-01-01T00:${String(index % 60).padStart(2, '0')}:00`,
        author: 7,
      }))
    )
    const users = jsonl([{ id: 7, name: 'Robert Example' }])
    const result = reparseSavedImport('wordpress', [
      file('posts.jsonl', posts),
      file('users.jsonl', users),
    ])

    expect(result.outcome.validRows).toBe(320)
    expect(result.articleParts.map((part) => part.length)).toEqual([300, 20])
    expect(result.articleParts[0][0].author).toBe('Robert Example')
  })

  it('names an author for posts that have none when support supplies one', () => {
    const posts = jsonl([
      { id: 1, title: 'A', link: 'https://blog.example/a', status: 'publish', type: 'post', date: '2024-02-02', author: 3 },
    ])
    const without = reparseSavedImport('articles', [file('posts.jsonl', posts)])
    expect(without.outcome.validRows).toBe(0)
    const withAuthor = reparseSavedImport('articles', [file('posts.jsonl', posts)], {
      fallbackAuthor: 'Robert',
    })
    expect(withAuthor.outcome.validRows).toBe(1)
  })

  it('reads a spreadsheet, .csv and .xlsx alike', () => {
    const csv = 'title,author,date,url\nA,Ann,2024-01-01,https://example.org/a\nB,,2024-01-02,https://example.org/b\n'
    const fromCsv = reparseSavedImport('articles', [file('articles.csv', csv)])
    expect(fromCsv.outcome.parser).toBe('sheet')
    expect(fromCsv.outcome.validRows).toBe(1)
    expect(fromCsv.outcome.invalidRows).toBe(1)
    expect(fromCsv.outcome.fieldNames).toEqual(expect.arrayContaining(['title', 'author', 'date', 'url']))

    const workbook = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(
      workbook,
      XLSX.utils.aoa_to_sheet([
        ['title', 'author', 'date', 'url'],
        ['A', 'Ann', '2024-01-01', 'https://example.org/a'],
      ]),
      'Sheet1'
    )
    const xlsx = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer
    const fromXlsx = reparseSavedImport('articles', [{ name: 'articles.xlsx', buffer: xlsx }])
    expect(fromXlsx.outcome.validRows).toBe(1)
  })

  it('rejects a sheet without the required columns, keeping its headers', () => {
    const result = reparseSavedImport('articles', [file('wrong.csv', 'name,when\nA,2024\n')])
    expect(result.outcome.status).toBe('rejected')
    expect(result.outcome.fieldNames).toEqual(['name', 'when'])
  })

  it('reads a WordPress .xml export picked in the WordPress dialog', () => {
    const xml = readFileSync(path.join(__dirname, 'wxr/__fixtures__/wxr-sample.xml'))
    const result = reparseSavedImport('wordpress', [{ name: 'blog.xml', buffer: xml }])
    expect(result.outcome.parser).toBe('wxr')
    expect(result.wxrPosts.length).toBeGreaterThan(0)
    expect(result.outcome.validRows).toBe(result.wxrPosts.length)
    expect(result.articleParts).toEqual([])
  })

  it('says what the dialog said when nothing importable was kept', () => {
    expect(reparseSavedImport('wordpress', []).outcome.status).toBe('rejected')
    expect(reparseSavedImport('articles', [file('pages.jsonl', '{}')]).outcome.status).toBe('rejected')
  })
})

describe('loadSavedImportFiles', () => {
  it('reads stored files back and lists the ones that never arrived', async () => {
    const store = createMemoryBlobStore()
    await store.put({ key: 'import-sources/importsrc_1/0-posts.jsonl', contentType: 'x', buffer: Buffer.from('{}') })
    const { files, missing } = await loadSavedImportFiles(
      record({
        files: [
          { name: 'posts.jsonl', sizeBytes: 2, blobKey: 'import-sources/importsrc_1/0-posts.jsonl', contentType: 'x', stored: true },
          { name: 'users.jsonl', sizeBytes: 2, blobKey: 'import-sources/importsrc_1/1-users.jsonl', contentType: 'x', stored: false },
        ],
      }),
      store
    )
    expect(files.map((f) => f.name)).toEqual(['posts.jsonl'])
    expect(missing).toEqual(['users.jsonl'])
  })

  it('treats a storage refusal for a key that was never written as a missing file', async () => {
    const store = {
      ...createMemoryBlobStore(),
      get: async () => {
        throw Object.assign(new Error('AccessDenied'), { name: 'AccessDenied' })
      },
    }
    const { files, missing } = await loadSavedImportFiles(
      record({
        files: [{ name: 'posts.jsonl', sizeBytes: 2, blobKey: 'import-sources/importsrc_1/0-posts.jsonl', contentType: 'x', stored: false }],
      }),
      store
    )
    expect(files).toEqual([])
    expect(missing).toEqual(['posts.jsonl'])
  })
})

describe('enqueueSavedArticleImport', () => {
  const rows = [
    { row: 2, title: 'A', author: 'Ann', date: '2024-01-01', url: 'https://example.org/a', pulseType: 'ResourcePulse' as const },
  ]

  it('queues the rows as the member who picked the files, into the field they picked', async () => {
    createArticleImportJob.mockResolvedValue({ created: true, inFlight: 0 })
    createArticleImportThread.mockResolvedValue('thread_1')

    const result = await enqueueSavedArticleImport(driver, record(), rows)

    expect(result).toMatchObject({ queued: true, rows: 1, threadId: 'thread_1' })
    const enqueued = createArticleImportJob.mock.calls[0][1]
    expect(enqueued).toMatchObject({ fieldContextId: 'ctx_1', requesterUserId: 'user_1', rows })
    expect(linkImportSourceJob).toHaveBeenCalledWith(driver, {
      uploadId: 'importsrc_1',
      requesterUserId: 'user_1',
      fieldContextId: 'ctx_1',
      jobId: enqueued.jobId,
      bySupport: true,
    })
  })

  it('queues into another field when support names one', async () => {
    createArticleImportJob.mockResolvedValue({ created: true, inFlight: 0 })
    await enqueueSavedArticleImport(driver, record(), rows, {
      fieldContextId: 'ctx_other',
      title: 'Other',
      deleted: false,
    })
    expect(createArticleImportJob.mock.calls[0][1].fieldContextId).toBe('ctx_other')
  })

  it('refuses rows the import route itself would refuse', async () => {
    const bad = [{ ...rows[0], title: 'x'.repeat(5000) }]
    const result = await enqueueSavedArticleImport(driver, record(), bad)
    expect(result.queued).toBe(false)
    expect(createArticleImportJob).not.toHaveBeenCalled()
  })

  it('respects the in-flight cap', async () => {
    createArticleImportJob.mockResolvedValue({ created: false, inFlight: 5 })
    const result = await enqueueSavedArticleImport(driver, record(), rows)
    expect(result.queued).toBe(false)
    expect(linkImportSourceJob).not.toHaveBeenCalled()
  })

  it.each([
    ['a deleted field', { fieldDeleted: true }],
    ['a field that is gone', { fieldContextId: null }],
    ['a member who is gone', { requesterUserId: null }],
  ])('refuses %s', async (_label, overrides) => {
    const result = await enqueueSavedArticleImport(driver, record(overrides), rows)
    expect(result.queued).toBe(false)
    expect(createArticleImportJob).not.toHaveBeenCalled()
  })

  it('refuses an empty part and more than one import of rows', async () => {
    expect((await enqueueSavedArticleImport(driver, record(), [])).queued).toBe(false)
    const tooMany = Array.from({ length: 301 }, () => rows[0])
    expect((await enqueueSavedArticleImport(driver, record(), tooMany)).queued).toBe(false)
    expect(createArticleImportJob).not.toHaveBeenCalled()
  })
})

describe('importSavedWxrPosts', () => {
  it('imports in the dialog’s batch size, as the member', async () => {
    importWxrPosts.mockImplementation(async (_deps, input: { posts: unknown[] }) =>
      input.posts.map(() => ({ status: 'imported' }))
    )
    const post = (i: number) => ({
      key: `k${i}`,
      postType: 'post' as const,
      title: `Post ${i}`,
      link: `https://blog.example/${i}`,
      contentHtml: '<p>Hello</p>',
      publishedAt: '2024-01-01T00:00:00.000Z',
      authorName: 'Robert',
      categories: [],
      tags: [],
    })
    const posts = [
      ...Array.from({ length: 23 }, (_, i) => post(i)),
      // One the route's schema would refuse: left out and counted.
      { ...post(99), key: '' },
    ]
    const result = await importSavedWxrPosts(driver, record({ entry: 'wordpress' }), posts)
    expect(result).toMatchObject({ imported: true, refused: 1 })
    expect(importWxrPosts.mock.calls.map((call) => call[1].posts.length)).toEqual([10, 10, 3])
    expect(importWxrPosts.mock.calls[0][1]).toMatchObject({ userId: 'user_1', fieldContextId: 'ctx_1' })
  })

  it('refuses a deleted field', async () => {
    const result = await importSavedWxrPosts(driver, record({ fieldDeleted: true }), [])
    expect(result.imported).toBe(false)
    expect(importWxrPosts).not.toHaveBeenCalled()
  })
})
