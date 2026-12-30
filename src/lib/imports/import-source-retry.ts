import { randomUUID } from 'node:crypto'
import type { Driver } from 'neo4j-driver'
import type { BlobStore } from '@/lib/ingest/blob-store'
import {
  MAX_ARTICLE_IMPORT_ROWS,
  parseArticleRows,
  validateArticleTemplateHeaders,
  type ArticleImportRowInput,
  type ArticleRowError,
} from './article-import'
import { createArticleImportJob } from './article-import-queue'
import { articleRowSchema } from './article-import-schema'
import { parseSpreadsheetArrayBuffer } from './article-sheet-parser'
import { createArticleImportThread } from './article-import-thread'
import {
  firstRecordFieldNames,
  parsedOutcome,
  rejectedOutcome,
  summarizeRowErrors,
  wordPressStatCounts,
  type ImportSourceOutcome,
} from './import-source'
import {
  linkImportSourceJob,
  type ImportSourceRecord,
} from './import-source-store'
import {
  mapWordPressExport,
  selectArticleImportFiles,
  splitIntoParts,
} from './wordpress-jsonl'
import { routeWordPressPick } from './wordpress-pick-route'
import {
  WXR_IMPORT_BATCH_SIZE,
  wxrPostInputSchema,
  type WxrPostInput,
  type WxrPostOutcome,
} from './wxr/wxr-import'
import { importWxrPosts } from './wxr/wxr-import-service'
import { parseWxr } from './wxr/wxr-parser'
import { summarizeWxrParse } from './wxr/wxr-source-outcome'

/**
 * Re-run a saved import (WF-11 step 1b) on the server, for support.
 *
 * The browser parsed the member's files and may have got nowhere. Once a fix
 * to the parser ships, this reads the same files back from storage, runs them
 * through the current parser, and can queue the result as an import on the
 * member's behalf, so they never have to find and upload the files again.
 *
 * It calls the very functions the dialogs call, in the same order
 * (`use-article-import-selection.ts`, `import-wordpress-modal.tsx`). When that
 * order changes there, change it here.
 *
 * Not reachable from any route: `scripts/retry-saved-import.ts` is the only
 * caller, run by someone with database and storage credentials.
 */

export interface SavedImportFile {
  name: string
  buffer: Buffer
}

export interface ReparsedImport {
  outcome: ImportSourceOutcome
  /** Valid article rows, newest first, in parts of one import each. */
  articleParts: ArticleImportRowInput[][]
  rowErrors: ArticleRowError[]
  /** Posts of a WordPress .xml export. Empty for an article import. */
  wxrPosts: WxrPostInput[]
}

const empty = (outcome: ImportSourceOutcome): ReparsedImport => ({
  outcome,
  articleParts: [],
  rowErrors: [],
  wxrPosts: [],
})

/** Read the record's stored files back. Files that never arrived are listed. */
export async function loadSavedImportFiles(
  record: ImportSourceRecord,
  blobStore: BlobStore
): Promise<{ files: SavedImportFile[]; missing: string[] }> {
  const files: SavedImportFile[] = []
  const missing: string[] = []
  for (const file of record.files) {
    // A key that was never written reads as "access denied", not "not found",
    // when the storage credentials cannot list the bucket (ours cannot). Either
    // way the file is not there to re-run.
    const blob = await blobStore.get(file.blobKey).catch(() => null)
    if (blob) files.push({ name: file.name, buffer: blob.buffer })
    else missing.push(file.name)
  }
  return { files, missing }
}

