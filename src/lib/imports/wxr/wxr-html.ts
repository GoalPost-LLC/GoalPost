import { decodeXmlText, safeCodePoint } from './wxr-xml'

/**
 * Turn a WordPress post body (HTML, classic or block editor) into the plain
 * text a pulse holds, as a list of blocks so the planner can split at
 * headings.
 *
 * Pulse bodies are plain text rendered through `LinkifiedText`, so the output
 * carries no markup at all: that is the sanitising step. Links are kept as
 * "text (url)", images as "[Image: alt] url" (never downloaded or re-hosted),
 * and only http(s) and mailto URLs survive. Scripts, styles, forms and
 * Gutenberg/HTML comments are dropped; shortcodes are flattened.
 *
 * Every pass is a forward scan over the input with `indexOf`; nothing
 * backtracks, so a hostile post costs time linear in its size.
 */

export type WxrBlock =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'text'; text: string }

const NAMED: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  hellip: '…',
  mdash: '—',
  ndash: '–',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  copy: '©',
  reg: '®',
  trade: '™',
  middot: '·',
  bull: '•',
  laquo: '«',
  raquo: '»',
  deg: '°',
  times: '×',
  eacute: 'é',
  egrave: 'è',
  aacute: 'á',
  agrave: 'à',
  oacute: 'ó',
  iacute: 'í',
  uacute: 'ú',
  ntilde: 'ñ',
  ccedil: 'ç',
  uuml: 'ü',
  ouml: 'ö',
  auml: 'ä',
  szlig: 'ß',
}

/** HTML entity decoding with the same numeric guards as the XML scanner. */
export function decodeHtmlText(input: string): string {
  if (input.indexOf('&') === -1) return input
  return input.replace(/&(#x[0-9a-fA-F]{1,8}|#[0-9]{1,10}|[a-zA-Z]{2,8});/g, (match, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      return safeCodePoint(code) ?? ''
    }
    return NAMED[body.toLowerCase()] ?? match
  })
}

/** Only web and mail links are kept; `javascript:`, `data:` and the rest are dropped. */
export function safeUrl(raw: string | undefined): string | null {
  if (!raw) return null
  const value = decodeXmlText(raw).trim()
  if (/^mailto:/i.test(value)) return value.slice(0, 2048)
  try {
    const url = new URL(value)
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.toString().slice(0, 2048)
  } catch {
    // Relative or malformed: not something a reader can follow from GoalPost.
  }
  return null
}

// ---------------------------------------------------------------------------
// Shortcodes
// ---------------------------------------------------------------------------

/** Shortcodes recognised even with no attributes and no closing tag. */
const KNOWN_SHORTCODES = new Set([
  'caption', 'wp_caption', 'gallery', 'embed', 'audio', 'video', 'playlist',
  'contact-form-7', 'contact-form', 'gravityform', 'wpforms', 'ninja_form',
  'more', 'nextpage', 'toc', 'button', 'column', 'row', 'tabs', 'tab',
  'accordion', 'youtube', 'vimeo', 'soundcloud', 'googlemaps', 'instagram',
  'tweet', 'twitter', 'code', 'sourcecode', 'php', 'html', 'css', 'js',
])

const SHORTCODE_NAME = /^[a-zA-Z][\w-]{0,40}$/

/** `src`/`url`/`mp4`… attribute of a media shortcode, if any. */
function mediaUrlFromAttributes(attributes: string): string | null {
  const match = /\b(?:src|url|mp4|m4v|webm|ogv|mp3|ogg|wav)\s*=\s*["']([^"']{1,2048})["']/i.exec(attributes)
  return match ? safeUrl(match[1]) : null
}

/**
 * Flatten shortcodes: the tag tokens go, enclosed text stays (so a
 * `[caption]` keeps its image and caption, `[embed]url[/embed]` keeps the url).
 * A gallery becomes a short note, media shortcodes become their link.
 * `[[x]]` is WordPress's escape for a literal `[x]`. Bracketed text that is
 * not plausibly a shortcode (`[sic]`, `[1]`) is left alone.
 */
/**
 * For each index, the next position at or after it holding `char` (or, with
 * `double`, the start of the next `]]`), or -1. One right-to-left pass, so
 * every lookup below is O(1) and the whole flatten stays linear even on a post
 * made of nothing but brackets.
 */
function nextPositions(input: string, char: string, double = false): Int32Array {
  const next = new Int32Array(input.length + 1)
  next[input.length] = -1
  for (let i = input.length - 1; i >= 0; i--) {
    const hit = input[i] === char && (!double || input[i + 1] === char)
    next[i] = hit ? i : next[i + 1]
  }
  return next
}

