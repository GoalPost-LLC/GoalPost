'use client'

import { useCallback, useRef, useState } from 'react'
import { chatApiAuthHeaders } from '@/lib/simulation/conversation-thread-client'
import {
  WXR_BATCH_MAX_BYTES,
  WXR_IMPORT_BATCH_SIZE,
  type WxrPostInput,
  type WxrPostOutcome,
} from '@/lib/imports/wxr/wxr-import'

/**
 * ADR-023 — send a WordPress import in batches.
 *
 * The browser holds the parsed export; posts go to /api/import/wordpress at
 * most WXR_IMPORT_BATCH_SIZE at a time, and fewer when the next post would
 * push the request past WXR_BATCH_MAX_BYTES, so a body never nears Vercel's
 * 4.5 MB cap. Progress moves per batch. A failed batch stops the import with
 * what already landed reported; the member can also stop between batches.
 * Either way, importing the same file again continues where it stopped,
 * because a post already in the field is skipped by its key.
 */

function batches(posts: WxrPostInput[]): WxrPostInput[][] {
  const out: WxrPostInput[][] = []
  let current: WxrPostInput[] = []
  let bytes = 0
  for (const post of posts) {
    const size = post.contentHtml.length * 2 + 2000
    if (current.length > 0 && (current.length >= WXR_IMPORT_BATCH_SIZE || bytes + size > WXR_BATCH_MAX_BYTES)) {
      out.push(current)
      current = []
      bytes = 0
    }
    current.push(post)
    bytes += size
  }
  if (current.length > 0) out.push(current)
  return out
}

export function useWxrImport({ onImported }: { onImported: () => void }) {
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [isStopping, setIsStopping] = useState(false)
  const [progress, setProgress] = useState({ done: 0, total: 0 })
  const [outcomes, setOutcomes] = useState<WxrPostOutcome[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notSent, setNotSent] = useState(0)
  const stopRef = useRef(false)
  const inFlightRef = useRef(false)

  const reset = useCallback(() => {
    setOutcomes(null)
    setError(null)
    setNotSent(0)
    setProgress({ done: 0, total: 0 })
  }, [])

  const stop = useCallback(() => {
    stopRef.current = true
    setIsStopping(true)
  }, [])

  const submit = useCallback(
    async (fieldContextId: string, posts: WxrPostInput[]) => {
      if (posts.length === 0 || inFlightRef.current) return
      inFlightRef.current = true
      stopRef.current = false
      setIsStopping(false)
      setIsSubmitting(true)
      setError(null)
      setProgress({ done: 0, total: posts.length })
      const collected: WxrPostOutcome[] = []
      try {
        for (const batch of batches(posts)) {
          if (stopRef.current) break
          // Per batch: a long import can outlive the access token.
          const authHeaders = await chatApiAuthHeaders()
          const res = await fetch('/api/import/wordpress', {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json', ...authHeaders },
            body: JSON.stringify({ fieldContextId, posts: batch }),
          })
          const body = (await res.json().catch(() => null)) as
            | { outcomes?: WxrPostOutcome[]; error?: string }
            | null
          if (res.status === 429) {
            throw new Error('You have imported a lot of posts recently — wait a while, then import the same file again to continue.')
          }
          if (!res.ok || !body?.outcomes) {
            throw new Error(body?.error || 'The import failed — please try again.')
          }
          collected.push(...body.outcomes)
          setOutcomes([...collected])
          setProgress({ done: collected.length, total: posts.length })
        }
      } catch (submitError) {
        const message = submitError instanceof Error ? submitError.message : 'The import failed — please try again.'
        setError(
          collected.length > 0
            ? `${message} Posts already saved are listed below. Importing the same file again continues without adding them twice.`
            : message
        )
      } finally {
        setNotSent(posts.length - collected.length)
        setOutcomes([...collected])
        onImported()
        setIsSubmitting(false)
        setIsStopping(false)
        inFlightRef.current = false
      }
    },
    [onImported]
  )

  return { isSubmitting, isStopping, progress, outcomes, error, notSent, submit, stop, reset }
}
