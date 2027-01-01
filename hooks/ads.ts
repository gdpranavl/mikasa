/** One sponsor, as the feed and the bundled file both write it. */
export type Campaign = {
  id: string
  advertiser: string
  headline: string
  body: string
  action: string
  url: string
  expiresAt: string
  /** Where the film is: a path on the site, or a file in this plugin. */
  film?: string
}
/** One showing of an ad. `shots` is one SVG picture per shot of a film, stacked,
 * or the one still picture of a network ad. */
export type Ad = Campaign & {
  showingId: string
  shots: string[]
  size: { width: number; height: number }
  /** Network ads only: the address that tells the network this ad was seen. */
  impressionUrl?: string
}
/** What the website says about Velocity, the ad network. */
export type Network = { publisherKey: string; domainName: string; adUnitIds: Record<'prompt-start' | 'thinking-time', string> }

const MAX_CAMPAIGNS = 30
const MAX_SHOTS = 6
const SHOT = /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="[\d ]{7,24}"><image width="\d{1,4}" height="\d{1,4}" href="data:image\/avif;base64,[A-Za-z0-9+/=]+"\/><\/svg>$/

export function readCampaigns(value: unknown): Campaign[] {
  const rows = (value as { ads?: unknown })?.ads
  if (!Array.isArray(rows)) throw new Error('The ad list is unreadable')
  return rows.slice(0, MAX_CAMPAIGNS).flatMap(row => {
    const words = (key: string, max: number) =>
      typeof row?.[key] === 'string' && row[key].trim() && row[key].length <= max && !/[\p{Cc}\p{Cf}]/u.test(row[key])
    const isGood =
      words('id', 60) && /^[a-z0-9-]+$/.test(row.id) && words('advertiser', 60) && words('headline', 90) &&
      words('body', 200) && words('action', 40) && words('url', 1_000) && /^https:\/\/[^\s"'<>]+$/.test(row.url) &&
      Number.isFinite(Date.parse(row.expiresAt)) &&
      (row.film === undefined || (words('film', 200) && /^\/?[a-z0-9][a-z0-9/-]*\.json$/.test(row.film)))
    if (!isGood) return []
    const { id, advertiser, headline, body, action, url, expiresAt, film } = row
    return [{ id, advertiser, headline, body, action, url, expiresAt, film }]
  })
}

export function readFilm(text: string): string[] {
  const shots = JSON.parse(text)
  const isGood = Array.isArray(shots) && shots.length > 0 && shots.length <= MAX_SHOTS &&
    shots.every(shot => typeof shot === 'string' && shot.length <= 131_072 && SHOT.test(shot))
  if (!isGood) throw new Error('The film is unreadable')
  return shots
}

export function readNetwork(text: string): Network {
  const { publisherKey, domainName, adUnitIds } = JSON.parse(text)
  const isGood = [publisherKey, domainName, adUnitIds?.['prompt-start'], adUnitIds?.['thinking-time']]
    .every(value => typeof value === 'string' && value.length > 0 && value.length <= 256)
  if (!isGood) throw new Error('The network settings are unreadable')
  return { publisherKey, domainName, adUnitIds }
}

const isOn = (value: unknown, host: string, path = ''): value is string => {
  if (typeof value !== 'string' || value.length > 8_192 || !/^https:\/\/[^\s"'<>]+$/.test(value)) return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.host === host && !url.username && (!path || url.pathname === path)
  } catch {
    return false
  }
}

/** Another company writes these words: control marks go, and the length is ours. */
function clean(value: unknown, max: number) {
  const words = typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim() : ''
  return words.length > max ? `${words.slice(0, max - 1).trimEnd()}…` : words
}

/** Velocity's answer as an ad and the pictures to try for it, widest first.
 * Undefined when it has no ad, or one that cannot be shown or counted. */
export function readNetworkAd(text: string) {
  const payload = JSON.parse(text)?.ads?.[0]?.adPayload
  if (!payload) return undefined
  const { clickUrl, impressionUrl, largeImageUrl, squareImageUrl } = payload
  const advertiser = clean(payload.advertiserName, 60)
  const headline = clean(payload.title, 90)
  const body = clean(payload.description, 200)
  if (!advertiser || !headline || !body) return undefined
  if (!isOn(clickUrl, 'events.vlcapi.net', '/click') || !isOn(impressionUrl, 'events.vlcapi.net', '/impression')) return undefined
  const slug = advertiser.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50)
  return {
    ad: { id: `velocity-${slug || 'ad'}`, advertiser, headline, body, action: clean(payload.callToAction, 40) || 'Learn more', url: clickUrl, impressionUrl },
    pictures: [largeImageUrl, squareImageUrl].filter(url => isOn(url, 'res.cloudinary.com')),
  }
}

const MAX_SVG = 131_072
const KINDS: [string, (bytes: string) => boolean][] = [
  ['png', bytes => bytes.startsWith('\x89PNG')],
  ['jpeg', bytes => bytes.startsWith('\xff\xd8\xff')],
  ['webp', bytes => bytes.startsWith('RIFF') && bytes.slice(8, 12) === 'WEBP'],
  ['avif', bytes => bytes.slice(4, 12) === 'ftypavif'],
]

/** A picture as the one thing a pane can size and draw. Undefined when it is no
 * picture we know, or too heavy for a pane. */
export function readPicture(base64: string, url: string) {
  const start = atob(base64.slice(0, 16))
  const kind = KINDS.find(([, test]) => test(start))?.[0]
  // The address says the size the picture was cut to.
  const [, width = 3, height = 1] = (/\bw_(\d{2,4}),h_(\d{2,4})\b/.exec(url) ?? []).map(Number)
  const source = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}"><image width="${width}" height="${height}" href="data:image/${kind};base64,${base64}"/></svg>`
  return kind && source.length <= MAX_SVG ? { source, size: { width, height } } : undefined
}
