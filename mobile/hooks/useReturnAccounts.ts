import { useEffect, useMemo, useState } from 'react'
import { listBankConnections } from '../api/bankConnections'
import { Card } from '../api/cards'
import { accountKind } from '../utils/accountKind'

// Accounts a bank keeps up to date, remembered for a few minutes
let cached: { ids: Set<string>; at: number } | null = null
const FRESH_MS = 5 * 60 * 1000

const ORDER = ['cash', 'card', 'savings']

/**
 * Where money given back can be written down by hand: cash first, then the accounts no bank syncs.
 * A transfer to a synced card arrives by itself, so writing it down too would count it twice —
 * those are left out (the arrived transaction is linked instead).
 */
export function useReturnAccounts(cards: Card[], enabled: boolean): Card[] {
  const [synced, setSynced] = useState<Set<string> | null>(cached?.ids ?? null)

  useEffect(() => {
    if (!enabled) return
    if (cached) setSynced(cached.ids) // loaded by another screen meanwhile
    if (cached && Date.now() - cached.at < FRESH_MS) return
    let alive = true
    listBankConnections()
      .then(list => {
        const ids = new Set<string>()
        for (const c of list) for (const a of c.accounts || []) if (a.card_id && !a.manual) ids.add(a.card_id)
        cached = { ids, at: Date.now() }
        if (alive) setSynced(ids)
      })
      // Offline: better to offer an account too many than none
      .catch(() => alive && setSynced(prev => prev ?? new Set()))
    return () => {
      alive = false
    }
  }, [enabled])

  return useMemo(
    () =>
      cards
        .filter(c => !c.archived && ORDER.includes(accountKind(c)))
        // Until the banks are known: cash only, which no bank syncs
        .filter(c => (synced ? !synced.has(c.id) : accountKind(c) === 'cash'))
        .sort((a, b) => ORDER.indexOf(accountKind(a)) - ORDER.indexOf(accountKind(b))),
    [cards, synced]
  )
}
