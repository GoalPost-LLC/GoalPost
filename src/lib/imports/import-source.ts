import type { ArticleRowError } from './article-import'
import { isImportable } from './expand-zip-files'
import {
  MAX_IMPORT_FILE_BYTES,
  MAX_WORDPRESS_FILE_BYTES,
  wordPressFileKind,
  type PickedFileInfo,
  type WordPressExportStats,
} from './wordpress-jsonl'
import { MAX_WXR_FILE_BYTES } from './wxr/wxr-import'

/**
 * The copy of an import's source files that we keep for support (WF-11 step
 * 1b), and the record of what the browser's parser made of them.
 *
 * Parsing stays in the browser, so an import that fails validation there used
 * to leave nothing on the server: no file, no error, nothing to retry. Now the
 * files the import reads are uploaded privately the moment they are picked,
 * with the parse outcome, whether or not a single row was valid.
 *
 * This module is the client-safe half: limits, which files are kept, and the
 * outcome shape. No server imports, so the dialogs can bundle it.
 */

/** Saved files and their record are deleted this many days after the pick. */
export const IMPORT_SOURCE_RETENTION_DAYS = 30

/** What both import dialogs tell the member about the kept copy. */
export const IMPORT_SOURCE_NOTICE = `We keep a private copy of the files you choose for ${IMPORT_SOURCE_RETENTION_DAYS} days, to help if something goes wrong.`

/** Which dialog the pick was made in. */
export const IMPORT_SOURCE_ENTRIES = ['articles', 'wordpress'] as const
export type ImportSourceEntry = (typeof IMPORT_SOURCE_ENTRIES)[number]

/** Files kept per pick. A WordPress export is two or three; a sheet is one. */
export const MAX_IMPORT_SOURCE_FILES = 12
/** Names recorded per pick, kept or not, so a wrong pick can be diagnosed. */
export const MAX_IMPORT_SOURCE_PICKED_NAMES = 40
/** Matches what one pick may read out of a .zip (`expand-zip-files.ts`). */
export const MAX_IMPORT_SOURCE_TOTAL_BYTES = 150 * 1024 * 1024
export const MAX_IMPORT_SOURCE_NAME_CHARS = 200

const baseName = (path: string) => path.replace(/^.*[\\/]/, '')

/**
 * The largest file of this name an import will read — the same limits the
 * dialogs apply, so nothing is stored that could not have been imported.
 * 0 for a name no import reads.
 */
export function importSourceFileCap(name: string): number {
  if (!isImportable(baseName(name))) return 0
  // A bare .json is only an export file when its name says posts or users
  // (the rule `selectArticleImportFiles` reads by): never a folder's
  // manifest.json or some unrelated data file.
  if (
    /\.json$/i.test(name) &&
    !['posts', 'users'].includes(wordPressFileKind(name))
  ) {
    return 0
  }
  if (/\.xml$/i.test(name)) return MAX_WXR_FILE_BYTES
  if (/\.(csv|xlsx)$/i.test(name)) return MAX_IMPORT_FILE_BYTES
  return MAX_WORDPRESS_FILE_BYTES
}

export function importSourceContentType(name: string): string {
  const ext = name.toLowerCase().replace(/^.*\./, '')
  switch (ext) {
    case 'csv':
      return 'text/csv'
    case 'xlsx':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    case 'xml':
      return 'application/xml'
    case 'json':
      return 'application/json'
    default:
      return 'application/x-ndjson'
  }
}

/** Posts files and sheets before users files before files we cannot name. */
function keepRank(name: string): number {
  if (/\.(csv|xlsx|xml)$/i.test(name)) return 0
  const kind = wordPressFileKind(name)
  return kind === 'posts' ? 0 : kind === 'users' ? 1 : 2
}

/**
 * Of everything picked (after a .zip is opened), the files worth keeping: the
 * source files an import could read, within the import's own size limits.
 * Images, media lists, comments, oversized and empty files are left out.
 */
export function selectImportSourceFiles<T extends PickedFileInfo>(
  picked: T[]
): T[] {
  const kept = new Set<T>()
  let total = 0
  const candidates = picked
    .filter((file) => {
      const cap = importSourceFileCap(file.name)
      return cap > 0 && file.size > 0 && file.size <= cap
    })
    .sort((a, b) => keepRank(a.name) - keepRank(b.name))
  for (const file of candidates) {
    if (kept.size >= MAX_IMPORT_SOURCE_FILES) break
    if (total + file.size > MAX_IMPORT_SOURCE_TOTAL_BYTES) continue
    total += file.size
    kept.add(file)
  }
  // The rank only decides what is dropped. What is kept stays in the order it
  // was picked: the parser settles duplicate posts by which file came first,
  // so a retry has to see the files in the member's order.
  return picked.filter((file) => kept.has(file))
}

// ---------------------------------------------------------------------------
// What the parser made of the pick
// ---------------------------------------------------------------------------

export const IMPORT_SOURCE_PARSERS = [
  'sheet',
  'wordpress-jsonl',
  'wxr',
  'none',
] as const
export type ImportSourceParser = (typeof IMPORT_SOURCE_PARSERS)[number]