/** Run the current parser over saved files. Pure: reads nothing, writes nothing. */
export function reparseSavedImport(
  entry: ImportSourceRecord['entry'],
  files: SavedImportFile[],
  options: { fallbackAuthor?: string; includePages?: boolean } = {}
): ReparsedImport {
  const infos = files.map((file) => ({
    name: file.name,
    size: file.buffer.length,
    file,
  }))

  // "Import from WordPress" reads one .xml itself and hands anything else on.
  if (entry === 'wordpress') {
    const route = routeWordPressPick(infos)
    if (route.kind === 'error') return empty(rejectedOutcome(route.message))
    if (route.kind === 'xml') {
      const { posts, outcome } = summarizeWxrParse(
        parseWxr(route.file.file.buffer.toString('utf8')),
        { includePages: options.includePages }
      )
      return { ...empty(outcome), wxrPosts: posts }
    }
  }

  const selection = selectArticleImportFiles(infos)
  if (selection.kind === 'error') {
    return empty(rejectedOutcome(selection.message))
  }

  let sheetRows: Record<string, string>[]
  let seen: { fieldNames: string[]; stats?: Record<string, number> }
  let parser: 'sheet' | 'wordpress-jsonl'

  if (selection.kind === 'sheet') {
    parser = 'sheet'
    const { buffer } = selection.file.file
    const read = parseSpreadsheetArrayBuffer(
      buffer.buffer.slice(
        buffer.byteOffset,
        buffer.byteOffset + buffer.byteLength
      ) as ArrayBuffer
    )
    if (read.parseErrors.length > 0) {
      return empty(rejectedOutcome(read.parseErrors.join(' '), parser))
    }
    if (read.rows.length === 0) {
      return empty(
        rejectedOutcome('The file has a header row but no data rows.', parser)
      )
    }
    seen = { fieldNames: Object.keys(read.rows[0]) }
    const headerErrors = validateArticleTemplateHeaders(read.rows)
    if (headerErrors.length > 0) {
      return empty(rejectedOutcome(headerErrors.join(' '), parser, seen))
    }
    sheetRows = read.rows
  } else {
    parser = 'wordpress-jsonl'
    const sources = selection.files.map((info) => ({
      name: info.name,
      text: info.file.buffer.toString('utf8'),
    }))
    const mapped = mapWordPressExport(sources, {
      fallbackAuthor: options.fallbackAuthor,
    })
    seen = {
      fieldNames:
        mapped.stats.undatedFieldNames.length > 0
          ? mapped.stats.undatedFieldNames
          : firstRecordFieldNames(sources[0]?.text ?? ''),
      stats: wordPressStatCounts(mapped.stats),
    }
    if (mapped.sheetRows.length === 0) {
      return empty(
        rejectedOutcome(
          mapped.stats.notPublished > 0
            ? 'No published posts were found — every post in this export is a draft, private or password-protected.'
            : 'No blog posts were found in these files. Check that the export includes its posts file (posts.jsonl).',
          parser,
          seen
        )
      )
    }
    sheetRows = mapped.sheetRows
  }

  const parsed = parseArticleRows(sheetRows)
  return {
    outcome: parsedOutcome({
      parser,
      validRows: parsed.rows.length,
      invalidRows: parsed.errors.length,
      topErrors: summarizeRowErrors(parsed.errors),
      ...seen,
    }),
    articleParts: splitIntoParts(parsed.rows, MAX_ARTICLE_IMPORT_ROWS),
    rowErrors: parsed.errors,
    wxrPosts: [],
  }
}

export type EnqueueSavedImportResult =
  | { queued: true; jobId: string; threadId: string | null; rows: number }
  | { queued: false; reason: string }

/** Where a retry writes: the field of the pick, unless support names another. */
export interface RetryTarget {
  fieldContextId: string | null
  title: string
  deleted: boolean
}

export const targetOfRecord = (record: ImportSourceRecord): RetryTarget => ({
  fieldContextId: record.fieldContextId,
  title: record.fieldContextTitle,
  deleted: record.fieldDeleted,
})

function refusal(record: ImportSourceRecord, target: RetryTarget): string | null {
  if (!record.requesterUserId) return 'The member who made this pick no longer exists.'
  if (!target.fieldContextId) return 'The field this would go into no longer exists.'
  if (target.deleted) return 'The field this would go into has been deleted.'
  return null
}

