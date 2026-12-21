import { randomUUID } from 'node:crypto'
import type { Driver, ManagedTransaction } from 'neo4j-driver'

/**
 * Shared types, input normalisation and Cypher building blocks for ordered
 * pulse series (ADR-022). The public write/read functions live in
 * `./pulse-series.ts`; nothing outside this folder should import from here.
 *
 *   (FieldContext)-[:HAS_SERIES]->(PulseSeries)-[:HAS_PART {position}]->(FieldPulse)
 *   (PulseSeries)-[:CREATED_BY]->(Person)
 */

export const MIN_SERIES_PARTS = 2
export const MAX_SERIES_PARTS = 200
export const MAX_TITLE_LENGTH = 300
export const MAX_SOURCE_URL_LENGTH = 2048

export interface PulseSeriesDependencies {
  driver: Driver
}

export type PulseSeriesFailureReason =
  | 'forbidden'
  | 'invalid_input'
  | 'invalid_target'
  | 'already_in_series'

export interface PulseSeriesFailure {
  ok: false
  reason: PulseSeriesFailureReason
  error: string
}

export interface PulseSeriesPart {
  id: string
  title: string | null
  position: number
  pulseType: string
}

export interface PulseSeriesView {
  seriesId: string
  title: string | null
  sourceUrl: string | null
  contextId: string
  total: number
  parts: PulseSeriesPart[]
}

/** A series seen from one of its parts: the read behind "Part N of M". */
export interface PulseSeriesPosition extends PulseSeriesView {
  position: number
  previous: PulseSeriesPart | null
  next: PulseSeriesPart | null
}

export const FORBIDDEN: PulseSeriesFailure = {
  ok: false,
  reason: 'forbidden',
  error: 'You do not have permission to arrange pulses in this field.',
}

export const ALREADY_IN_SERIES: PulseSeriesFailure = {
  ok: false,
  reason: 'already_in_series',
  error: 'A pulse can be part of only one series in a space.',
}

export function invalidInput(error: string): PulseSeriesFailure {
  return { ok: false, reason: 'invalid_input', error }
}

const PULSE_TYPES = [
  'GoalPulse',
  'ResourcePulse',
  'StoryPulse',
  'CarePulse',
  'CoreValuePulse',
]

function pulseTypeFromLabels(labels: unknown): string {
  const list = Array.isArray(labels) ? (labels as string[]) : []
  return PULSE_TYPES.find((t) => list.includes(t)) ?? 'FieldPulse'
}

/**
 * Trim, drop empties, and reject duplicates. Returns null on a duplicate so
 * the caller can say so — a series cannot hold one pulse twice.
 */
export function normalizeIds(ids: unknown): string[] | null {
  if (!Array.isArray(ids)) return []
  const out = ids.map((id) => String(id ?? '').trim()).filter(Boolean)
  return new Set(out).size === out.length ? out : null
}

/** Trimmed text, null when empty, false when longer than `max`. */
export function normalizeOptional(value: unknown, max: number): string | null | false {
  if (value === null || value === undefined) return null
  const trimmed = String(value).trim()
  if (!trimmed) return null
  return trimmed.length > max ? false : trimmed
}

/**
 * `sourceUrl` is an http(s) URL — a blog post link or an ActivityPub id,
 * which are https URLs too. Anything else (javascript:, data:, …) is refused
 * so a future UI that links to it cannot be turned into a script link.
 */
export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Space-membership predicate for the Space bound to `space`. A read admits
 * the owner or any member (GUEST included, canViewContent); a write admits
 * the owner, ADMIN or MEMBER (canEditContent).
 */
export function memberPredicate(write: boolean): string {
  return `(
    EXISTS { MATCH (space)<-[:OWNS]-(:Person {id: $userId}) }
    OR EXISTS {
      MATCH (space)-[:HAS_MEMBER]->(sm:SpaceMembership)-[:IS_MEMBER]->(:Person {id: $userId})
      ${write ? "WHERE sm.role IN ['ADMIN', 'MEMBER']" : ''}
    }
  )`
}

/** Lock the given pulses (and the series, when given) for this transaction. */
export async function lockNodes(
  tx: ManagedTransaction,
  pulseIds: string[],
  seriesId: string | null
): Promise<void> {
  if (seriesId) {
    await tx.run(
      `MATCH (s:PulseSeries {id: $seriesId})
       SET s.__lock = true REMOVE s.__lock`,
      { seriesId }
    )
  }
  if (pulseIds.length > 0) {
    // Sorted so concurrent writers take locks in the same order.
    await tx.run(
      `UNWIND $pulseIds AS pid
       MATCH (p:FieldPulse {id: pid})
       SET p.__seriesLock = true REMOVE p.__seriesLock`,
      { pulseIds: [...pulseIds].sort() }
    )
  }
}

