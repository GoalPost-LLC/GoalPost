import { initGraph } from '@/modules/graph'
import { driver } from '@/lib/neo4j/driver'
import { resolveAuthenticatedUserId } from '@/app/api/auth/utils'
import { rateLimit, rateLimited } from '@/lib/auth/rate-limit'
import { loadEditableContext } from '@/lib/imports/article-import-service'
import {
  summarizeWxrOutcomes,
  wxrImportRequestSchema,
} from '@/lib/imports/wxr/wxr-import'
import { importWxrPosts, WXR_FORBIDDEN_MESSAGE } from '@/lib/imports/wxr/wxr-import-service'

/**
 * ADR-023 — import a WordPress export (WXR) into a FieldContext.
 *
 *   POST /api/import/wordpress
 *   { fieldContextId, posts: WxrPostInput[] }   (at most WXR_IMPORT_BATCH_SIZE)
 *   → 200 { summary, outcomes }
 *
 * The browser reads the export, picks the published posts and sends them in
 * small batches, the same shape as the contact import (WF-14): a whole blog
 * would not fit in one request body, and each batch is graph writes only, so
 * it stays well inside the duration budget. This route authenticates,
 * rate-limits, re-validates every post, gates on edit rights to the field and
 * re-plans every post from its HTML — nothing the browser computed (the
 * split, the text) is trusted. Re-sending a batch is safe: a post already in
 * the field is skipped by its key.
 */
export const maxDuration = 300

/** Refuse oversized bodies before parsing them (Vercel's own cap is 4.5 MB). */
const MAX_BODY_BYTES = 4_400_000

export async function POST(req: Request) {
  const currentUserId = resolveAuthenticatedUserId(req)
  if (!currentUserId) {
    return Response.json({ error: 'Authentication required' }, { status: 401 })
  }

  const { allowed, retryAfter } = await rateLimit({ policy: 'wordpress-import', key: currentUserId })
  if (!allowed) return rateLimited(retryAfter)

  const declaredLength = Number(req.headers.get('content-length') ?? 0)
  if (declaredLength > MAX_BODY_BYTES) {
    return Response.json({ error: 'This batch is too large — send fewer posts at a time.' }, { status: 413 })
  }

  let body: unknown
  try {
    const raw = await req.text()
    if (raw.length > MAX_BODY_BYTES) {
      return Response.json({ error: 'This batch is too large — send fewer posts at a time.' }, { status: 413 })
    }
    body = JSON.parse(raw)
  } catch {
    return Response.json({ error: 'Expected JSON body.' }, { status: 400 })
  }

  const parsed = wxrImportRequestSchema.safeParse(body)
  if (!parsed.success) {
    return Response.json({ error: 'Invalid import payload.' }, { status: 400 })
  }

  try {
    const graph = await initGraph()
    // Missing and forbidden share one answer so the route cannot be used to
    // probe for fields in other people's Spaces. Each post's write re-checks.
    const context = await loadEditableContext(graph, currentUserId, parsed.data.fieldContextId)
    if (!context.found || !context.allowed) {
      return Response.json({ error: WXR_FORBIDDEN_MESSAGE, reason: 'forbidden' }, { status: 403 })
    }

    const outcomes = await importWxrPosts(
      { driver },
      { userId: currentUserId, fieldContextId: parsed.data.fieldContextId, posts: parsed.data.posts }
    )
    return Response.json({ summary: summarizeWxrOutcomes(outcomes), outcomes })
  } catch (error) {
    const code = (error as { code?: string })?.code ?? 'unknown'
    console.error(`[wordpress-import] request failed (${code})`)
    return Response.json({ error: 'The import could not reach the database — please try again.' }, { status: 503 })
  }
}
