'use client'

import { useMemo } from 'react'
import { rejectedOutcome } from '@/lib/imports/import-source'
import { keepImportSourceFiles } from '@/lib/imports/keep-import-source-files'
import { summarizeWxrParse } from '@/lib/imports/wxr/wxr-source-outcome'
import type { WxrParseResult } from '@/lib/imports/wxr/wxr-parser'

/**
 * Keeps a copy of what was picked in "Import from WordPress" (WF-11 step 1b).
 *
 * Both functions hand back what they were given, so the dialog wraps the
 * value it was already about to show: the message for a pick it refused, the
 * parse result for an .xml it read. Nothing here waits or throws.
 */
export function useWxrSourceKeep(fieldContextId: string) {
  return useMemo(
    () => ({
      /** `files`: what was looked at; `picked`: what the member chose. */
      rejected(files: File[], picked: File[], message: string): string {
        void keepImportSourceFiles({
          fieldContextId,
          entry: 'wordpress',
          files,
          picked,
          outcome: rejectedOutcome(message),
        })
        return message
      },
      parsed(file: File, picked: File[], result: WxrParseResult) {
        // Off the current task: counting a large export's posts must not hold
        // up the preview it is about to show.
        setTimeout(() => {
          void keepImportSourceFiles({
            fieldContextId,
            entry: 'wordpress',
            files: [file],
            picked,
            outcome: summarizeWxrParse(result).outcome,
          })
        }, 0)
        return result
      },
    }),
    [fieldContextId]
  )
}
