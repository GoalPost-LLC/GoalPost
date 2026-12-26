import { decodeHtmlText, wxrHtmlToBlocks, safeUrl, type WxrBlock } from './wxr-html'
import {
  MAX_WXR_SERIES_PARTS,
  MAX_WXR_TITLE_CHARS,
  WXR_SPLIT,
  type WxrPostInput,
} from './wxr-import'

/**
 * Decide how one WordPress post becomes pulses (ADR-023).
 *
 * A short post is one pulse. A long one (WXR_SPLIT.minCharsToSplit or more of
 * text) with at least two top-level headings is split at those headings — the
 * shallowest heading level the post uses — and its parts become one
 * PulseSeries, in order, titled after the post. Text before the first heading
 * belongs to the first part. A section too short to stand alone joins the
 * part before it, and a section longer than WXR_SPLIT.maxPartChars continues
 * in the next part at a paragraph break. A long post with no headings is cut
 * at paragraph breaks the same way, so no pulse body is unbounded.
 *
 * Shared by the browser preview and the server write, so the preview shows
 * exactly the split the import makes. The server always re-plans from the
 * HTML it receives.
 */

export interface PlannedPart {
  title: string
  content: string
}

export interface PlannedWxrPost {
  key: string
  title: string
  /** The original post URL, when it is a usable http(s) link. */
  sourceUrl: string | null
  /** YYYY-MM-DD for the pulse's `time`. */
  date: string | null
  publishedAt: string | null
  authorName: string | null
  categories: string[]
  tags: string[]
  parts: PlannedPart[]
}

