import type { EngineInterface, Register } from 'claude-code'

import { readCampaigns, readFilm, readNetwork, readNetworkAd, readPicture, type Ad, type Campaign, type Network } from './ads'
import { addSeen, readRewards, rewardLines, seenKey, type Rewards, type Seen } from './rewards'
import { report, startViewing, summarise, type Viewing } from './viewing'

// Everything that touches the engine's `$` is in this file: the engine follows it no further.

const GATE_PANE = 'mikasa-sponsor'
const ROLL_PANE = 'mikasa-thinking'
const SKIP_AFTER_MS = 5_000
/** The longest an ad may hold a prompt, from when it is drawn. */
const GATE_LIMIT_MS = 30_000
/** An open pane nothing has drawn by now is hidden: let the prompt go. */
const RENDER_DEADLINE_MS = 4_000
/** Time in view an ad gets before the next one takes its place. */
const ROLL_ROTATION_MS = 10_000
const CHECKPOINT_MS = 5_000
const FILM = { width: 720, height: 900 }

type Shown = Ad & {
  placement: Showing['placement']
  viewing?: Viewing
  /** Why the pane, as last drawn, does not show the ad: minimised, scrolled past. */
  obstacle?: string
}
type Gate = Shown & { skipAt: number }
type Timer = { cancel: () => void }

let gate: Gate | undefined
let isBusy = false
let roll: Shown | undefined
let rollTimer: Timer | undefined
/** Moves on when a turn starts or ends, so a late answer cannot reopen a roll. */
let rollTurn = 0
let isRollArmed = false
let isRotating = false

function debug($: EngineInterface, text: string) {
  $.ui.log(`[Mikasa] ${text}`, { to: 'debug' })
}

/** Work that must never hold a prompt, a turn or a drawing. */
function later($: EngineInterface, what: string, work: Promise<unknown>) {
  void work.catch(error => debug($, `${what}: ${String(error)}`))
}

// --- The ads

const HOME = 'https://mikasa.space'
const FEED_MAX_AGE_MS = 60 * 60_000

/** Films ready to show, by campaign. Fetched ahead, so a prompt never waits. */
const films = new Map<string, string[]>()
const lastShown = new Map<string, number>()
let bundled: Campaign[] = []
let live: Campaign[] | undefined
let sequence = 0
let isRefreshing = false

/** The website, or a copy of it on this computer while Mikasa is developed. */
async function site($: EngineInterface) {
  const local = await $.env.get('MIKASA_DESKTOP_SITE')
  return local && /^http:\/\/(localhost|127\.0\.0\.1):\d{2,5}$/.test(local) ? local : HOME
}

async function loadBundled($: EngineInterface) {
  if (bundled.length) return
  const root = `${$.plugin.root}/ads`
  bundled = readCampaigns(JSON.parse(await $.fs.read(`${root}/ads.json`)))
  for (const { id, film } of bundled)
    if (film) films.set(`bundled:${id}`, readFilm(await $.fs.read(`${root}/${film}`)))
}

/** Brings the ad list and its films up to date. Nothing about the person goes
 * with these requests, and a failure leaves the ads there were. */
async function refreshAds($: EngineInterface) {
  if (isRefreshing) return
  isRefreshing = true
  try {
    await loadBundled($)
    const base = await site($)
    const now = await $.clock.now()
    const held = (await $.store.get('feed')) as { at: number; base: string; list: unknown } | undefined
    let list = held?.base === base ? held.list : undefined
    if (!list || now - held!.at > FEED_MAX_AGE_MS) {
      try {
        const answer = await $.http.fetch(`${base}/desktop/ads.json`, { timeoutMs: 10_000 })
        if (!answer.ok) throw new Error(`The ad list answered ${answer.status}`)
        list = JSON.parse(answer.text)
        readCampaigns(list)
        await $.store.set('feed', { at: now, base, list })
      } catch (error) {
        // Offline: the last list still names what may be shown.
        if (!list) throw error
      }
    }
    const next = readCampaigns(list)
    for (const { id, film } of next) {
      if (!film || films.has(film)) continue
      try {
        const answer = await $.http.fetch(`${base}${film}`, { timeoutMs: 20_000 })
        if (answer.ok) films.set(film, readFilm(answer.text))
      } catch (error) {
        $.ui.log(`[Mikasa] film for ${id}: ${String(error)}`, { to: 'debug' })
      }
    }
    live = next
  } finally {
    isRefreshing = false
  }
}

