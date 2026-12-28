import { deflateRawSync } from 'zlib'
import { describeZipFailure, expandZipFiles } from './expand-zip-files'
import { routeWordPressPick } from './wordpress-pick-route'
import { readZip, ZipReadError } from './zip-reader'

/** A minimal zip writer: enough to produce what Finder or WordPress would. */
function makeZip(
  entries: { name: string; content: string; store?: boolean; flags?: number }[]
): Uint8Array<ArrayBuffer> {
  const locals: Buffer[] = []
  const directory: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name)
    const raw = Buffer.from(entry.content)
    const data = entry.store ? raw : deflateRawSync(raw)
    const method = entry.store ? 0 : 8
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(entry.flags ?? 0, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(entry.flags ?? 0, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    locals.push(local, name, data)
    directory.push(central, name)
    offset += 30 + name.length + data.length
  }
  const directoryBytes = Buffer.concat(directory)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directoryBytes.length, 12)
  end.writeUInt32LE(offset, 16)
  const all = Buffer.concat([...locals, directoryBytes, end])
  const bytes = new Uint8Array(all.length)
  bytes.set(all)
  return bytes
}

const POST = JSON.stringify({
  title: { rendered: 'Hello' },
  link: 'https://example.com/hello',
  status: 'publish',
  type: 'post',
})

const exportZip = () =>
  new File(
    [
      makeZip([
        { name: 'export/', content: '', store: true },
        { name: 'export/posts.jsonl', content: `${POST}\n${POST}\n` },
        { name: 'export/users.jsonl', content: '{"id":1,"name":"Ada"}\n', store: true },
        { name: 'export/comments.jsonl', content: '{"id":9}\n' },
        { name: 'export/media/photo.jpg', content: 'not really a photo' },
        { name: '__MACOSX/export/._posts.jsonl', content: 'resource fork' },
      ]),
    ],
    'my-blog.zip'
  )

describe('readZip', () => {
  it('lists every file and reads only the wanted ones', async () => {
    const entries = await readZip(exportZip(), (entry) =>
      entry.name.endsWith('posts.jsonl')
    )
    expect(entries.map((entry) => entry.name)).toEqual([
      'export/posts.jsonl',
      'export/users.jsonl',
      'export/comments.jsonl',
      'export/media/photo.jpg',
      '__MACOSX/export/._posts.jsonl',
    ])
    const posts = entries.find((entry) => entry.name === 'export/posts.jsonl')
    expect(await posts?.data?.text()).toBe(`${POST}\n${POST}\n`)
    expect(entries.filter((entry) => entry.data !== null)).toHaveLength(2)
  })

  it('reads stored (uncompressed) entries', async () => {
    const entries = await readZip(exportZip(), () => true)
    const users = entries.find((entry) => entry.name === 'export/users.jsonl')
    expect(await users?.data?.text()).toBe('{"id":1,"name":"Ada"}\n')
  })

  it('refuses something that is not a zip', async () => {
    await expect(
      readZip(new Blob(['just some text, long enough to scan']), () => true)
    ).rejects.toBeInstanceOf(ZipReadError)
  })

  it('refuses a password-protected zip', async () => {
    const zip = new Blob([
      makeZip([{ name: 'posts.jsonl', content: POST, flags: 1 }]),
    ])
    await expect(readZip(zip, () => true)).rejects.toThrow(/password/)
  })
})

describe('expandZipFiles', () => {
  it('leaves a pick without a zip untouched', async () => {
    const picked = [new File(['a'], 'posts.jsonl')]
    expect(await expandZipFiles(picked)).toBe(picked)
  })

  it('opens the export and reads only what an import can use', async () => {
    const files = await expandZipFiles([exportZip()])
    const byName = new Map(files.map((file) => [file.name, file]))
    expect(await byName.get('posts.jsonl')?.text()).toBe(`${POST}\n${POST}\n`)
    expect(byName.get('users.jsonl')?.size).toBeGreaterThan(0)
    // Named, so they count as "left unread", but never unpacked.
    expect(byName.get('comments.jsonl')?.size).toBe(0)
    expect(byName.get('photo.jpg')?.size).toBe(0)
    expect(byName.get('._posts.jsonl')?.size).toBe(0)
  })

  it('explains a file that is not really a zip', async () => {
    const failure = await expandZipFiles([
      new File(['nope'], 'broken.zip'),
    ]).catch(describeZipFailure)
    expect(failure).toMatch(/Unzip it first/)
  })
})

describe('routeWordPressPick', () => {
  it('reads a lone .xml in the WordPress dialog', () => {
    const file = { name: 'blog.WordPress.2026-12-01.xml', size: 10 }
    expect(routeWordPressPick([{ name: '.DS_Store', size: 1 }, file])).toEqual({
      kind: 'xml',
      file,
    })
  })

  it('hands a .jsonl export — files, folder or unzipped zip — to Import articles', async () => {
    expect(routeWordPressPick([{ name: 'posts.jsonl', size: 10 }]).kind).toBe(
      'articles'
    )
    expect(routeWordPressPick(await expandZipFiles([exportZip()])).kind).toBe(
      'articles'
    )
  })

  it('routes a zipped .xml export to the WordPress dialog', async () => {
    const zip = new File(
      [makeZip([{ name: 'blog.xml', content: '<rss></rss>' }])],
      'blog.zip'
    )
    const route = routeWordPressPick(await expandZipFiles([zip]))
    expect(route.kind).toBe('xml')
    if (route.kind === 'xml') expect(await route.file.text()).toBe('<rss></rss>')
  })

  it('asks for one .xml at a time, and says when nothing usable was picked', () => {
    const two = routeWordPressPick([
      { name: 'a.xml', size: 1 },
      { name: 'b.xml', size: 1 },
    ])
    expect(two.kind).toBe('error')
    const none = routeWordPressPick([{ name: 'photo.jpg', size: 1 }])
    expect(none).toMatchObject({ kind: 'error' })
  })
})
