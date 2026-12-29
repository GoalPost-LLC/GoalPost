/**
 * Re-run a saved import (WF-11 step 1b) — for support, after a parser fix.
 *
 * When a member picks files in "Import articles" or "Import from WordPress",
 * a private copy of the source files is kept for 30 days with a record of what
 * the browser's parser made of them. This script reads a saved pick back, runs
 * it through the parser as it is in THIS checkout, and can queue the result as
 * an import for the member, so they do not have to upload anything again.
 *
 * It runs against whatever database and bucket the loaded env file points at,
 * and prints the database host before doing anything. Nothing is written
 * without `--enqueue`.
 *
 *   # the 20 most recent picks (add --email to narrow to one member)
 *   DOTENV_CONFIG_PATH=./.env.local npx tsx scripts/retry-saved-import.ts --list
 *
 *   # dry run: what the current parser makes of one pick, beside what the
 *   # browser recorded at the time
 *   DOTENV_CONFIG_PATH=./.env.local npx tsx scripts/retry-saved-import.ts --import <id>
 *
 *   # also save the files locally to look at them
 *   ... --import <id> --download ./tmp/saved-import
 *
 *   # queue it for the member (articles: one part of up to 300 rows per run;
 *   # a WordPress .xml: imported directly, in batches)
 *   ... --import <id> --enqueue [--part 2] [--fallback-author "Name"] [--include-pages]
 *                               [--field <fieldContextId>] [--force]
 *
 * `--field` sends it to another field than the one on the record. Use it for a
 * WordPress .xml when the member says where they wanted it: that dialog lets
 * them change the target field (and tick "Also import pages") after picking,
 * and the record only knows where the dialog was opened. `--force` queues even
 * though some of the pick's files never reached storage.
 *
 * A queued article import is picked up by /api/cron/process-article-imports
 * (every minute in production). The member sees it in the field's import list
 * and in a chat thread, like an import they started themselves.
 */

import 'dotenv/config.js'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { driver } from '../src/lib/neo4j/driver'
import { resolveIngestBlobStore } from '../src/lib/ingest/resolve-blob-store'
import {
  listImportSourceUploads,
  loadImportSourceUpload,
  loadImportTargetField,
  type ImportSourceRecord,
} from '../src/lib/imports/import-source-store'
import {
  enqueueSavedArticleImport,
  importSavedWxrPosts,
  loadSavedImportFiles,
  reparseSavedImport,
  targetOfRecord,
} from '../src/lib/imports/import-source-retry'
import {
  stripControlChars,
  type ImportSourceOutcome,
} from '../src/lib/imports/import-source'
import { summarizeWxrOutcomes } from '../src/lib/imports/wxr/wxr-import'

const args = process.argv.slice(2)
const flag = (name: string) => args.includes(`--${name}`)
const value = (name: string) => {
  const at = args.indexOf(`--${name}`)
  return at === -1 ? undefined : args[at + 1]
}

/**
 * Everything printed below came from a browser or from member data. Control
 * characters are removed before it reaches the terminal, so a file name or a
 * field title cannot rewrite the lines around it.
 */
const say = (text: string) =>
  text.split('\n').forEach((line) => console.log(stripControlChars(line)))
const sayLines = say

function describeOutcome(outcome: ImportSourceOutcome | null): string {
  if (!outcome) return '  (nothing recorded)'
  const lines = [
    `  ${outcome.status} by ${outcome.parser}: ${outcome.validRows} valid, ${outcome.invalidRows} not`,
  ]
  if (outcome.message) lines.push(`  shown to the member: ${outcome.message}`)
  for (const error of outcome.topErrors) {
    lines.push(`  ${String(error.count).padStart(5)} × ${error.message}`)
  }
  if (outcome.fieldNames.length > 0) {
    lines.push(`  field names: ${outcome.fieldNames.join(', ')}`)
  }
  const stats = Object.entries(outcome.stats)
  if (stats.length > 0) {
    lines.push(`  counts: ${stats.map(([k, v]) => `${k}=${v}`).join(' ')}`)
  }
  return lines.join('\n')
}

function describeRecord(record: ImportSourceRecord): string {
  const who = record.requesterEmail || record.requesterName || '(member gone)'
  const where = record.fieldContextId
    ? `${record.fieldContextTitle || 'Untitled field'}${record.fieldDeleted ? ' (deleted)' : ''}`
    : '(field gone)'
  const result = record.outcome
    ? `${record.outcome.status} ${record.outcome.validRows}/${record.outcome.validRows + record.outcome.invalidRows}`
    : 'no outcome'
  return `${record.id}  ${record.createdAt.slice(0, 16)}  ${record.status.padEnd(13)} ${record.entry.padEnd(9)} ${result.padEnd(18)} ${who} → ${where}`
}