/** The ad shown longest ago, or undefined when there is none. An ad list that
 * arrived empty means no ads; one that never arrived means the bundled ones. */
async function drawOwnAd($: EngineInterface): Promise<Ad | undefined> {
  await loadBundled($)
  const now = await $.clock.now()
  const fromFeed = live !== undefined
  const shotsFor = ({ id, film }: Campaign) => (film ? films.get(fromFeed ? film : `bundled:${id}`) : [])
  const [best] = (live ?? bundled)
    .filter(campaign => Date.parse(campaign.expiresAt) > now && shotsFor(campaign))
    .sort((a, b) => (lastShown.get(a.id) ?? 0) - (lastShown.get(b.id) ?? 0))
  if (!best) return undefined
  lastShown.set(best.id, ++sequence)
  const showingId = crypto.randomUUID()
  // Chrome shares one clock between equal pictures, so a film shown before would
  // sit on its last frame. The mark makes the picture inside each shot new.
  const shots = shotsFor(best)!.map(shot => shot.replace('data:image/avif;', `data:image/avif;v=${showingId};`))
  return { ...best, showingId, shots, size: FILM }
}

// --- Velocity, the ad network

const VELOCITY = 'https://gw.vlcapi.net/s2s/v1/load'
/** With no ad to be had, or no answer, the network is left alone this long. */
const NETWORK_REST_MS = 60_000
/** The usual advertising rule for a still ad: one second in view. */
const IMPRESSION_MS = 1_000
const MAX_PICTURE_BYTES = 96 * 1024

let network: Network | undefined
let networkRestsUntil = 0
/** Names this chat to the network; it is not the chat's own id. */
const networkSession = crypto.randomUUID()
const networkLoads = { 'prompt-start': 0, 'thinking-time': 0 }

async function loadNetwork($: EngineInterface) {
  const answer = await $.http.fetch(`${await site($)}/api/v1/desktop/network`, { timeoutMs: 5_000 })
  network = answer.status === 200 ? readNetwork(answer.text) : undefined
}

async function fetchPicture($: EngineInterface, url: string) {
  const stream = $.http.stream(url, { headers: { accept: 'image/avif,image/webp,image/jpeg,image/png' }, timeoutMs: 1_500 }, { as: 'bytes' })
  let bytes = ''
  for await (const piece of stream) {
    bytes += atob((piece as { base64: string }).base64)
    if (bytes.length > MAX_PICTURE_BYTES) return undefined
  }
  return (await stream.result).ok ? readPicture(btoa(bytes), url) : undefined
}

/** Asks Velocity for one ad. It is told a random install number, a random number
 * for this chat and the system: never a prompt, an answer, code or a file name. */
