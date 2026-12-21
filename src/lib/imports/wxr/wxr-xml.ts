/**
 * A deliberately small, forward-only XML scanner for WordPress exports (WXR).
 *
 * Why not a general XML library: a WXR file is member-supplied and untrusted,
 * and the two classic XML attacks both live in the DTD — XXE (an external
 * entity that reads a file or URL) and entity expansion ("billion laughs").
 * WordPress never writes a DTD, so this scanner refuses any `<!DOCTYPE` or
 * `<!ENTITY` declaration outright instead of trying to process one safely.
 * Only the five predefined XML entities and numeric character references are
 * decoded; any other `&name;` is left as literal text. Nothing is ever
 * fetched, and there is nothing to expand.
 *
 * Every pass is a linear `indexOf` scan, so a hostile file costs time
 * proportional to its size, never more. Depth and size are capped. The same
 * code runs in the browser (preview, batching) and on the server (tests), so
 * there is one parser to trust.
 */

export const MAX_WXR_XML_DEPTH = 64

export class WxrXmlError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WxrXmlError'
  }
}

export interface XmlScanHandlers {
  open: (name: string, attributes: Record<string, string>) => void
  close: (name: string) => void
  /** Decoded character data, or the raw contents of a CDATA section. */
  text: (value: string) => void
}

const PREDEFINED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}

/** A code point that is a legal XML/Unicode scalar, or null. */
export function safeCodePoint(code: number): string | null {
  if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff) return null
  if (code >= 0xd800 && code <= 0xdfff) return null
  return String.fromCodePoint(code)
}

/**
 * Decode the predefined XML entities and numeric references. Anything else is
 * kept verbatim: there is no DTD, so there is nothing to look a name up in.
 */
export function decodeXmlText(input: string): string {
  if (input.indexOf('&') === -1) return input
  return input.replace(
    /&(#x[0-9a-fA-F]{1,8}|#[0-9]{1,10}|[a-zA-Z]{2,8});/g,
    (match, body: string) => {
      if (body[0] === '#') {
        const code =
          body[1] === 'x' || body[1] === 'X'
            ? parseInt(body.slice(2), 16)
            : parseInt(body.slice(1), 10)
        return safeCodePoint(code) ?? ''
      }
      return PREDEFINED_ENTITIES[body] ?? match
    }
  )
}

function isNameChar(char: string): boolean {
  return /[A-Za-z0-9_:.-]/.test(char)
}

/** Read `name="value"` pairs from the inside of a start tag. */
function parseAttributes(source: string): Record<string, string> {
  const attributes: Record<string, string> = {}
  let i = 0
  while (i < source.length) {
    while (i < source.length && /\s/.test(source[i])) i++
    const nameStart = i
    while (i < source.length && isNameChar(source[i])) i++
    const name = source.slice(nameStart, i)
    if (!name) {
      i++
      continue
    }
    while (i < source.length && /\s/.test(source[i])) i++
    if (source[i] !== '=') continue
    i++
    while (i < source.length && /\s/.test(source[i])) i++
    const quote = source[i]
    if (quote !== '"' && quote !== "'") continue
    const end = source.indexOf(quote, i + 1)
    if (end === -1) break
    attributes[name] = decodeXmlText(source.slice(i + 1, end))
    i = end + 1
  }
  return attributes
}

/** Index of the `>` that ends a start tag beginning at `from`, honouring quotes. */
function findTagEnd(input: string, from: number): number {
  let quote: string | null = null
  for (let i = from; i < input.length; i++) {
    const char = input[i]
    if (quote) {
      if (char === quote) quote = null
    } else if (char === '"' || char === "'") {
      quote = char
    } else if (char === '>') {
      return i
    } else if (char === '<') {
      return -1
    }
  }
  return -1
}

/**
 * Walk `input` and report elements and text to `handlers`. Throws
 * `WxrXmlError` on a DTD/entity declaration, a malformed or mismatched tag,
 * or nesting deeper than MAX_WXR_XML_DEPTH.
 */
export function scanXml(input: string, handlers: XmlScanHandlers): void {
  const stack: string[] = []
  let i = 0
  const length = input.length

  while (i < length) {
    const lt = input.indexOf('<', i)
    const textEnd = lt === -1 ? length : lt
    if (textEnd > i && stack.length > 0) {
      handlers.text(decodeXmlText(input.slice(i, textEnd)))
    }
    if (lt === -1) break
    i = lt

    if (input.startsWith('<![CDATA[', i)) {
      const end = input.indexOf(']]>', i + 9)
      if (end === -1) throw new WxrXmlError('An unterminated CDATA section.')
      if (stack.length > 0) handlers.text(input.slice(i + 9, end))
      i = end + 3
      continue
    }
    if (input.startsWith('<!--', i)) {
      const end = input.indexOf('-->', i + 4)
      if (end === -1) throw new WxrXmlError('An unterminated comment.')
      i = end + 3
      continue
    }
    if (input.startsWith('<?', i)) {
      const end = input.indexOf('?>', i + 2)
      if (end === -1) throw new WxrXmlError('An unterminated processing instruction.')
      i = end + 2
      continue
    }
    if (input.startsWith('<!', i)) {
      // <!DOCTYPE …>, <!ENTITY …>, <!ELEMENT …>: never in a WordPress export,
      // and the only door to XXE and entity expansion. Refuse the file.
      throw new WxrXmlError(
        'This file declares a document type or entities, which a WordPress export never does.'
      )
    }
    if (input[i + 1] === '/') {
      const end = input.indexOf('>', i + 2)
      if (end === -1) throw new WxrXmlError('An unterminated closing tag.')
      const name = input.slice(i + 2, end).trim()
      const open = stack.pop()
      if (open !== name) {
        throw new WxrXmlError(`A closing </${name}> does not match <${open ?? ''}>.`)
      }
      handlers.close(name)
      i = end + 1
      continue
    }

    const end = findTagEnd(input, i + 1)
    if (end === -1) throw new WxrXmlError('An unterminated tag.')
    let inner = input.slice(i + 1, end)
    const selfClosing = inner.endsWith('/')
    if (selfClosing) inner = inner.slice(0, -1)
    let nameEnd = 0
    while (nameEnd < inner.length && isNameChar(inner[nameEnd])) nameEnd++
    const name = inner.slice(0, nameEnd)
    if (!name) throw new WxrXmlError('A tag without a name.')
    const attributes = parseAttributes(inner.slice(nameEnd))
    if (stack.length >= MAX_WXR_XML_DEPTH) {
      throw new WxrXmlError('The file is nested too deeply to be a WordPress export.')
    }
    handlers.open(name, attributes)
    if (selfClosing) {
      handlers.close(name)
    } else {
      stack.push(name)
    }
    i = end + 1
  }

  if (stack.length > 0) {
    throw new WxrXmlError(`The file ends inside <${stack[stack.length - 1]}>.`)
  }
}
