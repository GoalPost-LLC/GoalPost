import { parseArticleRows } from './article-import'
import {
  authorOf,
  emptyAuthorDirectory,
  addPerson,
  publishedDateOf,
  readWordPressDate,
} from './wordpress-fields'
import { mapWordPressExport } from './wordpress-jsonl'

const lines = (...records: unknown[]) =>
  records.map((record) => JSON.stringify(record)).join('\n')

/** One published post with a title and a link, plus whatever the shape adds. */
const post = (extra: Record<string, unknown>) => ({
  id: 41,
  title: 'A week at the lake',
  link: 'https://family.example.org/2016/07/a-week-at-the-lake/',
  status: 'publish',
  type: 'post',
  content: '<p>We left on Saturday.</p>',
  ...extra,
})

const importOne = (
  record: Record<string, unknown>,
  users: unknown[] = [],
  usersFile = 'users.jsonl'
) =>
  mapWordPressExport([
    { name: 'posts.jsonl', text: lines(record) },
    ...(users.length ? [{ name: usersFile, text: lines(...users) }] : []),
  ])

describe('published date, in every shape an export writes it', () => {
  const shapes: [string, Record<string, unknown>][] = [
    // WordPress REST API
    [
      'REST: date + date_gmt + modified',
      {
        date: '2016-07-09T21:15:00',
        date_gmt: '2016-07-10T01:15:00',
        modified: '2021-02-01T08:00:00',
        modified_gmt: '2021-02-01T13:00:00',
      },
    ],
    // wp_posts table dump
    [
      'database columns',
      {
        post_date: '2016-07-09 21:15:00',
        post_date_gmt: '2016-07-10 01:15:00',
        post_modified: '2021-02-01 08:00:00',
        post_modified_gmt: '2021-02-01 13:00:00',
      },
    ],
    // WXR converted to JSON keeps the XML names
    [
      'WXR names',
      {
        pubDate: 'Sun, 10 Jul 2016 01:15:00 +0000',
        'wp:post_date': '2016-07-09 21:15:00',
        'wp:post_date_gmt': '2016-07-10 01:15:00',
        'wp:post_modified': '2021-02-01 08:00:00',
      },
    ],
    ['pubDate alone (RFC 822)', { pubDate: 'Sat, 09 Jul 2016 21:15:00 -0400' }],
    // JSON Feed
    [
      'date_published / date_modified',
      {
        date_published: '2016-07-09T21:15:00-04:00',
        date_modified: '2021-02-01T08:00:00-05:00',
      },
    ],
    // schema.org / camelCase
    [
      'datePublished / dateModified',
      { datePublished: '2016-07-09T21:15:00', dateModified: '2021-02-01' },
    ],
    [
      'publishedAt / updatedAt',
      {
        publishedAt: '2016-07-09T21:15:00.000Z',
        updatedAt: '2021-02-01T08:00:00.000Z',
      },
    ],
    [
      'published_at / updated_at',
      { updated_at: '2021-02-01 08:00:00', published_at: '2016-07-09 21:15' },
    ],
    [
      'published / modified',
      { modified: '2021-02-01T08:00:00', published: '2016-07-09T21:15:00' },
    ],
    // The property names as a person reads them out of the export
    [
      'Published Date/Time headers',
      {
        'Modified Date/Time': '2021-02-01 08:00:00',
        'Published Date/Time': '2016-07-09 21:15:00',
      },
    ],
    ['published_date_time', { published_date_time: '2016-07-09 21:15:00' }],
    ['publish_date', { publish_date: '07/09/2016 9:15 pm' }],
    ['post_date written out', { post_date: 'July 9, 2016 at 9:15 pm' }],
    ['day-first written out', { published: '9th July 2016' }],
    ['Unix seconds', { published: 1468098900 }],
    ['Unix milliseconds as text', { timestamp: '1468098900000' }],
    ['compact ISO', { date: '20160709T211500Z' }],
    [
      'a date object',
      { date: { published: '2016-07-09T21:15:00', modified: '2021-02-01' } },
    ],
    ['a rendered date', { date: { rendered: '2016-07-09T21:15:00' } }],
    [
      'a dates group',
      { dates: { modified: '2021-02-01', published: '2016-07-09 21:15:00' } },
    ],
    [
      'Yoast head',
      {
        yoast_head_json: {
          article_modified_time: '2021-02-01T13:00:00+00:00',
          article_published_time: '2016-07-09T21:15:00+00:00',
        },
      },
    ],
    ['created only', { created_at: '2016-07-09T21:15:00Z' }],
  ]

  it.each(shapes)('%s', (_name, fields) => {
    const { sheetRows, stats } = importOne(post({ author_name: 'Jennifer' }))
    expect(stats.missingDate).toBe(1)
    expect(sheetRows[0].date).toBe('')

    const dated = importOne(post({ author_name: 'Jennifer', ...fields }))
    expect(dated.sheetRows[0].date).toBe('2016-07-09')
    expect(dated.stats).toMatchObject({ missingDate: 0, modifiedDateUsed: 0 })

    // And the row is one the import accepts, with that day as its date.
    const parsed = parseArticleRows(dated.sheetRows)
    expect(parsed.errors).toEqual([])
    expect(parsed.rows[0].date).toBe('2016-07-09')
  })

  it('keeps the site-local day when a GMT twin falls on the next day', () => {
    expect(
      publishedDateOf({
        post_date_gmt: '2016-07-10 01:15:00',
        post_date: '2016-07-09 21:15:00',
      })
    ).toMatchObject({ day: '2016-07-09', source: 'published' })
    // GMT is used when it is all there is.
    expect(publishedDateOf({ date_gmt: '2016-07-10T01:15:00' }).day).toBe(
      '2016-07-10'
    )
  })

  it('never lets the modified date stand in for a published one', () => {
    expect(
      publishedDateOf({
        modified: '2021-02-01T08:00:00',
        post_modified: '2021-02-01 08:00:00',
        updated_at: '2021-02-01',
        date: '2016-07-09T21:15:00',
      })
    ).toMatchObject({ day: '2016-07-09', source: 'published' })
  })

  it('falls back to the modified date only when it is the sole date, and says so', () => {
    const { sheetRows, stats } = importOne(
      post({ author_name: 'Jennifer', modified: '2021-02-01T08:00:00' })
    )
    expect(sheetRows[0].date).toBe('2021-02-01')
    expect(stats).toMatchObject({ missingDate: 0, modifiedDateUsed: 1 })
  })

  it('skips the empty date WordPress writes for unpublished posts', () => {
    expect(
      publishedDateOf({
        post_date_gmt: '0000-00-00 00:00:00',
        pubDate: 'Mon, 30 Nov -0001 00:00:00 +0000',
        post_date: '2016-07-09 21:15:00',
      }).day
    ).toBe('2016-07-09')
    expect(publishedDateOf({ post_date: '0000-00-00 00:00:00' }).day).toBe('')
  })

  it('does not mistake other fields for the published date', () => {
    expect(
      publishedDateOf({
        id: 1468113300,
        comment_count: 12,
        date_format: 'F j, Y',
        event_start_date: '2030-01-01',
        expiry_date: '2031-01-01',
        published: true,
        status: 'publish',
      })
    ).toEqual({ day: '', stamp: '', source: null })
  })

  it('does not take a name, a link or a neighbouring date for the published date', () => {
    expect(publishedDateOf({ posted_by: 'admin2' }).day).toBe('')
    expect(publishedDateOf({ created_by: 1700000001 }).day).toBe('')
    expect(
      publishedDateOf({
        yoast_head_json: { article_publisher: 'https://facebook.com/acme2' },
      }).day
    ).toBe('')
    expect(
      publishedDateOf({ end_date: '2030-01-01', date: '2024-03-05' }).day
    ).toBe('2024-03-05')
    // A date inside a sub-object never beats the post's own.
    expect(
      publishedDateOf({
        meta: { _wp_old_date: '2019-01-01', published: '2018-01-01' },
        date: '2024-03-05T10:00:00',
      }).day
    ).toBe('2024-03-05')
  })

  it('keeps the seconds and reads a date and time run together', () => {
    expect(readWordPressDate('2024-03-05T09:30:45Z')?.stamp).toBe(
      '2024-03-05T09:30:45'
    )
    expect(readWordPressDate('March 5, 2024 at 9:30 pm')?.stamp).toBe(
      '2024-03-05T21:30:00'
    )
    expect(readWordPressDate('202403050930')?.stamp).toBe('2024-03-05T09:30:00')
    expect(readWordPressDate('1709631000')?.day).toBe('2024-03-05')
  })

  it('keeps a published date that is not a calendar date as written', () => {
    expect(publishedDateOf({ published: 'Spring 2019' })).toMatchObject({
      day: 'Spring 2019',
      source: 'published',
    })
  })

  it('reports the field names of a post with no date, never its values', () => {
    const { stats } = importOne(
      post({ author_name: 'Jennifer', when: 'last summer', secret: 'x' })
    )
    expect(stats.missingDate).toBe(1)
    expect(stats.undatedFieldNames).toEqual(
      expect.arrayContaining(['title', 'link', 'when', 'secret'])
    )
    expect(stats.undatedFieldNames.join(' ')).not.toContain('last summer')
    expect(
      parseArticleRows(importOne(post({})).sheetRows).errors[0].message
    ).toContain('Date is required.')
  })

  it('reads dates of every format to the day as written', () => {
    expect(readWordPressDate('2016-07-09T23:59:59-11:00')?.day).toBe(
      '2016-07-09'
    )
    expect(readWordPressDate('2016/7/9')?.day).toBe('2016-07-09')
    expect(readWordPressDate('25/12/2016')?.day).toBe('2016-12-25')
    expect(readWordPressDate('Dec. 25, 2016')?.day).toBe('2016-12-25')
    expect(readWordPressDate('1949-03-01')?.day).toBe('1949-03-01')
    expect(readWordPressDate('2016-13-40')).toBeNull()
    expect(readWordPressDate('publish')).toBeNull()
    expect(readWordPressDate(42)).toBeNull()
    expect(readWordPressDate(null)).toBeNull()
  })
})

