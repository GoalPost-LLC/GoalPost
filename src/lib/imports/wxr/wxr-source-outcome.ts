import {
  parsedOutcome,
  rejectedOutcome,
  type ImportSourceOutcome,
} from '../import-source'
import {
  MAX_WXR_POST_HTML_CHARS,
  WXR_SKIP_LABELS,
  type WxrPostInput,
  type WxrSkipReason,
} from './wxr-import'
import { selectWxrPosts, type WxrParseResult } from './wxr-parser'
import { dropInlineData } from './wxr-plan'

/**
 * What a parsed WordPress .xml export comes to: the posts that would be
 * imported and the outcome recorded with the kept file (WF-11 step 1b).
 *
 * The same selection the WordPress dialog's preview makes — published posts,
 * inline data dropped, oversized posts skipped — so the record and the retry
 * script count what the member was shown.
 */
export function summarizeWxrParse(
  result: WxrParseResult,
  options: { includePages?: boolean } = {}
): { posts: WxrPostInput[]; outcome: ImportSourceOutcome } {
  if (!result.ok) {
    return { posts: [], outcome: rejectedOutcome(result.error, 'wxr') }
  }
  const selection = selectWxrPosts(result.document, {
    includePages: options.includePages ?? false,
  })
  const skipped = { ...selection.skipped }
  const posts: WxrPostInput[] = []
  for (const post of selection.posts) {
    const contentHtml = dropInlineData(post.contentHtml)
    if (contentHtml.length > MAX_WXR_POST_HTML_CHARS) {
      skipped.too_large = (skipped.too_large ?? 0) + 1
      continue
    }
    posts.push({ ...post, contentHtml })
  }

  const reasons = (Object.entries(skipped) as [WxrSkipReason, number][]).sort(
    (a, b) => b[1] - a[1]
  )
  return {
    posts,
    outcome: parsedOutcome({
      parser: 'wxr',
      validRows: posts.length,
      invalidRows: reasons.reduce((sum, [, count]) => sum + count, 0),
      topErrors: reasons.map(([reason, count]) => ({
        message: WXR_SKIP_LABELS[reason],
        count,
      })),
      stats: {
        items: result.document.items.length,
        ...Object.fromEntries(reasons),
      },
    }),
  }
}