/** Every requested pulse must be a live pulse held by the context. */
export async function checkTargets(
  tx: ManagedTransaction,
  contextId: string,
  pulseIds: string[]
): Promise<PulseSeriesFailure | null> {
  const result = await tx.run(
    `
    MATCH (c:FieldContext {id: $contextId})-[:HAS_PULSE]->(p:FieldPulse)
    WHERE p.id IN $pulseIds AND p.deletedAt IS NULL
    RETURN count(DISTINCT p) AS found
    `,
    { contextId, pulseIds }
  )
  const found = Number(result.records[0]?.get('found') ?? 0)
  return found === pulseIds.length
    ? null
    : {
        ok: false,
        reason: 'invalid_target',
        error: 'Every part must be a pulse in this series’ field.',
      }
}

/**
 * The series of this Space (other than `keepSeriesId`) that hold any of the
 * pulses, with their live part count. A series holds a pulse while its field
 * is live and still holds the pulse. Scoped to the context's own Space: a
 * pulse shared into a field of another Space may be in a series there too,
 * and that series is none of this caller's business (it must neither block
 * them nor be revealed by an `already_in_series` answer).
 */
async function seriesHolding(
  tx: ManagedTransaction,
  contextId: string,
  pulseIds: string[],
  keepSeriesId: string | null
): Promise<Array<{ seriesId: string; liveParts: number }>> {
  const result = await tx.run(
    `
    MATCH (space:Space)-[:HAS_CONTEXT]->(:FieldContext {id: $contextId})
    MATCH (space)-[:HAS_CONTEXT]->(sc:FieldContext)-[:HAS_SERIES]->(s:PulseSeries)-[:HAS_PART]->(p:FieldPulse)
    WHERE p.id IN $pulseIds
      AND ($keep IS NULL OR s.id <> $keep)
      AND EXISTS { (sc)-[:HAS_PULSE]->(p) }
    WITH DISTINCT s, sc
    RETURN s.id AS seriesId,
           COUNT {
             MATCH (s)-[:HAS_PART]->(x:FieldPulse)
             WHERE x.deletedAt IS NULL AND EXISTS { (sc)-[:HAS_PULSE]->(x) }
           } AS liveParts
    `,
    { contextId, pulseIds, keep: keepSeriesId }
  )
  return result.records.map((r) => ({
    seriesId: r.get('seriesId') as string,
    liveParts: Number(r.get('liveParts')),
  }))
}

/**
 * No requested pulse may already be in a series of this Space. A series that
 * has fallen below MIN_SERIES_PARTS live parts (a generated delete*Pulses or a
 * move-out took a two-part series down to one) is dissolved here rather than
 * counted: reads already hide it, so otherwise the surviving pulse would be
 * stuck forever. Each such series is locked and re-counted first, and every
 * dissolve is logged. Must run after `lockNodes` on the pulses.
 */
export async function checkMembership(
  tx: ManagedTransaction,
  userId: string,
  contextId: string,
  pulseIds: string[],
  keepSeriesId: string | null
): Promise<PulseSeriesFailure | null> {
  const holding = await seriesHolding(tx, contextId, pulseIds, keepSeriesId)
  for (const { seriesId, liveParts } of holding) {
    if (liveParts >= MIN_SERIES_PARTS) return ALREADY_IN_SERIES
    await lockNodes(tx, [], seriesId)
    const stale = await readSeries(tx, seriesId)
    if (!stale) continue
    if (stale.total >= MIN_SERIES_PARTS) return ALREADY_IN_SERIES
    await dissolveSeries(tx, userId, stale, 'Unlinked a series (fewer than two parts were left)')
  }
  return null
}

/** Log, then delete the series node and its edges. Pulses are untouched. */
export async function dissolveSeries(
  tx: ManagedTransaction,
  userId: string,
  series: PulseSeriesView,
  description: string
): Promise<void> {
  // Log first: LOGGED_FOR the former parts outlives the series node.
  await writeLog(tx, {
    userId,
    contextId: series.contextId,
    description,
    metadata: {
      action: 'pulse_series_dissolved',
      seriesId: series.seriesId,
      contextId: series.contextId,
      partCount: series.total,
    },
    pulseIds: series.parts.map((p) => p.id),
  })
  await tx.run(`MATCH (s:PulseSeries {id: $seriesId}) DETACH DELETE s`, {
    seriesId: series.seriesId,
  })
}

/**
 * Drop parts that left the series' context (moved out, or deleted while the
 * edge survived) and renumber the rest 1..M in their current order. Only
 * called on a write that has passed every check, so a rejected write never
 * changes the series. Unlogged on its own: it removes nothing a reader could
 * see (reads already skip those parts and never show stored positions), and
 * the write that triggered it is logged.
 */
