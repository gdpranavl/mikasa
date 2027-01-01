/** How long an ad was really in view. Time counts only between two reports from
 * the pane that both found it visible, so silence never counts. */
export type Viewing = {
  startedAt: number
  lastAt: number
  wasVisible: boolean
  hasReport: boolean
  viewableMs: number
  streakMs: number
  /** The longest unbroken stretch in view. */
  longestMs: number
  /** Time not in view, by reason. */
  hidden: Record<string, number>
}

/** Reports come every 500 ms; a longer gap than this was spent off screen. */
const MAX_GAP_MS = 1_500

export const startViewing = (now: number): Viewing => ({
  startedAt: now, lastAt: now, wasVisible: true, hasReport: false,
  viewableMs: 0, streakMs: 0, longestMs: 0, hidden: {},
})

/** `reason` says why the ad cannot be seen now; absent, it can. */
export function report(viewing: Viewing, now: number, reason?: string) {
  const gap = Math.max(0, now - viewing.lastAt)
  viewing.lastAt = now
  viewing.hasReport = true
  if (!reason && viewing.wasVisible && gap <= MAX_GAP_MS) {
    viewing.viewableMs += gap
    viewing.streakMs += gap
    viewing.longestMs = Math.max(viewing.longestMs, viewing.streakMs)
  } else {
    viewing.streakMs = 0
    const why = gap > MAX_GAP_MS ? 'not-on-screen' : (reason ?? 'returning')
    viewing.hidden[why] = (viewing.hidden[why] ?? 0) + gap
  }
  viewing.wasVisible = !reason
}

export function summarise({ startedAt, lastAt, viewableMs, longestMs, hidden }: Viewing, now: number) {
  const silent = Math.max(0, now - lastAt)
  return {
    shownMs: Math.max(0, now - startedAt), viewableMs, longestMs,
    hidden: silent > 0 ? { ...hidden, 'not-on-screen': (hidden['not-on-screen'] ?? 0) + silent } : hidden,
  }
}
