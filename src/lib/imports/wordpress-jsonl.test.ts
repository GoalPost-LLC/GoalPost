import { MAX_ARTICLE_IMPORT_ROWS, parseArticleRows } from './article-import'
import {
  MAX_IMPORT_FILE_BYTES,
  MAX_WORDPRESS_FILE_BYTES,
  mapWordPressExport,
  selectArticleImportFiles,
  splitIntoParts,
  wordPressFileKind,
  wordPressHtmlToText,
} from './wordpress-jsonl'

const lines = (...records: unknown[]) =>
  records.map((record) => JSON.stringify(record)).join('\n')

const restPost = (overrides: Record<string, unknown> = {}) => ({
  id: 101,
  date: '2024-03-05T09:30:00',
  slug: 'neighbours-after-the-flood',
  status: 'publish',
  type: 'post',
  link: 'https://blog.example.org/2024/03/neighbours-after-the-flood/',
  title: { rendered: 'Neighbours after the flood &#8211; what we learned' },
  content: {
    rendered:
      '<p>When the river rose, the café on Main St became a hub.</p>\n<!-- wp:image --><figure><img src="x.jpg"/></figure>',
    protected: false,
  },
  excerpt: {
    rendered: '<p>When the river rose, the café became a hub. [&hellip;]</p>',
  },
  author: 2,
  ...overrides,
})

const dbPost = (overrides: Record<string, unknown> = {}) => ({
  ID: '7',
  post_author: '3',
  post_date: '2023-11-20 18:05:00',
  post_content: '<p>São João à noite — música &amp; fogueiras.</p>',
  post_title: 'Festa de São João',
  post_excerpt: '',
  post_status: 'publish',
  post_name: 'festa-de-sao-joao',
  post_type: 'post',
  guid: 'https://blog.example.org/?p=7',
  ...overrides,
})

const USERS = {
  name: 'users.jsonl',
  text: lines({ id: 2, name: 'Ana Pereira' }),
}

