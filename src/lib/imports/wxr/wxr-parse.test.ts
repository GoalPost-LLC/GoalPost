import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { scanXml, WxrXmlError, decodeXmlText } from './wxr-xml'
import { parseWxr, selectWxrPosts, wxrImportKey, wxrPublishedAt } from './wxr-parser'
import { flattenShortcodes, wxrHtmlToBlocks } from './wxr-html'
import { dropInlineData, planWxrPost } from './wxr-plan'
import {
  MAX_WXR_SERIES_PARTS,
  WXR_SPLIT,
  summarizeWxrOutcomes,
  wxrImportRequestSchema,
  wxrPostInputSchema,
  type WxrPostInput,
} from './wxr-import'
import { MAX_SERIES_PARTS } from '@/lib/pulse-series/pulse-series'

/**
 * ADR-023 — WordPress (WXR) import: the parser, HTML conversion and split
 * planner. No database. The fictional sample lives in __fixtures__; the
 * WordPress Theme Unit Test exports are untrusted downloads kept outside the
 * repo, so their cases run only when WXR_FIXTURE_DIR points at them.
 */

const SAMPLE = readFileSync(join(__dirname, '__fixtures__', 'wxr-sample.xml'), 'utf8')

function wxr(items: string, channelExtra = ''): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:wp="http://wordpress.org/export/1.2/">
<channel><title>Family blog</title><link>https://family.example</link>
<wp:wxr_version>1.2</wp:wxr_version><wp:base_site_url>https://family.example</wp:base_site_url>
<wp:author><wp:author_login><![CDATA[jen]]></wp:author_login><wp:author_email><![CDATA[jen@example.com]]></wp:author_email><wp:author_display_name><![CDATA[Jennifer]]></wp:author_display_name></wp:author>
${channelExtra}${items}</channel></rss>`
}

function item(fields: Record<string, string>): string {
  const f = {
    title: 'A post',
    link: 'https://family.example/a-post/',
    guid: 'https://family.example/?p=1',
    creator: 'jen',
    content: '<p>Hello</p>',
    id: '1',
    dateGmt: '2020-05-01 10:00:00',
    status: 'publish',
    type: 'post',
    password: '',
    extra: '',
    ...fields,
  }
  return `<item><title>${f.title}</title><link>${f.link}</link><guid isPermaLink="false">${f.guid}</guid>
<dc:creator><![CDATA[${f.creator}]]></dc:creator><content:encoded><![CDATA[${f.content}]]></content:encoded>
<wp:post_id>${f.id}</wp:post_id><wp:post_date>2020-05-01 11:00:00</wp:post_date><wp:post_date_gmt>${f.dateGmt}</wp:post_date_gmt>
<wp:status><![CDATA[${f.status}]]></wp:status><wp:post_type><![CDATA[${f.type}]]></wp:post_type><wp:post_password><![CDATA[${f.password}]]></wp:post_password>${f.extra}</item>`
}

function post(overrides: Partial<WxrPostInput> = {}): WxrPostInput {
  return {
    key: 'wxr:https://family.example/?p=1|1',
    postType: 'post',
    title: 'A post',
    link: 'https://family.example/a-post/',
    contentHtml: '<p>Hello</p>',
    publishedAt: '2020-05-01T10:00:00.000Z',
    authorName: 'Jennifer',
    categories: [],
    tags: [],
    ...overrides,
  }
}

describe('scanXml — safety', () => {
  const noop = { open: () => {}, close: () => {}, text: () => {} }

  it('refuses a DOCTYPE, so external entities (XXE) can never be resolved', () => {
    const xxe = `<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><rss>&xxe;</rss>`
    expect(() => scanXml(xxe, noop)).toThrow(WxrXmlError)
    expect(parseWxr(xxe)).toMatchObject({ ok: false })
  })

  it('refuses entity declarations, so a "billion laughs" file cannot expand', () => {
    const laughs = `<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;">]><rss>&lol2;</rss>`
    expect(() => scanXml(laughs, noop)).toThrow(WxrXmlError)
  })

  it('leaves undeclared named entities as literal text and decodes only the predefined five', () => {
    expect(decodeXmlText('&amp;&lt;&gt;&quot;&apos;&lol;&#65;&#x42;')).toBe(`&<>"'&lol;AB`)
  })

  it('drops out-of-range and surrogate character references instead of throwing', () => {
    expect(decodeXmlText('a&#99999999;b&#xD800;c&#0;d')).toBe('abcd')
  })

  it('rejects mismatched tags, unterminated input and absurd nesting', () => {
    expect(() => scanXml('<a><b></a></b>', noop)).toThrow(WxrXmlError)
    expect(() => scanXml('<a><![CDATA[never ends', noop)).toThrow(WxrXmlError)
    expect(() => scanXml('<a>', noop)).toThrow(WxrXmlError)
    expect(() => scanXml('<a>'.repeat(100) + '</a>'.repeat(100), noop)).toThrow(/nested too deeply/)
  })

  it('stays linear on a flood of "<" and unclosed CDATA markers', () => {
    const started = Date.now()
    const hostile = `<rss>${'<![CDATA[x]]>'.repeat(200000)}</rss>`
    expect(() => scanXml(hostile, noop)).not.toThrow()
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('says plainly when a file is not a WordPress export', () => {
    expect(parseWxr('<html><body>hi</body></html>')).toMatchObject({ ok: false, error: expect.stringContaining('not a WordPress export') })
    expect(parseWxr('not xml at all <<<')).toMatchObject({ ok: false })
  })
})