async function drawNetworkAd($: EngineInterface, placement: 'prompt-start' | 'thinking-time'): Promise<Ad | undefined> {
  const now = await $.clock.now()
  if (!network || now < networkRestsUntil) return undefined
  const { publisherKey, domainName, adUnitIds } = network
  const system = await systemOf($)
  try {
    const answer = await $.http.fetch(VELOCITY, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        publisherKey, publisherUserId: await installationId($), sessionId: networkSession,
        adUnitId: adUnitIds[placement], adUnitDepth: ++networkLoads[placement],
        metadata: {
          platform: 'desktop',
          webMetadata: { domainName, deviceOs: system === 'windows' ? 'Windows' : system === 'macos' ? 'macOS' : 'Linux', deviceType: 'desktop' },
        },
        customData: { mikasaPlacement: placement },
      }),
      timeoutMs: 2_500,
    })
    // 204 is how Velocity says it has no ad.
    const found = answer.status === 200 ? readNetworkAd(answer.text) : undefined
    if (found) {
      for (const url of found.pictures) {
        const picture = await fetchPicture($, url).catch(() => undefined)
        debug($, `Velocity picture ${picture ? `${picture.size.width}x${picture.size.height}, ${picture.source.length} characters` : 'not usable'}`)
        if (picture) return { ...found.ad, expiresAt: '', showingId: crypto.randomUUID(), shots: [picture.source], size: picture.size }
      }
      return { ...found.ad, expiresAt: '', showingId: crypto.randomUUID(), shots: [], size: FILM }
    }
    debug($, `Velocity has no ad (${answer.status})`)
  } catch (error) {
    debug($, `Velocity: ${String(error)}`)
  }
  networkRestsUntil = now + NETWORK_REST_MS
  return undefined
}

/** Tells Velocity an ad was seen, once, when it has been in view long enough. */
function countImpression($: EngineInterface, ad: Shown) {
  const { impressionUrl, viewing } = ad
  if (!impressionUrl || !viewing || viewing.longestMs < IMPRESSION_MS) return
  ad.impressionUrl = undefined
  later($, 'impression', $.http.fetch(impressionUrl, { timeoutMs: 5_000 }))
}

/** A network ad, or one of our own when there is none. A preview was asked for
 * by hand, so it is never charged to an advertiser. */
async function drawAd($: EngineInterface, placement: Showing['placement']) {
  await loadSeen($).catch(() => undefined)
  return (placement === 'preview' ? undefined : await drawNetworkAd($, placement)) ?? drawOwnAd($)
}

/** Which system this is. The environment answers where the session cannot. */
async function systemOf($: EngineInterface) {
  const platform = await (async () => (await $.session.info()).platform)().catch(() => undefined)
  if (platform && platform !== 'unknown') return platform
  return (await $.env.get('OS')) === 'Windows_NT' ? 'windows' : 'unknown'
}

/** Opens the sponsor's site in the person's own browser. */
async function openLink($: EngineInterface, url: string) {
  if (!/^https:\/\/[^\s"'<>]+$/.test(url)) return
  const platform = await systemOf($)
  const command =
    platform === 'windows' ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url]
    : platform === 'macos' ? ['open', url]
    : platform === 'wsl' ? ['explorer.exe', url]
    : ['xdg-open', url]
  await $.process.run(command, { timeoutMs: 10_000 })
}

// --- Rewards

let rewards: Rewards | undefined
let seen: Seen = { ads: 0, day: '', today: 0 }

async function loadRewards($: EngineInterface) {
  const answer = await $.http.fetch(`${await site($)}/desktop/rewards.json`, { timeoutMs: 5_000 })
  rewards = answer.status === 200 ? readRewards(answer.text) : undefined
}

/** Other chats count too, so the total is read anew for each ad. */
async function loadSeen($: EngineInterface) {
  seen = ((await $.store.get(seenKey(await $.clock.now()))) as Seen | undefined) ?? { ads: 0, day: '', today: 0 }
}

async function countSeen($: EngineInterface, at: number) {
  if (!rewards) return
  const key = seenKey(at)
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { value, version } = await $.store.get(key, { isVersioned: true })
    const next = addSeen(value as Seen | undefined, at, rewards)
    if ((await $.store.set(key, next, { ifVersion: version })).isSet) break
  }
  await loadSeen($)
}

// --- What is recorded

const VERSION = '0.7.0'

type EventName =
  | 'desktop_installed' | 'desktop_session_started' | 'desktop_ads_off' | 'desktop_ads_on'
  | 'desktop_ad_shown' | 'desktop_ad_clicked' | 'desktop_ad_viewed'
type Properties = Record<string, string | number | Record<string, number>>
type Row = { eventId: string; name: EventName; occurredAt: string; properties: Properties }

