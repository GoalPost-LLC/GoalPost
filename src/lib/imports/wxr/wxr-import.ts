import { z } from 'zod'

/**
 * WordPress (WXR) import — shared types, limits and the defaults ADR-023 names.
 * Client-safe: imported by the browser parser, the modal and the route.
 *
 * Every default JD has not decided yet lives in WXR_IMPORT_DEFAULTS or the
 * constants beside it, so changing one is a one-line edit.
 */

export interface WxrImportOptions {
  /** Import published pages as well as posts. Off by default. */
  includePages: boolean
}

export const WXR_IMPORT_DEFAULTS: WxrImportOptions = { includePages: false }

/** Largest export the browser will read. WordPress splits bigger sites into several files. */
export const MAX_WXR_FILE_BYTES = 100 * 1024 * 1024

/** Posts per request. Each post is one write transaction (plus one for its series). */
export const WXR_IMPORT_BATCH_SIZE = 10

/**
 * Rough ceiling on one request's JSON, kept well under Vercel's 4.5 MB body
 * limit. The browser closes a batch early when the next post would pass it.
 */
export const WXR_BATCH_MAX_BYTES = 2_500_000

/** One post's HTML, after inline `data:` images are dropped. Bigger posts are reported, not sent. */
export const MAX_WXR_POST_HTML_CHARS = 2_000_000

/** Mirrors MAX_SERIES_PARTS in `pulse-series/series-store.ts` (server-only); a test keeps them equal. */
export const MAX_WXR_SERIES_PARTS = 200

export const MAX_WXR_KEY_LENGTH = 2048
export const MAX_WXR_TITLE_CHARS = 300
export const MAX_WXR_TERMS = 50
export const MAX_WXR_TERM_CHARS = 200
/** Raw title, link and author limits on the wire (the parser clips to these). */
export const MAX_WXR_SOURCE_TITLE_CHARS = 2000
export const MAX_WXR_LINK_CHARS = 2048
export const MAX_WXR_AUTHOR_CHARS = 200

/** The pulse type an imported post becomes, and its `resourceType` (ADR-023). */
export const WXR_PULSE_TYPE = 'ResourcePulse' as const
export const WXR_RESOURCE_TYPE = 'blog post'

export const WXR_SPLIT = {
  /** A post whose text is shorter than this stays one pulse, headings or not. */
  minCharsToSplit: 3000,
  /** A section shorter than this is folded into the part before it. */
  minPartChars: 600,
  /** No pulse body is longer than this; a longer section continues in the next part. */
  maxPartChars: 15000,
} as const

export type WxrSkipReason =
  | 'page'
  | 'attachment'
  | 'nav_menu_item'
  | 'other_type'
  | 'draft'
  | 'private'
  | 'scheduled'
  | 'trash'
  | 'other_status'
  | 'password'
  | 'empty'
  | 'no_key'
  | 'duplicate'
  | 'too_large'

export const WXR_SKIP_LABELS: Record<WxrSkipReason, string> = {
  page: 'Pages',
  attachment: 'Media attachments',
  nav_menu_item: 'Menu items',
  other_type: 'Other content types',
  draft: 'Drafts and pending posts',
  private: 'Private posts',
  scheduled: 'Scheduled posts',
  trash: 'Trashed posts',
  other_status: 'Posts with another status',
  password: 'Password-protected posts',
  empty: 'Empty posts',
  no_key: 'Posts with no id',
  duplicate: 'Repeated in the file',
  too_large: 'Too large to import',
}

/** One selected post, as the browser sends it and the route re-validates it. */
export interface WxrPostInput {
  key: string
  postType: 'post' | 'page'
  title: string
  link: string
  contentHtml: string
  publishedAt: string | null
  authorName: string | null
  categories: string[]
  tags: string[]
}

const term = z.string().trim().max(MAX_WXR_TERM_CHARS)

export const wxrPostInputSchema = z
  .object({
    key: z.string().trim().min(1).max(MAX_WXR_KEY_LENGTH),
    postType: z.enum(['post', 'page']),
    title: z.string().max(MAX_WXR_SOURCE_TITLE_CHARS),
    link: z.string().trim().max(MAX_WXR_LINK_CHARS),
    contentHtml: z.string().max(MAX_WXR_POST_HTML_CHARS),
    publishedAt: z.string().datetime().nullable(),
    authorName: z.string().trim().max(MAX_WXR_AUTHOR_CHARS).nullable(),
    categories: z.array(term).max(MAX_WXR_TERMS),
    tags: z.array(term).max(MAX_WXR_TERMS),
  })
  .strict()

export const wxrImportRequestSchema = z
  .object({
    fieldContextId: z.string().trim().min(1).max(200),
    posts: z
      .array(wxrPostInputSchema)
      .min(1, 'At least one post is required.')
      .max(WXR_IMPORT_BATCH_SIZE, `Send at most ${WXR_IMPORT_BATCH_SIZE} posts per request.`),
  })
  .strict()

export type WxrPostStatus = 'imported' | 'skipped_existing' | 'failed'

export interface WxrPostOutcome {
  key: string
  title: string
  status: WxrPostStatus
  /** Pulses this post became (or already was). */
  parts: number
  /** True when its parts are linked as a series. */
  series: boolean
  message?: string
}

export interface WxrImportSummary {
  imported: number
  split: number
  pulses: number
  alreadyImported: number
  failed: number
}

export function summarizeWxrOutcomes(outcomes: WxrPostOutcome[]): WxrImportSummary {
  const summary: WxrImportSummary = { imported: 0, split: 0, pulses: 0, alreadyImported: 0, failed: 0 }
  for (const outcome of outcomes) {
    if (outcome.status === 'imported') {
      summary.imported++
      summary.pulses += outcome.parts
      if (outcome.parts > 1) summary.split++
    } else if (outcome.status === 'skipped_existing') {
      summary.alreadyImported++
    } else {
      summary.failed++
    }
  }
  return summary
}
