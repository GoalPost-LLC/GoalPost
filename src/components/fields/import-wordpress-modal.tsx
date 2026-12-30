'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { gql } from '@apollo/client'
import { useQuery } from '@apollo/client/react'
import { useFocusTrap } from '@/hooks/useFocusTrap'
import { parseWxr, selectWxrPosts, type WxrCommentCounts } from '@/lib/imports/wxr/wxr-parser'
import { dropInlineData, planWxrPost, type PlannedWxrPost } from '@/lib/imports/wxr/wxr-plan'
import {
  MAX_WXR_FILE_BYTES,
  MAX_WXR_POST_HTML_CHARS,
  type WxrPostInput,
  type WxrSkipReason,
} from '@/lib/imports/wxr/wxr-import'
import { describeZipFailure, expandZipFiles } from '@/lib/imports/expand-zip-files'
import { routeWordPressPick } from '@/lib/imports/wordpress-pick-route'
import { ContactsImporting } from './import-contacts-panels'
import { CONTACT_SELECT_CLASS } from './import-contacts-link-select'
import { WordPressPicker, WordPressPreview, WordPressResults } from './import-wordpress-panels'
import { useWxrImport } from './use-wxr-import'
import { useWxrSourceKeep } from './use-wxr-source-keep'

/**
 * ADR-023 — import a WordPress blog export (WXR) into a field.
 *
 * Pick a file → a dry-run preview (counts, what is skipped and why, and how
 * the first posts will split) → import, in batches, with progress → a summary.
 * The file is read and previewed entirely in the browser; nothing is written
 * until the member presses Import. The target field defaults to the one the
 * dialog was opened from and can be any field in the same Space. The server
 * re-checks edit rights on every batch.
 *
 * Portalled to `document.body` like the other import dialogs, so it shows in
 * Bloom view as well as the Dashboard.
 */

const SPACE_FIELDS_QUERY = gql`
  query WordPressImportFields($id: ID!) {
    fieldContexts(where: { id_EQ: $id }) {
      id
      title
      space {
        id
        name
        contexts {
          id
          title
        }
      }
    }
  }
`

interface SpaceFieldsData {
  fieldContexts: {
    id: string
    title: string
    space: { id: string; name: string; contexts: { id: string; title: string }[] }[]
  }[]
}

interface Preview {
  siteTitle: string
  posts: WxrPostInput[]
  plans: PlannedWxrPost[]
  skipped: Partial<Record<WxrSkipReason, number>>
  comments: WxrCommentCounts
}

interface ImportWordPressModalProps {
  isOpen: boolean
  fieldContextId: string
  onClose: () => void
  /** Called after an import attempt — the caller refetches the field. */
  onImported: () => void
  /**
   * The member picked an export that is not one .xml file — a folder of
   * .jsonl files, usually. Those go through Import articles, so the pick is
   * handed over rather than refused.
   */
  onHandOffToArticles: (files: File[]) => void
}