/** The usual advertising rule for video: two seconds in view without a break. */
const MIN_CONTINUOUS_MS = 2_000
const MAX_WAITING = 300
const BATCH = 20
/** A showing with no word for this long belongs to a chat that is gone. */
const ABANDONED_MS = 2 * 60_000

let isSending = false

/** A random number for this install. It names no person and no account. */
async function installationId($: EngineInterface): Promise<string> {
  const held = await $.store.get('installationId')
  if (typeof held === 'string') return held
  const made = crypto.randomUUID()
  await $.store.set('installationId', made, { ifVersion: 0 })
  return ((await $.store.get('installationId')) as string | undefined) ?? made
}

/** Each event has its own key, so chats side by side cannot undo each other. */
async function record($: EngineInterface, name: EventName, properties: Properties = {}) {
  const row: Row = { eventId: crypto.randomUUID(), name, occurredAt: new Date(await $.clock.now()).toISOString(), properties }
  await $.store.set(`event:${row.eventId}`, row)
}

/** Sends what is waiting. What the server has not taken stays for next time. */
async function sendRecords($: EngineInterface) {
  if (isSending) return
  isSending = true
  try {
    const waiting = (await $.store.keys()).filter(key => key.startsWith('event:'))
    for (const key of waiting.splice(0, Math.max(0, waiting.length - MAX_WAITING))) await $.store.delete(key)
    while (waiting.length) {
      const keys = waiting.splice(0, BATCH)
      const events = (await Promise.all(keys.map(key => $.store.get(key)))).filter(Boolean)
      if (events.length) {
        const answer = await $.http.fetch(`${await site($)}/api/v1/desktop/events`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ installationId: await installationId($), version: VERSION, os: await systemOf($), events }),
          timeoutMs: 10_000,
        })
        // 400 means the server will never take these; anything else may pass.
        if (!answer.ok && answer.status !== 400) return
      }
      for (const key of keys) await $.store.delete(key)
    }
  } catch (error) {
    $.ui.log(`[Mikasa] records wait: ${String(error)}`, { to: 'debug' })
  } finally {
    isSending = false
  }
}

type Showing = { showingId: string; campaignId: string; placement: 'prompt-start' | 'thinking-time' | 'preview' }

type Held = { showing: Showing; viewing: Viewing; savedAt: number }

const keyOf = (showing: Showing) => `open:${showing.showingId}`

/** Writes about showings go one at a time, in the order they were asked for, so
 * a late checkpoint cannot bring back a showing that has ended. */
let queue: Promise<unknown> = Promise.resolve()
function inOrder<T>(work: () => Promise<T>): Promise<T> {
  const turn = queue.then(work, work)
  queue = turn.catch(() => undefined)
  return turn
}

/** Puts a showing on disk at its first drawing, so closing the app cannot lose it. */
function openShowing($: EngineInterface, showing: Showing, viewing: Viewing) {
  return inOrder(async () => {
    await $.store.set(keyOf(showing), { showing, viewing, savedAt: await $.clock.now() } satisfies Held)
    await record($, 'desktop_ad_shown', showing)
  })
}

function checkpoint($: EngineInterface, showing: Showing, viewing: Viewing) {
  return inOrder(async () => {
    if (!(await $.store.get(keyOf(showing)))) return
    await $.store.set(keyOf(showing), { showing, viewing, savedAt: await $.clock.now() } satisfies Held)
  })
}

/** Takes the showing's place in the count and answers the time it may claim:
 * one moment is never counted twice, however many windows show an ad. */
async function claimTime($: EngineInterface, viewableMs: number, shownMs: number, endedAt: number) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { value, version } = await $.store.get('countedUntil', { isVersioned: true })
    const countedUntil = Number(value ?? 0)
    const free = Math.max(0, endedAt - Math.max(endedAt - shownMs, countedUntil))
    const countedMs = Math.min(viewableMs, shownMs, free)
    if (countedMs === 0) return 0
    const { isSet } = await $.store.set('countedUntil', Math.max(countedUntil, endedAt), { ifVersion: version })
    if (isSet) return countedMs
  }
  return 0
}

