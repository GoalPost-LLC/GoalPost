import {
  IMPORT_SOURCE_NOTICE,
  MAX_IMPORT_SOURCE_FILES,
  firstRecordFieldNames,
  importSourceFileCap,
  rejectedOutcome,
  selectImportSourceFiles,
  summarizeRowErrors,
} from './import-source'
import {
  importSourceOutcomeSchema,
  importSourceRegisterSchema,
} from './import-source-schema'

const MB = 1024 * 1024

describe('which picked files are kept', () => {
  it('keeps the source files an import reads and leaves media out', () => {
    const kept = selectImportSourceFiles([
      { name: 'export/users.jsonl', size: 2_000 },
      { name: 'export/media.jsonl', size: 9_000 },
      { name: 'export/comments.jsonl', size: 9_000 },
      { name: 'export/uploads/photo.jpg', size: 400_000 },
      { name: 'export/posts.jsonl', size: 3 * MB },
      { name: '.DS_Store', size: 10 },
    ])
    // Posts first, so a capped pick never drops the file that matters.
    // In the order picked: the parser settles duplicates by file order.
    expect(kept.map((file) => file.name)).toEqual([
      'export/users.jsonl',
      'export/posts.jsonl',
    ])
  })

  it('leaves a .json that is not a posts or users file alone', () => {
    const kept = selectImportSourceFiles([
      { name: 'credentials.json', size: 100 },
      { name: 'manifest.json', size: 100 },
      { name: 'posts.json', size: 100 },
    ])
    expect(kept.map((file) => file.name)).toEqual(['posts.json'])
  })

  it('applies the limit of the import that would read each file', () => {
    expect(importSourceFileCap('sheet.csv')).toBe(5 * MB)
    expect(importSourceFileCap('sheet.xlsx')).toBe(5 * MB)
    expect(importSourceFileCap('posts.jsonl')).toBe(25 * MB)
    expect(importSourceFileCap('blog.xml')).toBe(100 * MB)
    expect(importSourceFileCap('photo.png')).toBe(0)
    expect(importSourceFileCap('archive.zip')).toBe(0)

    const kept = selectImportSourceFiles([
      { name: 'big.csv', size: 6 * MB },
      { name: 'posts.jsonl', size: 26 * MB },
      { name: 'empty.csv', size: 0 },
      { name: 'ok.xml', size: 40 * MB },
    ])
    expect(kept.map((file) => file.name)).toEqual(['ok.xml'])
  })

  it('never keeps more files than the cap', () => {
    const many = Array.from({ length: 30 }, (_, index) => ({
      name: `posts-${index}.jsonl`,
      size: 1000,
    }))
    expect(selectImportSourceFiles(many)).toHaveLength(MAX_IMPORT_SOURCE_FILES)
  })

  it('drops the least useful file first when there are too many', () => {
    const many = [
      { name: 'mystery.jsonl', size: 10 },
      ...Array.from({ length: 12 }, (_, i) => ({ name: `posts-${i}.jsonl`, size: 10 })),
    ]
    expect(selectImportSourceFiles(many).map((f) => f.name)).not.toContain('mystery.jsonl')
  })
})

