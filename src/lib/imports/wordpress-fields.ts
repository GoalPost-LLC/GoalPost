/**
 * Reading the two things WordPress export tools agree on least: when a post
 * was published, and who wrote it.
 *
 * There is no single "WordPress JSON" format. The REST API writes `date` and a
 * numeric `author`; a database dump writes `post_date` and `post_author`; a
 * WXR file turned into JSON keeps `wp:post_date` and `dc:creator`; feed-style
 * and hand-rolled exporters write `date_published`, `publishedAt`,
 * `"Published Date/Time"`, a Unix timestamp, or an RFC 822 string. So nothing
 * here matches one exact key: key names are compared with their case,
 * punctuation and namespace removed, and a value only counts as a date when it
 * reads as one.
 *
 * Dependency-free and DOM-free, like the rest of the WordPress reader.
 */

export type JsonRecord = Record<string, unknown>

export const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** First usable text among the candidates; unwraps `{ rendered }` / `{ raw }`. */
export function pick(...values: unknown[]): string {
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

/**
 * `post_date`, `postDate`, `wp:post_date` and `Post Date` are one key. The
 * namespace (`wp:`, `dc:`, `article:`) goes first, then everything that is not
 * a letter or digit.
 */
export function normalizeKey(key: string): string {
  return key
    .toLowerCase()
    .replace(/^.*:/, '')
    .replace(/[^a-z0-9]/g, '')
}

/** The record's values by normalized key; the first spelling of a key wins. */
function byNormalizedKey(record: JsonRecord): Map<string, unknown> {
  const map = new Map<string, unknown>()
  for (const [key, value] of Object.entries(record)) {
    const normalized = normalizeKey(key)
    if (normalized && !map.has(normalized)) map.set(normalized, value)
  }
  return map
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

type DateKind = 'published' | 'created' | 'modified'

/** What a key holds, judged by its normalized name. `null` = not a post date. */
function dateKindOfKey(key: string): DateKind | null {
  // Dates about something other than when the post went out, and words that
  // only look like one: `end_date`, `_wp_old_date`, `posted_by`, `publisher`,
  // `creator`, `validate`.
  if (
    /expir|event|start|^end|end(date|time|at|on)?$|birth|due|delet|trash|schedul|format|old|valid|candid|(by|er|or)$/.test(
      key
    )
  ) {
    return null
  }
  if (/modif|updat|edited|changed|revis/.test(key)) return 'modified'
  if (/creat|^timestamp$|^time$/.test(key)) return 'created'
  if (/publish|pubdate|posted|issued|released|^date|date$|datetime/.test(key)) {
    return 'published'
  }
  return null
}

/** The published-date keys whose value is kept even when it is free text. */
const FREE_TEXT_DATE_KEYS = new Set([
  'date',
  'postdate',
  'published',
  'publishedat',
  'publisheddate',
  'publishdate',
  'datepublished',
  'pubdate',
])

/** Sub-objects worth one look inside for a date or an author. */
const CONTAINER_KEYS = new Set([
  'dates',
  'meta',
  'metadata',
  'data',
  'attributes',
  'fields',
  'properties',
  'frontmatter',
  'yoastheadjson',
])

/** Inner keys of a date written as an object: `{ rendered }`, `{ gmt }`… */
const DATE_VALUE_KEYS = new Set([
  'rendered',
  'raw',
  'value',
  'iso',
  'date',
  'datetime',
  'local',
  'gmt',
  'utc',
])

const MONTHS: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
}

interface ReadDate {
  /** `YYYY-MM-DD` — the day as the export wrote it. */
  day: string
  /** `YYYY-MM-DDTHH:MM:SS`, for ordering posts published on one day. */
  stamp: string
}

const two = (value: number) => String(value).padStart(2, '0')

function buildDate(
  year: number,
  month: number,
  day: number,
  hours = 0,
  minutes = 0,
  seconds = 0
): ReadDate | null {
  // WordPress writes "0000-00-00 00:00:00" (and year -0001) for a post that
  // was never published. That is the absence of a date, not a date.
  if (year < 1000 || year > 2200) return null
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  if (hours > 23 || minutes > 59 || seconds > 59) return null
  const dayText = `${String(year).padStart(4, '0')}-${two(month)}-${two(day)}`
  return {
    day: dayText,
    stamp: `${dayText}T${two(hours)}:${two(minutes)}:${two(seconds)}`,
  }
}

function fromEpoch(value: number): ReadDate | null {
  // Seconds or milliseconds; anything smaller is a count or an id.
  if (!Number.isFinite(value) || value < 1e8) return null
  const date = new Date(value >= 1e11 ? value : value * 1000)
  if (Number.isNaN(date.getTime())) return null
  const year = date.getUTCFullYear()
  if (year < 1990 || year > 2100) return null
  const iso = date.toISOString()
  return { day: iso.slice(0, 10), stamp: iso.slice(0, 19) }
}

/** The clock time in a date string, for ordering only. */
function timeOf(text: string): [number, number, number] {
  const match = /(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([ap])\.?m\b)?/i.exec(text)
  if (!match) return [0, 0, 0]
  let hours = Number(match[1])
  const meridiem = match[4]?.toLowerCase()
  if (meridiem === 'p' && hours < 12) hours += 12
  if (meridiem === 'a' && hours === 12) hours = 0
  return [hours, Number(match[2]), Number(match[3] ?? 0)]
}

/**
 * Read one value as a calendar date, keeping the day as written: WordPress
 * dates are site-local wall-clock times, so a `Date` round trip would move a
 * late-evening post to the next day. Returns null for anything that is not a
 * date.
 */
export function readWordPressDate(value: unknown): ReadDate | null {
  if (typeof value === 'number') return fromEpoch(value)
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text) return null

  // 201607092115 and 20160709211500 are a date and a time run together, not
  // a Unix time; anything else of this length is seconds or milliseconds.
  if (/^\d{9,14}$/.test(text)) {
    const run = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?$/.exec(text)
    const compact = run
      ? buildDate(
          Number(run[1]),
          Number(run[2]),
          Number(run[3]),
          Number(run[4]),
          Number(run[5]),
          Number(run[6] ?? 0)
        )
      : null
    return compact ?? fromEpoch(Number(text))
  }

  // 2024-03-05T09:30:00, 2024-03-05 09:30:00, 2024/03/05, 2024.03.05
  let match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/.exec(text)
  if (match) {
    return buildDate(
      Number(match[1]),
      Number(match[2]),
      Number(match[3]),
      ...timeOf(text.slice(match[0].length))
    )
  }

  // 20240305 and 20240305T093000Z
  match = /^(\d{4})(\d{2})(\d{2})(?:T?(\d{2})(\d{2})(\d{2})?)?Z?$/.exec(text)
  if (match) {
    return buildDate(
      Number(match[1]),
      Number(match[2]),
      Number(match[3]),
      Number(match[4] ?? 0),
      Number(match[5] ?? 0),
      Number(match[6] ?? 0)
    )
  }

  // Tue, 05 Mar 2024 09:30:00 +0000 — 5th March 2024
  match =
    /(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?([a-z]{3,9})\.?,?\s+(\d{4})/i.exec(
      text
    )
  if (match) {
    const month = MONTHS[match[2].slice(0, 3).toLowerCase()]
    if (month) {
      return buildDate(
        Number(match[3]),
        month,
        Number(match[1]),
        ...timeOf(text.slice(match.index + match[0].length))
      )
    }
  }

  // March 5, 2024 at 9:30 am
  match = /([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})/i.exec(text)
  if (match) {
    const month = MONTHS[match[1].slice(0, 3).toLowerCase()]
    if (month) {
      return buildDate(
        Number(match[3]),
        month,
        Number(match[2]),
        ...timeOf(text.slice(match.index + match[0].length))
      )
    }
  }

  // 3/5/2024 — month first, as the spreadsheet import reads it, unless the
  // first number cannot be a month.
  match = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})(?!\d)/.exec(text)
  if (match) {
    const first = Number(match[1])
    const second = Number(match[2])
    const [month, day] = first > 12 ? [second, first] : [first, second]
    return buildDate(
      Number(match[3]),
      month,
      day,
      ...timeOf(text.slice(match[0].length))
    )
  }

  return null
}