export const IMPORT_OUTCOME_LIMITS = {
  topErrors: 5,
  errorChars: 300,
  fieldNames: 60,
  fieldNameChars: 80,
  stats: 20,
} as const

export interface ImportSourceOutcome {
  /** `rejected`: the pick never reached a preview. */
  status: 'parsed' | 'rejected'
  parser: ImportSourceParser
  validRows: number
  invalidRows: number
  /** The message the member was shown when the pick was rejected. */
  message: string | null
  /** The most common row problems, most frequent first. */
  topErrors: { message: string; count: number }[]
  /**
   * Column or field names seen in the file: a sheet's first row, or the keys
   * of an export's first record. Not values, with one exception worth knowing:
   * a sheet that has no header row has its first data row read as headers.
   */
  fieldNames: string[]
  /** The parser's own counts (posts, drafts skipped, undated…). */
  stats: Record<string, number>
}

/** Control characters never belong in a name or a message; see the schema. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g
export const stripControlChars = (text: string) =>
  text.replace(CONTROL_CHARS, ' ')
const clipText = (text: string, max: number) =>
  stripControlChars(text).slice(0, max)

function cleanFieldNames(names: string[]): string[] {
  return [
    ...new Set(
      names.map((name) => stripControlChars(name).trim()).filter(Boolean)
    ),
  ]
    .slice(0, IMPORT_OUTCOME_LIMITS.fieldNames)
    .map((name) => clipText(name, IMPORT_OUTCOME_LIMITS.fieldNameChars))
}

/** Count row problems by message. A row with two problems counts for both. */
export function summarizeRowErrors(
  errors: Pick<ArticleRowError, 'message'>[]
): { message: string; count: number }[] {
  const counts = new Map<string, number>()
  for (const error of errors) {
    // A problem can quote the cell it is about ("…" is not a valid URL).
    // Blanked, so rows with the same problem count together and no cell value
    // is stored. The cell may hold quotes of its own, so the blank runs to the
    // quote that the message's own words follow.
    const generic = error.message.replace(/".*?"(?= is not a valid )/g, '"…"')
    // `parseArticleRows` joins a row's problems with a space. Each starts
    // with a capital or a quoted cell; a problem may be two sentences long,
    // and stays whole unless its second sentence also starts that way.
    for (const part of generic.split(/(?<=\.)\s+(?=[A-Z"])/)) {
      const message = part.trim()
      if (message) counts.set(message, (counts.get(message) ?? 0) + 1)
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, IMPORT_OUTCOME_LIMITS.topErrors)
    .map(([message, count]) => ({
      message: clipText(message, IMPORT_OUTCOME_LIMITS.errorChars),
      count,
    }))
}

export function rejectedOutcome(
  message: string,
  parser: ImportSourceParser = 'none',
  extra: { fieldNames?: string[]; stats?: Record<string, number> } = {}
): ImportSourceOutcome {
  return {
    status: 'rejected',
    parser,
    validRows: 0,
    invalidRows: 0,
    message: clipText(message, IMPORT_OUTCOME_LIMITS.errorChars),
    topErrors: [],
    fieldNames: cleanFieldNames(extra.fieldNames ?? []),
    stats: extra.stats ?? {},
  }
}

export function parsedOutcome(input: {
  parser: ImportSourceParser
  validRows: number
  invalidRows: number
  topErrors?: { message: string; count: number }[]
  fieldNames?: string[]
  stats?: Record<string, number>
}): ImportSourceOutcome {
  return {
    status: 'parsed',
    parser: input.parser,
    validRows: input.validRows,
    invalidRows: input.invalidRows,
    message: null,
    topErrors: (input.topErrors ?? []).slice(0, IMPORT_OUTCOME_LIMITS.topErrors),
    fieldNames: cleanFieldNames(input.fieldNames ?? []),
    stats: input.stats ?? {},
  }
}

/** The numeric counts of a WordPress read, without the field-name list. */
export function wordPressStatCounts(
  stats: WordPressExportStats
): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const [key, value] of Object.entries(stats)) {
    if (typeof value === 'number') counts[key] = value
  }
  return counts
}

/**
 * The field names of the first record in a JSON Lines (or JSON array) file.
 * Names only. Empty when the first record cannot be read.
 */
export function firstRecordFieldNames(text: string): string[] {
  const trimmed = text.replace(/^\uFEFF/, '').trimStart()
  if (!trimmed) return []
  try {
    if (trimmed.startsWith('[')) {
      // One JSON array: only worth a full parse when it is small.
      if (trimmed.length > 5_000_000) return []
      const list: unknown = JSON.parse(trimmed)
      const first: unknown = Array.isArray(list) ? list[0] : null
      return first && typeof first === 'object' ? Object.keys(first) : []
    }
    const end = trimmed.indexOf('\n')
    const first: unknown = JSON.parse(end === -1 ? trimmed : trimmed.slice(0, end))
    return first && typeof first === 'object' && !Array.isArray(first)
      ? Object.keys(first)
      : []
  } catch {
    return []
  }
}