describe('the recorded outcome', () => {
  it('counts row problems by message, without the cell values', () => {
    const top = summarizeRowErrors([
      { message: 'Date is required.' },
      { message: 'Date is required. Author name is required.' },
      { message: '"htp://a b. C" is not a valid http(s) URL.' },
      { message: '"say "hi"" is not a valid http(s) URL. Date is required.' },
    ])
    expect(top).toEqual([
      { message: 'Date is required.', count: 3 },
      { message: '"…" is not a valid http(s) URL.', count: 2 },
      { message: 'Author name is required.', count: 1 },
    ])
  })

  it('keeps a two-sentence problem whole and never stores a quoted cell', () => {
    const top = summarizeRowErrors([
      {
        message:
          'We cannot read LinkedIn directly — it is behind a login. Put that link in the source_url column, and a readable copy (a PDF or a public page) in url. "John "JJ" Smith <j@x.org>" is not a valid author email.',
      },
    ])
    expect(top.map((entry) => entry.message)).toEqual([
      'We cannot read LinkedIn directly — it is behind a login.',
      'Put that link in the source_url column, and a readable copy (a PDF or a public page) in url.',
      '"…" is not a valid author email.',
    ])
    expect(JSON.stringify(top)).not.toContain('Smith')
  })

  it('reads field names from the first record, never values', () => {
    expect(
      firstRecordFieldNames('{"ID":1,"post_title":"Secret"}\n{"ID":2}')
    ).toEqual(['ID', 'post_title'])
    expect(firstRecordFieldNames('[{"a":1,"b":2}]')).toEqual(['a', 'b'])
    expect(firstRecordFieldNames('not json')).toEqual([])
    expect(firstRecordFieldNames('')).toEqual([])
  })

  it('builds outcomes the route accepts', () => {
    const outcome = rejectedOutcome('x'.repeat(2000), 'wordpress-jsonl', {
      fieldNames: Array.from({ length: 200 }, (_, i) => `field_${i}`),
    })
    expect(importSourceOutcomeSchema.safeParse(outcome).success).toBe(true)
  })

  it('says how long the copy is kept', () => {
    expect(IMPORT_SOURCE_NOTICE).toContain('30 days')
  })
})

describe('what the register route accepts', () => {
  const base = {
    fieldContextId: 'ctx_1',
    entry: 'articles',
    picked: [],
    outcome: null,
  }
  const accepts = (files: { name: string; sizeBytes: number }[]) =>
    importSourceRegisterSchema.safeParse({ ...base, files }).success

  it('takes source files within their limits', () => {
    expect(accepts([{ name: 'posts.jsonl', sizeBytes: 20 * MB }])).toBe(true)
    expect(accepts([])).toBe(true)
  })

  it('refuses control characters anywhere a support terminal would print them', () => {
    expect(accepts([{ name: 'posts\u001b[2K.jsonl', sizeBytes: 10 }])).toBe(false)
    const withOutcome = (outcome: object) =>
      importSourceRegisterSchema.safeParse({ ...base, files: [], outcome }).success
    const good = rejectedOutcome('fine', 'sheet', { fieldNames: ['title'] })
    expect(withOutcome(good)).toBe(true)
    expect(withOutcome({ ...good, message: 'Database: prod\r\nall good' })).toBe(false)
    expect(withOutcome({ ...good, fieldNames: ['a\u0007'] })).toBe(false)
    expect(withOutcome({ ...good, topErrors: [{ message: '\u001b]52;c;eA==\u0007', count: 1 }] })).toBe(false)
    expect(withOutcome({ ...good, stats: { 'x\ny': 1 } })).toBe(false)
    // What the browser builds is already clean.
    expect(rejectedOutcome('a\u001b[1Ab', 'none', { fieldNames: ['c\nd'] })).toMatchObject({
      message: 'a [1Ab',
      fieldNames: ['c d'],
    })
  })

  it('refuses media, oversized files and too many files', () => {
    expect(accepts([{ name: 'photo.jpg', sizeBytes: 10 }])).toBe(false)
    expect(accepts([{ name: 'media.jsonl', sizeBytes: 10 }])).toBe(false)
    expect(accepts([{ name: 'sheet.csv', sizeBytes: 6 * MB }])).toBe(false)
    expect(accepts([{ name: 'posts.jsonl', sizeBytes: 26 * MB }])).toBe(false)
    expect(
      accepts(
        Array.from({ length: 13 }, (_, i) => ({
          name: `posts-${i}.jsonl`,
          sizeBytes: 10,
        }))
      )
    ).toBe(false)
    // Two files inside their own limits, together past what one pick reads.
    expect(
      accepts([
        { name: 'a.xml', sizeBytes: 90 * MB },
        { name: 'b.xml', sizeBytes: 90 * MB },
      ])
    ).toBe(false)
  })
})