export async function compactParts(tx: ManagedTransaction, seriesId: string): Promise<void> {
  await tx.run(
    `
    MATCH (c:FieldContext)-[:HAS_SERIES]->(s:PulseSeries {id: $seriesId})-[r:HAS_PART]->(p:FieldPulse)
    WHERE p.deletedAt IS NOT NULL OR NOT EXISTS { (c)-[:HAS_PULSE]->(p) }
    DELETE r
    `,
    { seriesId }
  )
  await tx.run(
    `
    MATCH (s:PulseSeries {id: $seriesId})-[r:HAS_PART]->(:FieldPulse)
    WITH r ORDER BY r.position ASC
    WITH collect(r) AS rels
    UNWIND range(0, size(rels) - 1) AS i
    WITH rels[i] AS rel, i
    SET rel.position = i + 1
    `,
    { seriesId }
  )
}

/** Cypher tail that turns `s`, `c` and ordered rows of `p` into a view row. */
export const VIEW_RETURN = `
  RETURN s.id AS seriesId, s.title AS title, s.sourceUrl AS sourceUrl,
         c.id AS contextId,
         [x IN collect({id: p.id, title: p.title, labels: labels(p)}) WHERE x.id IS NOT NULL] AS parts
`

/** The series with its live parts in order, or null when it is gone. */
export async function readSeries(
  tx: ManagedTransaction,
  seriesId: string
): Promise<PulseSeriesView | null> {
  const result = await tx.run(
    `
    MATCH (c:FieldContext)-[:HAS_SERIES]->(s:PulseSeries {id: $seriesId})
    OPTIONAL MATCH (s)-[r:HAS_PART]->(p:FieldPulse)
    WHERE p.deletedAt IS NULL AND EXISTS { (c)-[:HAS_PULSE]->(p) }
    WITH s, c, r, p ORDER BY r.position ASC
    ${VIEW_RETURN}
    LIMIT 1
    `,
    { seriesId }
  )
  const record = result.records[0]
  return record ? toView(record.toObject()) : null
}

export function toView(row: Record<string, unknown>): PulseSeriesView {
  const raw = (row.parts as Array<{ id: string; title: string | null; labels: string[] }>) ?? []
  const parts = raw.map((p, i) => ({
    id: p.id,
    title: p.title ?? null,
    position: i + 1,
    pulseType: pulseTypeFromLabels(p.labels),
  }))
  return {
    seriesId: row.seriesId as string,
    title: (row.title as string | null) ?? null,
    sourceUrl: (row.sourceUrl as string | null) ?? null,
    contextId: row.contextId as string,
    total: parts.length,
    parts,
  }
}

/** Resolve the series' live context and whether the caller may edit it. */
export async function seriesGate(
  tx: ManagedTransaction,
  seriesId: string,
  userId: string
): Promise<{ contextId: string } | null> {
  const gate = await tx.run(
    `
    MATCH (space:Space)-[:HAS_CONTEXT]->(c:FieldContext)-[:HAS_SERIES]->(:PulseSeries {id: $seriesId})
    RETURN c.id AS contextId, ${memberPredicate(true)} AS allowed
    LIMIT 1
    `,
    { seriesId, userId }
  )
  const record = gate.records[0]
  if (!record || !record.get('allowed')) return null
  return { contextId: record.get('contextId') as string }
}

/**
 * Write an activity Log. It is LOGGED_FOR only the parts that live in no
 * other Space than the series' own: the Log READ filter admits anyone who can
 * reach a pulse it is logged for, so a part shared into another Space would
 * otherwise show that Space's members this field's activity. Metadata carries
 * no pulse ids for the same reason.
 */
export async function writeLog(
  tx: ManagedTransaction,
  opts: {
    userId: string
    contextId: string
    description: string
    metadata: Record<string, unknown>
    pulseIds: string[]
  }
): Promise<void> {
  await tx.run(
    `
    MATCH (u:Person {id: $userId})
    CREATE (log:Log {
      id: $logId,
      description: $description,
      metadata: $metadata,
      createdAt: datetime()
    })
    CREATE (log)-[:CREATED_BY]->(u)
    WITH log
    MATCH (space:Space)-[:HAS_CONTEXT]->(:FieldContext {id: $contextId})
    WITH log, space LIMIT 1
    UNWIND $pulseIds AS pid
    MATCH (p:FieldPulse {id: pid})
    WHERE NOT EXISTS {
      MATCH (other:Space)-[:HAS_CONTEXT|HAS_DELETED_CONTEXT]->(:FieldContext)-[:HAS_PULSE]->(p)
      WHERE other <> space
    }
    CREATE (log)-[:LOGGED_FOR]->(p)
    `,
    {
      userId: opts.userId,
      contextId: opts.contextId,
      logId: `log_${Date.now()}_${randomUUID().slice(0, 8)}`,
      description: opts.description,
      metadata: JSON.stringify(opts.metadata),
      pulseIds: opts.pulseIds,
    }
  )
}
