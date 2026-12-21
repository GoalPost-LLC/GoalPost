import { GraphQLError } from 'graphql'
import { driver } from '@/lib/neo4j/driver'
import {
  appendPulseSeriesParts,
  createPulseSeries,
  getPulseSeriesForPulse,
  removePulseFromSeries,
  reorderPulseSeries,
  type PulseSeriesFailure,
} from '@/lib/pulse-series/pulse-series'

/**
 * GraphQL surface for ordered pulse series (ADR-022).
 *
 *   query    pulseSeries(pulseId)                         -> PulseSeriesPosition
 *   mutation createPulseSeries(contextId, pulseIds, ...)  -> PulseSeriesView
 *   mutation appendPulseSeriesParts(seriesId, pulseIds)   -> PulseSeriesView
 *   mutation reorderPulseSeries(seriesId, pulseIds)       -> PulseSeriesView
 *   mutation removePulseFromSeries(seriesId, pulseId)     -> RemovePulseFromSeriesResponse
 *
 * Every rule (permission, same field, one series per pulse, order integrity,
 * activity Log) lives in `src/lib/pulse-series/pulse-series.ts`; this file
 * only maps its typed failures onto GraphQL error codes.
 */

interface ResolverContext {
  jwt?: { user?: { id?: string } }
}

function requireUserId(context: ResolverContext): string {
  const userId = context.jwt?.user?.id?.trim() || ''
  if (!userId) {
    throw new GraphQLError('Authentication required.', {
      extensions: { code: 'UNAUTHENTICATED' },
    })
  }
  return userId
}

function fail(failure: PulseSeriesFailure): never {
  throw new GraphQLError(failure.error, {
    extensions: {
      code: failure.reason === 'forbidden' ? 'FORBIDDEN' : 'BAD_USER_INPUT',
      reason: failure.reason,
    },
  })
}

function ids(value: unknown): string[] {
  return Array.isArray(value) ? value.map((v) => String(v ?? '')) : []
}

export const pulseSeriesQueries = {
  pulseSeries: async (
    _parent: unknown,
    args: { pulseId: string },
    context: ResolverContext
  ) => {
    const userId = requireUserId(context)
    return getPulseSeriesForPulse(
      { driver },
      { currentUserId: userId, pulseId: String(args.pulseId ?? '') }
    )
  },
}

export const pulseSeriesMutations = {
  createPulseSeries: async (
    _parent: unknown,
    args: {
      contextId: string
      pulseIds: string[]
      title?: string | null
      sourceUrl?: string | null
    },
    context: ResolverContext
  ) => {
    const userId = requireUserId(context)
    const result = await createPulseSeries(
      { driver },
      {
        currentUserId: userId,
        contextId: String(args.contextId ?? ''),
        pulseIds: ids(args.pulseIds),
        title: args.title ?? null,
        sourceUrl: args.sourceUrl ?? null,
      }
    )
    if (!result.ok) fail(result)
    return result.series
  },

  appendPulseSeriesParts: async (
    _parent: unknown,
    args: { seriesId: string; pulseIds: string[] },
    context: ResolverContext
  ) => {
    const userId = requireUserId(context)
    const result = await appendPulseSeriesParts(
      { driver },
      {
        currentUserId: userId,
        seriesId: String(args.seriesId ?? ''),
        pulseIds: ids(args.pulseIds),
      }
    )
    if (!result.ok) fail(result)
    return result.series
  },

  reorderPulseSeries: async (
    _parent: unknown,
    args: { seriesId: string; pulseIds: string[] },
    context: ResolverContext
  ) => {
    const userId = requireUserId(context)
    const result = await reorderPulseSeries(
      { driver },
      {
        currentUserId: userId,
        seriesId: String(args.seriesId ?? ''),
        pulseIds: ids(args.pulseIds),
      }
    )
    if (!result.ok) fail(result)
    return result.series
  },

  removePulseFromSeries: async (
    _parent: unknown,
    args: { seriesId: string; pulseId: string },
    context: ResolverContext
  ) => {
    const userId = requireUserId(context)
    const result = await removePulseFromSeries(
      { driver },
      {
        currentUserId: userId,
        seriesId: String(args.seriesId ?? ''),
        pulseId: String(args.pulseId ?? ''),
      }
    )
    if (!result.ok) fail(result)
    return {
      seriesId: result.seriesId,
      dissolved: result.dissolved,
      series: result.series,
    }
  },
}
