'use client'

import { useState } from 'react'
import { ARTICLE_FIELD_LIMITS } from '@/lib/imports/article-import'
import type { WordPressPickSummary } from './use-article-import-selection'

/**
 * Preview-step notes for the article import modal that depend on what was
 * picked: the part chooser for anything over one import's worth of rows, and
 * the WordPress export summary (what was found, what was left out, and who to
 * credit when the export does not name its authors).
 */

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`

const NOTE_CLASS =
  'shrink-0 flex items-start gap-2 rounded-xl border border-gp-glass-border bg-gp-glass-bg/40 px-3 py-2 text-[11px] text-gp-ink-muted dark:text-gp-ink-soft'

interface ImportPartPickerProps {
  /** Number of rows in each part, in order. */
  partSizes: number[]
  partIndex: number
  disabled: boolean
  onSelect: (index: number) => void
}

export function ImportPartPicker({
  partSizes,
  partIndex,
  disabled,
  onSelect,
}: ImportPartPickerProps) {
  if (partSizes.length < 2) return null
  const total = partSizes.reduce((sum, size) => sum + size, 0)

  return (
    <div className="shrink-0 flex flex-col gap-2 rounded-xl border border-gp-glass-border bg-gp-glass-bg/40 px-3 py-2">
      <p className="text-[11px] text-gp-ink-muted dark:text-gp-ink-soft">
        {total} articles are ready, and one import takes up to {partSizes[0]}.
        They are split into {partSizes.length} parts, newest first. Import one
        part, then open Import Articles again, pick the same files and choose
        the next part.
      </p>
      <div
        role="group"
        aria-label="Part to import"
        className="flex flex-wrap gap-1.5"
      >
        {partSizes.map((size, index) => {
          const selected = index === partIndex
          return (
            <button
              key={index}
              type="button"
              aria-pressed={selected}
              disabled={disabled}
              onClick={() => onSelect(index)}
              className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                selected
                  ? 'border-gp-primary bg-gp-primary text-white'
                  : 'border-gp-glass-border text-gp-ink-strong dark:text-white hover:border-gp-primary'
              }`}
            >
              Part {index + 1}
              <span className="font-normal opacity-80"> · {size}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

interface WordPressImportNotesProps {
  summary: WordPressPickSummary
  disabled: boolean
  onApplyAuthor: (author: string) => void
}

export function WordPressImportNotes({
  summary,
  disabled,
  onApplyAuthor,
}: WordPressImportNotesProps) {
  const [author, setAuthor] = useState('')
  const { stats, ignoredFiles } = summary
  const one = stats.missingAuthor === 1

  const leftOut = [
    stats.notPublished > 0 &&
      `${plural(stats.notPublished, 'post')} not published (drafts, private or password-protected)`,
    stats.incomplete > 0 &&
      `${plural(stats.incomplete, 'post')} with no title or web address`,
    stats.duplicates > 0 && plural(stats.duplicates, 'repeated post'),
    stats.notPosts > 0 &&
      plural(stats.notPosts, 'page or other entry', 'pages and other entries'),
    ignoredFiles > 0 &&
      `${plural(ignoredFiles, 'file')} not opened (comments, media and the like)`,
    stats.unreadableLines > 0 &&
      plural(
        stats.unreadableLines,
        'line that could not be read',
        'lines that could not be read'
      ),
  ].filter((entry): entry is string => Boolean(entry))

  return (
    <>
      <div className={NOTE_CLASS}>
        <span
          className="material-symbols-outlined text-[14px] shrink-0"
          aria-hidden="true"
        >
          info
        </span>
        <p className="min-w-0">
          Found {plural(stats.posts, 'published post')} in this WordPress
          export. Each becomes a pulse that links to the post.
          {leftOut.length > 0 && ` Left out: ${leftOut.join('; ')}.`}
          {stats.modifiedDateUsed > 0 &&
            ` ${plural(stats.modifiedDateUsed, 'post')} had no published date, so the date of the last edit is used.`}
        </p>
      </div>

      {stats.missingDate > 0 && (
        <div
          role="alert"
          className="shrink-0 min-w-0 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-[11px] text-gp-ink-strong dark:text-white"
        >
          <p>
            {stats.missingDate === stats.posts
              ? 'No published date was found on these posts'
              : `No published date was found on ${plural(stats.missingDate, 'post')}`}
            , so they cannot be imported yet.
          </p>
          {stats.undatedFieldNames.length > 0 && (
            <p className="mt-1 break-words text-gp-ink-muted dark:text-gp-ink-soft">
              This export names its fields: {stats.undatedFieldNames.join(', ')}
              . Tell us which one holds the published date and we will read it.
            </p>
          )}
        </div>
      )}

      {stats.missingAuthor > 0 && (
        <form
          className="shrink-0 flex flex-col gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2"
          onSubmit={(event) => {
            event.preventDefault()
            if (author.trim()) onApplyAuthor(author.trim())
          }}
        >
          <label
            htmlFor="import-articles-fallback-author"
            className="text-[11px] text-gp-ink-strong dark:text-white"
          >
            {one
              ? '1 post does not say who wrote it, so it cannot be imported yet.'
              : `${stats.missingAuthor === stats.posts ? 'These posts' : `${stats.missingAuthor} posts`} do not say who wrote them, so they cannot be imported yet.`}{' '}
            Type the author&apos;s name to use, or go back and include the
            export&apos;s users file (users.jsonl).
          </label>
          <div className="flex gap-2">
            <input
              id="import-articles-fallback-author"
              type="text"
              value={author}
              maxLength={ARTICLE_FIELD_LIMITS.author}
              onChange={(event) => setAuthor(event.target.value)}
              placeholder="Author name"
              autoComplete="off"
              className="min-w-0 flex-1 rounded-lg border border-gp-glass-border bg-gp-surface-strong px-3 py-1.5 text-sm text-gp-ink-strong dark:text-white placeholder:text-gp-ink-muted focus:outline-none focus-visible:border-gp-primary"
            />
            <button
              type="submit"
              disabled={disabled || !author.trim()}
              className="shrink-0 rounded-lg bg-gp-primary px-3 py-1.5 text-sm font-medium text-white transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              Use this name
            </button>
          </div>
        </form>
      )}
    </>
  )
}