export function flattenShortcodes(input: string): string {
  if (input.indexOf('[') === -1) return input
  const nextClose = nextPositions(input, ']')
  const nextOpenAt = nextPositions(input, '[')
  const nextDoubleClose = nextPositions(input, ']', true)
  const lookup = (table: Int32Array, from: number) => (from >= input.length ? -1 : table[from])

  const closingNames = new Set<string>()
  for (let at = input.indexOf('[/'); at !== -1; at = input.indexOf('[/', at + 2)) {
    const end = lookup(nextClose, at)
    if (end !== -1 && end - at < 45) closingNames.add(input.slice(at + 2, end).toLowerCase())
  }

  let out = ''
  let i = 0
  while (i < input.length) {
    const open = lookup(nextOpenAt, i)
    if (open === -1) {
      out += input.slice(i)
      break
    }
    out += input.slice(i, open)
    if (input[open + 1] === '[') {
      const end = lookup(nextDoubleClose, open + 2)
      const inner = lookup(nextOpenAt, open + 2)
      if (end !== -1 && end - open < 2000 && (inner === -1 || inner > end)) {
        out += input.slice(open + 1, end + 1)
        i = end + 2
        continue
      }
    }
    const close = lookup(nextClose, open + 1)
    const nextOpen = lookup(nextOpenAt, open + 1)
    if (close === -1 || close - open > 2000 || (nextOpen !== -1 && nextOpen < close)) {
      out += '['
      i = open + 1
      continue
    }
    const body = input.slice(open + 1, close)
    const isClosing = body.startsWith('/')
    const tagBody = isClosing ? body.slice(1) : body.replace(/\/\s*$/, '')
    const space = tagBody.search(/\s/)
    const name = (space === -1 ? tagBody : tagBody.slice(0, space)).trim()
    const attributes = space === -1 ? '' : tagBody.slice(space)
    const lower = name.toLowerCase()
    const isShortcode =
      SHORTCODE_NAME.test(name) &&
      (KNOWN_SHORTCODES.has(lower) ||
        closingNames.has(lower) ||
        attributes.includes('=') ||
        /[_-]/.test(name))
    if (!isShortcode) {
      out += '['
      i = open + 1
      continue
    }
    if (!isClosing) {
      if (lower === 'gallery') out += '\n\n[Gallery — see the original post]\n\n'
      else if (['audio', 'video', 'playlist'].includes(lower)) {
        const url = mediaUrlFromAttributes(attributes)
        if (url) out += ` [Media] ${url} `
      }
    }
    i = close + 1
  }
  return out
}

// ---------------------------------------------------------------------------
// HTML → blocks
// ---------------------------------------------------------------------------

/** Elements removed with everything inside them. */
const DROPPED_ELEMENTS = ['script', 'style', 'noscript', 'template', 'form', 'select', 'textarea', 'svg', 'math', 'object', 'button']

const BLOCK_TAGS = new Set([
  'p', 'div', 'section', 'article', 'header', 'footer', 'aside', 'main', 'nav',
  'blockquote', 'pre', 'figure', 'figcaption', 'ul', 'ol', 'dl', 'dt', 'dd',
  'table', 'thead', 'tbody', 'tfoot', 'hr', 'address', 'details', 'summary',
])

/** Remove `<!-- … -->` comments (Gutenberg block markers live here). */
function stripComments(html: string): string {
  let out = ''
  let i = 0
  for (;;) {
    const start = html.indexOf('<!--', i)
    if (start === -1) return out + html.slice(i)
    out += html.slice(i, start)
    const end = html.indexOf('-->', start + 4)
    if (end === -1) return out
    i = end + 3
  }
}

/** Remove every bare `<tag …>` start tag (used once no closing tag remains). */
function stripOpenTags(html: string, tag: string): string {
  const lower = html.toLowerCase()
  let out = ''
  let i = 0
  for (;;) {
    const start = lower.indexOf(`<${tag}`, i)
    if (start === -1) return out + html.slice(i)
    const end = lower.indexOf('>', start)
    out += html.slice(i, start)
    if (end === -1) return out
    i = end + 1
  }
}

/** Remove `<tag …>…</tag>` for one tag name, case-insensitively, in one pass. */
function stripElement(html: string, tag: string): string {
  const lower = html.toLowerCase()
  const openToken = `<${tag}`
  const closeToken = `</${tag}`
  let out = ''
  let i = 0
  for (;;) {
    let start = lower.indexOf(openToken, i)
    while (start !== -1 && /[a-z0-9-]/.test(lower[start + openToken.length] ?? '')) {
      start = lower.indexOf(openToken, start + 1)
    }
    if (start === -1) return out + html.slice(i)
    out += html.slice(i, start)
    const close = lower.indexOf(closeToken, start)
    const end = close === -1 ? -1 : lower.indexOf('>', close)
    if (end === -1) {
      // Never closed: drop only the start tags, so the rest of the post
      // survives. Their contents then pass through as text, never as markup.
      return out + stripOpenTags(html.slice(start), tag)
    }
    i = end + 1
  }
}

