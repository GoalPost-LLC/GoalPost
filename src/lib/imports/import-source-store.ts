import type { Driver } from 'neo4j-driver'
import type { BlobStore } from '@/lib/ingest/blob-store'
import { sanitizeDocumentFilename } from '@/lib/ingest/document-blob-key'
import {
  IMPORT_SOURCE_RETENTION_DAYS,
  importSourceContentType,
  type ImportSourceEntry,
  type ImportSourceOutcome,
} from './import-source'

/**
 * Server half of the kept import files (WF-11 step 1b): the
 * `:ImportSourceUpload` record in the graph and the blobs under
 * `import-sources/` in the ingest bucket.
 *
 *   (FieldContext)-[:HAS_IMPORT_UPLOAD]->(ImportSourceUpload)-[:REQUESTED_BY]->(Person)
 *
 * The record is support data, not member-facing content: no GraphQL type, no
 * download route, and nothing reads the blobs except the retry script
 * (`scripts/retry-saved-import.ts`). Both are deleted after
 * `IMPORT_SOURCE_RETENTION_DAYS`.
 */

export const IMPORT_SOURCE_STATUS = {
  /** Registered; the browser is uploading. */
  uploading: 'UPLOADING',
  /** At least one file is in storage. */
  stored: 'STORED',
  /** Nothing in the pick was a source file (a wrong pick, an unreadable zip). */
  noFiles: 'NO_FILES',
  /** The browser reported that no upload succeeded. */
  uploadFailed: 'UPLOAD_FAILED',
} as const
export type ImportSourceStatus =
  (typeof IMPORT_SOURCE_STATUS)[keyof typeof IMPORT_SOURCE_STATUS]

/**
 * Hard bound on kept picks per account per rolling hour, enforced inside the
 * creating write. The `import-source-upload` rate limit fails open when Redis
 * is unreachable; this is the cap that still holds then.
 */
export const MAX_IMPORT_SOURCE_UPLOADS_PER_HOUR = 30

/**
 * Bytes one account may have kept in a rolling day, enforced in the same
 * write. A pick past it is still recorded, without files.
 */
export const MAX_IMPORT_SOURCE_BYTES_PER_DAY = 1024 * 1024 * 1024

const MAX_LINKED_JOBS = 20

export interface ImportSourceFile {
  name: string
  sizeBytes: number
  blobKey: string
  contentType: string
  /** True once the browser reported the upload done. */
  stored: boolean
}

export interface ImportSourcePickedFile {
  name: string
  sizeBytes: number
}

export function buildImportSourceBlobKey(
  uploadId: string,
  index: number,
  filename: string
): string {
  // The index keeps two files of the same name (posts.jsonl from two
  // sub-folders) from sharing a key.
  return `import-sources/${uploadId}/${index}-${sanitizeDocumentFilename(filename)}`
}

