'use client'

import { useCallback, useMemo, useState } from 'react'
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

export function useArticleImportSelection() {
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
  }, [])

  const selectFiles = useCallback(
    async (chosen: File[]) => {
      if (chosen.length === 0) return
      setPickError(null)

      setIsReading(true)
      try {
        // A .zip is opened here, so the export can be picked as downloaded.
        let picked: File[]
        try {
          picked = await expandZipFiles(chosen)
        } catch (error) {
          setPickError(describeZipFailure(error))
          return
        }

        const selection = selectArticleImportFiles(picked)
        if (selection.kind === 'error') {
          setPickError(selection.message)
          return
        }

        if (selection.kind === 'sheet') {
          const { rows: sheetRows, parseErrors } = parseSpreadsheetArrayBuffer(
            await selection.file.arrayBuffer()
          )
          if (parseErrors.length > 0) {
            setPickError(parseErrors.join(' '))
            return
          }
          if (sheetRows.length === 0) {
            setPickError('The file has a header row but no data rows.')
            return
          }
          const headerErrors = validateArticleTemplateHeaders(sheetRows)
          if (headerErrors.length > 0) {
            setPickError(headerErrors.join(' '))
            return
          }
          setWordPress(null)
          setWordPressSources([])
          setSourceName(selection.file.name)
          showRows(sheetRows)
          return
        }

        const sources = await Promise.all(
          selection.files.map(async (file) => ({
            name: file.name,
            text: await file.text(),
          }))
        )
        const { sheetRows, stats } = mapWordPressExport(sources)
        if (sheetRows.length === 0) {
          setPickError(
            stats.notPublished > 0
              ? 'No published posts were found — every post in this export is a draft, private or password-protected.'
              : 'No blog posts were found in these files. Check that the export includes its posts file (posts.jsonl).'
          )
          return
        }
        setWordPress({ stats, ignoredFiles: selection.ignoredCount })
        setWordPressSources(sources)
        setSourceName(describePick(chosen, selection.files))
        showRows(sheetRows)
      } catch {
        setPickError(READ_FAILED)
      } finally {
        setIsReading(false)
      }
    },
    [showRows]
  )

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
    applyFallbackAuthor,
    backToPick,
    reset,
  }
}
