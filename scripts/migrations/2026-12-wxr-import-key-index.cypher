// WordPress import (ADR-023, kb/06-adr.md).
//
// The only schema change the feature needs: an index for the per-post
// "already imported into this field?" seek on FieldPulse.wxrImportKey. It is
// not a constraint (the key is unique per field, not globally; the import
// enforces that under a lock). Sparse: only imported pulses carry the
// property, so it costs nothing on existing data. Safe to run more than once.
//
// Run this by hand against each environment (dev, then demo, then production)
// in Neo4j Browser / cypher-shell. Do NOT use `npm run init:db` for it: that
// script begins by deleting every node.
//
// Check first (expect no row):
//   SHOW INDEXES YIELD name WHERE name = 'pulse_wxr_import_key' RETURN name;

CREATE INDEX pulse_wxr_import_key IF NOT EXISTS
FOR (p:FieldPulse) ON (p.wxrImportKey);