function clip(value: string, max: number): string {
  const trimmed = value.replace(/\s+/g, ' ').trim()
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1).trimEnd()}…`
}


interface Section {
  heading: string | null
  body: string
}

/** Split `body` at paragraph breaks into chunks no longer than `max`. */
function chunkText(body: string, max: number): string[] {
  if (body.length <= max) return [body]
  const chunks: string[] = []
  let current = ''
  for (const paragraph of body.split('\n\n')) {
    let piece = paragraph
    while (piece.length > max) {
      // One paragraph longer than a whole part: cut at the last space.
      const cut = piece.lastIndexOf(' ', max)
      const at = cut > max / 2 ? cut : max
      if (current) {
        chunks.push(current)
        current = ''
      }
      chunks.push(piece.slice(0, at).trim())
      piece = piece.slice(at).trim()
    }
    const next = current ? `${current}\n\n${piece}` : piece
    if (next.length > max && current) {
      chunks.push(current)
      current = piece
    } else {
      current = next
    }
  }
  if (current) chunks.push(current)
  return chunks.filter(Boolean)
}

function titleFor(postTitle: string, heading: string | null, continued: boolean): string {
  const base = heading ? `${postTitle} — ${heading}` : postTitle
  return clip(continued ? `${base} (continued)` : base, MAX_WXR_TITLE_CHARS)
}

export function wxrPostTitle(post: Pick<WxrPostInput, 'title' | 'publishedAt'>): string {
  const title = clip(decodeHtmlText(post.title.replace(/<[^>]{0,200}>/g, '')), MAX_WXR_TITLE_CHARS)
  if (title) return title
  return post.publishedAt ? `Untitled post (${post.publishedAt.slice(0, 10)})` : 'Untitled post'
}

export function planWxrPost(post: WxrPostInput): PlannedWxrPost {
  const title = wxrPostTitle(post)
  const blocks = wxrHtmlToBlocks(post.contentHtml)
  const fullText = blocks.map((block: WxrBlock) => block.text).join('\n\n')

  const headingLevels = blocks.filter((b) => b.kind === 'heading').map((b) => (b as { level: number }).level)
  const topLevel = headingLevels.length ? Math.min(...headingLevels) : null
  const topCount = topLevel === null ? 0 : headingLevels.filter((l) => l === topLevel).length
  const splitAtHeadings = fullText.length >= WXR_SPLIT.minCharsToSplit && topCount >= 2

  let sections: Section[]
  if (splitAtHeadings) {
    sections = [{ heading: null, body: '' }]
    for (const block of blocks) {
      if (block.kind === 'heading' && block.level === topLevel) {
        sections.push({ heading: clip(block.text, MAX_WXR_TITLE_CHARS), body: '' })
        continue
      }
      const current = sections[sections.length - 1]
      current.body = current.body ? `${current.body}\n\n${block.text}` : block.text
    }
    // The intro has no heading of its own: it opens the first section.
    const intro = sections.shift()!
    if (intro.body) {
      const first = sections[0]
      first.body = `${intro.body}\n\n${first.heading}${first.body ? `\n\n${first.body}` : ''}`
      first.heading = null
    }
    // Fold sections too short to stand alone into the one before them.
    const merged: Section[] = []
    for (const section of sections) {
      const previous = merged[merged.length - 1]
      if (previous && section.body.length < WXR_SPLIT.minPartChars) {
        const headingLine = section.heading ? `${section.heading}\n\n` : ''
        previous.body = `${previous.body}\n\n${headingLine}${section.body}`.trim()
      } else {
        merged.push({ ...section })
      }
    }
    sections = merged
  } else {
    sections = [{ heading: null, body: fullText }]
  }

  const parts: PlannedPart[] = []
  sections.forEach((section, index) => {
    // Leave room for the heading line the first chunk carries, so no part
    // ends up longer than maxPartChars.
    const headingRoom = section.heading ? section.heading.length + 2 : 0
    const chunks = chunkText(section.body, Math.max(1000, WXR_SPLIT.maxPartChars - headingRoom))
    chunks.forEach((chunk, chunkIndex) => {
      // The first part is always titled after the post itself.
      const heading = index === 0 ? null : section.heading
      let content = chunk
      if (chunkIndex === 0 && section.heading) content = `${section.heading}\n\n${chunk}`.trim()
      parts.push({ title: titleFor(title, heading, chunkIndex > 0), content: content || title })
    })
  })
  if (parts.length === 0) parts.push({ title, content: title })

  // A series holds at most MAX_WXR_SERIES_PARTS. A post longer than that
  // (about 3 million characters of text) is cut off: the last part says so
  // and points to the original, so no pulse body is ever unbounded.
  if (parts.length > MAX_WXR_SERIES_PARTS) {
    parts.splice(MAX_WXR_SERIES_PARTS - 1)
    parts.push({
      title: clip(`${title} (rest of the post)`, MAX_WXR_TITLE_CHARS),
      content: 'This post is too long to import in full. Read the rest in the original post.',
    })
  }
  // Two parts may share a title (repeated headings); make each one distinct.
  const seen = new Map<string, number>()
  for (const part of parts) {
    const count = (seen.get(part.title) ?? 0) + 1
    seen.set(part.title, count)
    if (count > 1) part.title = clip(`${part.title} (${count})`, MAX_WXR_TITLE_CHARS)
  }

  return {
    key: post.key,
    title,
    sourceUrl: safeUrl(post.link)?.startsWith('http') ? safeUrl(post.link) : null,
    date: post.publishedAt ? post.publishedAt.slice(0, 10) : null,
    publishedAt: post.publishedAt,
    authorName: post.authorName?.trim() || null,
    categories: post.categories.map((c) => c.trim()).filter(Boolean),
    tags: post.tags.map((t) => t.trim()).filter(Boolean),
    parts,
  }
}

/** Remove inline `data:` URIs (base64 images) before a post is sent: they are never kept anyway. */
export function dropInlineData(html: string): string {
  if (html.indexOf('data:') === -1) return html
  return html.replace(/(["'(])data:[\w.+-]{1,100}\/[\w.+-]{1,100}[;,][^"')\s]{0,8000000}/gi, '$1')
}
