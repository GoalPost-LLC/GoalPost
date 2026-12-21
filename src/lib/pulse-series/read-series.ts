import {
  memberPredicate,
  MIN_SERIES_PARTS,
  toView,
  VIEW_RETURN,
  type PulseSeriesDependencies,
  type PulseSeriesPosition,
} from './series-store'

/**
 * The series a pulse is a part of, as the caller may see it, or null. Null
 * when the pulse is in no series, the caller cannot view the series' field,
 * or fewer than MIN_SERIES_PARTS live parts are left. A pulse shared into
 * fields of two Spaces may be in a series in each; the caller sees the newest
 * one they can view.
 */
export async function getPulseSeriesForPulse(
  deps: PulseSeriesDependencies,
  input: { currentUserId: string; pulseId: string }
): Promise<PulseSeriesPosition | null> {
  const userId = input.currentUserId?.trim() || ''
  const pulseId = input.pulseId?.trim() || ''
  if (!userId || !pulseId) return null

  const session = deps.driver.session()
  try {
    const result = await session.executeRead((tx) =>
      tx.run(
        `
        MATCH (space:Space)-[:HAS_CONTEXT]->(c:FieldContext)-[:HAS_SERIES]->(s:PulseSeries)
              -[:HAS_PART]->(me:FieldPulse {id: $pulseId})
        WHERE me.deletedAt IS NULL
          AND EXISTS { (c)-[:HAS_PULSE]->(me) }
          AND ${memberPredicate(false)}
        WITH s, c ORDER BY s.createdAt DESC
        LIMIT 1
        OPTIONAL MATCH (s)-[r:HAS_PART]->(p:FieldPulse)
        WHERE p.deletedAt IS NULL AND EXISTS { (c)-[:HAS_PULSE]->(p) }
        WITH s, c, r, p ORDER BY r.position ASC
        ${VIEW_RETURN}
        `,
        { pulseId, userId }
      )
    )
    const record = result.records[0]
    if (!record) return null
    const view = toView(record.toObject())
    if (view.total < MIN_SERIES_PARTS) return null
    const index = view.parts.findIndex((p) => p.id === pulseId)
    if (index < 0) return null
    return {
      ...view,
      position: index + 1,
      previous: index > 0 ? view.parts[index - 1] : null,
      next: index < view.parts.length - 1 ? view.parts[index + 1] : null,
    }
  } finally {
    await session.close()
  }
}
