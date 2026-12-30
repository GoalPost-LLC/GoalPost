// Saved import files (WF-11 step 1b) — the :ImportSourceUpload record.
//
// Additive: one uniqueness constraint and one range index on a new label.
// Nothing existing is touched, and the feature works before these are issued
// (the label is small; they keep the by-id writes and the retention sweep
// from scanning it as it grows). Safe to run more than once.
//
// `scripts/init-db.js` declares the same two, but that script wipes the
// database, so on a live one issue them here:
//
//   cypher-shell -a <uri> -u <user> -p <password> -f scripts/migrations/2026-12-import-source-upload.cypher

CREATE CONSTRAINT import_source_upload_id IF NOT EXISTS
FOR (n:ImportSourceUpload) REQUIRE n.id IS UNIQUE;

CREATE INDEX import_source_upload_created_at IF NOT EXISTS
FOR (s:ImportSourceUpload) ON (s.createdAt);