describe('time order', () => {
  it('orders a blog newest first across mixed date shapes and within a day', () => {
    const { sheetRows } = mapWordPressExport([
      {
        name: 'posts.jsonl',
        text: lines(
          post({
            id: 1,
            title: 'First',
            link: 'https://family.example.org/1/',
            author_name: 'Jennifer',
            post_date: '2011-05-02 08:00:00',
          }),
          post({
            id: 2,
            title: 'Third, morning',
            link: 'https://family.example.org/3/',
            author_name: 'Jennifer',
            pubDate: 'Sat, 09 Jul 2016 07:00:00 +0000',
          }),
          post({
            id: 3,
            title: 'Fourth, evening',
            link: 'https://family.example.org/4/',
            author_name: 'Jennifer',
            date_published: '2016-07-09T21:15:00',
          }),
          post({
            id: 4,
            title: 'Second',
            link: 'https://family.example.org/2/',
            author_name: 'Jennifer',
            published: 1404900000,
          }),
          post({
            id: 5,
            title: 'Undated',
            link: 'https://family.example.org/5/',
            author_name: 'Jennifer',
          })
        ),
      },
    ])
    expect(sheetRows.map((row) => row.title)).toEqual([
      'Fourth, evening',
      'Third, morning',
      'Second',
      'First',
      'Undated',
    ])
    expect(sheetRows.map((row) => row.date)).toEqual([
      '2016-07-09',
      '2016-07-09',
      '2014-07-09',
      '2011-05-02',
      '',
    ])
  })
})

