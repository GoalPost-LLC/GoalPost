import { z } from 'zod'
import {
  ARTICLE_EMAIL_SHAPE,
  ARTICLE_FIELD_LIMITS,
  MAX_ARTICLE_IMPORT_ROWS,
} from './article-import'

/**
 * What `POST /api/import/articles` accepts. Moved out of the route unchanged
 * so the support retry (`import-source-retry.ts`) validates rows with the very
 * schema a member's own import passes.
 */

export const articleRowSchema = z.object({
  row: z.number().int().min(2),
  title: z.string().trim().min(1).max(ARTICLE_FIELD_LIMITS.title),
  author: z.string().trim().min(1).max(ARTICLE_FIELD_LIMITS.author),
  authorEmail: z
    .string()
    .trim()
    .regex(ARTICLE_EMAIL_SHAPE, 'Invalid author email.')
    .max(ARTICLE_FIELD_LIMITS.authorEmail)
    .optional(),
  date: z.string().trim().min(1).max(ARTICLE_FIELD_LIMITS.date),
  url: z.string().trim().min(1).max(ARTICLE_FIELD_LIMITS.url),
  pulseType: z.enum(['GoalPulse', 'ResourcePulse', 'StoryPulse']),
  description: z
    .string()
    .trim()
    .max(ARTICLE_FIELD_LIMITS.description)
    .optional(),
  // GOAL-355 — optional by construction: a sheet in the pre-GOAL-355 format
  // submits neither key and validates exactly as it did before.
  // No `.min(1)`: an empty string is tolerated here exactly as `description`
  // tolerates one, so a client sending `resourceType: ''` cannot 400 the whole
  // batch over a cell the preview would simply have treated as absent.
  resourceType: z
    .string()
    .trim()
    .max(ARTICLE_FIELD_LIMITS.resourceType)
    .optional(),
  sourceUrl: z
    .string()
    .trim()
    .max(ARTICLE_FIELD_LIMITS.sourceUrl)
    .optional(),
})

export const articleImportSchema = z.object({
  fieldContextId: z.string().trim().min(1),
  // The kept copy of the files these rows were read from (WF-11 step 1b), so
  // support can tell which pick became which job. Optional and never trusted:
  // the link is written only onto the caller's own record.
  sourceUploadId: z
    .string()
    .regex(/^importsrc_[0-9a-f-]{36}$/)
    .nullish(),
  rows: z
    .array(articleRowSchema)
    .min(1, 'At least one row is required.')
    .max(
      MAX_ARTICLE_IMPORT_ROWS,
      `A single import is capped at ${MAX_ARTICLE_IMPORT_ROWS} rows — split larger sheets into batches.`
    ),
})
