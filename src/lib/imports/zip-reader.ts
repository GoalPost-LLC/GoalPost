/**
 * Reads chosen files out of a .zip in the browser, without a library.
 *
 * A WordPress export usually arrives as a .zip, and the member should not have
 * to unzip it first. Only the entries the caller asks for are read: the zip's
 * index (its central directory) is at the end of the file, so a 500 MB export
 * full of images costs a few slices of the `Blob`, never the whole file in
 * memory. Decompression is the platform's own `DecompressionStream`.
 *
 * Not supported, each reported as a `ZipReadError` the caller shows as "unzip
 * it first": encrypted zips, zip64 (over 4 GB or 65,535 files), and any
 * compression other than stored/deflate.
 */

export class ZipReadError extends Error {}

export interface ZipEntryInfo {
  /** Full path inside the zip, forward slashes. */
  name: string
  /** Size once decompressed. */
  size: number
}

export interface ZipEntry extends ZipEntryInfo {
  /** The decompressed bytes; `null` for an entry the caller did not ask for. */
  data: Blob | null
}

const END_SIGNATURE = 0x06054b50
const DIRECTORY_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50
/** The end record is 22 bytes plus a comment of at most 65,535. */
const MAX_END_RECORD_BYTES = 22 + 0xffff
/** A directory this large is not an export anyone picked on purpose. */
const MAX_DIRECTORY_BYTES = 32 * 1024 * 1024

interface DirectoryRecord extends ZipEntryInfo {
  method: number
  compressedSize: number
  localOffset: number
}

async function view(blob: Blob, start: number, end: number): Promise<DataView> {
  return new DataView(await blob.slice(start, end).arrayBuffer())
}

async function readDirectory(zip: Blob): Promise<DirectoryRecord[]> {
  const tailStart = Math.max(0, zip.size - MAX_END_RECORD_BYTES)
  const tail = await view(zip, tailStart, zip.size)
  let end = -1
  for (let i = tail.byteLength - 22; i >= 0; i--) {
    if (tail.getUint32(i, true) === END_SIGNATURE) {
      end = i
      break
    }
  }
  if (end < 0) throw new ZipReadError('This is not a .zip file.')

  const count = tail.getUint16(end + 10, true)
  const directorySize = tail.getUint32(end + 12, true)
  const directoryOffset = tail.getUint32(end + 16, true)
  if (
    count === 0xffff ||
    directorySize === 0xffffffff ||
    directoryOffset === 0xffffffff
  ) {
    throw new ZipReadError('This .zip is too large to open here.')
  }
  if (
    directorySize > MAX_DIRECTORY_BYTES ||
    directoryOffset + directorySize > zip.size
  ) {
    throw new ZipReadError('This .zip could not be read.')
  }

  const directory = await view(
    zip,
    directoryOffset,
    directoryOffset + directorySize
  )
  const decoder = new TextDecoder()
  const records: DirectoryRecord[] = []
  let at = 0
  for (let i = 0; i < count; i++) {
    if (
      at + 46 > directory.byteLength ||
      directory.getUint32(at, true) !== DIRECTORY_SIGNATURE
    ) {
      throw new ZipReadError('This .zip could not be read.')
    }
    const flags = directory.getUint16(at + 8, true)
    const nameLength = directory.getUint16(at + 28, true)
    const extraLength = directory.getUint16(at + 30, true)
    const commentLength = directory.getUint16(at + 32, true)
    const name = decoder
      .decode(
        new Uint8Array(
          directory.buffer,
          directory.byteOffset + at + 46,
          nameLength
        )
      )
      .replace(/\\/g, '/')
    if (flags & 1) {
      throw new ZipReadError('This .zip is password-protected.')
    }
    // A folder is an entry whose name ends in a slash — nothing to read.
    if (!name.endsWith('/')) {
      records.push({
        name,
        method: directory.getUint16(at + 10, true),
        compressedSize: directory.getUint32(at + 20, true),
        size: directory.getUint32(at + 24, true),
        localOffset: directory.getUint32(at + 42, true),
      })
    }
    at += 46 + nameLength + extraLength + commentLength
  }
  return records
}

async function readEntry(zip: Blob, record: DirectoryRecord): Promise<Blob> {
  if (record.compressedSize === 0xffffffff || record.size === 0xffffffff) {
    throw new ZipReadError('This .zip is too large to open here.')
  }
  const local = await view(zip, record.localOffset, record.localOffset + 30)
  if (
    local.byteLength < 30 ||
    local.getUint32(0, true) !== LOCAL_SIGNATURE
  ) {
    throw new ZipReadError('This .zip could not be read.')
  }
  const start =
    record.localOffset +
    30 +
    local.getUint16(26, true) +
    local.getUint16(28, true)
  const compressed = zip.slice(start, start + record.compressedSize)
  if (record.method === 0) return compressed
  if (record.method !== 8 || typeof DecompressionStream === 'undefined') {
    throw new ZipReadError('This .zip uses a compression that cannot be read here.')
  }
  try {
    const data = await new Response(
      compressed.stream().pipeThrough(new DecompressionStream('deflate-raw'))
    ).blob()
    // The directory's size is what the caps were checked against — a zip that
    // lies about it is not opened further.
    if (data.size !== record.size) throw new Error('size mismatch')
    return data
  } catch {
    throw new ZipReadError('This .zip could not be read.')
  }
}

/**
 * Every file in the zip, with the bytes of those `wanted` says to read.
 *
 * `wanted` sees the name and decompressed size before anything is read, so the
 * caller can refuse a file that is too big without paying for it.
 */
export async function readZip(
  zip: Blob,
  wanted: (entry: ZipEntryInfo) => boolean
): Promise<ZipEntry[]> {
  const records = await readDirectory(zip)
  const entries: ZipEntry[] = []
  for (const record of records) {
    const info = { name: record.name, size: record.size }
    entries.push({
      ...info,
      data: wanted(info) ? await readEntry(zip, record) : null,
    })
  }
  return entries
}