export function buildImportSourceFiles(
  uploadId: string,
  files: ImportSourcePickedFile[]
): ImportSourceFile[] {
  return files.map((file, index) => ({
    name: file.name,
    sizeBytes: file.sizeBytes,
    blobKey: buildImportSourceBlobKey(uploadId, index, file.name),
    contentType: importSourceContentType(file.name),
    stored: false,
  }))
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== 'string' || !raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

function parseOutcome(raw: unknown): ImportSourceOutcome | null {
  if (typeof raw !== 'string' || !raw) return null
  try {
    return JSON.parse(raw) as ImportSourceOutcome
  } catch {
    return null
  }
}

/**
 * Record a pick. The caller has already authenticated the requester and
 * checked their edit rights on the field.
 *
 * Returns `created: false` when the account is over its hourly cap, or the
 * field is missing or soft-deleted. `keepFiles: false` means the record was
 * written but the account is over its daily byte allowance, so no file may be
 * uploaded for it.
 */
export async function createImportSourceUpload(
  driver: Driver,
  input: {
    uploadId: string
    fieldContextId: string
    requesterUserId: string
    entry: ImportSourceEntry
    files: ImportSourceFile[]
    picked: ImportSourcePickedFile[]
    outcome: ImportSourceOutcome | null
  }
): Promise<{ created: boolean; keepFiles: boolean }> {
  const totalBytes = input.files.reduce((sum, f) => sum + f.sizeBytes, 0)
  const session = driver.session()
  try {
    const result = await session.executeWrite(async (tx) =>
      tx.run(
        `
        MATCH (u:Person:User {id: $requesterUserId})
        // Lock-forcing write only, as in createArticleImportJob: serializes
        // this account's concurrent picks so the count below cannot be stale.
        SET u.importEnqueueLock = randomUUID()
        WITH u
        CALL {
          WITH u
          MATCH (recent:ImportSourceUpload)-[:REQUESTED_BY]->(u)
          WHERE recent.createdAt > datetime() - duration({hours: 1})
          RETURN count(recent) AS recentCount
        }
        CALL {
          WITH u
          MATCH (day:ImportSourceUpload)-[:REQUESTED_BY]->(u)
          WHERE day.createdAt > datetime() - duration({hours: 24})
          RETURN coalesce(sum(day.totalBytes), 0) AS dayBytes
        }
        WITH u, recentCount, dayBytes + $totalBytes <= $byteCap AS keepFiles
        WHERE recentCount < $cap
        MATCH (c:FieldContext {id: $fieldContextId})
        WHERE c.deletedAt IS NULL
        CREATE (s:ImportSourceUpload {
          id: $uploadId,
          entry: $entry,
          status: CASE WHEN keepFiles AND $fileCount > 0 THEN $uploading ELSE $noFiles END,
          createdAt: datetime(),
          fileCount: CASE WHEN keepFiles THEN toInteger($fileCount) ELSE 0 END,
          totalBytes: CASE WHEN keepFiles THEN toInteger($totalBytes) ELSE 0 END,
          filesJson: CASE WHEN keepFiles THEN $filesJson ELSE '[]' END,
          pickedJson: $pickedJson,
          outcomeJson: $outcomeJson,
          parseStatus: $parseStatus,
          validRows: toInteger($validRows),
          invalidRows: toInteger($invalidRows),
          jobIds: []
        })
        CREATE (c)-[:HAS_IMPORT_UPLOAD]->(s)
        CREATE (s)-[:REQUESTED_BY]->(u)
        RETURN keepFiles
        `,
        {
          uploadId: input.uploadId,
          fieldContextId: input.fieldContextId,
          requesterUserId: input.requesterUserId,
          entry: input.entry,
          uploading: IMPORT_SOURCE_STATUS.uploading,
          noFiles: IMPORT_SOURCE_STATUS.noFiles,
          fileCount: input.files.length,
          totalBytes,
          byteCap: MAX_IMPORT_SOURCE_BYTES_PER_DAY,
          filesJson: JSON.stringify(input.files),
          pickedJson: JSON.stringify(input.picked),
          outcomeJson: input.outcome ? JSON.stringify(input.outcome) : null,
          parseStatus: input.outcome?.status ?? null,
          validRows: input.outcome?.validRows ?? 0,
          invalidRows: input.outcome?.invalidRows ?? 0,
          cap: MAX_IMPORT_SOURCE_UPLOADS_PER_HOUR,
        }
      )
    )
    const record = result.records[0]
    return {
      created: Boolean(record),
      keepFiles: Boolean(record?.get('keepFiles')),
    }
  } finally {
    await session.close()
  }
}

/**
 * The browser's report of which files reached storage. Requester-scoped: a
 * record that is not this person's reads as missing. Taken once: a second
 * report for the same record changes nothing.
 */
export async function markImportSourceFilesStored(
  driver: Driver,
  input: { uploadId: string; requesterUserId: string; storedIndexes: number[] }
): Promise<boolean> {
  const session = driver.session()
  try {
    return await session.executeWrite(async (tx) => {
      const found = await tx.run(
        `
        MATCH (s:ImportSourceUpload {id: $uploadId})-[:REQUESTED_BY]->(:Person {id: $requesterUserId})
        RETURN s.filesJson AS filesJson, s.storedAt IS NOT NULL AS reported
        `,
        { uploadId: input.uploadId, requesterUserId: input.requesterUserId }
      )
      const record = found.records[0]
      if (!record) return false
      if (record.get('reported')) return true
      const stored = new Set(input.storedIndexes)
      const files = parseJsonArray<ImportSourceFile>(
        record.get('filesJson')
      ).map((file, index) => ({ ...file, stored: stored.has(index) }))
      if (files.length === 0) return true
      await tx.run(
        `
        MATCH (s:ImportSourceUpload {id: $uploadId})
        SET s.filesJson = $filesJson,
            s.status = $status,
            s.storedAt = datetime()
        `,
        {
          uploadId: input.uploadId,
          filesJson: JSON.stringify(files),
          status: files.some((file) => file.stored)
            ? IMPORT_SOURCE_STATUS.stored
            : IMPORT_SOURCE_STATUS.uploadFailed,
        }
      )
      return true
    })
  } finally {
    await session.close()
  }
}

/**
 * Note that this pick was queued as an import job. Scoped to the requester
 * and to the field the pick was made for; a mismatch is a silent no-op, so the
 * id cannot be used to probe. `bySupport` stamps a retry made with the script.
 */
export async function linkImportSourceJob(
  driver: Driver,
  input: {
    uploadId: string
    requesterUserId: string
    fieldContextId: string
    jobId: string
    bySupport?: boolean
  }
): Promise<void> {
  const session = driver.session()
  try {
    await session.executeWrite(async (tx) =>
      tx.run(
        `
        MATCH (s:ImportSourceUpload {id: $uploadId})-[:REQUESTED_BY]->(:Person {id: $requesterUserId})
        WHERE EXISTS { (:FieldContext {id: $fieldContextId})-[:HAS_IMPORT_UPLOAD]->(s) }
          AND size(coalesce(s.jobIds, [])) < $maxJobs
          AND NOT $jobId IN coalesce(s.jobIds, [])
        SET s.jobIds = coalesce(s.jobIds, []) + $jobId,
            s.retriedAt = CASE WHEN $bySupport THEN datetime() ELSE s.retriedAt END
        `,
        {
          uploadId: input.uploadId,
          requesterUserId: input.requesterUserId,
          fieldContextId: input.fieldContextId,
          jobId: input.jobId,
          bySupport: input.bySupport ?? false,
          maxJobs: MAX_LINKED_JOBS,
        }
      )
    )
  } finally {
    await session.close()
  }
}

// ---------------------------------------------------------------------------
// Support reads (the retry script). Not requester-scoped: never call these
// from a member-facing route.
// ---------------------------------------------------------------------------

export interface ImportSourceRecord {
  id: string
  entry: ImportSourceEntry
  status: ImportSourceStatus
  createdAt: string
  files: ImportSourceFile[]
  picked: ImportSourcePickedFile[]
  outcome: ImportSourceOutcome | null
  jobIds: string[]
  /** When support last queued this pick with the retry script. */
  retriedAt: string | null
  fieldContextId: string | null
  fieldContextTitle: string
  fieldDeleted: boolean
  requesterUserId: string | null
  requesterName: string
  requesterEmail: string
}

const RECORD_RETURN = `
  RETURN s.id AS id, s.entry AS entry, s.status AS status,
         toString(s.createdAt) AS createdAt,
         s.filesJson AS filesJson, s.pickedJson AS pickedJson,
         s.outcomeJson AS outcomeJson, coalesce(s.jobIds, []) AS jobIds,
         toString(s.retriedAt) AS retriedAt,
         c.id AS fieldContextId, coalesce(c.title, '') AS fieldContextTitle,
         c.deletedAt IS NOT NULL AS fieldDeleted,
         u.id AS requesterUserId,
         coalesce(u.name, trim(coalesce(u.firstName, '') + ' ' + coalesce(u.lastName, '')), '') AS requesterName,
         coalesce(u.email, '') AS requesterEmail
`

type RecordLike = { get(key: string): unknown }

function toRecord(record: RecordLike): ImportSourceRecord {
  return {
    id: String(record.get('id')),
    entry: record.get('entry') as ImportSourceEntry,
    status: record.get('status') as ImportSourceStatus,
    createdAt: String(record.get('createdAt') ?? ''),
    files: parseJsonArray<ImportSourceFile>(record.get('filesJson')),
    picked: parseJsonArray<ImportSourcePickedFile>(record.get('pickedJson')),
    outcome: parseOutcome(record.get('outcomeJson')),
    jobIds: (record.get('jobIds') as string[] | null) ?? [],
    retriedAt: (record.get('retriedAt') as string | null) ?? null,
    fieldContextId: (record.get('fieldContextId') as string | null) ?? null,
    fieldContextTitle: String(record.get('fieldContextTitle') ?? ''),
    fieldDeleted: Boolean(record.get('fieldDeleted')),
    requesterUserId: (record.get('requesterUserId') as string | null) ?? null,
    requesterName: String(record.get('requesterName') ?? ''),
    requesterEmail: String(record.get('requesterEmail') ?? ''),
  }
}

export async function loadImportSourceUpload(
  driver: Driver,
  uploadId: string
): Promise<ImportSourceRecord | null> {
  const session = driver.session()
  try {
    const result = await session.executeRead(async (tx) =>
      tx.run(
        `
        MATCH (s:ImportSourceUpload {id: $uploadId})
        OPTIONAL MATCH (c:FieldContext)-[:HAS_IMPORT_UPLOAD]->(s)
        OPTIONAL MATCH (s)-[:REQUESTED_BY]->(u:Person)
        ${RECORD_RETURN}
        LIMIT 1
        `,
        { uploadId }
      )
    )
    const record = result.records[0]
    return record ? toRecord(record) : null
  } finally {
    await session.close()
  }
}

/** Newest first. `email` narrows to one member. */
export async function listImportSourceUploads(
  driver: Driver,
  options: { limit?: number; email?: string } = {}
): Promise<ImportSourceRecord[]> {
  const session = driver.session()
  try {
    const result = await session.executeRead(async (tx) =>
      tx.run(
        `
        MATCH (s:ImportSourceUpload)
        WHERE $email IS NULL OR EXISTS {
          MATCH (s)-[:REQUESTED_BY]->(who:Person)
          WHERE toLower(coalesce(who.email, '')) = $email
        }
        WITH s ORDER BY s.createdAt DESC LIMIT toInteger($limit)
        OPTIONAL MATCH (c:FieldContext)-[:HAS_IMPORT_UPLOAD]->(s)
        OPTIONAL MATCH (s)-[:REQUESTED_BY]->(u:Person)
        ${RECORD_RETURN}
        ORDER BY s.createdAt DESC
        `,
        {
          limit:
            Number.isInteger(options.limit) && (options.limit as number) > 0
              ? Math.min(options.limit as number, 200)
              : 20,
          email: options.email?.trim().toLowerCase() || null,
        }
      )
    )
    return result.records.map(toRecord)
  } finally {
    await session.close()
  }
}

/** A field's title and whether it is still live, for the retry script. */
export async function loadImportTargetField(
  driver: Driver,
  fieldContextId: string
): Promise<{ id: string; title: string; deleted: boolean } | null> {
  const session = driver.session()
  try {
    const result = await session.executeRead(async (tx) =>
      tx.run(
        `
        MATCH (c:FieldContext {id: $fieldContextId})
        RETURN c.id AS id, coalesce(c.title, '') AS title,
               c.deletedAt IS NOT NULL AS deleted
        LIMIT 1
        `,
        { fieldContextId }
      )
    )
    const record = result.records[0]
    return record
      ? {
          id: String(record.get('id')),
          title: String(record.get('title')),
          deleted: Boolean(record.get('deleted')),
        }
      : null
  } finally {
    await session.close()
  }
}

// ---------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------

/**
 * Delete saved files and their records past the retention window.
 *
 * Blobs first, record second: a record whose blobs could not be deleted is
 * left in place and tried again an hour later, so nothing is orphaned in the
 * bucket and a few stuck records cannot hold up the rest of the sweep. Each
 * failure is logged; a sweep that keeps failing means the 30 days members are
 * told is not being kept. Every key the record minted is deleted, uploaded or
 * not, because an upload can land without the browser ever reporting it.
 */
export async function purgeExpiredImportSources(
  deps: { driver: Driver; blobStore: BlobStore },
  options: {
    retentionDays?: number
    limit?: number
    /** Tests on the shared dev database confine the sweep to their own ids. */
    idPrefix?: string
  } = {}
): Promise<{ purged: number; blobFailures: number }> {
  const retentionDays = options.retentionDays ?? IMPORT_SOURCE_RETENTION_DAYS
  const limit = options.limit ?? 25
  const session = deps.driver.session()
  try {
    const expired = await session.executeRead(async (tx) =>
      tx.run(
        `
        MATCH (s:ImportSourceUpload)
        WHERE s.createdAt < datetime() - duration({days: toInteger($retentionDays)})
          AND ($idPrefix IS NULL OR s.id STARTS WITH $idPrefix)
          AND (s.purgeAttemptedAt IS NULL
               OR s.purgeAttemptedAt < datetime() - duration({hours: 1}))
        RETURN s.id AS id, s.filesJson AS filesJson
        ORDER BY s.createdAt
        LIMIT toInteger($limit)
        `,
        { retentionDays, limit, idPrefix: options.idPrefix ?? null }
      )
    )

    let purged = 0
    let blobFailures = 0
    for (const record of expired.records) {
      const id = String(record.get('id'))
      const files = parseJsonArray<ImportSourceFile>(record.get('filesJson'))
      let failed = false
      for (const file of files) {
        // Only ever our own prefix, whatever the record says.
        if (!file.blobKey?.startsWith(`import-sources/${id}/`)) continue
        try {
          await deps.blobStore.delete(file.blobKey)
        } catch (error) {
          failed = true
          blobFailures++
          console.error(
            `[import-sources] could not delete ${file.blobKey} (${(error as { name?: string })?.name ?? 'error'}); will retry`
          )
        }
      }
      if (failed) {
        await session.executeWrite(async (tx) =>
          tx.run(
            `MATCH (s:ImportSourceUpload {id: $id}) SET s.purgeAttemptedAt = datetime()`,
            { id }
          )
        )
        continue
      }
      await session.executeWrite(async (tx) =>
        tx.run(`MATCH (s:ImportSourceUpload {id: $id}) DETACH DELETE s`, { id })
      )
      purged++
    }
    return { purged, blobFailures }
  } finally {
    await session.close()
  }
}