/**
 * Queue one part of a re-parsed article import as the member who picked it.
 *
 * Goes through `createArticleImportJob`, so the per-account in-flight cap
 * holds, and the import worker re-checks the member's edit rights on the field
 * before it writes a row — the same two gates a member's own import passes.
 * The member sees it like any import of theirs: in the field's import list,
 * and in a chat thread. Rows are checked with the route's own schema first.
 */
export async function enqueueSavedArticleImport(
  driver: Driver,
  record: ImportSourceRecord,
  rows: ArticleImportRowInput[],
  target: RetryTarget = targetOfRecord(record)
): Promise<EnqueueSavedImportResult> {
  const refused = refusal(record, target)
  if (refused) return { queued: false, reason: refused }
  const invalid = rows.filter((row) => !articleRowSchema.safeParse(row).success)
  if (invalid.length > 0) {
    return {
      queued: false,
      reason: `${invalid.length} rows would be refused by the import route (first: sheet row ${invalid[0].row}).`,
    }
  }
  if (rows.length === 0) return { queued: false, reason: 'No valid rows to queue.' }
  if (rows.length > MAX_ARTICLE_IMPORT_ROWS) {
    return { queued: false, reason: `One import takes ${MAX_ARTICLE_IMPORT_ROWS} rows at most.` }
  }

  const jobId = `import_${randomUUID()}`
  const requesterUserId = record.requesterUserId as string
  const enqueued = await createArticleImportJob(driver, {
    jobId,
    fieldContextId: target.fieldContextId as string,
    requesterUserId,
    rows,
  })
  if (!enqueued.created) {
    return {
      queued: false,
      reason: `The member already has ${enqueued.inFlight} imports running. Wait for those to finish, then run this again.`,
    }
  }
  if (record.fieldContextId) {
    await linkImportSourceJob(driver, {
      uploadId: record.id,
      requesterUserId,
      fieldContextId: record.fieldContextId,
      jobId,
      bySupport: true,
    })
  }
  const threadId = await createArticleImportThread(driver, {
    userId: requesterUserId,
    jobId,
    totalRows: rows.length,
    fieldContextTitle: target.title || null,
  })
  return { queued: true, jobId, threadId, rows: rows.length }
}

/**
 * Import the posts of a saved WordPress .xml export as the member who picked
 * it. This import has no queue: it writes as it goes, in the same batches the
 * dialog sends. Each post's write re-checks the member's edit rights, and a
 * post already in the field is skipped by its key, so running it twice is safe.
 * A post the import route would refuse is left out and counted.
 *
 * The WordPress dialog lets the member change the target field after picking,
 * so the field on the record is where the dialog was opened, not necessarily
 * where they meant the posts to go. Pass `target` when they say otherwise.
 */
export async function importSavedWxrPosts(
  driver: Driver,
  record: ImportSourceRecord,
  allPosts: WxrPostInput[],
  onBatch?: (done: number, total: number) => void,
  target: RetryTarget = targetOfRecord(record)
): Promise<
  | { imported: true; outcomes: WxrPostOutcome[]; refused: number }
  | { imported: false; reason: string }
> {
  const refused = refusal(record, target)
  if (refused) return { imported: false, reason: refused }
  const posts = allPosts.filter((post) => wxrPostInputSchema.safeParse(post).success)
  const outcomes: WxrPostOutcome[] = []
  for (let start = 0; start < posts.length; start += WXR_IMPORT_BATCH_SIZE) {
    outcomes.push(
      ...(await importWxrPosts(
        { driver },
        {
          userId: record.requesterUserId as string,
          fieldContextId: target.fieldContextId as string,
          posts: posts.slice(start, start + WXR_IMPORT_BATCH_SIZE),
        }
      ))
    )
    onBatch?.(outcomes.length, posts.length)
  }
  return { imported: true, outcomes, refused: allPosts.length - posts.length }
}