describe('selectArticleImportFiles', () => {
  const file = (name: string, size = 1000) => ({ name, size })

  it('keeps a single spreadsheet on the original path', () => {
    const sheet = file('articles.csv')
    expect(selectArticleImportFiles([sheet])).toEqual({
      kind: 'sheet',
      file: sheet,
    })
    expect(selectArticleImportFiles([file('Articles.XLSX')]).kind).toBe('sheet')
  })

  it('accepts a single .jsonl posts file', () => {
    const posts = file('posts.jsonl')
    expect(selectArticleImportFiles([posts])).toEqual({
      kind: 'wordpress',
      files: [posts],
      ignoredCount: 0,
    })
  })

  it('reads posts and users out of a whole export folder and ignores the rest', () => {
    const picked = [
      file('posts.jsonl'),
      file('users.jsonl'),
      file('pages.jsonl'),
      file('comments.jsonl'),
      file('media.jsonl', 400 * 1024 * 1024),
      file('flood.jpg', 3 * 1024 * 1024),
      file('.DS_Store'),
    ]
    const selection = selectArticleImportFiles(picked)
    expect(selection.kind).toBe('wordpress')
    if (selection.kind !== 'wordpress') return
    expect(selection.files.map((f) => f.name)).toEqual([
      'posts.jsonl',
      'users.jsonl',
    ])
    // pages, comments, media, the image — not the hidden system file.
    expect(selection.ignoredCount).toBe(4)
  })

  it('does not let a huge media file trip the size limit', () => {
    const selection = selectArticleImportFiles([
      file('posts.jsonl', 2 * 1024 * 1024),
      file('embedded-media.jsonl', 900 * 1024 * 1024),
    ])
    expect(selection.kind).toBe('wordpress')
  })

  it('applies the 25 MB limit to the posts file itself', () => {
    expect(MAX_WORDPRESS_FILE_BYTES).toBe(25 * 1024 * 1024)
    // Over the spreadsheet's 5 MB is fine for a posts file.
    expect(
      selectArticleImportFiles([file('posts.jsonl', MAX_IMPORT_FILE_BYTES + 1)])
        .kind
    ).toBe('wordpress')
    const selection = selectArticleImportFiles([
      file('posts.jsonl', MAX_WORDPRESS_FILE_BYTES + 1),
    ])
    expect(selection.kind).toBe('error')
    if (selection.kind !== 'error') return
    expect(selection.message).toContain('the limit for a posts file is 25 MB')
  })

  it('still caps a spreadsheet at 5 MB', () => {
    expect(
      selectArticleImportFiles([file('big.csv', MAX_IMPORT_FILE_BYTES + 1)])
    ).toEqual({
      kind: 'error',
      message: 'This file is too large — the limit is 5 MB.',
    })
  })

  it('reads a file with an unfamiliar name and skips it only when oversized', () => {
    expect(selectArticleImportFiles([file('export.ndjson')]).kind).toBe(
      'wordpress'
    )
    const selection = selectArticleImportFiles([
      file('posts.jsonl'),
      file('dump.jsonl', MAX_WORDPRESS_FILE_BYTES + 1),
      file('posts-2019.jsonl', MAX_WORDPRESS_FILE_BYTES + 1),
      file('manifest.json'),
    ])
    expect(selection.kind).toBe('wordpress')
    if (selection.kind !== 'wordpress') return
    expect(selection.files.map((f) => f.name)).toEqual(['posts.jsonl'])
  })

  it('says so plainly when there is no posts file', () => {
    const selection = selectArticleImportFiles([
      file('pages.jsonl'),
      file('comments.jsonl'),
      file('users.jsonl'),
    ])
    expect(selection.kind).toBe('error')
    if (selection.kind !== 'error') return
    expect(selection.message).toMatch(/No posts file was found/)
  })

  it('explains zips, WordPress XML, several sheets and unusable picks', () => {
    const message = (names: string[]) => {
      const selection = selectArticleImportFiles(names.map((n) => file(n)))
      return selection.kind === 'error' ? selection.message : selection.kind
    }
    expect(message(['export.zip'])).toMatch(/Unzip it first/)
    expect(message(['site.xml'])).toMatch(/Import from WordPress/)
    expect(message(['a.csv', 'b.csv'])).toMatch(/one spreadsheet at a time/)
    expect(message(['photo.png'])).toMatch(/Nothing to import was found/)
    expect(message([])).toBe('No files were picked.')
  })

  it('judges files by name, with posts winning over lookalikes', () => {
    expect(wordPressFileKind('wp-export/posts-page-2.jsonl')).toBe('posts')
    expect(wordPressFileKind('postmeta.jsonl')).toBe('other')
    expect(wordPressFileKind('post_tags.jsonl')).toBe('other')
    expect(wordPressFileKind('posts_revisions.jsonl')).toBe('other')
    expect(wordPressFileKind('Authors.jsonl')).toBe('users')
    expect(wordPressFileKind('pages.jsonl')).toBe('other')
    expect(wordPressFileKind('export.jsonl')).toBe('unknown')
  })
})

