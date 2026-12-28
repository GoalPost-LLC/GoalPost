import { ARTICLE_FIELD_LIMITS } from './article-import'

/**
 * A WordPress export as a folder of JSON Lines files (posts, pages, comments,
 * media, users) read into the same rows a Bulk Article Import spreadsheet
 * produces (WF-11).
 *
 * Nothing here talks to the server or the graph: the output is the
 * normalized-header row shape `parseArticleRows` already validates, so a
 * WordPress folder goes through the same preview, the same queue and the same
 * worker as a `.csv`. Two record shapes are understood, because export tools
 * disagree:
 *
 *  - the REST API shape — `title.rendered`, `link`, `status`, `type`, `author`
 *    as a user id;
 *  - the database-column shape — `post_title`, `guid`, `post_status`,
 *    `post_type`, `post_author`.
 *
 * Deliberately dependency-free and DOM-free so it runs under jest's node
 * environment and never drags a parser into a serverless bundle.
 */

/**
 * Client-side sanity cap on each file we actually read — the spreadsheet, or a
 * WordPress posts file. Files that are skipped (media, comments) never count.
 */
export const MAX_IMPORT_FILE_BYTES = 5 * 1024 * 1024

/**
 * The same cap for a WordPress posts file, kept as its own constant: a posts
 * file carries every post's full body, so this is the number to raise if real
 * exports turn out to need it. Reading is one `file.text()` in the browser.
 */
export const MAX_WORDPRESS_FILE_BYTES = MAX_IMPORT_FILE_BYTES

/** Long enough to embed meaningfully, short enough to stay a lead. */
const DESCRIPTION_CHARS = 1000

// ---------------------------------------------------------------------------
// Choosing which of the picked files to read
// ---------------------------------------------------------------------------

/** The part of a browser `File` the selection logic needs. */
export interface PickedFileInfo {
  name: string
  size: number
}

export type ArticleImportSelection<T extends PickedFileInfo> =
  | { kind: 'sheet'; file: T }
  | {
      kind: 'wordpress'
      /** Files to read: posts files, plus a users file when there is one. */
      files: T[]
      /** Picked files that were left unread (pages, comments, media, images…). */
      ignoredCount: number
    }
  | { kind: 'error'; message: string }

const SHEET_NAME = /\.(csv|xlsx)$/i
const JSON_LINES_NAME = /\.(jsonl|ndjson|json)$/i

type ExportFileKind = 'posts' | 'users' | 'other' | 'unknown'

/**
 * What a file in the export holds, judged by its name alone — the point is to
 * decide what to skip WITHOUT reading it, since a media file can carry every
 * image of the blog. A name we do not recognise is read and judged by its
 * records instead.
 */
export function wordPressFileKind(name: string): ExportFileKind {
  const base = name.toLowerCase().replace(/^.*[\\/]/, '')
  // Checked before "post": post_tags, postmeta and posts_revisions are not posts.
  if (
    /comment|media|attachment|meta|categor|tag|term|taxonom|revision/.test(base)
  ) {
    return 'other'
  }
  if (/post/.test(base)) return 'posts'
  if (/user|author/.test(base)) return 'users'
  if (/page|menu|option/.test(base)) return 'other'
  return 'unknown'
}