describe('parseWxr + selectWxrPosts — the fictional sample', () => {
  const parsed = parseWxr(SAMPLE)
  if (!parsed.ok) throw new Error(parsed.error)
  const selection = selectWxrPosts(parsed.document)

  it('reads the site and the authors', () => {
    expect(parsed.document.site.title).toBe('Riverbend Commons')
    expect(Object.values(parsed.document.authors)).toEqual(expect.arrayContaining(['Maya Okafor']))
  })

  it('imports published posts only, counting every skipped kind', () => {
    expect(selection.posts.map((p) => p.title)).toEqual([
      'How we started the Riverbend tool library',
      'Seed swap this Saturday',
    ])
    expect(selection.skipped).toEqual({ attachment: 3, draft: 1, page: 1, nav_menu_item: 1 })
  })

  it('includes pages only when asked', () => {
    const withPages = selectWxrPosts(parsed.document, { includePages: true })
    expect(withPages.posts).toHaveLength(3)
    expect(withPages.skipped.page).toBeUndefined()
  })

  it('counts comments by kind but never carries a commenter email or IP into a post', () => {
    expect(selection.comments).toEqual({ approved: 6, unapproved: 1, pingbacks: 1 })
    const serialized = JSON.stringify(selection.posts)
    expect(serialized).not.toMatch(/@example\.(org|com|net)/)
    expect(serialized).not.toMatch(/192\.0\.2\.14|198\.51\.100/)
  })

  it('keeps the author display name, GMT date, categories and tags as source metadata', () => {
    const first = selection.posts[0]
    expect(first.authorName).toBe('Maya Okafor')
    expect(first.publishedAt).toMatch(/^2026-03-15T/)
    expect(first.categories.length).toBeGreaterThan(0)
    expect(first.tags.length).toBeGreaterThan(0)
  })
})

describe('selectWxrPosts — edge cases', () => {
  it('skips drafts, private, scheduled, trashed and password-protected posts', () => {
    const doc = parseWxr(
      wxr(
        [
          item({ id: '1', guid: 'g1', status: 'draft' }),
          item({ id: '2', guid: 'g2', status: 'private' }),
          item({ id: '3', guid: 'g3', status: 'future' }),
          item({ id: '4', guid: 'g4', status: 'trash' }),
          item({ id: '5', guid: 'g5', password: 'secret' }),
          item({ id: '6', guid: 'g6', type: 'wp_block' }),
          item({ id: '7', guid: 'g7' }),
        ].join('')
      )
    )
    if (!doc.ok) throw new Error(doc.error)
    const selection = selectWxrPosts(doc.document)
    expect(selection.posts).toHaveLength(1)
    expect(selection.skipped).toEqual({ draft: 1, private: 1, scheduled: 1, trash: 1, password: 1, other_type: 1 })
  })

  it('keeps two posts that share a GUID apart by post id, and drops a true repeat', () => {
    const doc = parseWxr(
      wxr(
        item({ id: '10', guid: 'same' }) + item({ id: '11', guid: 'same' }) + item({ id: '10', guid: 'same' })
      )
    )
    if (!doc.ok) throw new Error(doc.error)
    const selection = selectWxrPosts(doc.document)
    expect(selection.posts.map((p) => p.key)).toEqual(['wxr:same|10', 'wxr:same|11'])
    expect(selection.skipped.duplicate).toBe(1)
  })

  it('reads WXR 1.0 tags (domain="tag") as tags', () => {
    const doc = parseWxr(
      wxr(item({ extra: '<category domain="tag" nicename="kids"><![CDATA[kids]]></category><category domain="category"><![CDATA[Family]]></category>' }))
    )
    if (!doc.ok) throw new Error(doc.error)
    const [only] = selectWxrPosts(doc.document).posts
    expect(only.tags).toEqual(['kids'])
    expect(only.categories).toEqual(['Family'])
  })

  it('never parses a zeroed draft date as a date', () => {
    expect(wxrPublishedAt({ postDateGmt: '0000-00-00 00:00:00', postDate: '0000-00-00 00:00:00', pubDate: 'Wed, 30 Nov -0001 00:00:00 +0000' })).toBeNull()
    expect(wxrPublishedAt({ postDateGmt: '0000-00-00 00:00:00', postDate: '2019-01-02 03:04:05', pubDate: '' })).toBe('2019-01-02T03:04:05.000Z')
  })

  it('builds a key without a GUID from the site URL and post id', () => {
    expect(wxrImportKey({ guid: '', postId: '9' }, { title: '', link: 'https://x.example', baseSiteUrl: '' })).toBe('wxr:https://x.example?p=9')
    expect(wxrImportKey({ guid: '', postId: '' }, { title: '', link: '', baseSiteUrl: '' })).toBeNull()
  })
})

