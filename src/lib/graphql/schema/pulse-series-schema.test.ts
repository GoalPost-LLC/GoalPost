import { readFileSync } from 'node:fs'
import path from 'node:path'
import { Neo4jGraphQL } from '@neo4j/graphql'
import { parse, validate, type GraphQLSchema } from 'graphql'

/**
 * ADR-022 — the series API is only the custom operations. No database.
 *
 * The series payload types are plain objects returned by custom resolvers.
 * Undecorated, @neo4j/graphql would treat each as a node and generate open
 * CRUD roots (`createPulseSeriesViews`, `pulseSeriesParts`, ...) with no
 * @authorization — a way to write PulseSeries-shaped junk, or to sidestep the
 * one-series-per-pulse and same-field rules. This suite compiles the real SDL
 * and checks only the five intended operations exist.
 */

const stubDriver = {
  session: () => ({
    executeRead: async () => ({ records: [] }),
    executeWrite: async () => ({ records: [] }),
    run: async () => ({
      records: [],
      summary: { counters: { updates: () => ({}), containsUpdates: () => false } },
    }),
    close: async () => {},
  }),
  close: async () => {},
}

let schema: GraphQLSchema

beforeAll(async () => {
  const sdl = readFileSync(path.join(process.cwd(), 'src/lib/graphql/schema/schema.gql'), 'utf8')
  schema = await new Neo4jGraphQL({
    typeDefs: sdl,
    resolvers: {
      Person: { name: () => '' },
      User: { name: () => '' },
      Document: { downloadUrl: () => null },
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    driver: stubDriver as any,
    features: { authorization: { key: 'pulse-series-schema-test' } },
  }).getSchema()
}, 60_000)

const SERIES_TYPES = [
  'PulseSeriesPart',
  'PulseSeriesView',
  'PulseSeriesPosition',
  'RemovePulseFromSeriesResponse',
]

describe('pulse series GraphQL surface', () => {
  it('exposes exactly the intended series operations', () => {
    const mutations = Object.keys(schema.getMutationType()!.getFields()).filter((f) =>
      /series/i.test(f)
    )
    expect(mutations.sort()).toEqual(
      [
        'appendPulseSeriesParts',
        'createPulseSeries',
        'removePulseFromSeries',
        'reorderPulseSeries',
      ].sort()
    )
    const queries = Object.keys(schema.getQueryType()!.getFields()).filter((f) =>
      /series/i.test(f)
    )
    expect(queries).toEqual(['pulseSeries'])
  })

  it('generates no node roots for the payload types', () => {
    for (const name of SERIES_TYPES) {
      expect(schema.getType(`${name}CreateInput`)).toBeUndefined()
      expect(schema.getType(`${name}Where`)).toBeUndefined()
    }
  })

  it('accepts a pulse view query for Part N of M', () => {
    const doc = parse(`
      query ($pulseId: ID!) {
        pulseSeries(pulseId: $pulseId) {
          seriesId position total
          previous { id title } next { id title }
          parts { id title position pulseType }
        }
      }
    `)
    expect(validate(schema, doc)).toEqual([])
  })
})