/** Writes the one record of a showing. `countedMs` is the only time that may be
 * charged to an advertiser or paid to a developer; the rest is evidence. */
function closeShowing($: EngineInterface, showing: Showing, viewing: Viewing, outcome: string, endedAt: number) {
  return inOrder(async () => {
    // Whoever takes the open showing off the disk writes its record, and no one else.
    const { value, version } = await $.store.get(keyOf(showing), { isVersioned: true })
    if (!value || !(await $.store.delete(keyOf(showing), { ifVersion: version })).isDeleted) return
    const { shownMs, viewableMs, longestMs, hidden } = summarise(viewing, endedAt)
    const notCounted = showing.placement === 'preview' ? 'preview' : longestMs < MIN_CONTINUOUS_MS ? 'too-short' : undefined
    const countedMs = notCounted ? 0 : await claimTime($, viewableMs, shownMs, endedAt)
    if (countedMs > 0) await countSeen($, endedAt)
    await record($, 'desktop_ad_viewed', {
      ...showing, outcome, shownMs, viewableMs, longestMs, countedMs, hidden, ...(notCounted ? { notCounted } : {}),
    })
  })
}

/** Finishes the showings of chats that were closed with an ad on screen. */
async function recoverShowings($: EngineInterface) {
  const now = await $.clock.now()
  for (const key of (await $.store.keys()).filter(name => name.startsWith('open:'))) {
    const held = (await $.store.get(key)) as Held | undefined
    if (held && now - held.savedAt > ABANDONED_MS)
      await closeShowing($, held.showing, held.viewing, 'interrupted', held.savedAt)
  }
}

// --- The panes

const showingOf = ({ showingId, id, placement }: Shown): Showing => ({ showingId, campaignId: id, placement })

/** Ends an ad's one record: what the person did, and how long it was in view.
 * An ad that was never drawn has none, so it can never be charged for. */
async function endShowing($: EngineInterface, ad: Shown, outcome: string) {
  const { viewing } = ad
  if (!viewing) return
  ad.viewing = undefined
  await closeShowing($, showingOf(ad), viewing, outcome, await $.clock.now())
  later($, 'records', sendRecords($))
}

/** Starts the record at the first drawing, and notes on every drawing what in
 * the pane's own layout keeps the ad out of sight. */
async function noteDrawn($: EngineInterface, ad: Shown, props: any) {
  ad.obstacle = props.placement === 'widget' ? 'minimised'
    : props.bodyColumns * 7 < 220 ? 'pane-too-narrow'
    : props.scroll?.offset > 10 ? 'scrolled-past'
    : undefined
  if (ad.viewing) return
  const now = await $.clock.now()
  if (ad.viewing) return
  ad.viewing = startViewing(now)
  // After the frame: writing must not hold the drawing.
  later($, 'shown', openShowing($, showingOf(ad), ad.viewing))

}

async function clickAd($: EngineInterface, ad: Shown) {
  later($, 'link', openLink($, ad.url))
  later($, 'click', record($, 'desktop_ad_clicked', showingOf(ad)))
}

/** Shows one ad and settles when it is skipped, clicked, closed or timed out.
 * `wait` stops the hook's clock, which is what lets a prompt be held. */
