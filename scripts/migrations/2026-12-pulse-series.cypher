// Ordered pulse series (ADR-022, kb/06-adr.md).
//
// The only schema change the feature needs. PulseSeries nodes and the
// HAS_SERIES / HAS_PART edges are created by the application on first use, so
// there is no data to backfill. Safe to run more than once.
//
// Run this by hand against each environment (dev, then demo, then production)
// in Neo4j Browser / cypher-shell. Do NOT use `npm run init:db` for it: that
// script begins by deleting every node.
//
// Check first (expect no row named pulse_series_id):
//   SHOW CONSTRAINTS YIELD name WHERE name = 'pulse_series_id' RETURN name;

CREATE CONSTRAINT pulse_series_id IF NOT EXISTS
FOR (n:PulseSeries) REQUIRE n.id IS UNIQUE;
