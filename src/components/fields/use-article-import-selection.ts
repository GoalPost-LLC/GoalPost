'use client'

import { useCallback, useMemo, useRef, useState } from 'react'
import {
  MAX_ARTICLE_IMPORT_ROWS,
  parseArticleRows,
  validateArticleTemplateHeaders,
  type ArticleImportRowInput,
  type ArticleRowError,
} from '@/lib/imports/article-import'
import { parseSpreadsheetArrayBuffer } from '@/lib/imports/article-sheet-parser'
import {
  describeZipFailure,
  expandZipFiles,
} from '@/lib/imports/expand-zip-files'
import {
  firstRecordFieldNames,
  parsedOutcome,
  rejectedOutcome,
  summarizeRowErrors,
  wordPressStatCounts,
  type ImportSourceEntry,
  type ImportSourceOutcome,
} from '@/lib/imports/import-source'
import { keepImportSourceFiles } from '@/lib/imports/keep-import-source-files'
import {
  mapWordPressExport,
  selectArticleImportFiles,
  splitIntoParts,
  type WordPressExportStats,
  type WordPressSourceFile,
} from '@/lib/imports/wordpress-jsonl'

/**
 * What the member picked in the article import modal, read and validated in
 * the browser and held until they confirm (WF-11 step 1–2).
 *
 * A pick is either one spreadsheet or a WordPress export (a folder, or its
 * `.jsonl` files). Both end as the same `ArticleImportRowInput` rows, so
 * everything after the preview — the queue, the worker — cannot tell them
 * apart. More rows than one import takes are split into parts the member
 * imports one at a time, each through the same confirm step.
 *
 * Every pick is also kept (WF-11 step 1b): once it has been read, its source
 * files and what the parser made of them are sent to private storage in the
 * background, whether or not anything was valid. That never changes what is
 * read or shown here.
 */

export interface WordPressPickSummary {
  stats: WordPressExportStats
  /** Picked files that were never opened — pages, comments, media. */
  ignoredFiles: number
}

const READ_FAILED = 'The file could not be read — pick it again and retry.'

/** "my-export" for a folder pick, the file name for a single file. */
function describePick(files: File[], read: File[]): string {
  const folder = files[0]?.webkitRelativePath?.split('/')[0]
  if (folder) return folder
  const zips = files.filter((file) => /\.zip$/i.test(file.name))
  if (zips.length === 1) return zips[0].name
  return read.map((file) => file.name).join(', ')
}