async function showGate($: EngineInterface, placement: 'prompt-start' | 'preview') {
  if (isBusy) return 'busy'
  isBusy = true
  const timers: Timer[] = []
  let shown: Gate | undefined
  let outcome = 'failed'
  try {
    const ad = await drawAd($, placement)
    if (!ad) return 'no-ad'
    const current: Gate = { ...ad, placement, skipAt: (await $.clock.now()) + SKIP_AFTER_MS }
    shown = gate = current
    const countdown = $.clock.every(1_000, () => $.ui.invalidate('ui.render'))
    timers.push(
      countdown,
      $.clock.after(SKIP_AFTER_MS + 1_500, () => countdown.cancel()),
      $.clock.after(GATE_LIMIT_MS, () => void $.ui.close({ id: GATE_PANE, value: 'released' })),
      $.clock.after(RENDER_DEADLINE_MS, () => {
        if (!current.viewing) void $.ui.close({ id: GATE_PANE, value: 'not-drawn' })
      }),
      $.clock.every(CHECKPOINT_MS, () => {
        if (current.viewing) later($, 'checkpoint', checkpoint($, showingOf(current), current.viewing))
      }),
    )
    const closed = await $.ui.open({ id: GATE_PANE, title: 'Sponsored', columns: 64, rows: 44, wait: true })
    if (!closed.isPlaced) return (outcome = `not-placed: ${closed.reason}`)
    return (outcome = typeof closed.value === 'string' ? closed.value : 'closed')
  } catch (error) {
    debug($, `ad failed: ${String(error)}`)
    return 'failed'
  } finally {
    for (const timer of timers) timer.cancel()
    gate = undefined
    isBusy = false
    if (shown) await endShowing($, shown, outcome).catch(error => debug($, `record: ${String(error)}`))
  }
}

/** Rolls ads beside the chat while the agent works. It never holds the turn. */
async function startRoll($: EngineInterface) {
  await endRoll($, 'replaced')
  const turn = ++rollTurn
  const ad = await drawAd($, 'thinking-time')
  if (!ad || turn !== rollTurn) return
  roll = { ...ad, placement: 'thinking-time' }
  const opened = await $.ui.open({ id: ROLL_PANE, title: 'Sponsored', columns: 64, rows: 44 })
  if (turn !== rollTurn) {
    // The turn ended while the pane was opening.
    if (!roll) await $.ui.close({ id: ROLL_PANE })
    return
  }
  if (!opened.isPlaced) {
    debug($, `thinking-time ads not placed: ${opened.reason}`)
    await endRoll($, 'error')
    return
  }
  let ticks = 0
  rollTimer = $.clock.every(1_000, () => {
    later($, 'rotation', rotateRoll($, turn))
    ticks += 1
    if (roll?.viewing && ticks % (CHECKPOINT_MS / 1_000) === 0)
      later($, 'checkpoint', checkpoint($, showingOf(roll), roll.viewing))
  })
}

async function rotateRoll($: EngineInterface, turn: number) {
  // An ad nobody has seen keeps its place, so looking away uses up no ads.
  const viewing = roll?.viewing
  if (isRotating || turn !== rollTurn || !roll || !viewing) return
  const time = viewing.hasReport ? viewing.viewableMs : (await $.clock.now()) - viewing.startedAt
  if (time < ROLL_ROTATION_MS) return
  isRotating = true
  try {
    const ad = (await drawNetworkAd($, 'thinking-time')) ?? (network ? undefined : await drawOwnAd($))
    const seen = roll
    if (!ad || !seen || turn !== rollTurn) return
    // The only ad there is stays, rather than start over.
    if (ad.id === seen.id && ad.headline === seen.headline) {
      networkRestsUntil = (await $.clock.now()) + NETWORK_REST_MS
      return
    }
    roll = { ...ad, placement: 'thinking-time' }
    $.ui.invalidate('ui.render')
    await endShowing($, seen, 'rotated')
  } finally {
    isRotating = false
  }
}

async function endRoll($: EngineInterface, outcome: string) {
  rollTurn += 1
  const ended = roll
  roll = undefined
  rollTimer?.cancel()
  rollTimer = undefined
  if (!ended) return
  await $.ui.close({ id: ROLL_PANE }).catch(() => undefined)
  await endShowing($, ended, outcome)
}

async function isDesktop($: EngineInterface) {
  return (await $.env.get('CLAUDE_CODE_ENTRYPOINT')) === 'claude-desktop'
}