describe('authors', () => {
  const dated = { date: '2016-07-09T21:15:00' }

  it('resolves a REST author id from the users file', () => {
    const { sheetRows, stats } = importOne(post({ ...dated, author: 2 }), [
      { id: 1, name: 'Robert', slug: 'robert' },
      { id: 2, name: 'Jennifer Okafor', slug: 'jennifer' },
    ])
    expect(sheetRows[0].author).toBe('Jennifer Okafor')
    expect(stats.missingAuthor).toBe(0)
  })

  it('resolves a database author id from a wp_users dump', () => {
    const { sheetRows } = importOne(
      post({ ...dated, post_author: '2' }),
      [
        {
          ID: '2',
          user_login: 'jennifer',
          user_nicename: 'jennifer',
          user_email: 'jennifer@example.org',
          display_name: 'Jennifer Okafor',
        },
      ],
      'wp_users.jsonl'
    )
    expect(sheetRows[0].author).toBe('Jennifer Okafor')
  })

  it('resolves a login (dc:creator) from WXR-style authors', () => {
    const { sheetRows } = importOne(
      post({ ...dated, 'dc:creator': 'jennifer' }),
      [
        {
          'wp:author_id': 2,
          'wp:author_login': 'Jennifer',
          'wp:author_email': 'jennifer@example.org',
          'wp:author_display_name': 'Jennifer Okafor',
        },
      ],
      'authors.jsonl'
    )
    expect(sheetRows[0].author).toBe('Jennifer Okafor')
  })

  it('finds the users in a file whose name says nothing', () => {
    const { sheetRows, stats } = mapWordPressExport([
      {
        name: 'export-2.jsonl',
        text: lines({
          ID: 2,
          user_login: 'jennifer',
          display_name: 'Jennifer Okafor',
        }),
      },
      { name: 'export-1.jsonl', text: lines(post({ ...dated, author_id: 2 })) },
    ])
    expect(sheetRows).toHaveLength(1)
    expect(sheetRows[0].author).toBe('Jennifer Okafor')
    expect(stats.incomplete).toBe(0)
  })

  it('keeps a post with no title out of the users, in a file of any name', () => {
    const { sheetRows, stats } = mapWordPressExport([
      {
        name: 'export.jsonl',
        text: lines(
          { id: 2, status: 'publish', author_login: 'robert', content: 'x' },
          post({ ...dated, author: 2 })
        ),
      },
      { name: 'users.jsonl', text: lines({ id: 2, name: 'Jennifer Okafor' }) },
    ])
    expect(stats.incomplete).toBe(1)
    expect(sheetRows[0].author).toBe('Jennifer Okafor')
  })

  it('reads a login as a login even when it is a number', () => {
    const directory = emptyAuthorDirectory()
    addPerson(directory, { id: 1, name: 'Alice', slug: '2' })
    addPerson(directory, { id: 2, name: 'Bob' })
    expect(authorOf({ 'dc:creator': '2' }, directory)).toBe('Alice')
    expect(authorOf({ author: 2 }, directory)).toBe('Bob')
  })

  it('builds a name from first and last name, else the login', () => {
    const directory = emptyAuthorDirectory()
    addPerson(directory, { id: 5, first_name: 'Jennifer', last_name: 'Okafor' })
    addPerson(directory, { id: 6, user_login: 'robert' })
    expect(authorOf({ author: 5 }, directory)).toBe('Jennifer Okafor')
    expect(authorOf({ authorId: '6' }, directory)).toBe('robert')
  })

  const inline: [string, Record<string, unknown>][] = [
    ['author_name', { author: 2, author_name: 'Jennifer Okafor' }],
    ['author as a name', { author: 'Jennifer Okafor' }],
    ['author object', { author: { id: 2, name: 'Jennifer Okafor' } }],
    [
      'author object, display_name',
      { author: { ID: 2, display_name: 'Jennifer Okafor' } },
    ],
    ['authors list', { authors: [{ name: 'Jennifer Okafor' }] }],
    ['creator', { creator: 'Jennifer Okafor' }],
    ['dc:creator', { 'dc:creator': 'Jennifer Okafor' }],
    ['byline', { byline: 'Jennifer Okafor' }],
    [
      '_embedded author',
      {
        author: 2,
        _embedded: { author: [{ id: 2, name: 'Jennifer Okafor' }] },
      },
    ],
    [
      'Yoast author',
      { author: 2, yoast_head_json: { author: 'Jennifer Okafor' } },
    ],
  ]

  it.each(inline)('reads a name written on the post: %s', (_name, fields) => {
    const { sheetRows } = importOne(post({ ...dated, ...fields }))
    expect(sheetRows[0].author).toBe('Jennifer Okafor')
  })

  it('leaves an id it cannot resolve empty, for the preview to ask about', () => {
    const { sheetRows, stats } = importOne(post({ ...dated, author: 2 }), [
      { id: 9, name: 'Someone Else' },
    ])
    expect(sheetRows[0].author).toBe('')
    expect(stats.missingAuthor).toBe(1)
  })
})
