import { scanXml, WxrXmlError } from './wxr-xml'
import {
  MAX_WXR_AUTHOR_CHARS,
  MAX_WXR_KEY_LENGTH,
  MAX_WXR_LINK_CHARS,
  MAX_WXR_SOURCE_TITLE_CHARS,
  MAX_WXR_TERM_CHARS,
  MAX_WXR_TERMS,
  WXR_IMPORT_DEFAULTS,
  type WxrImportOptions,
  type WxrPostInput,
  type WxrSkipReason,
} from './wxr-import'

/**
 * Read a WordPress export (WXR 1.0–1.2) into plain records, then choose which
 * items become pulses. Runs in the browser: the file never travels to the
 * server whole (Vercel caps a request body at 4.5 MB, and a whole family blog
 * can be much larger). The server re-validates and re-maps everything it is
 * sent (`planWxrPost`), so nothing chosen here is trusted there.
 *
 * Comment authors' emails and IPs are never read into a record: comments are
 * only counted (ADR-023 leaves comments out of v1).
 */

export interface WxrCommentCounts {
  approved: number
  /** Pending (0), spam, or trashed. */
  unapproved: number
  /** Pingbacks and trackbacks — other blogs linking here, not people. */
  pingbacks: number
}

export interface WxrItem {
  postId: string
  guid: string
  link: string
  title: string
  creatorLogin: string
  contentHtml: string
  postDate: string
  postDateGmt: string
  pubDate: string
  status: string
  postType: string
  hasPassword: boolean
  categories: string[]
  tags: string[]
  comments: WxrCommentCounts
}

export interface WxrSite {
  title: string
  link: string
  baseSiteUrl: string
}

export interface WxrDocument {
  site: WxrSite
  /** author_login → display name. */
  authors: Record<string, string>
  items: WxrItem[]
}

export type WxrParseResult =
  | { ok: true; document: WxrDocument }
  | { ok: false; error: string }

function emptyItem(): WxrItem {
  return {
    postId: '',
    guid: '',
    link: '',
    title: '',
    creatorLogin: '',
    contentHtml: '',
    postDate: '',
    postDateGmt: '',
    pubDate: '',
    status: '',
    postType: '',
    hasPassword: false,
    categories: [],
    tags: [],
    comments: { approved: 0, unapproved: 0, pingbacks: 0 },
  }
}

