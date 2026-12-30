'use client'

import { useState, type ReactNode } from 'react'
import { collectDroppedFiles } from './collect-dropped-files'
import {
  ARTICLE_TEMPLATE_COLUMNS,
  ARTICLE_TEMPLATE_SAMPLE_ROW,
  MAX_ARTICLE_IMPORT_ROWS,
} from '@/lib/imports/article-import'
import { IMPORT_SOURCE_NOTICE } from '@/lib/imports/import-source'

/**
 * Step 1 of the article import modal (GOAL-317): the drop zone and the CSV
 * template link. Split out of the modal shell so it stays under the 400-line
 * component budget once GOAL-326 added the queued/progress state.
 */

function csvCell(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value
}

function downloadCsvTemplate() {
  const csv = [
    ARTICLE_TEMPLATE_COLUMNS.join(','),
    ARTICLE_TEMPLATE_SAMPLE_ROW.map(csvCell).join(','),
  ].join('\n')
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = 'article-import-template.csv'
  anchor.click()
  URL.revokeObjectURL(url)
}

/**
 * A spreadsheet column name inside prose (GOAL-355). The *tint* comes from
 * `--gp-primary` so the chip re-themes, but the TEXT is ink, not the primary
 * color: `--gp-primary` at this size fails WCAG AA on a light surface (#137fec
 * on white is ~3.98:1, and `theme-warm`'s #ffc233 is ~1.6:1). Same reasoning
 * the preview card's metadata lines use.
 */
function ColumnName({ children }: { children: ReactNode }) {
  return (
    <code className="rounded bg-gp-primary/10 px-1 py-px font-mono text-[11px] text-gp-ink-strong dark:text-white">
      {children}
    </code>
  )
}

interface ImportArticlesPickerProps {
  /** Every file of the pick — one spreadsheet, several files, or a whole folder. */
  onFilesSelected: (files: File[]) => void
  isReading: boolean
}

export const CHOOSE_BUTTON_CLASS =
  'inline-flex items-center justify-center gap-1.5 rounded-lg border border-gp-glass-border bg-gp-surface-strong px-4 py-2 text-sm font-medium text-gp-ink-strong dark:text-white transition-colors cursor-pointer hover:border-gp-primary focus-within:border-gp-primary focus-within:ring-2 focus-within:ring-gp-primary/40 has-disabled:opacity-50 has-disabled:cursor-not-allowed'

/**
 * Whether this browser can pick a whole folder. iOS Safari and some Android
 * browsers cannot, and showing a button that opens an ordinary file picker
 * would promise something it does not do — "Choose files" still works there.
 */
export function canPickFolders(): boolean {
  return (
    typeof document !== 'undefined' &&
    'webkitdirectory' in document.createElement('input')
  )
}

export function ImportArticlesPicker({
  onFilesSelected,
  isReading,
}: ImportArticlesPickerProps) {
  const [isDragging, setIsDragging] = useState(false)
  const [folderPick] = useState(canPickFolders)

  return (
    <>
      <p className="text-sm text-gp-ink-muted dark:text-gp-ink-soft shrink-0">
        Upload a spreadsheet where each row is an article — title, author, date,
        and URL, plus optional <ColumnName>resource_type</ColumnName> and{' '}
        <ColumnName>source_url</ColumnName> columns — or a WordPress export.
        Each article becomes a pulse in this field, attributed to its author,
        and the link is opened and read so the article&apos;s details land in
        the field too.
      </p>

      <div
        onDragEnter={(event) => {
          event.preventDefault()
          setIsDragging(true)
        }}
        onDragOver={(event) => {
          event.preventDefault()
          setIsDragging(true)
        }}
        onDragLeave={(event) => {
          if (event.currentTarget.contains(event.relatedTarget as Node)) return
          setIsDragging(false)
        }}
        onDrop={(event) => {
          event.preventDefault()
          setIsDragging(false)
          if (isReading) return
          void collectDroppedFiles(event.dataTransfer).then(onFilesSelected)
        }}
        className={`flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed px-4 py-6 sm:py-8 text-center transition-colors ${
          isDragging
            ? 'border-gp-primary bg-gp-primary/10 dark:bg-gp-primary/15'
            : 'border-gp-glass-border bg-gp-glass-bg/40'
        }`}
      >
        <span
          className={`material-symbols-outlined text-3xl transition-colors ${
            isDragging ? 'text-gp-primary' : 'text-gp-ink-muted'
          }`}
          aria-hidden="true"
        >
          {isReading ? 'hourglass_bottom' : 'newspaper'}
        </span>
        <span
          className="text-sm text-gp-ink-strong dark:text-white font-medium"
          aria-live="polite"
        >
          {isReading
            ? 'Reading your files…'
            : isDragging
              ? 'Drop to preview'
              : 'Drag a spreadsheet or a WordPress export here, or choose it'}
        </span>

        {/* No `accept` on either input, on purpose. A file picker greys out
            anything outside `accept`, which is exactly how a WordPress export
            came to show "nothing" here; and phones have no file type for
            .jsonl at all, so listing it would hide those files there. What was
            picked is checked by name afterwards instead. */}
        <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
          <label className={CHOOSE_BUTTON_CLASS}>
            <span
              className="material-symbols-outlined text-[18px]"
              aria-hidden="true"
            >
              description
            </span>
            Choose files
            <input
              id="import-articles-file"
              type="file"
              multiple
              disabled={isReading}
              className="sr-only"
              onChange={(event) => {
                onFilesSelected(Array.from(event.target.files ?? []))
                event.target.value = ''
              }}
            />
          </label>
          {folderPick && (
            <label className={CHOOSE_BUTTON_CLASS}>
              <span
                className="material-symbols-outlined text-[18px]"
                aria-hidden="true"
              >
                folder_open
              </span>
              Choose folder
              <input
                id="import-articles-folder"
                type="file"
                multiple
                disabled={isReading}
                className="sr-only"
                // React has no typed prop for folder picking; the attribute is
                // what turns the picker into a folder chooser.
                ref={(node) => node?.setAttribute('webkitdirectory', '')}
                onChange={(event) => {
                  onFilesSelected(Array.from(event.target.files ?? []))
                  event.target.value = ''
                }}
              />
            </label>
          )}
        </div>

        <span className="text-xs text-gp-ink-muted">
          A spreadsheet (.csv or .xlsx), or a WordPress export: the .zip, the
          unzipped folder, or its .jsonl files. Only blog posts are read — pages,
          comments and media are left alone, and nothing is added to this field
          until you confirm. Up to {MAX_ARTICLE_IMPORT_ROWS} articles per import;
          a bigger blog is split into parts. {IMPORT_SOURCE_NOTICE}
        </span>
      </div>

      <button
        type="button"
        onClick={downloadCsvTemplate}
        className="inline-flex items-center gap-1.5 self-start text-xs font-medium text-gp-primary hover:underline cursor-pointer"
      >
        <span className="material-symbols-outlined text-[14px]">download</span>
        Download the CSV template
      </button>
    </>
  )
}
