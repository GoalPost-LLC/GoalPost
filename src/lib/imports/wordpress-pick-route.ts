import { selectArticleImportFiles, type PickedFileInfo } from './wordpress-jsonl'

/**
 * Where a pick made in "Import from WordPress" goes.
 *
 * WordPress exports come in two shapes: one .xml file (WXR), which that dialog
 * reads itself, and a folder of .jsonl files, which Import articles reads. A
 * member cannot be expected to know which dialog wants which, so the dialog
 * takes either and routes it.
 */
export type WordPressPickRoute<T extends PickedFileInfo> =
  | { kind: 'xml'; file: T }
  | { kind: 'articles' }
  | { kind: 'error'; message: string }

const baseName = (name: string) => name.replace(/^.*[\\/]/, '')

export function routeWordPressPick<T extends PickedFileInfo>(
  picked: T[]
): WordPressPickRoute<T> {
  // macOS and Windows scatter these through any unzipped folder.
  const files = picked.filter(
    (file) => !/^(\.|~\$)|^thumbs\.db$/i.test(baseName(file.name))
  )
  // A posts file wins over a stray .xml (a sitemap, say) in the same folder.
  if (selectArticleImportFiles(files).kind === 'wordpress') {
    return { kind: 'articles' }
  }
  const xmlFiles = files.filter((file) => /\.xml$/i.test(file.name))
  if (xmlFiles.length === 1) return { kind: 'xml', file: xmlFiles[0] }
  if (xmlFiles.length > 1) {
    return {
      kind: 'error',
      message: `There are ${xmlFiles.length} .xml files here — choose one at a time. Import the first, then come back for the next.`,
    }
  }
  return {
    kind: 'error',
    message:
      'No WordPress export was found in what you picked. Choose the .xml file, the .zip, or the export folder with its .jsonl files.',
  }
}