function attribute(tagSource: string, name: string): string | undefined {
  const pattern = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i')
  const match = pattern.exec(tagSource)
  if (!match) return undefined
  return match[2] ?? match[3] ?? match[4]
}

/** Normalise whitespace in a text run the way a browser would, keeping wpautop's breaks. */
function normaliseRun(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    // Every kind of horizontal whitespace (Unicode spaces too), never newlines.
    .replace(/[^\S\n]+/g, ' ')
}

function tidy(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/ +/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Convert a post body to blocks: headings, and text runs between them. */
export function wxrHtmlToBlocks(rawHtml: string): WxrBlock[] {
  let html = stripComments(rawHtml)
  for (const tag of DROPPED_ELEMENTS) html = stripElement(html, tag)
  html = flattenShortcodes(html)

  const blocks: WxrBlock[] = []
  let text = ''
  let heading: { level: number } | null = null
  const links: Array<{ href: string | null; start: number }> = []
  let preDepth = 0

  const flushText = () => {
    const value = tidy(text)
    if (value) blocks.push({ kind: 'text', text: value })
    text = ''
  }
  const paragraph = () => {
    text += '\n\n'
  }

  let i = 0
  while (i < html.length) {
    const lt = html.indexOf('<', i)
    const runEnd = lt === -1 ? html.length : lt
    if (runEnd > i) {
      const run = decodeHtmlText(html.slice(i, runEnd))
      if (preDepth > 0) text += run.replace(/\r\n?/g, '\n')
      else if (run.trim() === '') {
        // Whitespace between tags is layout, not text — except wpautop's
        // blank line, which is a paragraph break in a classic post.
        text += /\n[ \t\r]*\n/.test(run) ? '\n\n' : run.includes('\n') ? ' ' : run
      } else text += normaliseRun(run)
    }
    if (lt === -1) break
    const gt = html.indexOf('>', lt + 1)
    if (gt === -1) {
      // A stray "<" with no tag after it is text.
      text += normaliseRun(decodeHtmlText(html.slice(lt)))
      break
    }
    const tagSource = html.slice(lt, gt + 1)
    i = gt + 1
    const match = /^<\s*(\/)?\s*([a-zA-Z][a-zA-Z0-9]*)/.exec(tagSource)
    if (!match) {
      text += normaliseRun(decodeHtmlText(tagSource))
      continue
    }
    const closing = Boolean(match[1])
    const name = match[2].toLowerCase()

    if (/^h[1-6]$/.test(name)) {
      const level = Number(name[1])
      if (!closing) {
        flushText()
        heading = { level }
      } else if (heading) {
        const value = tidy(text).replace(/\n+/g, ' ')
        text = ''
        if (value) blocks.push({ kind: 'heading', level: heading.level, text: value })
        heading = null
      }
      continue
    }

    switch (name) {
      case 'br':
        text += '\n'
        break
      case 'li':
        if (!closing) text += '\n- '
        break
      case 'tr':
        text += '\n'
        break
      case 'td':
      case 'th':
        if (!closing) text += ' | '
        break
      case 'pre':
        paragraph()
        preDepth = Math.max(0, preDepth + (closing ? -1 : 1))
        break
      case 'a':
        if (!closing) {
          links.push({ href: safeUrl(attribute(tagSource, 'href')), start: text.length })
        } else {
          const link = links.pop()
          if (link?.href) {
            const anchor = text.slice(link.start).trim()
            if (!anchor) text += ` ${link.href}`
            else if (anchor !== link.href && !anchor.includes(link.href)) text += ` (${link.href})`
          }
        }
        break
      case 'img': {
        const src = safeUrl(attribute(tagSource, 'src'))
        const alt = decodeHtmlText(attribute(tagSource, 'alt') ?? '').trim()
        if (src) text += ` [Image${alt ? `: ${alt}` : ''}] ${src} `
        else if (alt) text += ` [Image: ${alt}] `
        break
      }
      case 'iframe':
      case 'embed':
      case 'video':
      case 'audio':
      case 'source': {
        if (closing) break
        const src = safeUrl(attribute(tagSource, 'src'))
        if (src) text += ` [Media] ${src} `
        break
      }
      default:
        if (BLOCK_TAGS.has(name)) paragraph()
    }
  }
  if (heading) {
    const value = tidy(text).replace(/\n+/g, ' ')
    text = ''
    if (value) blocks.push({ kind: 'heading', level: heading.level, text: value })
  }
  flushText()
  return blocks
}
