/**
 * The one date the field's pulse list orders and labels a pulse by.
 *
 * A post brought in by an import shows when it was *published*, so a blog
 * reads in the order it was written; every other pulse shows when it was
 * created. `time` is never read here: it is free member text, and on an
 * ordinary pulse it can be a goal's deadline.
 */

export interface PulseDisplayDateSource {
  createdAt: string
  /** Set only by the imports (ResourcePulse.sourcePublishedAt). */
  sourcePublishedAt?: string | null
}

export interface PulseDisplayDate {
  /** Milliseconds since the epoch, for ordering. NaN when unreadable. */
  ms: number
  /** e.g. "Jul 9, 2016"; '' when there is no readable date. */
  label: string
  /** True when this is the source's published date, not `createdAt`. */
  isPublished: boolean
}

const LABEL_FORMAT: Intl.DateTimeFormatOptions = {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
}

/**
 * A published date is a calendar day (`2016-07-09`) or a GMT time. Either way
 * it is read and shown in UTC, so the day never shifts with the reader's zone.
 */
function parsePublished(value: string | null | undefined): number {
  const text = value?.trim()
  if (!text) return NaN
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (day) return Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]))
  if (!/^\d{4}-\d{2}-\d{2}[T ]/.test(text)) return NaN
  // A time with no zone is GMT — that is what the import writes.
  const iso = text.replace(' ', 'T')
  return new Date(
    /(Z|[+-]\d{2}:?\d{2})$/i.test(iso) ? iso : `${iso}Z`
  ).getTime()
}

export function pulseDisplayDate(
  pulse: PulseDisplayDateSource
): PulseDisplayDate {
  const published = parsePublished(pulse.sourcePublishedAt)
  if (!Number.isNaN(published)) {
    return {
      ms: published,
      label: new Date(published).toLocaleDateString('en-US', {
        ...LABEL_FORMAT,
        timeZone: 'UTC',
      }),
      isPublished: true,
    }
  }
  const created = new Date(pulse.createdAt).getTime()
  return {
    ms: created,
    label: Number.isNaN(created)
      ? ''
      : new Date(created).toLocaleDateString('en-US', LABEL_FORMAT),
    isPublished: false,
  }
}

/**
 * Newest first; a pulse with no readable date sinks to the end. Pulses that
 * share a display date (two posts of one day, the parts of one post) fall back
 * to `createdAt`, so the order never depends on how the server returned them.
 */
export function comparePulsesByDisplayDate(
  left: PulseDisplayDateSource,
  right: PulseDisplayDateSource
): number {
  const a = pulseDisplayDate(left).ms
  const b = pulseDisplayDate(right).ms
  if (Number.isNaN(a) || Number.isNaN(b)) {
    return Number(Number.isNaN(a)) - Number(Number.isNaN(b))
  }
  if (a !== b) return b - a
  const createdLeft = new Date(left.createdAt).getTime()
  const createdRight = new Date(right.createdAt).getTime()
  return (createdRight || 0) - (createdLeft || 0)
}