interface DateCandidate {
  kind: DateKind
  /** A `_gmt` / `_utc` twin: used only when the site-local one is absent. */
  universal: boolean
  /** 0 for the post's own fields, 1+ for a date found inside a sub-object. */
  depth: number
  /** Normalized name of the key the value sits under. */
  key: string
  value: unknown
}

function collectDates(
  record: JsonRecord,
  depth: number,
  inherited: DateKind | null,
  out: DateCandidate[]
): void {
  for (const [rawKey, value] of Object.entries(record)) {
    const key = normalizeKey(rawKey)
    let kind = dateKindOfKey(key)
    if (inherited) {
      // Inside `date: { … }`: `modified` and `created` keep their meaning,
      // `rendered` / `gmt` / `published` take the parent's.
      if (kind !== 'modified' && kind !== 'created') {
        kind = kind || DATE_VALUE_KEYS.has(key) ? inherited : null
      }
    }

    if (isRecord(value)) {
      if (depth >= 2) continue
      if (kind) collectDates(value, depth + 1, kind, out)
      else if (CONTAINER_KEYS.has(key))
        collectDates(value, depth + 1, null, out)
      continue
    }
    if (!kind) continue
    if (typeof value !== 'string' && typeof value !== 'number') continue
    // An RSS `pubDate` is GMT too: WordPress writes it with +0000 beside the
    // site-local `wp:post_date`.
    out.push({
      kind,
      universal: /gmt|utc|^pubdate$/.test(key),
      depth,
      key,
      value,
    })
  }
}