describe('wxrHtmlToBlocks — content conversion and sanitising', () => {
  const text = (html: string) => wxrHtmlToBlocks(html).map((b) => b.text).join('\n\n')

  it('strips Gutenberg block comments and keeps the text', () => {
    expect(text('<!-- wp:paragraph --><p>One</p><!-- /wp:paragraph -->')).toBe('One')
  })

  it('keeps links as text (url) and drops javascript: links', () => {
    expect(text('<p>See <a href="https://example.com/x">our page</a>.</p>')).toBe('See our page (https://example.com/x).')
    expect(text('<p><a href="javascript:alert(1)">click</a></p>')).toBe('click')
  })

  it('keeps images as references, never inline data', () => {
    expect(text('<img src="https://cdn.example/a.jpg" alt="Kids at the beach">')).toBe('[Image: Kids at the beach] https://cdn.example/a.jpg')
    expect(text('<img src="data:image/png;base64,AAAA" alt="x">')).toBe('[Image: x]')
  })

  it('removes scripts, styles and forms with their contents, and leaves no markup', () => {
    const out = text('<p>Hi</p><script>alert(1)</script><style>p{}</style><form><input name=a></form><p onclick="x()">there</p>')
    expect(out).toBe('Hi\n\nthere')
    expect(out).not.toMatch(/[<>]/)
  })

  it('keeps classic-editor blank lines as paragraph breaks', () => {
    expect(text('First line\nsecond line\n\nNew paragraph')).toBe('First line\nsecond line\n\nNew paragraph')
  })

  it('flattens shortcodes: caption keeps its content, gallery becomes a note, plugins vanish, [sic] stays', () => {
    expect(flattenShortcodes('[caption id="a" width="300"]<img src="x"> A boat[/caption]')).toBe('<img src="x"> A boat')
    expect(flattenShortcodes('[gallery ids="1,2,3"]')).toContain('[Gallery')
    expect(flattenShortcodes('Before [contact-form-7 id="5" title="Contact"] after')).toBe('Before  after')
    expect(flattenShortcodes('He said [sic] and [1].')).toBe('He said [sic] and [1].')
    expect(flattenShortcodes('Escaped [[gallery]] stays')).toBe('Escaped [gallery] stays')
    expect(flattenShortcodes('[embed]https://youtu.be/x[/embed]')).toBe('https://youtu.be/x')
  })

  it('stays linear on hostile markup', () => {
    const started = Date.now()
    wxrHtmlToBlocks('<'.repeat(200000) + '[x '.repeat(100000) + '<script>'.repeat(50000))
    expect(Date.now() - started).toBeLessThan(3000)
  })

  it('drops inline data: URIs before a post is sent', () => {
    expect(dropInlineData('<img src="data:image/png;base64,AAAA"> ok')).toBe('<img src=""> ok')
  })

  it('leaves prose that merely says "data:" alone', () => {
    expect(dropInlineData('<p>(data: see below)</p>')).toBe('<p>(data: see below)</p>')
  })

  it('keeps the rest of a post after an element that is never closed', () => {
    const text = wxrHtmlToBlocks('<p>before</p><script>x()<p>after</p>').map((b) => b.text).join(' ')
    expect(text).toContain('before')
    expect(text).toContain('after')
    expect(text).not.toContain('<script')
  })

  it('stays linear on hostile brackets and Unicode spaces (server re-plans every post)', () => {
    let started = Date.now()
    flattenShortcodes('['.repeat(400000) + ']]'.repeat(10) + '[/x'.repeat(100000))
    expect(Date.now() - started).toBeLessThan(2000)
    started = Date.now()
    planWxrPost(post({ contentHtml: `<h1>${'\u2003'.repeat(400000)}x</h1><pre>${'\t\n'.repeat(200000)}</pre>` }))
    expect(Date.now() - started).toBeLessThan(3000)
  })
})

