/** What the website says ads earn. The website pays by its own records: what this
 * computer counts is an estimate, and only for show. */
export type Rewards = { perThousandUsd: number; subscriptionUsd: number; minAds: number; maxAdsPerDay: number }
/** Ads that counted this month, and how many of them on `day`. */
export type Seen = { ads: number; day: string; today: number }

/** Undefined when rewards are off, or the answer makes no sense. */
export function readRewards(text: string): Rewards | undefined {
  const { isOn, perThousandUsd, subscriptionUsd, minAds, maxAdsPerDay } = JSON.parse(text)
  const isGood = [[perThousandUsd, 100], [subscriptionUsd, 1_000], [minAds, 100_000], [maxAdsPerDay, 10_000]]
    .every(([value, max]) => typeof value === 'number' && value > 0 && value <= max)
  return isOn === true && isGood ? { perThousandUsd, subscriptionUsd, minAds, maxAdsPerDay } : undefined
}

const dayOf = (now: number) => new Date(now).toISOString().slice(0, 10)
/** Months turn at midnight UTC, as they do for the website. */
export const seenKey = (now: number) => `seen:${dayOf(now).slice(0, 7)}`

/** One more ad, unless today has had all it may. */
export function addSeen(seen: Seen | undefined, now: number, { maxAdsPerDay }: Rewards): Seen {
  const day = dayOf(now)
  const today = seen?.day === day ? seen.today : 0
  const more = today < maxAdsPerDay ? 1 : 0
  return { ads: (seen?.ads ?? 0) + more, day, today: today + more }
}

/** What shows under an ad: the count, what it covers, and what is left. */
export function rewardLines({ ads }: { ads: number }, { perThousandUsd, subscriptionUsd, minAds }: Rewards) {
  const cover = Math.min(subscriptionUsd, Math.floor((ads * perThousandUsd) / 10) / 100)
  const left = minAds - ads
  return {
    count: `${ads.toLocaleString('en-US')} ${ads === 1 ? 'ad' : 'ads'} seen this month`,
    cover: `Estimated cover: $${cover.toFixed(2)} of a $${subscriptionUsd} subscription`,
    percent: Math.min(100, Math.floor((ads * 100) / minAds)),
    status: left > 0 ? `Not eligible yet: ${left.toLocaleString('en-US')} more to go` : 'Eligible. Claim it next month with /mikasa rewards',
  }
}