describe('mapWordPressExport', () => {
  it('maps a REST-shaped post to the article row a spreadsheet would give', () => {
    const { sheetRows, stats } = mapWordPressExport([
      { name: 'posts.jsonl', text: lines(restPost()) },
      USERS,
    ])
    expect(sheetRows).toEqual([
      {
        title: 'Neighbours after the flood – what we learned',
        author: 'Ana Pereira',
        date: '2024-03-05',
        url: 'https://blog.example.org/2024/03/neighbours-after-the-flood/',
        description: 'When the river rose, the café became a hub.…',
      },
    ])
    expect(stats).toMatchObject({ posts: 1, missingAuthor: 0 })

    // And the existing validator takes it as it would a .csv row.
    const parsed = parseArticleRows(sheetRows)
    expect(parsed.errors).toEqual([])
    expect(parsed.rows[0]).toMatchObject({
      title: 'Neighbours after the flood – what we learned',
      author: 'Ana Pereira',
      date: '2024-03-05',
      pulseType: 'ResourcePulse',
    })
  })

  it('maps a database-shaped post, with a database-shaped users file', () => {
    const { sheetRows } = mapWordPressExport([
      { name: 'wp_posts.jsonl', text: lines(dbPost()) },
      {
        name: 'wp_users.jsonl',
        text: lines({
          ID: '3',
          user_login: 'jsilva',
          display_name: 'João Silva',
        }),
      },
    ])
    expect(sheetRows).toEqual([
      {
        title: 'Festa de São João',
        author: 'João Silva',
        date: '2023-11-20',
        url: 'https://blog.example.org/?p=7',
        // No excerpt, so the lead comes from the body.
        description: 'São João à noite — música & fogueiras.',
      },
    ])
  })

  it('keeps accents, curly quotes and emoji through escapes and entities', () => {
    const text =
      '\uFEFF' +
      '{"type":"post","status":"publish","link":"https://b.example/a/","date":"2024-01-02T00:00:00","author":"Zoë","title":{"rendered":"Caf\\u00e9 \\u201cL\\u2019\\u00c9t\\u00e9\\u201d &amp; na\\u00efvet\\u00e9 &#128512;"},"excerpt":{"rendered":"Ol\\u00e1 &#x263A; &nbsp;mundo"}}'
    const { sheetRows } = mapWordPressExport([{ name: 'posts.jsonl', text }])
    expect(sheetRows[0].title).toBe('Café “L’Été” & naïveté 😀')
    expect(sheetRows[0].description).toBe('Olá ☺ mundo')
    expect(sheetRows[0].author).toBe('Zoë')
  })

  it('leaves the author empty when there is no users file, and counts it', () => {
    const { sheetRows, stats } = mapWordPressExport([
      { name: 'posts.jsonl', text: lines(restPost()) },
    ])
    expect(sheetRows[0].author).toBe('')
    expect(stats.missingAuthor).toBe(1)
    // The preview then reports the row instead of importing it under a number.
    expect(parseArticleRows(sheetRows).errors[0].message).toContain(
      'Author name is required.'
    )
  })

  it('uses a fallback author only where the export names nobody', () => {
    const { sheetRows, stats } = mapWordPressExport(
      [
        {
          name: 'posts.jsonl',
          text: lines(
            restPost(),
            restPost({
              id: 102,
              link: 'https://blog.example.org/second/',
              _embedded: { author: [{ name: 'Embedded Emma' }] },
            })
          ),
        },
      ],
      { fallbackAuthor: '  Robert D.  ' }
    )
    expect(sheetRows.map((row) => row.author).sort()).toEqual([
      'Embedded Emma',
      'Robert D.',
    ])
    expect(stats.missingAuthor).toBe(0)
  })

  it('filters drafts, private, scheduled, trashed and protected posts', () => {
    const { sheetRows, stats } = mapWordPressExport([
      {
        name: 'posts.jsonl',
        text: lines(
          restPost(),
          restPost({ id: 2, link: 'https://b.example/2/', status: 'draft' }),
          restPost({ id: 3, link: 'https://b.example/3/', status: 'private' }),
          restPost({ id: 4, link: 'https://b.example/4/', status: 'future' }),
          dbPost({
            ID: '5',
            guid: 'https://b.example/?p=5',
            post_status: 'trash',
          }),
          dbPost({
            ID: '6',
            guid: 'https://b.example/?p=6',
            post_password: 'x',
          }),
          restPost({
            id: 8,
            link: 'https://b.example/8/',
            content: { rendered: '', protected: true },
          })
        ),
      },
      USERS,
    ])
    expect(sheetRows).toHaveLength(1)
    expect(stats.notPublished).toBe(6)
  })

  it('ignores pages, comments, media and revisions without complaint', () => {
    const { sheetRows, stats } = mapWordPressExport([
      {
        name: 'posts.jsonl',
        text: lines(
          restPost(),
          dbPost({ post_type: 'revision', post_status: 'inherit' })
        ),
      },
      {
        name: 'pages.jsonl',
        text: lines(
          restPost({ id: 5, type: 'page', link: 'https://b.example/about/' })
        ),
      },
      {
        name: 'extra.jsonl',
        text: lines(
          { id: 900, post: 101, author_name: 'Sam', type: 'comment' },
          {
            id: 901,
            post: 101,
            author_name: 'Kim',
            content: { rendered: 'Hi' },
          },
          {
            id: 555,
            type: 'attachment',
            link: 'https://b.example/flood/',
            title: { rendered: 'flood' },
          }
        ),
      },
      USERS,
    ])
    expect(sheetRows).toHaveLength(1)
    expect(stats).toMatchObject({ posts: 1, notPosts: 5, unreadableLines: 0 })
  })

  it('drops repeated links and posts with no title or web address', () => {
    const { sheetRows, stats } = mapWordPressExport([
      {
        name: 'posts.jsonl',
        text: lines(
          restPost(),
          restPost({ id: 200 }),
          restPost({
            id: 201,
            link: 'https://b.example/untitled/',
            title: { rendered: '' },
          }),
          restPost({ id: 202, link: '' })
        ),
      },
      USERS,
    ])
    expect(sheetRows).toHaveLength(1)
    expect(stats).toMatchObject({ duplicates: 1, incomplete: 2 })
  })

  it('reads a JSON array, survives broken lines and Windows line endings', () => {
    const array = mapWordPressExport([
      { name: 'posts.json', text: JSON.stringify([restPost()]) },
      USERS,
    ])
    expect(array.sheetRows).toHaveLength(1)

    const broken = mapWordPressExport([
      {
        name: 'posts.jsonl',
        text: `${JSON.stringify(restPost())}\r\n{"oops": \r\n\r\n${JSON.stringify(
          restPost({ id: 9, link: 'https://b.example/9/' })
        )}\r\n`,
      },
      USERS,
    ])
    expect(broken.sheetRows).toHaveLength(2)
    expect(broken.stats.unreadableLines).toBe(1)
  })

  it('sorts newest first and clips long text to the import limits', () => {
    const { sheetRows } = mapWordPressExport([
      {
        name: 'posts.jsonl',
        text: lines(
          restPost({
            id: 1,
            link: 'https://b.example/old/',
            date: '2019-01-01T00:00:00',
          }),
          restPost({
            id: 2,
            link: 'https://b.example/new/',
            date: '2025-06-01T00:00:00',
            title: { rendered: 'T'.repeat(900) },
            excerpt: { rendered: '' },
            content: { rendered: `<p>${'word '.repeat(2000)}</p>` },
          })
        ),
      },
      USERS,
    ])
    expect(sheetRows.map((row) => row.date)).toEqual([
      '2025-06-01',
      '2019-01-01',
    ])
    expect(sheetRows[0].title).toHaveLength(500)
    expect(sheetRows[0].description.length).toBeLessThanOrEqual(1000)
    expect(parseArticleRows(sheetRows).errors).toEqual([])
  })
})