describe('planWxrPost — splitting', () => {
  const para = (n: number) => `<p>${'Words for the family to read. '.repeat(n)}</p>`

  it('keeps a short post as one pulse even with headings', () => {
    const plan = planWxrPost(post({ contentHtml: `<h2>A</h2>${para(5)}<h2>B</h2>${para(5)}` }))
    expect(plan.parts).toHaveLength(1)
    expect(plan.parts[0].title).toBe('A post')
  })

  it('splits a long post at its top-level headings, intro joining the first part', () => {
    const html = `${para(10)}<h2>Spring</h2>${para(40)}<h3>Detail</h3>${para(10)}<h2>Summer</h2>${para(40)}<h2>Autumn</h2>${para(40)}`
    const plan = planWxrPost(post({ title: 'Our year', contentHtml: html }))
    expect(plan.parts.map((p) => p.title)).toEqual(['Our year', 'Our year — Summer', 'Our year — Autumn'])
    expect(plan.parts[0].content).toMatch(/^Words.*\n\nSpring\n\n/s)
    expect(plan.parts[0].content).toContain('Detail')
    expect(plan.parts[1].content.startsWith('Summer\n\n')).toBe(true)
  })

  it('folds a section too short to stand alone into the part before it', () => {
    const html = `<h2>One</h2>${para(60)}<h2>Tiny</h2><p>Short.</p><h2>Three</h2>${para(60)}`
    const plan = planWxrPost(post({ contentHtml: html }))
    expect(plan.parts.map((p) => p.title)).toEqual(['A post', 'A post — Three'])
    expect(plan.parts[0].content).toContain('Tiny\n\nShort.')
  })

  it('continues a very long post with no headings across parts at paragraph breaks', () => {
    const html = Array.from({ length: 40 }, () => para(30)).join('')
    const plan = planWxrPost(post({ contentHtml: html }))
    expect(plan.parts.length).toBeGreaterThan(1)
    expect(plan.parts.every((p) => p.content.length <= WXR_SPLIT.maxPartChars)).toBe(true)
    expect(plan.parts[1].title).toBe('A post (continued)')
    expect(new Set(plan.parts.map((p) => p.title)).size).toBe(plan.parts.length)
  })

  it('keeps the first heading when a long post opens with one', () => {
    const plan = planWxrPost(post({ title: 'Trip', contentHtml: `<h2>Day one</h2>${para(60)}<h2>Day two</h2>${para(60)}` }))
    expect(plan.parts.map((p) => p.title)).toEqual(['Trip', 'Trip — Day two'])
    expect(plan.parts[0].content.startsWith('Day one\n\n')).toBe(true)
  })

  it('cuts off a post too long for one series, so no pulse body is unbounded', () => {
    const html = Array.from({ length: 260 }, (_, i) => `<h2>S${i}</h2>${para(500)}`).join('')
    const plan = planWxrPost(post({ contentHtml: html }))
    expect(plan.parts).toHaveLength(MAX_WXR_SERIES_PARTS)
    expect(plan.parts.every((p) => p.content.length <= WXR_SPLIT.maxPartChars)).toBe(true)
    expect(plan.parts.at(-1)?.content).toMatch(/too long to import in full/)
  })

  it('decodes entities in titles', () => {
    expect(planWxrPost(post({ title: 'Tom &amp; Jerry&#8217;s' })).title).toBe('Tom & Jerry\u2019s')
  })

  it('titles an untitled post by its date and strips markup from titles', () => {
    expect(planWxrPost(post({ title: '' })).title).toBe('Untitled post (2020-05-01)')
    expect(planWxrPost(post({ title: 'Title <em>with</em> markup' })).title).toBe('Title with markup')
  })

  it('keeps only an http(s) source URL and the date for the pulse', () => {
    expect(planWxrPost(post({ link: 'javascript:alert(1)' })).sourceUrl).toBeNull()
    const plan = planWxrPost(post())
    expect(plan.sourceUrl).toBe('https://family.example/a-post/')
    expect(plan.date).toBe('2020-05-01')
  })

  it('agrees with the series part cap', () => {
    expect(MAX_WXR_SERIES_PARTS).toBe(MAX_SERIES_PARTS)
  })
})