export function useArticleImportSelection({
  fieldContextId,
}: {
  fieldContextId: string
}) {
  const [hasPreview, setHasPreview] = useState(false)
  const [isReading, setIsReading] = useState(false)
  const [sourceName, setSourceName] = useState('')
  const [validRows, setValidRows] = useState<ArticleImportRowInput[]>([])
  const [rowErrors, setRowErrors] = useState<ArticleRowError[]>([])
  const [pickError, setPickError] = useState<string | null>(null)
  const [partIndex, setPartIndex] = useState(0)
  const [wordPress, setWordPress] = useState<WordPressPickSummary | null>(null)
  // Kept so the rows can be rebuilt when the member names a fallback author.
  const [wordPressSources, setWordPressSources] = useState<
    WordPressSourceFile[]
  >([])

  // The id of the kept copy of the current pick, once it has been recorded.
  const sourceUploadIdRef = useRef<string | null>(null)
  const pickCountRef = useRef(0)

  const parts = useMemo(
    () => splitIntoParts(validRows, MAX_ARTICLE_IMPORT_ROWS),
    [validRows]
  )
  const rowsToImport = parts[partIndex] ?? []

  const showRows = useCallback((sheetRows: Record<string, string>[]) => {
    const parsed = parseArticleRows(sheetRows)
    setValidRows(parsed.rows)
    setRowErrors(parsed.errors)
    setPartIndex(0)
    setHasPreview(true)
    return parsed
  }, [])

  const selectFiles = useCallback(
    async (chosen: File[], entry: ImportSourceEntry = 'articles') => {
      if (chosen.length === 0) return
      setPickError(null)

      // What gets kept for support once the pick has been read. `reject`
      // shows the message exactly as before and notes it for the record.
      // Building the record is fenced off (`note`): it must never be the
      // reason a pick that read fine shows an error.
      let read: File[] = chosen
      let outcome: ImportSourceOutcome | null = null
      const note = (build: () => ImportSourceOutcome) => {
        try {
          outcome = build()
        } catch {
          outcome = null
        }
      }
      const reject = (
        message: string,
        parser: ImportSourceOutcome['parser'] = 'none',
        extra: Parameters<typeof rejectedOutcome>[2] = {}
      ) => {
        note(() => rejectedOutcome(message, parser, extra))
        setPickError(message)
      }
      const pick = ++pickCountRef.current
      sourceUploadIdRef.current = null

      setIsReading(true)
      try {
        // A .zip is opened here, so the export can be picked as downloaded.
        let picked: File[]
        try {
          picked = await expandZipFiles(chosen)
        } catch (error) {
          reject(describeZipFailure(error))
          return
        }
        read = picked

        const selection = selectArticleImportFiles(picked)
        if (selection.kind === 'error') {
          reject(selection.message)
          return
        }

        if (selection.kind === 'sheet') {
          const { rows: sheetRows, parseErrors } = parseSpreadsheetArrayBuffer(
            await selection.file.arrayBuffer()
          )
          if (parseErrors.length > 0) {
            reject(parseErrors.join(' '), 'sheet')
            return
          }
          if (sheetRows.length === 0) {
            reject('The file has a header row but no data rows.', 'sheet')
            return
          }
          const fieldNames = Object.keys(sheetRows[0])
          const headerErrors = validateArticleTemplateHeaders(sheetRows)
          if (headerErrors.length > 0) {
            reject(headerErrors.join(' '), 'sheet', { fieldNames })
            return
          }
          setWordPress(null)
          setWordPressSources([])
          setSourceName(selection.file.name)
          const parsed = showRows(sheetRows)
          // Read and shown: from here only the file that was read is kept.
          read = [selection.file]
          note(() =>
            parsedOutcome({
              parser: 'sheet',
              validRows: parsed.rows.length,
              invalidRows: parsed.errors.length,
              topErrors: summarizeRowErrors(parsed.errors),
              fieldNames,
            })
          )
          return
        }

        const sources = await Promise.all(
          selection.files.map(async (file) => ({
            name: file.name,
            text: await file.text(),
          }))
        )
        const { sheetRows, stats } = mapWordPressExport(sources)
        // The files that were read are the ones kept, nothing else picked.
        read = selection.files
        // For the record only: what this export calls its fields.
        let seen: { fieldNames: string[]; stats: Record<string, number> } = {
          fieldNames: [],
          stats: {},
        }
        try {
          seen = {
            fieldNames:
              stats.undatedFieldNames.length > 0
                ? stats.undatedFieldNames
                : firstRecordFieldNames(sources[0]?.text ?? ''),
            stats: wordPressStatCounts(stats),
          }
        } catch {
          // The record goes without them.
        }
        if (sheetRows.length === 0) {
          reject(
            stats.notPublished > 0
              ? 'No published posts were found — every post in this export is a draft, private or password-protected.'
              : 'No blog posts were found in these files. Check that the export includes its posts file (posts.jsonl).',
            'wordpress-jsonl',
            seen
          )
          return
        }
        setWordPress({ stats, ignoredFiles: selection.ignoredCount })
        setWordPressSources(sources)
        setSourceName(describePick(chosen, selection.files))
        const parsed = showRows(sheetRows)
        note(() =>
          parsedOutcome({
            parser: 'wordpress-jsonl',
            validRows: parsed.rows.length,
            invalidRows: parsed.errors.length,
            topErrors: summarizeRowErrors(parsed.errors),
            ...seen,
          })
        )
      } catch {
        reject(READ_FAILED)
      } finally {
        setIsReading(false)
        void keepImportSourceFiles({
          fieldContextId,
          entry,
          files: read,
          picked: chosen,
          outcome: outcome ?? rejectedOutcome(READ_FAILED),
        }).then((id) => {
          // Only for the pick still on screen.
          if (pick === pickCountRef.current) sourceUploadIdRef.current = id
        })
      }
    },
    [fieldContextId, showRows]
  )

  /**
   * The id of the kept copy of this pick, or null when it is not recorded
   * (yet). Read, never awaited: confirming an import must not wait on it.
   */
  const getSourceUploadId = useCallback(() => sourceUploadIdRef.current, [])

  /** Name the author for WordPress posts whose export does not say. */
  const applyFallbackAuthor = useCallback(
    (fallbackAuthor: string) => {
      if (wordPressSources.length === 0) return
      const { sheetRows, stats } = mapWordPressExport(wordPressSources, {
        fallbackAuthor,
      })
      setWordPress((current) => (current ? { ...current, stats } : current))
      showRows(sheetRows)
    },
    [showRows, wordPressSources]
  )

  const backToPick = useCallback(() => {
    setPickError(null)
    setHasPreview(false)
  }, [])

  const reset = useCallback(() => {
    setHasPreview(false)
    setSourceName('')
    setValidRows([])
    setRowErrors([])
    setPickError(null)
    setPartIndex(0)
    setWordPress(null)
    setWordPressSources([])
  }, [])

  return {
    hasPreview,
    isReading,
    sourceName,
    validRows,
    rowErrors,
    pickError,
    parts,
    partIndex,
    setPartIndex,
    rowsToImport,
    wordPress,
    selectFiles,
    getSourceUploadId,
    applyFallbackAuthor,
    backToPick,
    reset,
  }
}