const megabytes = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`

/**
 * Decide what a pick (one file, several files, or every file of a folder)
 * means for the article import. One spreadsheet is the original flow; anything
 * containing JSON Lines files is treated as a WordPress export.
 */
export function selectArticleImportFiles<T extends PickedFileInfo>(
  picked: T[]
): ArticleImportSelection<T> {
  // macOS and Windows scatter these through any unzipped folder.
  const files = picked.filter(
    (file) => !/^(\.|~\$)|^thumbs\.db$/i.test(file.name.replace(/^.*[\\/]/, ''))
  )
  if (files.length === 0) {
    return { kind: 'error', message: 'No files were picked.' }
  }

  // A bare .json is only taken when its name says posts or users — a folder's
  // manifest.json or site.json is not an export of posts.
  const jsonFiles = files.filter(
    (file) =>
      JSON_LINES_NAME.test(file.name) &&
      (!/\.json$/i.test(file.name) ||
        ['posts', 'users'].includes(wordPressFileKind(file.name)))
  )
  const sheets = files.filter((file) => SHEET_NAME.test(file.name))

  if (jsonFiles.length === 0) {
    if (sheets.length === 1) {
      const [sheet] = sheets
      if (sheet.size > MAX_IMPORT_FILE_BYTES) {
        return {
          kind: 'error',
          message: 'This file is too large — the limit is 5 MB.',
        }
      }
      return { kind: 'sheet', file: sheet }
    }
    if (sheets.length > 1) {
      return {
        kind: 'error',
        message:
          'Pick one spreadsheet at a time — several were selected. Import the first, then come back for the next.',
      }
    }
    if (files.some((file) => /\.zip$/i.test(file.name))) {
      return {
        kind: 'error',
        message:
          'That is a .zip file. Unzip it first, then choose the folder it creates.',
      }
    }
    if (files.some((file) => /\.xml$/i.test(file.name))) {
      return {
        kind: 'error',
        message:
          'That is a WordPress .xml export. Use "Import from WordPress" in the Upload menu for that file.',
      }
    }
    return {
      kind: 'error',
      message:
        'Nothing to import was found. Choose a .csv or .xlsx spreadsheet, or a WordPress export — the folder, or its .jsonl files.',
    }
  }

  const toRead: T[] = []
  let postsCandidates = 0
  let oversizedPosts: T | null = null
  for (const file of jsonFiles) {
    const kind = wordPressFileKind(file.name)
    if (kind === 'other') continue
    if (file.size > MAX_WORDPRESS_FILE_BYTES) {
      // An unrecognised file this large is far more likely media than posts.
      if (kind === 'posts') oversizedPosts ??= file
      continue
    }
    if (kind !== 'users') postsCandidates++
    toRead.push(file)
  }

  // A posts file we cannot take is only worth stopping for when it leaves
  // nothing else to import.
  if (postsCandidates === 0 && oversizedPosts) {
    return {
      kind: 'error',
      message: `${oversizedPosts.name} is ${megabytes(oversizedPosts.size)} — the limit for a posts file is 5 MB. Export the blog in smaller pieces (by year, for example) and import them one at a time.`,
    }
  }
  if (postsCandidates === 0) {
    return {
      kind: 'error',
      message:
        'No posts file was found in what you picked. A WordPress export keeps its posts in a file such as posts.jsonl — choose the whole folder, or that file.',
    }
  }

  return {
    kind: 'wordpress',
    files: toRead,
    ignoredCount: files.length - toRead.length,
  }
}

// ---------------------------------------------------------------------------
// Reading the records
// ---------------------------------------------------------------------------

export interface WordPressSourceFile {
  name: string
  text: string
}

export interface WordPressExportStats {
  /** Published posts turned into rows. */
  posts: number
  /** Records that are not blog posts — pages, comments, media, revisions. */
  notPosts: number
  /** Drafts, scheduled, private, trashed and password-protected posts. */
  notPublished: number
  /** Posts with no title or no web address — there is nothing to import. */
  incomplete: number
  /** A post whose address already appeared earlier in the export. */
  duplicates: number
  /** Lines that were not valid JSON. */
  unreadableLines: number
  /** Rows left without an author, for the preview to ask about. */
  missingAuthor: number
}

export interface WordPressExportResult {
  /** Normalized-header rows, newest first — the input `parseArticleRows` takes. */
  sheetRows: Record<string, string>[]
  stats: WordPressExportStats
}

type JsonRecord = Record<string, unknown>

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function readRecords(text: string): { records: JsonRecord[]; bad: number } {
  const trimmed = text.replace(/^\uFEFF/, '').trim()
  if (!trimmed) return { records: [], bad: 0 }

  // Some tools write one JSON array instead of lines.
  if (trimmed.startsWith('[') || !trimmed.includes('\n')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      const list = Array.isArray(parsed) ? parsed : [parsed]
      return { records: list.filter(isRecord), bad: 0 }
    } catch {
      // Not one document — fall through and read it line by line.
    }
  }

  const records: JsonRecord[] = []
  let bad = 0
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const parsed: unknown = JSON.parse(line)
      if (isRecord(parsed)) records.push(parsed)
      else bad++
    } catch {
      bad++
    }
  }
  return { records, bad }
}

/** First usable text among the candidates; unwraps `{ rendered }` / `{ raw }`. */
function pick(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (typeof value === 'number' && Number.isFinite(value))
      return String(value)
    if (isRecord(value)) {
      const inner = pick(value.rendered, value.raw)
      if (inner) return inner
    }
  }
  return ''
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  hellip: '…',
  ndash: '–',
  mdash: '—',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
}

function codePoint(value: number, fallback: string): string {
  // NUL and lone surrogates are not text.
  if (value === 0 || (value >= 0xd800 && value <= 0xdfff)) return fallback
  try {
    return String.fromCodePoint(value)
  } catch {
    return fallback
  }
}

const SHORTCODE = /\[\/?[a-z_][^\]]*\]/gi

/** WordPress HTML to one line of plain text — tags, shortcodes, entities. */
export function wordPressHtmlToText(
  html: string,
  options: { stripShortcodes?: boolean } = {}
): string {
  // Titles keep their brackets: "[Video] How we met" is a title, not a
  // shortcode. Only bodies and excerpts carry [gallery] and friends.
  const shortcode = options.stripShortcodes === false ? /(?!)/g : SHORTCODE
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(shortcode, ' ')
    .replace(/&#(\d+);/g, (match, digits: string) =>
      codePoint(Number(digits), match)
    )
    .replace(/&#x([0-9a-f]+);/gi, (match, hex: string) =>
      codePoint(parseInt(hex, 16), match)
    )
    .replace(
      /&([a-z]+);/gi,
      (match, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? match
    )
    .replace(/\s*\[(…|\.\.\.)\]/g, '…')
    .replace(/\s+/g, ' ')
    .trim()
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, max - 1)
  const space = cut.lastIndexOf(' ')
  return `${space > max * 0.6 ? cut.slice(0, space) : cut}…`
}

/** `post`, `page`, `attachment`… — from the record, else from its file name. */
function recordKind(record: JsonRecord, fileKind: ExportFileKind): string {
  const declared = pick(record.type, record.post_type).toLowerCase()
  if (declared) return declared
  // A comment carries the id of the post it sits under.
  if (record.post !== undefined || record.comment_post_ID !== undefined) {
    return 'comment'
  }
  return fileKind === 'other' ? 'other' : 'post'
}

function embeddedAuthorName(record: JsonRecord): string {
  const embedded = record._embedded
  if (!isRecord(embedded) || !Array.isArray(embedded.author)) return ''
  const [first] = embedded.author as unknown[]
  return isRecord(first) ? pick(first.name) : ''
}

function authorOf(
  record: JsonRecord,
  authorsById: Map<string, string>
): string {
  const author = record.author ?? record.post_author ?? record.creator
  const named = pick(
    record.author_name,
    record.author_display_name,
    embeddedAuthorName(record),
    isRecord(author) ? pick(author.name, author.display_name, author.login) : ''
  )
  if (named) return named

  const reference = isRecord(author) ? pick(author.id, author.ID) : pick(author)
  if (!reference) return ''
  const known = authorsById.get(reference)
  if (known) return known
  // A bare number is a user id we have no name for; anything else is a name
  // or login the export wrote inline.
  return /^\d+$/.test(reference) ? '' : reference
}

/**
 * Turn the text of the files that were read into article rows.
 *
 * `fallbackAuthor` fills posts that name nobody — an export without its users
 * file only carries author ids — so the member can say who wrote them instead
 * of losing every row to "Author name is required".
 */
export function mapWordPressExport(
  sources: WordPressSourceFile[],
  options: { fallbackAuthor?: string } = {}
): WordPressExportResult {
  const fallbackAuthor = options.fallbackAuthor?.trim() ?? ''
  const stats: WordPressExportStats = {
    posts: 0,
    notPosts: 0,
    notPublished: 0,
    incomplete: 0,
    duplicates: 0,
    unreadableLines: 0,
    missingAuthor: 0,
  }

  const authorsById = new Map<string, string>()
  const content: { record: JsonRecord; fileKind: ExportFileKind }[] = []

  for (const source of sources) {
    const fileKind = wordPressFileKind(source.name)
    const { records, bad } = readRecords(source.text)
    stats.unreadableLines += bad
    for (const record of records) {
      const isPerson =
        fileKind === 'users' && !pick(record.title, record.post_title)
      if (!isPerson) {
        content.push({ record, fileKind })
        continue
      }
      const id = pick(record.id, record.ID, record.user_id, record.author_id)
      const name = pick(
        record.name,
        record.display_name,
        record.author_display_name,
        record.nickname,
        record.user_login,
        record.login,
        record.slug
      )
      if (id && name) authorsById.set(id, name)
    }
  }

  const rows: Record<string, string>[] = []
  const seenUrls = new Set<string>()

  for (const { record, fileKind } of content) {
    if (recordKind(record, fileKind) !== 'post') {
      stats.notPosts++
      continue
    }

    const status = pick(record.status, record.post_status).toLowerCase()
    const isProtected =
      Boolean(pick(record.post_password, record.password)) ||
      (isRecord(record.content) && record.content.protected === true)
    if (
      (status && status !== 'publish' && status !== 'published') ||
      isProtected
    ) {
      stats.notPublished++
      continue
    }

    const title = clip(
      wordPressHtmlToText(pick(record.title, record.post_title), {
        stripShortcodes: false,
      }),
      ARTICLE_FIELD_LIMITS.title
    )
    const url = pick(record.link, record.permalink, record.url, record.guid)
    if (
      !title ||
      !/^https?:\/\//i.test(url) ||
      url.length > ARTICLE_FIELD_LIMITS.url
    ) {
      stats.incomplete++
      continue
    }
    if (seenUrls.has(url)) {
      stats.duplicates++
      continue
    }
    seenUrls.add(url)

    const rawDate = pick(
      record.date,
      record.date_gmt,
      record.post_date,
      record.post_date_gmt,
      record.published,
      record.published_at
    )
    // WordPress dates are site-local wall-clock times with no zone, so keep
    // the day as written rather than letting a Date shift it.
    const date = /^\d{4}-\d{2}-\d{2}/.test(rawDate)
      ? rawDate.slice(0, 10)
      : rawDate

    const author = clip(
      authorOf(record, authorsById) || fallbackAuthor,
      ARTICLE_FIELD_LIMITS.author
    )
    if (!author) stats.missingAuthor++

    const lead =
      wordPressHtmlToText(pick(record.excerpt, record.post_excerpt)) ||
      wordPressHtmlToText(pick(record.content, record.post_content))

    rows.push({
      title,
      author,
      date,
      url,
      description: clip(lead, DESCRIPTION_CHARS),
    })
  }

  // Newest first, so part 1 of a long blog is its most recent posts.
  rows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
  stats.posts = rows.length

  return { sheetRows: rows, stats }
}

/** Split rows into consecutive parts of at most `size` (the per-import cap). */
export function splitIntoParts<T>(rows: T[], size: number): T[][] {
  const parts: T[][] = []
  for (let start = 0; start < rows.length; start += size) {
    parts.push(rows.slice(start, start + size))
  }
  return parts
}
