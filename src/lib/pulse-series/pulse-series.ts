import { randomUUID } from 'node:crypto'
import {
  checkMembership,
  checkTargets,
  compactParts,
  dissolveSeries,
  FORBIDDEN,
  invalidInput,
  isHttpUrl,
  lockNodes,
  MAX_SERIES_PARTS,
  MAX_SOURCE_URL_LENGTH,
  MAX_TITLE_LENGTH,
  memberPredicate,
  MIN_SERIES_PARTS,
  normalizeIds,
  normalizeOptional,
  readSeries,
  seriesGate,
  writeLog,
  type PulseSeriesDependencies,
  type PulseSeriesFailure,
  type PulseSeriesView,
} from './series-store'

export {
  MAX_SERIES_PARTS,
  MIN_SERIES_PARTS,
  // For importers whose pulses become series parts (ADR-023): the same Space
  // write gate and Space-guarded Log the series writes use.
  memberPredicate,
  writeLog,
  type PulseSeriesDependencies,
  type PulseSeriesFailure,
  type PulseSeriesFailureReason,
  type PulseSeriesPart,
  type PulseSeriesPosition,
  type PulseSeriesView,
} from './series-store'

/**
 * Ordered pulse series (ADR-022 in kb/06-adr.md) — the ONLY write path, and
 * the read behind "Part N of M". PulseSeries is deliberately not a generated
 * @neo4j/graphql type, so no nested connect can get around these rules:
 *
 *   - A pulse is a part of at most one series in a Space.
 *   - A series has between MIN_SERIES_PARTS and MAX_SERIES_PARTS parts.
 *   - Every part is a live pulse held (HAS_PULSE) by the series' own context,
 *     so a series never crosses a field or Space boundary.
 *   - Positions are 1..M with no gaps or duplicates after every write.
 *
 * Positions can still develop gaps between writes, because a pulse can be
 * DETACH DELETEd on paths that know nothing about series (generated
 * delete*Pulses, the assistant, the context purge) or moved out of the field.
 * Reads therefore never display a stored position: N and M are computed from
 * the live parts in position order, and a successful write compacts first.
 *
 * Authorization mirrors FieldPulse CREATE/UPDATE in kb/02-user-roles.md:
 * Space owner, ADMIN or MEMBER may write (canEditContent); any member, GUEST
 * included, may read. A missing context/series and a forbidden caller get the
 * same `forbidden` failure so existence does not leak.
 *
 * Concurrency: each write locks the series and/or the pulses it adds BEFORE
 * checking the rules (a no-op SET + REMOVE), so two concurrent writes cannot
 * both pass "not already in a series" or both claim the next position.
 * Deadlocks between them are transient errors, which `executeWrite` retries.
 * Every check runs before anything is written, so a rejected write changes
 * nothing — except dissolving a series already below two parts, which is
 * logged (see `checkMembership`).
 */

export type PulseSeriesResult =
  | { ok: true; series: PulseSeriesView }
  | PulseSeriesFailure

export type RemovePulseFromSeriesResult =
  | { ok: true; seriesId: string; dissolved: boolean; series: PulseSeriesView | null }
  | PulseSeriesFailure

export interface CreatePulseSeriesInput {
  currentUserId: string
  contextId: string
  pulseIds: string[]
  title?: string | null
  sourceUrl?: string | null
}

export interface SeriesPartsInput {
  currentUserId: string
  seriesId: string
  pulseIds: string[]
}

export interface RemovePulseFromSeriesInput {
  currentUserId: string
  seriesId: string
  pulseId: string
}

const DUPLICATE = 'A pulse can appear in a series only once.'
const TOO_MANY = `A series can have at most ${MAX_SERIES_PARTS} parts.`