const KIND_RANK: Record<DateKind, number> = {
  published: 0,
  created: 1,
  modified: 2,
}

export interface PostDate {
  /** What goes in the article row: `YYYY-MM-DD`, or '' when there is none. */
  day: string
  /** Sortable timestamp; '' when the date could not be read as one. */
  stamp: string
  /** Which kind of field the date came from; null when there is none. */
  source: DateKind | null
}

/**
 * When the post was published.
 *
 * The published date wins in every spelling; a created date stands in when the
 * export has no published one; the modified date is used only when the post
 * carries nothing else, so an edited post never moves in time.
 */
export function publishedDateOf(record: JsonRecord): PostDate {
  const candidates: DateCandidate[] = []
  collectDates(record, 0, null, candidates)
  // Stable, so among equals the export's own key order decides.
  candidates.sort(
    (a, b) =>
      KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
      Number(a.universal) - Number(b.universal) ||
      a.depth - b.depth
  )

  for (const candidate of candidates) {
    const read = readWordPressDate(candidate.value)
    if (read) return { ...read, source: candidate.kind }
  }

  // A published date that is not a calendar date ("Spring 2019") is still what
  // the export says: the article row keeps free text, as a spreadsheet's does.
  for (const candidate of candidates) {
    if (candidate.kind !== 'published') continue
    if (!FREE_TEXT_DATE_KEYS.has(candidate.key)) continue
    const text =
      typeof candidate.value === 'string' ? candidate.value.trim() : ''
    if (
      text.length > 2 &&
      /[a-z]/i.test(text) &&
      /\d/.test(text) &&
      !/^https?:/i.test(text)
    ) {
      return { day: text, stamp: '', source: 'published' }
    }
  }
  return { day: '', stamp: '', source: null }
}

// ---------------------------------------------------------------------------
// Authors
// ---------------------------------------------------------------------------

/** The export's users, as a post can point at them. */
export interface AuthorDirectory {
  byId: Map<string, string>
  /** By login, slug or email, lower-cased. */
  byHandle: Map<string, string>
}

export const emptyAuthorDirectory = (): AuthorDirectory => ({
  byId: new Map(),
  byHandle: new Map(),
})

const first = (fields: Map<string, unknown>, ...keys: string[]): string => {
  for (const key of keys) {
    const value = fields.get(key)
    // Only plain text or a number: an object here is handled by the caller.
    if (typeof value === 'string' || typeof value === 'number') {
      const text = pick(value)
      if (text) return text
    }
  }
  return ''
}

const DISPLAY_NAME_KEYS = [
  'displayname',
  'authordisplayname',
  'name',
  'authorname',
  'fullname',
]
const HANDLE_KEYS = [
  'userlogin',
  'authorlogin',
  'login',
  'username',
  'usernicename',
  'nicename',
  'slug',
]
const ID_KEYS = ['id', 'userid', 'authorid', 'wpid']

function displayNameOf(fields: Map<string, unknown>): string {
  const named = first(fields, ...DISPLAY_NAME_KEYS)
  if (named) return named
  const given = first(fields, 'firstname', 'authorfirstname')
  const family = first(fields, 'lastname', 'authorlastname')
  return [given, family].filter(Boolean).join(' ') || first(fields, 'nickname')
}

/** Keys only a user record carries. */
const USER_ONLY_KEYS = [
  'userlogin',
  'useremail',
  'usernicename',
  'userregistered',
  'authorlogin',
  'authordisplayname',
  'avatarurls',
  'roles',
]

/** Keys a user record never carries. */
const POST_ONLY_KEYS = [
  'content',
  'postcontent',
  'excerpt',
  'postexcerpt',
  'status',
  'poststatus',
  'posttype',
  'guid',
]