/** Parse a WXR file's text. Never throws: failures come back as member copy. */
export function parseWxr(text: string): WxrParseResult {
  const site: WxrSite = { title: '', link: '', baseSiteUrl: '' }
  const authors: Record<string, string> = {}
  const items: WxrItem[] = []

  const stack: string[] = []
  let buffer = ''
  let item: WxrItem | null = null
  let author: { login: string; name: string } | null = null
  let comment: { approved: string; type: string } | null = null
  let category: { domain: string } | null = null
  let sawRss = false
  let sawChannel = false
  let sawWxrMarker = false

  try {
    scanXml(text, {
      open(name, attributes) {
        stack.push(name)
        buffer = ''
        if (name === 'rss') sawRss = true
        else if (name === 'channel') sawChannel = true
        else if (name === 'item' && stack[stack.length - 2] === 'channel') item = emptyItem()
        else if (name === 'wp:author' && !item) author = { login: '', name: '' }
        else if (name === 'wp:comment' && item) comment = { approved: '', type: '' }
        else if (name === 'category' && item) category = { domain: attributes.domain ?? '' }
      },
      text(value) {
        buffer += value
      },
      close(name) {
        const parent = stack[stack.length - 2]
        const value = buffer.trim()
        stack.pop()
        if (name.startsWith('wp:')) sawWxrMarker = true

        if (comment) {
          if (name === 'wp:comment_approved') comment.approved = value
          else if (name === 'wp:comment_type') comment.type = value
          else if (name === 'wp:comment' && item) {
            const counts = item.comments
            if (comment.type === 'pingback' || comment.type === 'trackback') counts.pingbacks++
            else if (comment.approved === '1') counts.approved++
            else counts.unapproved++
            comment = null
          }
          buffer = ''
          return
        }

        if (author) {
          if (name === 'wp:author_login') author.login = value
          else if (name === 'wp:author_display_name') author.name = value
          else if (name === 'wp:author') {
            if (author.login) authors[author.login] = author.name || author.login
            author = null
          }
          buffer = ''
          return
        }

        if (item) {
          const current: WxrItem = item
          switch (name) {
            case 'title':
              if (parent === 'item') current.title = value
              break
            case 'link':
              if (parent === 'item') current.link = value
              break
            case 'guid':
              current.guid = value
              break
            case 'dc:creator':
              current.creatorLogin = value
              break
            case 'content:encoded':
              // Not trimmed: classic posts use blank lines as paragraphs.
              current.contentHtml = buffer
              break
            case 'wp:post_id':
              current.postId = value
              break
            case 'wp:post_date':
              current.postDate = value
              break
            case 'wp:post_date_gmt':
              current.postDateGmt = value
              break
            case 'pubDate':
              current.pubDate = value
              break
            case 'wp:status':
              current.status = value.toLowerCase()
              break
            case 'wp:post_type':
              current.postType = value.toLowerCase()
              break
            case 'wp:post_password':
              current.hasPassword = value.length > 0
              break
            case 'category': {
              const domain = category?.domain ?? ''
              const list =
                domain === 'post_tag' || domain === 'tag' ? current.tags : domain === 'category' || domain === '' ? current.categories : null
              if (list && value && !list.includes(value)) list.push(value)
              category = null
              break
            }
            case 'item':
              items.push(current)
              item = null
              break
          }
          buffer = ''
          return
        }

        if (parent === 'channel') {
          if (name === 'title') site.title = value
          else if (name === 'link') site.link = value
          else if (name === 'wp:base_site_url') site.baseSiteUrl = value
        }
        buffer = ''
      },
    })
  } catch (error) {
    if (error instanceof WxrXmlError) {
      return { ok: false, error: `This file could not be read as a WordPress export. ${error.message}` }
    }
    return { ok: false, error: 'This file could not be read as a WordPress export.' }
  }

  if (!sawRss || !sawChannel || !sawWxrMarker) {
    return {
      ok: false,
      error:
        'This is not a WordPress export. In WordPress, use Tools → Export → All content and choose the file it downloads.',
    }
  }
  return { ok: true, document: { site, authors, items } }
}

const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/

/**
 * The post's publication time as an ISO string, or null. GMT first;
 * `0000-00-00 00:00:00` (drafts, some old exports) and year -0001 pubDates are
 * not dates.
 */
export function wxrPublishedAt(item: Pick<WxrItem, 'postDateGmt' | 'postDate' | 'pubDate'>): string | null {
  const gmt = DATE_TIME.exec(item.postDateGmt.trim())
  if (gmt && gmt[1] !== '0000') {
    const date = new Date(`${gmt[1]}-${gmt[2]}-${gmt[3]}T${gmt[4]}:${gmt[5]}:${gmt[6]}Z`)
    if (!Number.isNaN(date.getTime())) return date.toISOString()
  }
  const local = DATE_TIME.exec(item.postDate.trim())
  if (local && local[1] !== '0000') {
    // Site-local time with no zone: treat as UTC rather than guess.
    const date = new Date(`${local[1]}-${local[2]}-${local[3]}T${local[4]}:${local[5]}:${local[6]}Z`)
    if (!Number.isNaN(date.getTime())) return date.toISOString()
  }
  const pub = new Date(item.pubDate)
  if (item.pubDate && !Number.isNaN(pub.getTime()) && pub.getUTCFullYear() > 1900) {
    return pub.toISOString()
  }
  return null
}

/**
 * The re-import key for a post: its GUID plus its post id. Both are permanent
 * in WordPress (a GUID survives a domain move), so importing a newer export of
 * the same blog into the same field skips what is already there. The post id
 * is part of the key because copied posts can share a GUID — the Theme Unit
 * Test data has two such pairs, which a GUID-only key would wrongly merge.
 */
