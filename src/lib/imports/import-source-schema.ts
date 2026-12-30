import { z } from 'zod'
import {
  IMPORT_OUTCOME_LIMITS,
  IMPORT_SOURCE_ENTRIES,
  IMPORT_SOURCE_PARSERS,
  MAX_IMPORT_SOURCE_FILES,
  MAX_IMPORT_SOURCE_NAME_CHARS,
  MAX_IMPORT_SOURCE_PICKED_NAMES,
  MAX_IMPORT_SOURCE_TOTAL_BYTES,
  importSourceFileCap,
} from './import-source'

/**
 * What `/api/import/source-files` accepts. Everything a browser reports about
 * a pick is bounded here: it is stored as support data and printed by the
 * retry script, so it must not be a way to park arbitrary text in the graph.
 */

/**
 * No control characters, in anything. The retry script prints these strings
 * to a support person's terminal, where an escape sequence could rewrite the
 * lines around it.
 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/
const text = (max: number) =>
  z
    .string()
    .max(max)
    .refine((value) => !CONTROL_CHARS.test(value), 'Control characters.')

const fileName = text(MAX_IMPORT_SOURCE_NAME_CHARS).refine(
  (value) => value.trim().length > 0,
  'Empty name.'
)
const count = z.number().int().min(0).max(10_000_000)

export const importSourceOutcomeSchema = z.object({
  status: z.enum(['parsed', 'rejected']),
  parser: z.enum(IMPORT_SOURCE_PARSERS),
  validRows: count,
  invalidRows: count,
  message: text(IMPORT_OUTCOME_LIMITS.errorChars).nullable(),
  topErrors: z
    .array(
      z.object({
        message: text(IMPORT_OUTCOME_LIMITS.errorChars),
        count,
      })
    )
    .max(IMPORT_OUTCOME_LIMITS.topErrors),
  fieldNames: z
    .array(text(IMPORT_OUTCOME_LIMITS.fieldNameChars))
    .max(IMPORT_OUTCOME_LIMITS.fieldNames),
  stats: z
    .record(text(40), count)
    .refine(
      (stats) => Object.keys(stats).length <= IMPORT_OUTCOME_LIMITS.stats,
      'Too many stats.'
    ),
})

const pickedFile = z.object({
  name: fileName,
  sizeBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
})

/** A file to keep: a source file an import reads, within that import's limit. */
const keptFile = z
  .object({ name: fileName, sizeBytes: z.number().int().min(1) })
  .refine((file) => importSourceFileCap(file.name) > 0, {
    message: 'Not a file an import reads.',
  })
  .refine((file) => file.sizeBytes <= importSourceFileCap(file.name), {
    message: 'Larger than the import limit for this file type.',
  })

export const importSourceRegisterSchema = z.object({
  fieldContextId: z.string().trim().min(1).max(200),
  entry: z.enum(IMPORT_SOURCE_ENTRIES),
  files: z
    .array(keptFile)
    .max(MAX_IMPORT_SOURCE_FILES)
    .refine(
      (files) =>
        files.reduce((sum, file) => sum + file.sizeBytes, 0) <=
        MAX_IMPORT_SOURCE_TOTAL_BYTES,
      'The files are larger than one import reads.'
    ),
  picked: z.array(pickedFile).max(MAX_IMPORT_SOURCE_PICKED_NAMES),
  outcome: importSourceOutcomeSchema.nullable(),
})

export const importSourceStoredSchema = z.object({
  storedIndexes: z
    .array(z.number().int().min(0).max(MAX_IMPORT_SOURCE_FILES - 1))
    .max(MAX_IMPORT_SOURCE_FILES),
})
