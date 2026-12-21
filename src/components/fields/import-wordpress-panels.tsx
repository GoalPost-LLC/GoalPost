'use client'

import { useState } from 'react'
import {
  summarizeWxrOutcomes,
  WXR_SKIP_LABELS,
  type WxrPostOutcome,
  type WxrSkipReason,
} from '@/lib/imports/wxr/wxr-import'
import type { PlannedWxrPost } from '@/lib/imports/wxr/wxr-plan'
import type { WxrCommentCounts } from '@/lib/imports/wxr/wxr-parser'
import { CountChip } from './import-contacts-panels'

/**
 * Presentational pieces of the WordPress import dialog (ADR-023): the file
 * picker, the dry-run preview and the results. Same visual language as the
 * contact and article imports, kept apart from the dialog shell for the
 * 400-line component budget.
 */

export function WordPressPicker({ onFileSelected }: { onFileSelected: (file: File | null) => void }) {
  const [isDragging, setIsDragging] = useState(false)
  return (
    <label
      htmlFor="import-wordpress-file"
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
        onFileSelected(event.dataTransfer.files?.[0] ?? null)
      }}
      className={`shrink-0 flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed px-4 py-6 sm:py-8 text-center transition-colors cursor-pointer hover:border-gp-primary ${
        isDragging ? 'border-gp-primary bg-gp-primary/10 dark:bg-gp-primary/15' : 'border-gp-glass-border bg-gp-glass-bg/40'
      }`}
    >
      <span className={`material-symbols-outlined text-3xl transition-colors ${isDragging ? 'text-gp-primary' : 'text-gp-ink-muted'}`}>
        rss_feed
      </span>
      <span className="text-sm text-gp-ink-strong font-medium">
        {isDragging ? 'Drop to read the export' : 'Drag your WordPress export here, or click to choose'}
      </span>
      <span className="text-xs text-gp-ink-muted">The .xml file from Tools → Export → All content</span>
      <input
        id="import-wordpress-file"
        type="file"
        aria-label="Choose a WordPress export file"
        accept=".xml,application/xml,text/xml"
        className="sr-only"
        onChange={(event) => {
          onFileSelected(event.target.files?.[0] ?? null)
          event.target.value = ''
        }}
      />
    </label>
  )
}

export const PREVIEW_POST_COUNT = 5

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

