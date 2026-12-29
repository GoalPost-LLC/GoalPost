import { chatApiAuthHeaders } from '@/lib/simulation/conversation-thread-client'
import {
  MAX_IMPORT_SOURCE_NAME_CHARS,
  MAX_IMPORT_SOURCE_PICKED_NAMES,
  selectImportSourceFiles,
  stripControlChars,
  type ImportSourceEntry,
  type ImportSourceOutcome,
} from './import-source'

/**
 * Browser half of keeping an import's files (WF-11 step 1b): record the pick,
 * upload its source files straight to storage, report which landed.
 *
 * Best-effort by contract. This runs beside the import, never in front of it:
 * nothing here throws, nothing is shown to the member, and an import works
 * exactly the same when every request in this file fails.
 */

const UPLOADS_AT_ONCE = 3

const baseName = (path: string) => path.replace(/^.*[\\/]/, '')
/** Clipped from the stem, so a long name keeps the extension it is judged by. */
function clipName(name: string): string {
  const base = stripControlChars(baseName(name)).trim() || 'file'
  if (base.length <= MAX_IMPORT_SOURCE_NAME_CHARS) return base
  const ext = /\.[A-Za-z0-9]{1,8}$/.exec(base)?.[0] ?? ''
  return base.slice(0, MAX_IMPORT_SOURCE_NAME_CHARS - ext.length) + ext
}

/** Picks already kept in this page's lifetime, so a re-pick is not re-sent. */
const keptPicks = new Map<string, Promise<string | null>>()

function pickSignature(
  fieldContextId: string,
  entry: ImportSourceEntry,
  files: File[]
): string {
  return [
    fieldContextId,
    entry,
    ...files.map((file) => `${file.name}:${file.size}:${file.lastModified}`),
  ].join('|')
}

async function putFile(url: string, contentType: string, file: File) {
  try {
    const res = await fetch(url, {
      method: 'PUT',
      body: file,
      headers: { 'Content-Type': contentType },
    })
    return res.ok
  } catch {
    return false
  }
}

async function registerAndUpload(
  input: KeepImportSourceInput,
  onNothingStored: () => void
): Promise<{
  uploadId: string | null
  finished: Promise<void>
}> {
  const kept = selectImportSourceFiles(input.files)
  const authHeaders = await chatApiAuthHeaders()
  const res = await fetch('/api/import/source-files', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...authHeaders },
    body: JSON.stringify({
      fieldContextId: input.fieldContextId,
      entry: input.entry,
      files: kept.map((file) => ({
        name: clipName(file.name),
        sizeBytes: file.size,
      })),
      picked: input.picked
        .slice(0, MAX_IMPORT_SOURCE_PICKED_NAMES)
        .map((file) => ({ name: clipName(file.name), sizeBytes: file.size })),
      outcome: input.outcome,
    }),
  })
  if (!res.ok) return { uploadId: null, finished: Promise.resolve() }
  const body = (await res.json()) as {
    uploadId: string
    uploads: { index: number; uploadUrl: string; contentType: string }[]
  }
  if (body.uploads.length === 0) {
    return { uploadId: body.uploadId, finished: Promise.resolve() }
  }

  const finished = (async () => {
    const stored: number[] = []
    const queue = [...body.uploads]
    await Promise.all(
      Array.from({ length: UPLOADS_AT_ONCE }, async () => {
        for (let next = queue.shift(); next; next = queue.shift()) {
          const file = kept[next.index]
          if (file && (await putFile(next.uploadUrl, next.contentType, file))) {
            stored.push(next.index)
          }
        }
      })
    )
    // Every upload failed: let the same pick be tried again later.
    if (stored.length === 0) onNothingStored()
    await fetch(
      `/api/import/source-files/${encodeURIComponent(body.uploadId)}`,
      {
        method: 'PATCH',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          ...(await chatApiAuthHeaders()),
        },
        body: JSON.stringify({ storedIndexes: stored.sort((a, b) => a - b) }),
      }
    )
  })().catch(() => undefined)

  return { uploadId: body.uploadId, finished }
}

export interface KeepImportSourceInput {
  fieldContextId: string
  entry: ImportSourceEntry
  /** The files the import looked at, after any .zip was opened. */
  files: File[]
  /** What the member chose, as chosen — recorded by name and size only. */
  picked: File[]
  outcome: ImportSourceOutcome
}

/**
 * Keep a copy of this pick. Resolves to the record's id as soon as the pick is
 * recorded (the uploads carry on behind it), or `null` when it could not be.
 */
export function keepImportSourceFiles(
  input: KeepImportSourceInput
): Promise<string | null> {
  const signature = pickSignature(input.fieldContextId, input.entry, input.picked)
  const already = keptPicks.get(signature)
  if (already) return already

  const uploadId = registerAndUpload(input, () => keptPicks.delete(signature))
    .then((result) => result.uploadId)
    .catch(() => null)
    .then((id) => {
      // A pick that could not be recorded may be tried again.
      if (id === null) keptPicks.delete(signature)
      return id
    })
  keptPicks.set(signature, uploadId)
  return uploadId
}

/** For tests: forget which picks were kept. */
export function resetKeptImportSources() {
  keptPicks.clear()
}
