import { randomUUID } from 'node:crypto'
import type { Driver } from 'neo4j-driver'
import { createPulseSeries, memberPredicate, MIN_SERIES_PARTS, writeLog } from '@/lib/pulse-series/pulse-series'
import { planWxrPost, type PlannedWxrPost } from './wxr-plan'
import {
  WXR_PULSE_TYPE,
  WXR_RESOURCE_TYPE,
  type WxrPostInput,
  type WxrPostOutcome,
} from './wxr-import'

/**
 * Server-side writes for the WordPress import (ADR-023, WF-15).
 *
 * One post is one write transaction: it re-checks that the member may edit
 * the field's Space (owner, ADMIN or MEMBER — `canEditContent`), locks the
 * field so two imports into it cannot both pass the "already imported" check,
 * skips a post whose key is already on a pulse in this field, and otherwise
 * creates its pulses and one activity Log together. A post that split into
 * parts is then linked as a PulseSeries through `createPulseSeries`, the only
 * series write path (ADR-022), which re-checks authorization and logs itself.
 *
 * If the series write fails after the pulses landed, importing the file again
 * finds the pulses by key and links them then — re-import is the repair path.
 *
 * Pulses are authored (INITIATED_BY) by the importing member. The WordPress
 * author, date, URL, categories and tags are kept as source properties on
 * each pulse; none of them is a Person or a new node. Embeddings are not
 * generated here: imported pulses are picked up by the nightly sweep like any
 * other new pulse (ADR-008, WF-05).
 */

export interface WxrImportDependencies {
  driver: Driver
}

/** Member-safe copy; raw errors go to the server log only (kb/07 Rule 1). */
export const WXR_POST_FAILED_MESSAGE = 'Something went wrong while saving this post. Importing the file again retries it.'
export const WXR_FORBIDDEN_MESSAGE = 'This field is not available, or you cannot add pulses to it.'

type WriteResult =
  | { kind: 'forbidden' }
  | { kind: 'existing'; pulseIds: string[]; inSeries: boolean }
  | { kind: 'created'; pulseIds: string[] }

async function writePostPulses(
  driver: Driver,
  userId: string,
  contextId: string,
  plan: PlannedWxrPost
): Promise<WriteResult> {
  const session = driver.session()
  try {
    return await session.executeWrite(async (tx): Promise<WriteResult> => {
      // Lock the field first, then gate: the lock serialises imports into this
      // field (the "already imported" check below must not race a concurrent
      // import of the same post), and gating under it means a field
      // soft-deleted, or a member demoted, a moment ago is seen here.
      const gate = await tx.run(
        `
        MATCH (space:Space)-[:HAS_CONTEXT]->(c:FieldContext {id: $contextId})
        WITH c, space LIMIT 1
        SET c.__wxrImportLock = true
        REMOVE c.__wxrImportLock
        WITH c, space
        WHERE c.deletedAt IS NULL
        RETURN c.title AS title, ${memberPredicate(true)} AS allowed
        `,
        { contextId, userId }
      )
      const gateRecord = gate.records[0]
      if (!gateRecord || !gateRecord.get('allowed')) return { kind: 'forbidden' }
      const fieldTitle = (gateRecord.get('title') as string | null)?.trim() || 'Untitled'

      const existing = await tx.run(
        `
        // Anchored on the sparse pulse_wxr_import_key index, so the lookup does
        // not grow with the size of the field.
        MATCH (p:FieldPulse {wxrImportKey: $key})
        WHERE p.deletedAt IS NULL
          AND EXISTS { (:FieldContext {id: $contextId})-[:HAS_PULSE]->(p) }
        RETURN p.id AS id,
               EXISTS {
                 (:FieldContext {id: $contextId})-[:HAS_SERIES]->(:PulseSeries)-[:HAS_PART]->(p)
               } AS inSeries
        ORDER BY p.wxrPart ASC
        `,
        { contextId, key: plan.key }
      )
      if (existing.records.length > 0) {
        return {
          kind: 'existing',
          pulseIds: existing.records.map((r) => r.get('id') as string),
          inSeries: existing.records.some((r) => r.get('inSeries') === true),
        }
      }

      const parts = plan.parts.map((part, index) => ({
        id: `pulse_${randomUUID()}`,
        title: part.title,
        content: part.content,
        part: index + 1,
      }))
      const createdResult = await tx.run(
        `
        MATCH (c:FieldContext {id: $contextId})
        MATCH (u:Person {id: $userId})
        UNWIND $parts AS part
        CREATE (p:FieldPulse:${WXR_PULSE_TYPE} {
          id: part.id,
          title: part.title,
          content: part.content,
          resourceType: $resourceType,
          wxrImportKey: $key,
          wxrPart: part.part,
          importSource: 'wordpress',
          createdAt: datetime(),
          updatedAt: datetime()
        })
        SET p.sourceUrl = $sourceUrl,
            p.location = $sourceUrl,
            p.time = $date,
            p.sourceAuthorName = $authorName,
            p.sourcePublishedAt = $publishedAt,
            p.sourceCategories = $categories,
            p.sourceTags = $tags
        CREATE (c)-[:HAS_PULSE]->(p)
        CREATE (p)-[:INITIATED_BY]->(u)
        RETURN count(p) AS created
        `,
        {
          contextId,
          userId,
          parts,
          key: plan.key,
          resourceType: WXR_RESOURCE_TYPE,
          sourceUrl: plan.sourceUrl,
          date: plan.date,
          authorName: plan.authorName,
          publishedAt: plan.publishedAt,
          categories: plan.categories,
          tags: plan.tags,
        }
      )
      if (Number(createdResult.records[0]?.get('created') ?? 0) !== parts.length) {
        // Roll the whole post back rather than report pulses that do not exist.
        throw new Error('wxr-import: pulse create matched nothing')
      }
      const pulseIds = parts.map((p) => p.id)
      await writeLog(tx, {
        userId,
        contextId,
        description:
          parts.length > 1
            ? `Imported blog post "${plan.title}" into "${fieldTitle}" as ${parts.length} pulses`
            : `Imported blog post "${plan.title}" into "${fieldTitle}"`,
        metadata: {
          source: 'wordpress-import',
          action: 'wxr_post_imported',
          fieldContextId: contextId,
          partCount: parts.length,
        },
        pulseIds,
      })
      return { kind: 'created', pulseIds }
    })
  } finally {
    await session.close()
  }
}