export function WordPressPreview({
  siteTitle,
  plans,
  skipped,
  comments,
}: {
  siteTitle: string
  plans: PlannedWxrPost[]
  skipped: Partial<Record<WxrSkipReason, number>>
  comments: WxrCommentCounts
}) {
  const split = plans.filter((plan) => plan.parts.length > 1).length
  const pulses = plans.reduce((total, plan) => total + plan.parts.length, 0)
  const skippedEntries = (Object.entries(skipped) as [WxrSkipReason, number][]).filter(([, n]) => n > 0)
  const commentTotal = comments.approved + comments.unapproved + comments.pingbacks
  return (
    <div className="min-h-0 overflow-y-auto flex flex-col gap-3 pr-1">
      {siteTitle && (
        <p className="text-sm text-gp-ink-muted truncate">
          From <span className="font-semibold text-gp-ink-strong">{siteTitle}</span>
        </p>
      )}
      <div role="status" className="flex flex-wrap items-center gap-2 shrink-0">
        <CountChip icon="article" tone="ready">
          {plural(plans.length, 'post', 'posts')}
        </CountChip>
        <CountChip icon="view_agenda" tone="neutral">
          {plural(split, 'split into a series', 'split into series')}
        </CountChip>
        <CountChip icon="diamond" tone="neutral">
          {plural(pulses, 'pulse', 'pulses')}
        </CountChip>
      </div>

      {plans.length > 0 && (
        <section className="flex flex-col gap-1.5">
          <h4 className="text-[10px] font-semibold uppercase tracking-widest text-gp-ink-muted">
            First {Math.min(PREVIEW_POST_COUNT, plans.length)} of {plans.length}
          </h4>
          <ul className="space-y-1.5">
            {plans.slice(0, PREVIEW_POST_COUNT).map((plan) => (
              <li
                key={plan.key}
                className="rounded-xl border border-gp-glass-border bg-gp-glass-bg/40 px-3 py-2 text-xs min-w-0"
              >
                <p className="font-semibold text-gp-ink-strong truncate">{plan.title}</p>
                <p className="text-[10px] text-gp-ink-muted truncate">
                  {[plan.date, plan.authorName].filter(Boolean).join(' · ') || 'No date'}
                  {' · '}
                  {plan.parts.length > 1 ? `${plan.parts.length} parts in a series` : 'one pulse'}
                </p>
                {plan.parts.length > 1 && (
                  <ol className="mt-1 space-y-0.5 list-decimal pl-4 text-[11px] text-gp-ink-strong">
                    {plan.parts.map((part) => (
                      <li key={part.title} className="truncate">
                        {part.title}
                      </li>
                    ))}
                  </ol>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {(skippedEntries.length > 0 || commentTotal > 0) && (
        <section className="flex flex-col gap-1.5">
          <h4 className="text-[10px] font-semibold uppercase tracking-widest text-gp-ink-muted">
            Not imported
          </h4>
          <ul className="rounded-xl border border-gp-glass-border bg-gp-glass-bg/40 px-3 py-2 text-xs space-y-1">
            {skippedEntries.map(([reason, n]) => (
              <li key={reason} className="flex justify-between gap-3 text-gp-ink-strong">
                <span className="min-w-0 truncate">{WXR_SKIP_LABELS[reason]}</span>
                <span className="shrink-0 tabular-nums">{n}</span>
              </li>
            ))}
            {commentTotal > 0 && (
              <li className="flex justify-between gap-3 text-gp-ink-strong">
                <span className="min-w-0 truncate">Comments (not imported yet)</span>
                <span className="shrink-0 tabular-nums">{commentTotal}</span>
              </li>
            )}
          </ul>
        </section>
      )}
      <p className="text-[11px] text-gp-ink-muted">
        Images stay on your blog: each pulse links to them and to the original post. Posts already imported into
        this field are skipped, so importing the same file again is safe.
      </p>
    </div>
  )
}

const STATUS_COPY: Record<WxrPostOutcome['status'], { label: string; icon: string }> = {
  imported: { label: 'Imported', icon: 'check_circle' },
  skipped_existing: { label: 'Already here', icon: 'sync' },
  failed: { label: 'Not imported', icon: 'error' },
}

export function WordPressResults({ outcomes, notSent }: { outcomes: WxrPostOutcome[]; notSent: number }) {
  const summary = summarizeWxrOutcomes(outcomes)
  const ordered = [...outcomes].sort((a, b) => Number(b.status === 'failed') - Number(a.status === 'failed'))
  return (
    <>
      <div role="status" className="flex flex-wrap items-center gap-2 shrink-0">
        <CountChip icon="check_circle" tone="ready">
          {summary.imported} imported
        </CountChip>
        <CountChip icon="view_agenda" tone="neutral">
          {summary.split} split
        </CountChip>
        {summary.alreadyImported > 0 && (
          <CountChip icon="sync" tone="neutral">
            {summary.alreadyImported} already here
          </CountChip>
        )}
        {summary.failed > 0 && (
          <CountChip icon="error" tone="issue">
            {summary.failed} failed
          </CountChip>
        )}
        {notSent > 0 && (
          <CountChip icon="do_not_disturb_on" tone="neutral">
            {notSent} not sent
          </CountChip>
        )}
      </div>
      <ul className="overflow-y-auto min-h-0 space-y-1.5 pr-1">
        {ordered.map((outcome) => (
          <li
            key={outcome.key}
            className="flex items-start gap-2 rounded-xl border border-gp-glass-border bg-gp-glass-bg/40 px-3 py-2 text-xs min-w-0"
          >
            <span
              className={`material-symbols-outlined text-[14px] shrink-0 ${
                outcome.status === 'failed' ? 'text-destructive' : 'text-gp-ink-muted'
              }`}
            >
              {STATUS_COPY[outcome.status].icon}
            </span>
            <div className="min-w-0">
              <p className="text-gp-ink-strong truncate">
                <span className="font-semibold">{STATUS_COPY[outcome.status].label}</span> {outcome.title}
                {outcome.parts > 1 ? ` (${outcome.parts} parts)` : ''}
              </p>
              {outcome.message && (
                <p className="text-[10px] text-gp-ink-muted">{outcome.message}</p>
              )}
            </div>
          </li>
        ))}
      </ul>
    </>
  )
}