describe('request schema and summary', () => {
  it('accepts a valid batch and refuses extra fields or oversized batches', () => {
    expect(wxrImportRequestSchema.safeParse({ fieldContextId: 'c', posts: [post()] }).success).toBe(true)
    expect(wxrImportRequestSchema.safeParse({ fieldContextId: 'c', posts: [{ ...post(), commenterEmail: 'x@y.z' }] }).success).toBe(false)
    expect(wxrImportRequestSchema.safeParse({ fieldContextId: 'c', posts: Array.from({ length: 11 }, () => post()) }).success).toBe(false)
  })

  it('summarises outcomes', () => {
    expect(
      summarizeWxrOutcomes([
        { key: 'a', title: 'a', status: 'imported', parts: 3, series: true },
        { key: 'b', title: 'b', status: 'imported', parts: 1, series: false },
        { key: 'c', title: 'c', status: 'skipped_existing', parts: 2, series: true },
        { key: 'd', title: 'd', status: 'failed', parts: 0, series: false },
      ])
    ).toEqual({ imported: 2, split: 1, pulses: 4, alreadyImported: 1, failed: 1 })
  })
})

// The WordPress Theme Unit Test exports (untrusted downloads; not in the repo).
const fixtureDir = process.env.WXR_FIXTURE_DIR
const themeUnitTest = fixtureDir ? join(fixtureDir, 'themeunittestdata.wordpress.xml') : ''
const mirrorTestData = fixtureDir ? join(fixtureDir, 'test-data.xml') : ''
const describeIfFixtures = fixtureDir && existsSync(themeUnitTest) && existsSync(mirrorTestData) ? describe : describe.skip

describeIfFixtures('WordPress Theme Unit Test data', () => {
  it('imports the official themeunittestdata.wordpress.xml without choking', () => {
    // Every post must pass the route's schema, or a whole batch is refused.
    // (Its "Edge Case: Many Categories" post once did exactly that.)
    const fixtureDoc = parseWxr(readFileSync(join(fixtureDir!, 'themeunittestdata.wordpress.xml'), 'utf8'))
    if (!fixtureDoc.ok) throw new Error(fixtureDoc.error)
    for (const includePages of [false, true]) {
      for (const p of selectWxrPosts(fixtureDoc.document, { includePages }).posts) {
        expect(wxrPostInputSchema.safeParse({ ...p, contentHtml: dropInlineData(p.contentHtml) }).success).toBe(true)
      }
    }

    const parsed = parseWxr(readFileSync(themeUnitTest, 'utf8'))
    if (!parsed.ok) throw new Error(parsed.error)
    const selection = selectWxrPosts(parsed.document)
    expect(selection.posts).toHaveLength(55)
    expect(selection.skipped).toEqual({ page: 21, attachment: 37, nav_menu_item: 70, scheduled: 1, draft: 1, password: 1 })
    for (const plan of selection.posts.map(planWxrPost)) {
      expect(plan.parts.length).toBeGreaterThan(0)
      for (const part of plan.parts) {
        expect(part.title.length).toBeGreaterThan(0)
        expect(part.content).not.toMatch(/<\/?(script|iframe|img|p|div)\b/i)
        expect(part.content).not.toMatch(/javascript:/i)
      }
    }
  })

  it('imports the mirror Robert pointed at (WXR 1.0) and splits its long post', () => {
    const parsed = parseWxr(readFileSync(mirrorTestData, 'utf8'))
    if (!parsed.ok) throw new Error(parsed.error)
    const selection = selectWxrPosts(parsed.document)
    expect(selection.posts).toHaveLength(21)
    const plans = selection.posts.map(planWxrPost)
    const split = plans.filter((p) => p.parts.length > 1)
    expect(split.map((p) => p.title)).toEqual(['Images Test'])
  })
})