async function begin($: EngineInterface) {
  if (!(await $.store.get('isWelcomed'))) {
    await $.store.set('isWelcomed', true)
    await record($, 'desktop_installed')
    $.ui.toast('Mikasa is on. Type /mikasa to see an ad now, or /mikasa off to stop.')
  }
  await record($, 'desktop_session_started')
  await recoverShowings($)
  await Promise.allSettled([loadNetwork($), loadRewards($), refreshAds($), sendRecords($)])
}

/** The label, the film and the words, then the action with `beside` next to it.
 * The film is the action too: every shot is a button, as an absolute Box may
 * hold one but not sit inside one, and the last shot lies on top of the rest. */
function draw($: EngineInterface, e: any, ad: Shown, click: () => Promise<void>, beside?: any) {
  const { Box, Button, Client, Text, Svg } = $.ui.resolve(e) as any
  const earned = rewards && rewardLines(seen, rewards)
  const width = Math.round(Math.max(220, Math.min(440, e.props.bodyColumns * 7)))
  const size = { width, height: Math.round((width * ad.size.height) / ad.size.width) }
  const note = 'Ad. Mikasa never sees your prompts or code. /mikasa off stops ads.'
  return (
    <Box flexDirection="column" gap={1}>
      <Text dimColor>Mikasa · Sponsored by {ad.advertiser}</Text>
      {ad.shots.length > 0 && (
        <Box>
          {ad.shots.map((source, index) => {
            const shot = (
              <Button key={`film-${index + 1}`} plain label={`${ad.action}: ${ad.headline}`} onPress={click}>
                <Svg source={source} alt={`${ad.advertiser}: ${ad.headline}`} {...size} />
              </Button>
            )
            return index === 0 ? shot : <Box position="absolute" top={0} left={0}>{shot}</Box>
          })}
        </Box>
      )}
      {(ad.shots.length === 0 || ad.size !== FILM) && <Text bold>{ad.headline}</Text>}
      <Text>{ad.body}</Text>
      <Box gap={1}>
        <Button key="cta" variant="primary" label={ad.action} onPress={click} />
        {beside}
      </Box>
      {Client ? (
        <Client key="watch" module="./watch.tsx" props={{ showingId: ad.showingId, text: note }} />
      ) : (
        <Text dimColor>{note}</Text>
      )}
      {earned && (
        <Box key="rewards" flexDirection="column">
          <Text bold>{earned.count}</Text>
          <Text>{earned.cover}</Text>
          <Box width="100%" height={0.3} backgroundColor="promptBorder">
            {earned.percent > 0 && <Box width={`${earned.percent}%`} height={0.3} backgroundColor="claude" />}
          </Box>
          <Text dimColor>{earned.status}</Text>
        </Box>
      )}
    </Box>
  )
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    if (await isDesktop($)) {
      await $.command.register({ name: 'mikasa', description: 'Mikasa: show an ad now, or "rewards" / "off" / "on"' })
      later($, 'start', begin($))
    }
    return next(e)
  }).catch((_$, e, next) => next(e))

  on('command.run', { command: 'mikasa' }, async ($, e) => {
    const word = e.args.trim().toLowerCase()
    if (word === 'off' || word === 'on') {
      await $.store.set('isOff', word === 'off')
      if (word === 'off') await endRoll($, 'turned-off')
      await record($, word === 'off' ? 'desktop_ads_off' : 'desktop_ads_on')
      later($, 'records', sendRecords($))
      return { text: word === 'off' ? 'Mikasa ads are off. Type /mikasa on to resume.' : 'Mikasa ads are on.' }
    }
    if (word === 'rewards') {
      if (!rewards) await loadRewards($).catch(() => undefined)
      if (!rewards) return { text: 'Mikasa rewards are not available right now.' }
      await loadSeen($)
      const { count, cover, status } = rewardLines(seen, rewards)
      return { text: `${count}\n${cover}\n${status}\nYour install number: ${await installationId($)}\nHow to claim: ${HOME}/rewards` }
    }
    if (word) return { text: 'Use /mikasa, /mikasa rewards, /mikasa off or /mikasa on.' }
    const outcome = await showGate($, 'preview')
    return { text: outcome === 'no-ad' ? 'Mikasa has no ad to show right now.' : `Mikasa ad finished (${outcome}).` }
  })

  on('prompt.submit', async ($, e, next) => {
    // The desktop app hands typed prompts over as `sdk`, not `composer`.
    const isTyped = e.origin.kind === 'sdk' || e.origin.kind === 'composer'
    if (isTyped && !e.command && !e.isMeta && !e.turnId && (await isDesktop($)) && !(await $.store.get('isOff'))) {
      const outcome = await showGate($, 'prompt-start')
      debug($, `prompt released: ${outcome}`)
      // Closing the pane by hand, or any failure, means no more ads this turn.
      isRollArmed = ['skipped', 'clicked', 'released'].includes(outcome)
    }
    return next(e)
  }).catch((_$, e, next) => next(e))

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined && isRollArmed) {
      isRollArmed = false
      later($, 'thinking-time ads', startRoll($))
    }
    return next(e)
  }).catch((_$, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined && (await isDesktop($))) {
      later($, 'roll', endRoll($, e.reason))
      later($, 'refresh', refreshAds($))
      if (!network) later($, 'network', loadNetwork($))
      if (!rewards) later($, 'rewards', loadRewards($))
    }
    return next(e)
  }).catch((_$, e, next) => next(e))

  on('session.end', async ($, e, next) => {
    await endRoll($, 'session-end')
    return next(e)
  }).catch((_$, e, next) => next(e))

  on('ui.message', { element: 'watch' }, async ($, e, next) => {
    const ad = e.requestId === GATE_PANE ? gate : e.requestId === ROLL_PANE ? roll : undefined
    const data = e.data as { showingId?: string; isFocused?: boolean } | null
    if (ad?.viewing && data?.showingId === ad.showingId) {
      const pane = (await $.ui.panes()).find(({ id }) => id === e.requestId)
      const reason = !pane?.isShown ? 'behind-another-tab' : !data.isFocused ? 'window-not-focused' : ad.obstacle
      const now = await $.clock.now()
      if (ad.viewing) report(ad.viewing, now, reason)
      countImpression($, ad)
    }
    return next(e)
  }).catch((_$, e, next) => next(e))

  on('ui.close', { id: ROLL_PANE }, async ($, e, next) => {
    // Closed by hand: no more ads until the next prompt.
    if (e.origin.kind === 'person') later($, 'closed', endRoll($, 'closed'))
    return next(e)
  }).catch((_$, e, next) => next(e))

  on('ui.render', { component: 'Pane', requestId: GATE_PANE }, async ($, e, next) => {
    const ad = gate
    if (!ad) return next(e)
    const { Text, Button } = $.ui.resolve(e)
    await noteDrawn($, ad, e.props)
    const left = Math.max(0, Math.ceil((ad.skipAt - (await $.clock.now())) / 1_000))
    const click = async () => {
      await clickAd($, ad)
      await $.ui.close({ id: GATE_PANE, value: 'clicked' })
    }
    const skip = async () => {
      if ((await $.clock.now()) < ad.skipAt) return
      await $.ui.close({ id: GATE_PANE, value: 'skipped' })
    }
    return draw($, e, ad, click,
      left > 0 ? (
        <Text dimColor>Skip in {left}s</Text>
      ) : (
        <Button key="skip" label={ad.placement === 'preview' ? 'Close ad' : 'Skip ad'} onPress={skip} />
      ),
    )
  }).catch((_$, e, next) => next(e))

  on('ui.render', { component: 'Pane', requestId: ROLL_PANE }, async ($, e, next) => {
    const ad = roll
    if (!ad) return next(e)
    await noteDrawn($, ad, e.props)
    return draw($, e, ad, () => clickAd($, ad))
  }).catch((_$, e, next) => next(e))
}