async function main() {
  const dbHost = (process.env.NEO4J_URI ?? 'localhost (default)').replace(/^.*\/\//, '')
  console.log(`Database: ${dbHost}   Bucket: ${process.env.INGEST_BLOB_BACKEND === 'memory' ? '(memory)' : process.env.S3_BUCKET}\n`)

  if (flag('list')) {
    const records = await listImportSourceUploads(driver, {
      limit: Number(value('limit') ?? 20),
      email: value('email'),
    })
    if (records.length === 0) console.log('No saved imports.')
    for (const record of records) say(describeRecord(record))
    return
  }

  const id = value('import')
  if (!id) {
    console.log('Use --list, or --import <id>. See the top of this file.')
    process.exitCode = 1
    return
  }

  const record = await loadImportSourceUpload(driver, id)
  if (!record) {
    console.log(`No saved import with id ${id} (they are deleted after 30 days).`)
    process.exitCode = 1
    return
  }

  say(describeRecord(record))
  console.log('\nPicked:')
  for (const file of record.picked) say(`  ${file.name}  (${file.sizeBytes} bytes)`)
  console.log('Kept:')
  for (const file of record.files) {
    say(`  ${file.name}  (${file.sizeBytes} bytes)${file.stored ? '' : '  — upload not confirmed'}`)
  }
  if (record.jobIds.length > 0) say(`Import jobs from this pick: ${record.jobIds.join(', ')}`)
  if (record.retriedAt) say(`Last queued by support: ${record.retriedAt.slice(0, 16)}`)
  console.log('\nRecorded in the browser at the time:')
  sayLines(describeOutcome(record.outcome))

  const { files, missing } = await loadSavedImportFiles(record, resolveIngestBlobStore())
  if (missing.length > 0) say(`\nNot in storage: ${missing.join(', ')}`)
  if (files.length === 0) {
    console.log('\nNo files are stored for this pick, so there is nothing to re-run.')
    process.exitCode = 1
    return
  }

  const downloadDir = value('download')
  if (downloadDir) {
    await mkdir(downloadDir, { recursive: true })
    for (const [index, file] of files.entries()) {
      const target = path.join(downloadDir, `${index}-${path.basename(file.name)}`)
      await writeFile(target, file.buffer)
      say(`Saved ${target}`)
    }
  }

  const reparsed = reparseSavedImport(record.entry, files, {
    fallbackAuthor: value('fallback-author'),
    includePages: flag('include-pages'),
  })
  console.log('\nWith the parser in this checkout:')
  sayLines(describeOutcome(reparsed.outcome))
  if (reparsed.articleParts.length > 1) {
    console.log(`  ${reparsed.articleParts.length} parts: ${reparsed.articleParts.map((part) => part.length).join(', ')} rows`)
  }

  if (!flag('enqueue')) {
    console.log('\nDry run — nothing was queued. Add --enqueue to queue it for the member.')
    return
  }

  if (missing.length > 0 && !flag('force')) {
    console.log('\nNot queued: some of the files the member picked are not in storage (listed above), so this is not')
    console.log('the import they would have had (a missing users file leaves posts without authors). Add --force to queue it anyway.')
    process.exitCode = 1
    return
  }

  let target = targetOfRecord(record)
  const fieldOverride = value('field')
  if (fieldOverride) {
    const field = await loadImportTargetField(driver, fieldOverride)
    if (!field) {
      console.log(`\nNot queued: no field with id ${fieldOverride}.`)
      process.exitCode = 1
      return
    }
    target = { fieldContextId: field.id, title: field.title, deleted: field.deleted }
  }
  say(`\nGoing into the field: ${target.title || 'Untitled field'}${fieldOverride ? ' (chosen with --field)' : ' (the field the dialog was opened on)'}`)
  say(`As the member: ${record.requesterEmail || record.requesterName}`)

  if (reparsed.wxrPosts.length > 0) {
    const result = await importSavedWxrPosts(
      driver,
      record,
      reparsed.wxrPosts,
      (done, total) => console.log(`  ${done} of ${total} posts`),
      target
    )
    if (!result.imported) {
      say(`\nNot imported: ${result.reason}`)
      process.exitCode = 1
      return
    }
    console.log('\nImported:', JSON.stringify(summarizeWxrOutcomes(result.outcomes)))
    if (result.refused > 0) console.log(`${result.refused} posts were left out: the import route would refuse them.`)
    return
  }

  const partNumber = Number(value('part') ?? 1)
  const rows = reparsed.articleParts[partNumber - 1] ?? []
  const result = await enqueueSavedArticleImport(driver, record, rows, target)
  if (!result.queued) {
    say(`\nNot queued: ${result.reason}`)
    process.exitCode = 1
    return
  }
  console.log(`\nQueued ${result.rows} rows as ${result.jobId} (part ${partNumber} of ${reparsed.articleParts.length}).`)
  console.log('The import cron picks it up within a minute in production. Elsewhere, trigger it:')
  console.log('  curl -H "Authorization: Bearer $CRON_SECRET" <app url>/api/cron/process-article-imports')
  if (partNumber < reparsed.articleParts.length) {
    console.log(`Run again with --part ${partNumber + 1} once it has finished.`)
  }
}

main()
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(() => driver.close())
