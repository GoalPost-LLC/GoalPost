import { MAX_WORDPRESS_FILE_BYTES, wordPressFileKind } from './wordpress-jsonl'
import { readZip, ZipReadError } from './zip-reader'

/**
 * Turns any .zip among the picked files into the files inside it, so a
 * WordPress export can be chosen (or dropped) exactly as it was downloaded.
 *
 * Only files an import could use are actually read out of the zip. Everything
 * else — images, media lists, comments — comes back as an empty stand-in with
 * the same name, the way a dropped folder is walked, so the "files left
 * unread" count stays honest without unpacking a blog's whole media library.
 */

const ZIP_NAME = /\.zip$/i
const IMPORTABLE_NAME = /\.(csv|xlsx|jsonl|ndjson|json|xml)$/i
/** Matches the WordPress .xml import's own limit; nothing larger is usable. */
const MAX_ENTRY_BYTES = 100 * 1024 * 1024
/** Everything read out of one pick, together. */
const MAX_TOTAL_BYTES = 150 * 1024 * 1024

const megabytes = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`

const baseName = (path: string) => path.replace(/^.*\//, '')

/** A file the import would open, judged by name before it is unpacked. */
export function isImportable(path: string): boolean {
  const name = baseName(path)
  // macOS adds a "._name" twin for every file it zips.
  if (name.startsWith('.') || path.startsWith('__MACOSX/')) return false
  if (!IMPORTABLE_NAME.test(name)) return false
  if (/\.(csv|xlsx|xml)$/i.test(name)) return true
  return wordPressFileKind(name) !== 'other'
}

export async function expandZipFiles(picked: File[]): Promise<File[]> {
  if (!picked.some((file) => ZIP_NAME.test(file.name))) return picked

  const out: File[] = []
  let total = 0
  for (const file of picked) {
    if (!ZIP_NAME.test(file.name)) {
      out.push(file)
      continue
    }
    const entries = await readZip(file, (entry) => {
      if (!isImportable(entry.name)) return false
      const isPosts = wordPressFileKind(entry.name) === 'posts'
      const limit = /\.xml$/i.test(entry.name)
        ? MAX_ENTRY_BYTES
        : MAX_WORDPRESS_FILE_BYTES
      if (entry.size > limit) {
        // Too big to use. For a posts file that is worth saying; anything
        // else this large is media, and is simply left unread.
        if (isPosts || /\.xml$/i.test(entry.name)) {
          throw new ZipReadError(
            `${baseName(entry.name)} inside ${file.name} is ${megabytes(entry.size)} — the limit is ${megabytes(limit)}. Export the blog in smaller pieces (by year, for example) and import them one at a time.`
          )
        }
        return false
      }
      total += entry.size
      if (total > MAX_TOTAL_BYTES) {
        throw new ZipReadError(
          `${file.name} holds more than can be opened at once. Unzip it, then choose the folder it creates.`
        )
      }
      return true
    })
    for (const entry of entries) {
      out.push(new File(entry.data ? [entry.data] : [], baseName(entry.name)))
    }
  }
  return out
}

/** The message to show when a zip could not be opened. */
export function describeZipFailure(error: unknown): string {
  if (error instanceof ZipReadError) {
    return /inside|holds more/.test(error.message)
      ? error.message
      : `${error.message} Unzip it first, then choose the folder it creates.`
  }
  return 'The .zip could not be opened. Unzip it first, then choose the folder it creates.'
}