export function ImportWordPressModal({
  isOpen,
  fieldContextId,
  onClose,
  onImported,
  onHandOffToArticles,
}: ImportWordPressModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null)
  const primaryActionRef = useRef<HTMLButtonElement>(null)
  const readSessionRef = useRef(0)
  useFocusTrap(dialogRef, isOpen)

  const [targetFieldId, setTargetFieldId] = useState(fieldContextId)
  const [includePages, setIncludePages] = useState(false)
  // The parsed export, never the raw file: parsed once while "Reading…" shows.
  const [parsed, setParsed] = useState<ReturnType<typeof parseWxr> | null>(null)
  const [isReading, setIsReading] = useState(false)
  const [pickError, setPickError] = useState<string | null>(null)
  const { isSubmitting, isStopping, progress, outcomes, error, notSent, submit, stop, reset } = useWxrImport({
    onImported,
  })

  const keep = useWxrSourceKeep(targetFieldId)
  const { data } = useQuery<SpaceFieldsData>(SPACE_FIELDS_QUERY, { variables: { id: fieldContextId }, skip: !isOpen })
  const fields = useMemo(() => {
    const current = data?.fieldContexts[0]
    const list = current?.space[0]?.contexts ?? []
    const byId = new Map(list.map((field) => [field.id, field]))
    if (current && !byId.has(current.id)) byId.set(current.id, { id: current.id, title: current.title })
    return [...byId.values()].sort((a, b) => (a.title || '').localeCompare(b.title || ''))
  }, [data])

  // Re-select and re-plan when the pages option changes. Pure and in-memory.
  const preview = useMemo<Preview | { error: string } | null>(() => {
    if (parsed === null) return null
    if (!parsed.ok) return { error: parsed.error }
    const selection = selectWxrPosts(parsed.document, { includePages })
    const skipped = { ...selection.skipped }
    const posts: WxrPostInput[] = []
    for (const post of selection.posts) {
      const contentHtml = dropInlineData(post.contentHtml)
      if (contentHtml.length > MAX_WXR_POST_HTML_CHARS) {
        skipped.too_large = (skipped.too_large ?? 0) + 1
        continue
      }
      posts.push({ ...post, contentHtml })
    }
    return {
      siteTitle: parsed.document.site.title,
      posts,
      plans: posts.map(planWxrPost),
      skipped,
      comments: selection.comments,
    }
  }, [parsed, includePages])

  const previewError = preview && 'error' in preview ? preview.error : null
  const ready = preview && !('error' in preview) ? preview : null
  const step = isSubmitting
    ? 'importing'
    : isReading
      ? 'reading'
      : outcomes
        ? 'results'
        : ready
          ? 'preview'
          : 'pick'

  useEffect(() => {
    if (!isOpen) return
    const target = primaryActionRef.current ?? dialogRef.current?.querySelector<HTMLElement>('button:not([disabled])')
    target?.focus()
  }, [isOpen, step])

  useEffect(
    () => () => {
      readSessionRef.current += 1
    },
    []
  )

  const startOver = useCallback(() => {
    readSessionRef.current += 1
    setIsReading(false)
    setParsed(null)
    setPickError(null)
    reset()
  }, [reset])

  const handleClose = useCallback(() => {
    if (isSubmitting) return
    startOver()
    onClose()
  }, [isSubmitting, onClose, startOver])

  const handleFileSelected = useCallback(
    async (picked: File | null, chosen: File[] = picked ? [picked] : []) => {
      if (!picked) return
      readSessionRef.current += 1
      const session = readSessionRef.current
      setPickError(null)
      reset()
      if (picked.size > MAX_WXR_FILE_BYTES) {
        setPickError(
          keep.rejected([], chosen, `This file is too large — the limit is ${Math.round(MAX_WXR_FILE_BYTES / 1024 / 1024)} MB. In WordPress, export a date range at a time and import each file.`)
        )
        return
      }
      setIsReading(true)
      try {
        const text = await picked.text()
        if (session !== readSessionRef.current) return
        // Let "Reading…" paint before the synchronous parse of a big export.
        await new Promise((resolve) => setTimeout(resolve, 0))
        if (session !== readSessionRef.current) return
        setParsed(keep.parsed(picked, chosen, parseWxr(text)))
      } catch {
        if (session !== readSessionRef.current) return
        setPickError(keep.rejected([picked], chosen, 'The file could not be read — pick it again and retry.'))
      } finally {
        if (session === readSessionRef.current) setIsReading(false)
      }
    },
    [keep, reset]
  )

  /**
   * Whatever was picked or dropped: one .xml is read here; a .zip is opened
   * first; a folder or .jsonl export is handed to Import articles.
   */
  const handleFilesSelected = useCallback(
    async (chosen: File[]) => {
      if (chosen.length === 0) return
      setPickError(null)
      let picked: File[]
      setIsReading(true)
      try {
        picked = await expandZipFiles(chosen)
      } catch (zipError) {
        setPickError(keep.rejected(chosen, chosen, describeZipFailure(zipError)))
        return
      } finally {
        setIsReading(false)
      }
      const route = routeWordPressPick(picked)
      if (route.kind === 'xml') void handleFileSelected(route.file, chosen)
      // Handed over as chosen (still zipped), so Import articles names the
      // pick the way the member saw it.
      else if (route.kind === 'articles') onHandOffToArticles(chosen)
      else setPickError(keep.rejected(picked, chosen, route.message))
    },
    [handleFileSelected, keep, onHandOffToArticles]
  )

  useEffect(() => {
    if (!isOpen) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      handleClose()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [isOpen, handleClose])

  if (!isOpen || typeof document === 'undefined') return null

  const secondaryButton =
    'px-5 py-2 rounded-lg border border-gp-glass-border text-gp-ink-strong hover:bg-gp-glass-bg transition-colors cursor-pointer'
  const primaryButton =
    'px-5 py-2 rounded-lg bg-gp-primary text-white font-medium hover:shadow-lg hover:scale-[1.02] transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:scale-100'
  const shownError = pickError ?? previewError ?? error

  return createPortal(
    <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-center justify-center p-4">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="import-wordpress-title"
        tabIndex={-1}
        className="bg-gp-surface border border-gp-glass-border rounded-2xl shadow-2xl max-w-lg sm:max-w-2xl w-full max-h-[85vh] p-4 sm:p-6 flex flex-col gap-4 focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gp-primary"
      >
        <div className="flex items-center justify-between gap-3 shrink-0">
          <h3 id="import-wordpress-title" className="min-w-0 truncate text-lg font-semibold text-gp-ink-strong">
            Import from WordPress
          </h3>
          <button
            onClick={handleClose}
            disabled={isSubmitting}
            aria-label="Close"
            type="button"
            className="shrink-0 cursor-pointer text-gp-ink-muted hover:text-gp-ink-strong transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <span className="material-symbols-outlined">close</span>
          </button>
        </div>

        {(step === 'pick' || step === 'preview') && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 shrink-0">
            <label className="flex flex-col gap-1 min-w-0 text-xs font-medium text-gp-ink-muted">
              Import into field
              <select
                className={CONTACT_SELECT_CLASS}
                value={targetFieldId}
                onChange={(event) => setTargetFieldId(event.target.value)}
              >
                {fields.length === 0 && <option value={fieldContextId}>This field</option>}
                {fields.map((field) => (
                  <option key={field.id} value={field.id}>
                    {field.title || 'Untitled field'}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-2 min-w-0 self-end py-2 text-sm text-gp-ink-strong cursor-pointer">
              <input
                type="checkbox"
                checked={includePages}
                onChange={(event) => setIncludePages(event.target.checked)}
                className="size-4 shrink-0 accent-[var(--gp-primary)]"
              />
              <span className="min-w-0">Also import pages</span>
            </label>
          </div>
        )}

        {step === 'pick' && (
          <div className="min-h-0 overflow-y-auto flex flex-col gap-3">
            <p className="text-sm text-gp-ink-muted">
              Bring a blog into this Space. Each published post becomes a pulse; a long post is split at its headings
              into parts linked as a series. You will see a preview before anything is imported.
            </p>
            <WordPressPicker onFilesSelected={(files) => void handleFilesSelected(files)} />
          </div>
        )}

        {step === 'reading' && <ContactsImporting label="Reading the export…" />}

        {step === 'preview' && ready && (
          <WordPressPreview siteTitle={ready.siteTitle} plans={ready.plans} skipped={ready.skipped} comments={ready.comments} />
        )}

        {step === 'importing' && (
          <ContactsImporting
            label={`Importing ${progress.done} of ${progress.total} posts…`}
            onStop={stop}
            isStopping={isStopping}
            stopButtonRef={primaryActionRef}
          />
        )}

        {step === 'results' && outcomes && <WordPressResults outcomes={outcomes} notSent={notSent} />}

        {shownError && (
          <div
            role="alert"
            className="shrink-0 rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
          >
            {shownError}
          </div>
        )}

        <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-3 pt-1 shrink-0">
          {(step === 'pick' || step === 'reading') && (
            <button type="button" onClick={handleClose} className={secondaryButton}>
              Cancel
            </button>
          )}
          {step === 'preview' && ready && (
            <>
              <button type="button" onClick={startOver} className={secondaryButton}>
                Choose another file
              </button>
              <button
                ref={primaryActionRef}
                type="button"
                disabled={ready.posts.length === 0}
                onClick={() => void submit(targetFieldId, ready.posts)}
                className={primaryButton}
              >
                <span className="material-symbols-outlined text-[18px]">download</span>
                Import {ready.posts.length} {ready.posts.length === 1 ? 'post' : 'posts'}
              </button>
            </>
          )}
          {step === 'results' && (
            <>
              {error && ready ? (
                // Posts already saved are skipped by key, so this continues.
                <button
                  type="button"
                  onClick={() => {
                    reset()
                    void submit(targetFieldId, ready.posts)
                  }}
                  className={secondaryButton}
                >
                  Continue importing
                </button>
              ) : (
                <button type="button" onClick={startOver} className={secondaryButton}>
                  Import another file
                </button>
              )}
              <button ref={primaryActionRef} type="button" onClick={handleClose} className={primaryButton}>
                Done
              </button>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body
  )
}
