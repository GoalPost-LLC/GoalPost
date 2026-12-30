import { driver } from '@/lib/neo4j/driver'
import { resolveAuthenticatedUserId } from '@/app/api/auth/utils'
import { importSourceStoredSchema } from '@/lib/imports/import-source-schema'
import { markImportSourceFilesStored } from '@/lib/imports/import-source-store'

/**
 * Step 2 of keeping an import's files: the browser says which uploads landed.
 *
 *   PATCH /api/import/source-files/<uploadId>
 *   { storedIndexes: number[] }   → 200 { ok: true }
 *
 * Scoped to the member who made the pick. Someone else's id, or one that does
 * not exist, answers the same 404.
 */
export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ uploadId: string }> }
) {
  const currentUserId = resolveAuthenticatedUserId(req)
  if (!currentUserId) {
    return Response.json({ error: 'Authentication required' }, { status: 401 })
  }

  const { uploadId } = await params
  let body: unknown
  try {
    body = await req.json()
  } catch {
    return Response.json({ error: 'Expected JSON body.' }, { status: 400 })
  }
  const parsed = importSourceStoredSchema.safeParse(body)
  if (!parsed.success || !/^importsrc_[0-9a-f-]{36}$/.test(uploadId)) {
    return Response.json({ error: 'Invalid payload.' }, { status: 400 })
  }

  const found = await markImportSourceFilesStored(driver, {
    uploadId,
    requesterUserId: currentUserId,
    storedIndexes: parsed.data.storedIndexes,
  })
  if (!found) return Response.json({ error: 'Not found.' }, { status: 404 })
  return Response.json({ ok: true })
}
