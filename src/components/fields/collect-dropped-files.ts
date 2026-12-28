/**
 * Files from a drag-and-drop, including everything inside a dropped folder.
 *
 * `dataTransfer.files` lists a dropped folder as one unreadable entry, so a
 * WordPress export dragged in as a folder has to be walked through the entry
 * API. Only files the import could use are opened; anything else (the images
 * of a media folder) is represented by an empty stand-in with the same name,
 * which keeps the "files left unread" count honest without touching the file.
 */

const USEFUL_NAME = /\.(csv|xlsx|jsonl|ndjson|json|zip|xml)$/i
/** A media folder can hold tens of thousands of files — stop well before that hurts. */
const MAX_WALKED_FILES = 5000

function readAllEntries(
  directory: FileSystemDirectoryEntry
): Promise<FileSystemEntry[]> {
  const reader = directory.createReader()
  const all: FileSystemEntry[] = []
  return new Promise((resolve) => {
    // readEntries hands back one batch at a time and an empty batch at the end.
    const next = () =>
      reader.readEntries(
        (batch) => {
          if (batch.length === 0) return resolve(all)
          all.push(...batch)
          next()
        },
        () => resolve(all)
      )
    next()
  })
}

function entryFile(entry: FileSystemFileEntry): Promise<File | null> {
  return new Promise((resolve) => entry.file(resolve, () => resolve(null)))
}

export async function collectDroppedFiles(
  dataTransfer: DataTransfer
): Promise<File[]> {
  // Entries are only available while the drop event is being handled, so they
  // are taken before the first await.
  const entries = Array.from(dataTransfer.items ?? [])
    .map((item) =>
      item.kind === 'file' && typeof item.webkitGetAsEntry === 'function'
        ? item.webkitGetAsEntry()
        : null
    )
    .filter((entry): entry is FileSystemEntry => entry !== null)
  const plainFiles = Array.from(dataTransfer.files ?? [])

  if (!entries.some((entry) => entry.isDirectory)) return plainFiles

  const files: File[] = []
  const queue = [...entries]
  while (queue.length > 0 && files.length < MAX_WALKED_FILES) {
    const entry = queue.shift() as FileSystemEntry
    if (entry.isDirectory) {
      queue.push(...(await readAllEntries(entry as FileSystemDirectoryEntry)))
    } else if (USEFUL_NAME.test(entry.name)) {
      const file = await entryFile(entry as FileSystemFileEntry)
      if (file) files.push(file)
    } else {
      files.push(new File([], entry.name))
    }
  }
  return files
}