export async function createPulseSeries(
  deps: PulseSeriesDependencies,
  input: CreatePulseSeriesInput
): Promise<PulseSeriesResult> {
  const userId = input.currentUserId?.trim() || ''
  const contextId = input.contextId?.trim() || ''
  const pulseIds = normalizeIds(input.pulseIds)
  const title = normalizeOptional(input.title, MAX_TITLE_LENGTH)
  const sourceUrl = normalizeOptional(input.sourceUrl, MAX_SOURCE_URL_LENGTH)
  if (!userId) return FORBIDDEN
  if (!contextId) return invalidInput('contextId is required.')
  if (pulseIds === null) return invalidInput(DUPLICATE)
  if (pulseIds.length < MIN_SERIES_PARTS) {
    return invalidInput(`A series needs at least ${MIN_SERIES_PARTS} pulses.`)
  }
  if (pulseIds.length > MAX_SERIES_PARTS) return invalidInput(TOO_MANY)
  if (title === false) return invalidInput(`title must be at most ${MAX_TITLE_LENGTH} characters.`)
  if (sourceUrl === false || (sourceUrl && !isHttpUrl(sourceUrl))) {
    return invalidInput(
      `sourceUrl must be an http(s) URL of at most ${MAX_SOURCE_URL_LENGTH} characters.`
    )
  }

  const seriesId = `series_${randomUUID()}`
  const session = deps.driver.session()
  try {
    return await session.executeWrite(async (tx): Promise<PulseSeriesResult> => {
      const gate = await tx.run(
        `
        MATCH (space:Space)-[:HAS_CONTEXT]->(c:FieldContext {id: $contextId})
        RETURN c.title AS title, ${memberPredicate(true)} AS allowed
        LIMIT 1
        `,
        { contextId, userId }
      )
      const gateRecord = gate.records[0]
      if (!gateRecord || !gateRecord.get('allowed')) return FORBIDDEN

      await lockNodes(tx, pulseIds, null)
      const problem =
        (await checkTargets(tx, contextId, pulseIds)) ??
        (await checkMembership(tx, userId, contextId, pulseIds, null))
      if (problem) return problem

      await tx.run(
        `
        MATCH (c:FieldContext {id: $contextId})
        MATCH (u:Person {id: $userId})
        CREATE (s:PulseSeries {
          id: $seriesId,
          createdAt: datetime(),
          modifiedAt: datetime()
        })
        SET s.title = $title, s.sourceUrl = $sourceUrl
        CREATE (c)-[:HAS_SERIES]->(s)
        CREATE (s)-[:CREATED_BY]->(u)
        WITH c, s
        UNWIND range(0, size($pulseIds) - 1) AS i
        MATCH (c)-[:HAS_PULSE]->(p:FieldPulse {id: $pulseIds[i]})
        CREATE (s)-[:HAS_PART {position: i + 1}]->(p)
        `,
        { contextId, userId, seriesId, title, sourceUrl, pulseIds }
      )
      await writeLog(tx, {
        userId,
        contextId,
        description: `Linked ${pulseIds.length} pulses as a series in "${
          (gateRecord.get('title') as string | null) || 'Untitled'
        }"`,
        metadata: {
          action: 'pulse_series_created',
          seriesId,
          contextId,
          partCount: pulseIds.length,
        },
        pulseIds,
      })
      const series = await readSeries(tx, seriesId)
      return series ? { ok: true, series } : FORBIDDEN
    })
  } finally {
    await session.close()
  }
}

export async function appendPulseSeriesParts(
  deps: PulseSeriesDependencies,
  input: SeriesPartsInput
): Promise<PulseSeriesResult> {
  const userId = input.currentUserId?.trim() || ''
  const seriesId = input.seriesId?.trim() || ''
  const pulseIds = normalizeIds(input.pulseIds)
  if (!userId) return FORBIDDEN
  if (!seriesId) return invalidInput('seriesId is required.')
  if (pulseIds === null) return invalidInput(DUPLICATE)
  if (pulseIds.length === 0) return invalidInput('Give at least one pulse to add.')
  if (pulseIds.length > MAX_SERIES_PARTS) return invalidInput(TOO_MANY)

  const session = deps.driver.session()
  try {
    return await session.executeWrite(async (tx): Promise<PulseSeriesResult> => {
      const gate = await seriesGate(tx, seriesId, userId)
      if (!gate) return FORBIDDEN

      await lockNodes(tx, pulseIds, seriesId)
      // A concurrent remove can dissolve the series between the gate and the
      // lock; with nothing to append to, write nothing (no Log either).
      const before = await readSeries(tx, seriesId)
      if (!before) return FORBIDDEN
      const problem =
        (await checkTargets(tx, gate.contextId, pulseIds)) ??
        (await checkMembership(tx, userId, gate.contextId, pulseIds, seriesId))
      if (problem) return problem
      if (before.parts.some((p) => pulseIds.includes(p.id))) {
        return invalidInput('That pulse is already a part of this series.')
      }
      if (before.total + pulseIds.length > MAX_SERIES_PARTS) return invalidInput(TOO_MANY)

      await compactParts(tx, seriesId)
      await tx.run(
        `
        MATCH (c:FieldContext {id: $contextId})-[:HAS_SERIES]->(s:PulseSeries {id: $seriesId})
        SET s.modifiedAt = datetime()
        WITH c, s
        UNWIND range(0, size($pulseIds) - 1) AS i
        MATCH (c)-[:HAS_PULSE]->(p:FieldPulse {id: $pulseIds[i]})
        CREATE (s)-[:HAS_PART {position: $base + i + 1}]->(p)
        `,
        { contextId: gate.contextId, seriesId, pulseIds, base: before.total }
      )
      await writeLog(tx, {
        userId,
        contextId: gate.contextId,
        description: `Added ${pulseIds.length} ${
          pulseIds.length === 1 ? 'part' : 'parts'
        } to a series`,
        metadata: {
          action: 'pulse_series_appended',
          seriesId,
          contextId: gate.contextId,
          partCount: pulseIds.length,
        },
        pulseIds,
      })
      const series = await readSeries(tx, seriesId)
      return series ? { ok: true, series } : FORBIDDEN
    })
  } finally {
    await session.close()
  }
}