/**
 * Whether a record is a person rather than a post. A file named `users` or
 * `authors` settles it; in a file whose name says nothing, a record with no
 * title that carries a login or an avatar is a user.
 */
export function isPersonRecord(
  record: JsonRecord,
  inUsersFile: boolean
): boolean {
  if (pick(record.title, record.post_title)) return false
  if (inUsersFile) return true
  const fields = byNormalizedKey(record)
  if (fields.has('taxonomy') || fields.has('count')) return false
  // A post with its title missing is still a post.
  if (POST_ONLY_KEYS.some((key) => fields.has(key))) return false
  return USER_ONLY_KEYS.some((key) => fields.has(key))
}

/** Add one user record to the directory, under every way a post may name it. */
export function addPerson(
  directory: AuthorDirectory,
  record: JsonRecord
): void {
  const fields = byNormalizedKey(record)
  const handles = HANDLE_KEYS.map((key) => first(fields, key)).filter(Boolean)
  const name = displayNameOf(fields) || handles[0]
  if (!name) return

  const id = first(fields, ...ID_KEYS)
  if (id && !directory.byId.has(id)) directory.byId.set(id, name)
  const email = first(fields, 'useremail', 'email', 'authoremail')
  for (const handle of [...handles, email]) {
    const key = handle.toLowerCase()
    if (key && !directory.byHandle.has(key)) directory.byHandle.set(key, name)
  }
}

/** Resolve whatever sits under an author key to a display name, or ''. */
function resolveAuthor(
  value: unknown,
  directory: AuthorDirectory,
  /** The key holds a login, so "2" is the user called 2, not user id 2. */
  isLogin = false
): string {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const name = resolveAuthor(entry, directory, isLogin)
      if (name) return name
    }
    return ''
  }

  if (isRecord(value)) {
    const fields = byNormalizedKey(value)
    const named = displayNameOf(fields)
    if (named) return named
    const id = first(fields, ...ID_KEYS)
    const known = id ? directory.byId.get(id) : undefined
    if (known) return known
    const handle = first(fields, ...HANDLE_KEYS)
    return directory.byHandle.get(handle.toLowerCase()) ?? handle
  }

  const reference = pick(value)
  if (!reference) return ''
  const byId = directory.byId.get(reference)
  const byHandle = directory.byHandle.get(reference.toLowerCase())
  const known = isLogin ? (byHandle ?? byId) : (byId ?? byHandle)
  if (known) return known
  // A bare number is a user id we have no name for; anything else is a name
  // or login the export wrote inline.
  return /^\d+$/.test(reference) ? '' : reference
}

/** Keys that say the name outright. */
const AUTHOR_NAME_KEYS = [
  'authorname',
  'authordisplayname',
  'authorfullname',
  'byline',
  'writtenby',
]

/** Keys that hold a name, a login, an id, an object or a list of them. */
const AUTHOR_REFERENCE_KEYS = [
  'author',
  'postauthor',
  'creator',
  'authors',
  'authorlogin',
  'authorid',
  'postauthorid',
  'postedby',
  'createdby',
  'writer',
  'user',
  'userid',
]

function embeddedAuthorName(record: JsonRecord): string {
  const embedded = record._embedded
  if (!isRecord(embedded) || !Array.isArray(embedded.author)) return ''
  const [entry] = embedded.author as unknown[]
  return isRecord(entry) ? pick(entry.name) : ''
}

/**
 * Who wrote the post: a name the record states, else its author id or login
 * looked up in the export's users file. '' when the export names nobody.
 */
export function authorOf(
  record: JsonRecord,
  directory: AuthorDirectory
): string {
  const scopes = [byNormalizedKey(record)]
  for (const [key, value] of Object.entries(record)) {
    if (isRecord(value) && CONTAINER_KEYS.has(normalizeKey(key))) {
      scopes.push(byNormalizedKey(value))
    }
  }

  const stated =
    first(scopes[0], ...AUTHOR_NAME_KEYS) || embeddedAuthorName(record)
  if (stated) return stated

  for (const fields of scopes) {
    for (const key of AUTHOR_REFERENCE_KEYS) {
      const name = resolveAuthor(
        fields.get(key),
        directory,
        key === 'creator' || key === 'authorlogin'
      )
      if (name) return name
    }
  }
  return ''
}

/**
 * The record's own field names, for telling a member (and us) what an export
 * calls things when we cannot find a date in it. Names only — never values.
 */
export function fieldNamesOf(record: JsonRecord, limit = 40): string[] {
  return Object.keys(record)
    .slice(0, limit)
    .map((key) => key.slice(0, 40))
}
