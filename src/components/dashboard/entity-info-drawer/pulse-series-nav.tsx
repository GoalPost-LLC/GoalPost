'use client'

import type { FC } from 'react'
import { useQuery } from '@apollo/client/react'
import { cn } from '@/lib/utils'
import { GET_PULSE_SERIES } from '@/app/graphql/queries/PULSE_DETAILS_QUERIES'
import { SectionHeader } from './shared'
import { dispatchOpenInfoDrawer } from './types'

/**
 * "Part N of M" with previous / next links, for a pulse that is a part of an
 * ordered pulse series (ADR-022) — e.g. one section of an imported blog post.
 * Renders nothing when the pulse is in no series the viewer can see, so the
 * pulse view is unchanged for every other pulse. Read-only: series are
 * written by the importer through the GraphQL series mutations.
 */

interface SeriesPart {
  id: string
  title?: string | null
}

export const PulseSeriesNav: FC<{ pulseId: string }> = ({ pulseId }) => {
  const { data } = useQuery(GET_PULSE_SERIES, {
    variables: { pulseId },
    fetchPolicy: 'cache-and-network',
  })
  const series = data?.pulseSeries
  if (!series) return null

  const { position, total, previous, next } = series
  const progress = Math.round((position / Math.max(total, 1)) * 100)

  return (
    <section className="px-6 pt-5" aria-label="Series">
      <div className="flex items-center gap-2 min-w-0">
        <span className="material-symbols-outlined text-[16px] text-gp-ink-muted dark:text-white/50 shrink-0">
          format_list_numbered
        </span>
        <SectionHeader>
          Part {position} of {total}
        </SectionHeader>
        {series.title && (
          <span className="min-w-0 truncate text-[11px] text-gp-ink-muted dark:text-white/45">
            · {series.title}
          </span>
        )}
      </div>

      <div
        className="mt-2 h-1 w-full overflow-hidden rounded-full bg-black/[0.06] dark:bg-white/10"
        role="progressbar"
        aria-valuemin={1}
        aria-valuemax={total}
        aria-valuenow={position}
        aria-label={`Part ${position} of ${total}`}
      >
        <div
          className="h-full rounded-full bg-gp-primary transition-all duration-300"
          style={{ width: `${progress}%` }}
        />
      </div>

      <div className="mt-3 grid grid-cols-2 gap-2">
        <PartLink part={previous} direction="previous" />
        <PartLink part={next} direction="next" />
      </div>
    </section>
  )
}

const PartLink: FC<{
  part?: SeriesPart | null
  direction: 'previous' | 'next'
}> = ({ part, direction }) => {
  const isNext = direction === 'next'
  const label = isNext ? 'Next part' : 'Previous part'
  const icon = isNext ? 'arrow_forward' : 'arrow_back'

  if (!part) {
    return (
      <div
        className={cn(
          'rounded-xl border border-dashed border-gp-glass-border px-3 py-2.5 min-w-0',
          'flex items-center text-[11px] text-gp-ink-muted dark:text-white/45',
          isNext ? 'justify-end text-right' : 'justify-start'
        )}
      >
        {isNext ? 'Last part' : 'First part'}
      </div>
    )
  }

  const title = part.title || 'Untitled pulse'
  return (
    <button
      type="button"
      onClick={() =>
        dispatchOpenInfoDrawer({ type: 'Pulse', id: part.id, label: title })
      }
      title={`${label}: ${title}`}
      className={cn(
        'group min-w-0 rounded-xl border border-gp-glass-border px-3 py-2.5',
        'bg-black/[0.03] dark:bg-white/[0.03]',
        'hover:bg-black/[0.05] dark:hover:bg-white/[0.06] hover:border-black/15 dark:hover:border-white/20',
        'transition-all cursor-pointer flex items-center gap-2',
        isNext ? 'flex-row-reverse text-right' : 'text-left'
      )}
    >
      <span
        className={cn(
          'material-symbols-outlined text-[18px] shrink-0 text-gp-ink-muted dark:text-white/55',
          'group-hover:text-gp-primary transition-all',
          isNext ? 'group-hover:translate-x-0.5' : 'group-hover:-translate-x-0.5'
        )}
      >
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-[10px] font-bold uppercase tracking-[0.16em] text-gp-ink-muted dark:text-white/45 truncate">
          {label}
        </span>
        <span className="block text-[13px] font-semibold text-gp-ink-strong dark:text-white/90 truncate">
          {title}
        </span>
      </span>
    </button>
  )
}