export async function reorderPulseSeries(
  deps: PulseSeriesDependencies,
  input: SeriesPartsInput
): Promise<PulseSeriesResult> {
  const userId = input.currentUserId?.trim() || ''
  const seriesId = input.seriesId?.trim() || ''
  const pulseIds = normalizeIds(input.pulseIds)
  if (!userId) return FORBIDDEN
  if (!seriesId) return invalidInput('seriesId is required.')
  if (pulseIds === null) return invalidInput(DUPLICATE)
  if (pulseIds.length === 0) return invalidInput('Give the full new order of the parts.')

  const session = deps.driver.session()
  try {
    return await session.executeWrite(async (tx): Promise<PulseSeriesResult> => {
      const gate = await seriesGate(tx, seriesId, userId)
      if (!gate) return FORBIDDEN

      await lockNodes(tx, [], seriesId)
      const current = await readSeries(tx, seriesId)
      if (!current) return FORBIDDEN
      const currentIds = new Set(current.parts.map((p) => p.id))
      const isPermutation =
        currentIds.size === pulseIds.length && pulseIds.every((id) => currentIds.has(id))
      if (!isPermutation) {
        return invalidInput('List every part of the series exactly once, in the new order.')
      }

      await compactParts(tx, seriesId)
      await tx.run(
        `
        MATCH (s:PulseSeries {id: $seriesId})
        SET s.modifiedAt = datetime()
        WITH s
        UNWIND range(0, size($pulseIds) - 1) AS i
        MATCH (s)-[r:HAS_PART]->(:FieldPulse {id: $pulseIds[i]})
        SET r.position = i + 1
        `,
        { seriesId, pulseIds }
      )
      await writeLog(tx, {
        userId,
        contextId: gate.contextId,
        description: `Reordered a series of ${pulseIds.length} parts`,
        metadata: {
          action: 'pulse_series_reordered',
          seriesId,
          contextId: gate.contextId,
          partCount: pulseIds.length,
        },
        pulseIds,
      })
      const series = await readSeries(tx, seriesId)
      return series ? { ok: true, series } : FORBIDDEN
    })
  } finally {
    await session.close()
  }
}

export async function removePulseFromSeries(
  deps: PulseSeriesDependencies,
  input: RemovePulseFromSeriesInput
): Promise<RemovePulseFromSeriesResult> {
  const userId = input.currentUserId?.trim() || ''
  const seriesId = input.seriesId?.trim() || ''
  const pulseId = input.pulseId?.trim() || ''
  if (!userId) return FORBIDDEN
  if (!seriesId) return invalidInput('seriesId is required.')
  if (!pulseId) return invalidInput('pulseId is required.')

  const session = deps.driver.session()
  try {
    return await session.executeWrite(async (tx): Promise<RemovePulseFromSeriesResult> => {
      const gate = await seriesGate(tx, seriesId, userId)
      if (!gate) return FORBIDDEN

      await lockNodes(tx, [], seriesId)
      const current = await readSeries(tx, seriesId)
      if (!current) return FORBIDDEN
      if (!current.parts.some((p) => p.id === pulseId)) {
        return {
          ok: false,
          reason: 'invalid_target',
          error: 'That pulse is not a part of this series.',
        }
      }

      if (current.total - 1 < MIN_SERIES_PARTS) {
        await dissolveSeries(tx, userId, current, 'Unlinked a series (fewer than two parts were left)')
        return { ok: true, seriesId, dissolved: true, series: null }
      }

      await tx.run(
        `
        MATCH (s:PulseSeries {id: $seriesId})-[r:HAS_PART]->(:FieldPulse {id: $pulseId})
        DELETE r
        SET s.modifiedAt = datetime()
        `,
        { seriesId, pulseId }
      )
      await compactParts(tx, seriesId)
      await writeLog(tx, {
        userId,
        contextId: gate.contextId,
        description: 'Removed a part from a series',
        metadata: {
          action: 'pulse_series_part_removed',
          seriesId,
          contextId: gate.contextId,
          partCount: 1,
        },
        pulseIds: [pulseId],
      })
      const series = await readSeries(tx, seriesId)
      return { ok: true, seriesId, dissolved: false, series }
    })
  } finally {
    await session.close()
  }
}

export { getPulseSeriesForPulse } from './read-series'
