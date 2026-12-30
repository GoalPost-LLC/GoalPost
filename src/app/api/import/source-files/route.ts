import { randomUUID } from 'node:crypto'
import { driver } from '@/lib/neo4j/driver'
import { initGraph } from '@/modules/graph'
import { resolveAuthenticatedUserId } from '@/app/api/auth/utils'
import { rateLimit, rateLimited } from '@/lib/auth/rate-limit'
import { loadEditableContext } from '@/lib/imports/article-import-service'
import { IMPORT_FORBIDDEN_MESSAGE } from '@/lib/imports/article-import-queue'
import { importSourceRegisterSchema } from '@/lib/imports/import-source-schema'
import {
  buildImportSourceFiles,
  createImportSourceUpload,
} from '@/lib/imports/import-source-store'
import { resolveIngestBlobStore } from '@/lib/ingest/resolve-blob-store'

/**
 * Keep a copy of the files a member picked in an import dialog (WF-11 step 1b).
 *
 *   POST /api/import/source-files
 *   { fieldContextId, entry, files: [{ name, sizeBytes }], picked, outcome }
 *   → 201 { uploadId, uploads: [{ index, uploadUrl, contentType }] }
 *
 * The browser parses imports itself, so until this existed a pick that failed
 * validation there left nothing on the server to look at or retry. This
 * records the pick (field, member, time, file names and sizes, and what the
 * parser made of it) and mints one short-lived presigned PUT per source file;
 * the browser uploads straight to storage, then reports which files landed
 * (`PATCH /api/import/source-files/<uploadId>`).
 *
 * Same gates as the import itself: authenticated, rate-limited, and the
 * caller must be able to edit the field. Each URL is bound to a server-chosen
 * key, a content type and the exact declared size, which was checked against
 * the import's own limit for that file type; an account is also held to a
 * number of picks an hour and a number of bytes a day. Nothing here is readable by a
 * member afterwards; the bucket is private and there is no download route.
 */

const PRESIGN_TTL_SECONDS = 60 * 5

export async function POST(req: Request) {
  const currentUserId = resolveAuthenticatedUserId(req)
  if (!currentUserId) {
    return Response.json({ error: 'Authentication required' }, { status: 401 })
  }

  const { allowed, retryAfter } = await rateLimit({
    policy: 'import-source-upload',
    key: currentUserId,
  })
  if (!allowed) return rateLimited(retryAfter)

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return Response.json({ error: 'Expected JSON body.' }, { status: 400 })
  }
  const parsed = importSourceRegisterSchema.safeParse(body)
  if (!parsed.success) {
    return Response.json({ error: 'Invalid payload.' }, { status: 400 })
  }

  // Missing and forbidden share one answer, as on the import routes.
  const graph = await initGraph()
  const context = await loadEditableContext(
    graph,
    currentUserId,
    parsed.data.fieldContextId
  )
  if (!context.found || !context.allowed) {
    return Response.json(
      { error: IMPORT_FORBIDDEN_MESSAGE, reason: 'forbidden' },
      { status: 403 }
    )
  }

  const uploadId = `importsrc_${randomUUID()}`
  const files = buildImportSourceFiles(uploadId, parsed.data.files)

  // Mint the URLs before writing the record, so a storage outage leaves no
  // record promising files that can never arrive.
  let uploads: { index: number; uploadUrl: string; contentType: string }[] = []
  let storageDown = false
  try {
    const store = resolveIngestBlobStore()
    uploads = await Promise.all(
      files.map(async (file, index) => ({
        index,
        contentType: file.contentType,
        uploadUrl: await store.presignPut({
          key: file.blobKey,
          contentType: file.contentType,
          contentLength: file.sizeBytes,
          ttlSeconds: PRESIGN_TTL_SECONDS,
        }),
      }))
    )
  } catch (error) {
    console.error('[import/source-files] failed to mint upload URLs:', error)
    storageDown = true
    uploads = []
  }

  // With storage down the pick is still recorded: names, sizes and the parse
  // outcome are most of what support needs.
  const { created, keepFiles } = await createImportSourceUpload(driver, {
    uploadId,
    fieldContextId: parsed.data.fieldContextId,
    requesterUserId: currentUserId,
    entry: parsed.data.entry,
    files: storageDown ? [] : files,
    picked: parsed.data.picked,
    outcome: parsed.data.outcome,
  })
  if (!created) {
    return Response.json(
      { error: 'Too many requests. Try again shortly.', reason: 'cap' },
      { status: 429 }
    )
  }

  // Over the account's daily allowance: recorded, but nothing to upload.
  if (!keepFiles) uploads = []

  return Response.json(
    { uploadId, uploads, expiresInSeconds: PRESIGN_TTL_SECONDS },
    { status: 201, headers: { 'Cache-Control': 'private, no-store' } }
  )
}
