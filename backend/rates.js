// Currency rates on the server: today's for the assistant's sums, and the rate of a given day for
// money that came back in another currency.

// Rates against EUR (open.er-api.com, the same source the apps use), kept for a few hours
let ratesCache = null
export async function eurRates() {
  if (ratesCache && Date.now() - ratesCache.at < 6 * 36e5) return ratesCache.rates
  try {
    const r = await fetch('https://open.er-api.com/v6/latest/EUR', { signal: AbortSignal.timeout(5000) })
    const j = await r.json()
    if (j?.rates) ratesCache = { at: Date.now(), rates: j.rates }
  } catch {}
  return ratesCache?.rates || null
}

export const normCurrency = c => {
  const up = String(c || 'UAH').toUpperCase()
  return up === 'USDT' ? 'USD' : up
}

/** (amount, from, to) by today's rates; an unknown rate leaves the amount as it is */
export function converter(rates) {
  return (amount, from, to) => {
    const f = normCurrency(from)
    const t = normCurrency(to)
    if (f === t || !rates?.[f] || !rates?.[t]) return amount
    return (amount / rates[f]) * rates[t]
  }
}

// The National Bank's official rates of one day: hryvnias for 1 unit of each currency
const dayRates = new Map()
async function officialRates(day) {
  if (dayRates.has(day)) return dayRates.get(day)
  try {
    const r = await fetch(`https://bank.gov.ua/NBUStatService/v1/statdirectory/exchange?date=${day}&json`, {
      signal: AbortSignal.timeout(5000),
    })
    const list = await r.json()
    if (!Array.isArray(list) || list.length === 0) return null
    const rates = { UAH: 1 }
    for (const x of list) if (x?.cc && Number(x.rate) > 0) rates[x.cc] = Number(x.rate)
    if (dayRates.size > 500) dayRates.clear()
    dayRates.set(day, rates)
    return rates
  } catch {
    return null
  }
}

/**
 * An amount in another currency by the rate of the day it moved. A past day's rate never changes,
 * so working the same thing out again later gives the same number. Without that day's rate —
 * today's; null when there is no rate at all (the caller must not guess).
 */
export async function convertOn(date, amount, from, to) {
  const f = normCurrency(from)
  const t = normCurrency(to)
  if (f === t) return amount
  const when = new Date(date)
  if (!Number.isNaN(when.getTime())) {
    const rates = await officialRates(when.toISOString().slice(0, 10).replace(/-/g, ''))
    if (rates?.[f] && rates?.[t]) return (amount * rates[f]) / rates[t]
  }
  const today = await eurRates()
  return today?.[f] && today?.[t] ? (amount / today[f]) * today[t] : null
}