describe('titles', () => {
  it('keeps square brackets in a title', () => {
    const { sheetRows } = mapWordPressExport([
      {
        name: 'posts.jsonl',
        text: lines(
          restPost({
            title: { rendered: '[Video] How we met' },
            author: { id: 2 },
          })
        ),
      },
      USERS,
    ])
    expect(sheetRows[0]).toMatchObject({
      title: '[Video] How we met',
      author: 'Ana Pereira',
    })
  })
})

describe('wordPressHtmlToText', () => {
  it('strips blocks, shortcodes, scripts and bad entities safely', () => {
    expect(
      wordPressHtmlToText(
        '<!-- wp:paragraph --><p>Hi [gallery ids="1,2"] there</p><script>alert(1)</script> &#99999999999; &#0; &bogus;'
      )
    ).toBe('Hi there &#99999999999; &#0; &bogus;')
  })
})

describe('splitIntoParts', () => {
  it('splits a long blog into parts of the per-import cap', () => {
    const rows = Array.from({ length: 742 }, (_, index) => index)
    const parts = splitIntoParts(rows, MAX_ARTICLE_IMPORT_ROWS)
    expect(parts.map((part) => part.length)).toEqual([300, 300, 142])
    expect(parts.flat()).toEqual(rows)
    expect(splitIntoParts([], 300)).toEqual([])
  })
})