/** Import one post. Never throws: a failure is an outcome. */
export async function importWxrPost(
  deps: WxrImportDependencies,
  input: { userId: string; fieldContextId: string; post: WxrPostInput }
): Promise<WxrPostOutcome> {
  const plan = planWxrPost(input.post)
  const base = { key: plan.key, title: plan.title }
  try {
    const written = await writePostPulses(deps.driver, input.userId, input.fieldContextId, plan)
    if (written.kind === 'forbidden') {
      return { ...base, status: 'failed', parts: 0, series: false, message: WXR_FORBIDDEN_MESSAGE }
    }
    const pulseIds = written.pulseIds
    const needsSeries =
      pulseIds.length >= MIN_SERIES_PARTS && (written.kind === 'created' || !written.inSeries)
    let series = written.kind === 'existing' && written.inSeries
    let message: string | undefined
    if (needsSeries) {
      const result = await createPulseSeries(deps, {
        currentUserId: input.userId,
        contextId: input.fieldContextId,
        pulseIds,
        title: plan.title,
        sourceUrl: plan.sourceUrl,
      })
      // Another import of the same file may have linked them a moment ago.
      series = result.ok || result.reason === 'already_in_series'
      if (!series) {
        console.error('[wxr-import] series link failed', { key: plan.key, reason: result.ok ? null : result.reason })
        message = 'The parts were saved but could not be linked as a series. Importing the file again links them.'
      }
    }
    return {
      ...base,
      status: written.kind === 'created' ? 'imported' : 'skipped_existing',
      parts: pulseIds.length,
      series,
      ...(message ? { message } : {}),
    }
  } catch (error) {
    console.error('[wxr-import] post write failed', { key: plan.key, error })
    return { ...base, status: 'failed', parts: 0, series: false, message: WXR_POST_FAILED_MESSAGE }
  }
}

/** Import a batch in order, one post at a time (a post listed twice then matches itself). */
export async function importWxrPosts(
  deps: WxrImportDependencies,
  input: { userId: string; fieldContextId: string; posts: WxrPostInput[] }
): Promise<WxrPostOutcome[]> {
  const outcomes: WxrPostOutcome[] = []
  for (const post of input.posts) {
    outcomes.push(await importWxrPost(deps, { userId: input.userId, fieldContextId: input.fieldContextId, post }))
  }
  return outcomes
}