export function wxrImportKey(item: Pick<WxrItem, 'guid' | 'postId'>, site: WxrSite): string | null {
  const guid = item.guid.trim()
  const postId = item.postId.trim()
  const base = (site.baseSiteUrl || site.link).trim()
  let key: string | null = null
  if (guid && postId) key = `wxr:${guid}|${postId}`
  else if (guid) key = `wxr:${guid}`
  else if (postId && base) key = `wxr:${base}?p=${postId}`
  return key ? key.slice(0, MAX_WXR_KEY_LENGTH) : null
}

function skipReasonFor(item: WxrItem, options: WxrImportOptions): WxrSkipReason | null {
  switch (item.postType) {
    case 'post':
      break
    case 'page':
      if (!options.includePages) return 'page'
      break
    case 'attachment':
      return 'attachment'
    case 'nav_menu_item':
      return 'nav_menu_item'
    default:
      return 'other_type'
  }
  switch (item.status) {
    case 'publish':
      break
    case 'draft':
    case 'auto-draft':
    case 'pending':
      return 'draft'
    case 'private':
      return 'private'
    case 'future':
      return 'scheduled'
    case 'trash':
      return 'trash'
    default:
      return 'other_status'
  }
  if (item.hasPassword) return 'password'
  return null
}

export interface WxrSelection {
  posts: WxrPostInput[]
  skipped: Partial<Record<WxrSkipReason, number>>
  /** Comments on the selected posts, by kind — none are imported in v1. */
  comments: WxrCommentCounts
}

/**
 * Choose the items that become pulses and count every one that does not, by
 * reason. A post whose key repeats an earlier one in the same file is skipped
 * as `duplicate`, so one file can never import a post twice.
 */
export function selectWxrPosts(
  document: WxrDocument,
  options: WxrImportOptions = WXR_IMPORT_DEFAULTS
): WxrSelection {
  const posts: WxrPostInput[] = []
  const skipped: Partial<Record<WxrSkipReason, number>> = {}
  const comments: WxrCommentCounts = { approved: 0, unapproved: 0, pingbacks: 0 }
  const seenKeys = new Set<string>()
  const count = (reason: WxrSkipReason) => {
    skipped[reason] = (skipped[reason] ?? 0) + 1
  }

  for (const item of document.items) {
    const reason = skipReasonFor(item, options)
    if (reason) {
      count(reason)
      continue
    }
    const key = wxrImportKey(item, document.site)
    if (!key) {
      count('no_key')
      continue
    }
    if (seenKeys.has(key)) {
      count('duplicate')
      continue
    }
    if (!item.title.trim() && !item.contentHtml.trim()) {
      count('empty')
      continue
    }
    seenKeys.add(key)
    comments.approved += item.comments.approved
    comments.unapproved += item.comments.unapproved
    comments.pingbacks += item.comments.pingbacks
    posts.push({
      key,
      postType: item.postType === 'page' ? 'page' : 'post',
      // Clipped to what the import route accepts, so one unusual post (the
      // Theme Unit Test has one with 100+ categories) can never get a whole
      // batch refused.
      title: item.title.slice(0, MAX_WXR_SOURCE_TITLE_CHARS),
      link: item.link.trim().slice(0, MAX_WXR_LINK_CHARS),
      contentHtml: item.contentHtml,
      publishedAt: wxrPublishedAt(item),
      authorName: (document.authors[item.creatorLogin] || item.creatorLogin || '').trim().slice(0, MAX_WXR_AUTHOR_CHARS) || null,
      categories: clipTerms(item.categories),
      tags: clipTerms(item.tags),
    })
  }
  return { posts, skipped, comments }
}

/** Distinct, non-empty terms, each and all within the route's limits. */
function clipTerms(terms: string[]): string[] {
  const kept = new Set<string>()
  for (const raw of terms) {
    const term = raw.trim().slice(0, MAX_WXR_TERM_CHARS).trim()
    if (term) kept.add(term)
    if (kept.size === MAX_WXR_TERMS) break
  }
  return [...kept]
}
