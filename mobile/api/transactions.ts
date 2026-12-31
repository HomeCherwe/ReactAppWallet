import { apiFetch, getApiUrl } from '../lib/apiFetch'
import { supabase } from '../lib/supabase'
import { getCachedSumByCard, invalidateSumByCardCache } from '../utils/dataCache'
import { isSyncCategory } from '../utils/cardExclusion'
import { isCategoryExcluded } from '../utils/statsCategories'
import { kindOutOfStats } from '../utils/accountKind'

export interface Transaction {
  id: string
  amount: number
  amount_stat?: number | null
  currency?: string
  category?: string
  note?: string
  created_at: string
  card_id?: string | null
  card?: string
  is_expense?: boolean
  is_debt?: boolean
  refund_for?: string | null
  archives?: boolean
  subscription_id?: string | null
  exclude_from_stats?: boolean
  split_from?: string | null
  merchant_name?: string | null
  /** The bank's id of an imported transaction; none for one entered by hand */
  transaction_id_card?: string | null
  is_transfer?: boolean
  /** Both legs of a transfer share it; 'from' is the money out, 'to' the money in */
  transfer_id?: string | null
  transfer_role?: 'from' | 'to' | null
  count_as_income?: boolean
  /** 'pending' = not settled at the bank yet (TrueLayer banks); absent/'booked' otherwise */
  status?: 'pending' | 'booked'
  /** 'auto' = the category came from the user's rules (shown as «авто»); null = the user set it */
  category_source?: 'auto' | null
  /** A category the rules suggest for a waiting bank import, until the user confirms it */
  suggested_category?: string | null
}

export interface ListTransactionsParams {
  from?: number
  to?: number
  search?: string
  transactionType?: 'all' | 'expense' | 'income'
  category?: string
  categoryIn?: string[]
  hasPinnedTag?: boolean
  excludeUsdt?: boolean
  isDebt?: boolean
  cardId?: string
  startDate?: string
  endDate?: string
  archived?: boolean
}

export async function listTransactions(params: ListTransactionsParams = {}): Promise<Transaction[]> {
  const {
    from = 0, to = 49, search = '', transactionType = 'all',
    category = '', categoryIn = [], hasPinnedTag = false,
    excludeUsdt = false, isDebt, cardId, startDate, endDate, archived
  } = params

  try {
    const p = new URLSearchParams({
      from: from.toString(),
      to: to.toString(),
      ...(search && { search }),
      ...(transactionType && transactionType !== 'all' && { transaction_type: transactionType }),
      ...(category && { category }),
      ...(categoryIn.length > 0 && { category_in: categoryIn.join(',') }),
      ...(hasPinnedTag && { has_pinned_tag: 'true' }),
      ...(excludeUsdt && { exclude_usdt: 'true' }),
      ...(typeof isDebt === 'boolean' ? { is_debt: isDebt ? 'true' : 'false' } : {}),
      ...(cardId && { card_id: cardId }),
      ...(startDate && { start_date: startDate }),
      ...(endDate && { end_date: endDate }),
      ...(archived && { archived: 'true' }),
    })
    return await apiFetch<Transaction[]>(`/api/transactions?${p}`)
  } catch (err) {
    console.warn('Backend /api/transactions unreachable, fallback to Supabase:', err)
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return []

    let q = supabase
      .from('transactions')
      .select('*')
      .eq('user_id', user.id)

    if (archived) {
      q = q.eq('archives', true)
    } else {
      q = q.or('archives.is.null,archives.eq.false')
    }

    if (startDate) q = q.gte('created_at', startDate)
    if (endDate) q = q.lte('created_at', endDate.includes('T') ? endDate : `${endDate}T23:59:59.999Z`)
    if (cardId) q = q.eq('card_id', cardId)
    if (category) q = q.eq('category', category)
    if (categoryIn.length > 0) q = q.in('category', categoryIn)
    if (typeof isDebt === 'boolean') q = q.eq('is_debt', isDebt)
    if (search) q = q.ilike('note', `%${search}%`)

    q = q.order('created_at', { ascending: false }).range(from, to)
    const { data, error } = await q
    if (error) {
      console.warn('Supabase direct query failed:', error)
      return []
    }
    return (data || []) as Transaction[]
  }
}

export interface FeedParams {
  from: number
  to: number
  transactionType?: 'all' | 'expense' | 'income'
  /** Cards whose transactions are hidden (excluded from statistics) */
  excludeCardIds?: string[]
}

/**
 * Transactions for the home feed, filtered in the query itself (so pagination stays exact):
 * no archived ones, nothing from excluded cards. Transfers only under «Всі» (they're neither an
 * expense nor an income); the list shows their two legs as one pair.
 */
export async function listFeedTransactions({
  from,
  to,
  transactionType = 'all',
  excludeCardIds = [],
}: FeedParams): Promise<Transaction[]> {
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return []

  let q = supabase
    .from('transactions')
    .select('*')
    .eq('user_id', user.id)
    .not('archives', 'is', true)
  if (transactionType !== 'all') q = q.not('is_transfer', 'is', true)

  if (excludeCardIds.length > 0) {
    // `not in` alone would also drop transactions without a card (NULL), so keep those explicitly
    q = q.or(`card_id.is.null,card_id.not.in.(${excludeCardIds.join(',')})`)
  }
  if (transactionType === 'expense') q = q.lt('amount', 0)
  if (transactionType === 'income') q = q.gt('amount', 0)

  const { data, error } = await q.order('created_at', { ascending: false }).range(from, to)
  if (error) throw error
  return (data || []) as Transaction[]
}

/** A transaction GPT found on a receipt photo or a bank screenshot (/api/scan-transactions) */
export interface ScannedTransaction {
  /** DD/MM/YYYY */
  date: string
  merchant: string
  /** Always positive; `type` gives the sign */
  amount: number
  currency: string
  /** One of the user's own categories; empty when nothing fits */
  category: string
  /** From how the user sorted this shop before ('history'), or GPT's guess for a new one ('ai') */
  category_source?: 'history' | 'ai' | null
  /** How many earlier purchases there are in that category */
  category_seen?: number
  /** Never been to this one: the similar place the category comes from */
  category_like?: string | null
  /** Other categories that could fit, best first (the chosen one included) */
  category_options?: string[]
  type: 'expense' | 'income'
  note: string
}

/**
 * Sends one receipt photo / bank screenshot to the backend, which asks GPT for every transaction on
 * it (same as the web's scan). The image goes as a JPEG data URL in JSON: iPhone photos are HEIC
 * files, which GPT can't read, so the picker hands them over as JPEG base64 instead.
 */
export async function scanTransactions(jpegBase64: string): Promise<ScannedTransaction[]> {
  const { data: { session } } = await supabase.auth.getSession()
  // GPT takes a while to read an image
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 90000)
  try {
    const res = await fetch(`${getApiUrl()}/api/scan-transactions`, {
      method: 'POST',
      body: JSON.stringify({ images: [`data:image/jpeg;base64,${jpegBase64}`] }),
      headers: {
        'Content-Type': 'application/json',
        ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
      },
      signal: controller.signal,
    })
    if (!res.ok) {
      if (res.status === 413) throw new Error('Зображення завелике')
      const err = await res.json().catch(() => ({} as any))
      throw new Error(err.error || `Помилка сканування (${res.status})`)
    }
    const data = await res.json()
    return (data.transactions || []) as ScannedTransaction[]
  } catch (e: any) {
    if (e?.name === 'AbortError') throw new Error('Розпізнавання триває задовго')
    throw e
  } finally {
    clearTimeout(timer)
  }
}

/** Every non-archived transaction in [from, to), newest first (Analytics), page by page */
export async function listPeriodTransactions(from: Date, to: Date): Promise<Transaction[]> {
  const out: Transaction[] = []
  const PAGE = 1000
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await supabase
      .from('transactions')
      .select('*')
      .gte('created_at', from.toISOString())
      .lt('created_at', to.toISOString())
      .not('archives', 'is', true)
      .order('created_at', { ascending: false })
      .range(offset, offset + PAGE - 1)
    if (error) throw error
    out.push(...((data || []) as Transaction[]))
    if (!data || data.length < PAGE) break
  }
  return out
}

/** A card's transactions in a date range (for the scanner's "вже є") */
export async function listCardTransactionsBetween(
  cardId: string,
  from: Date,
  to: Date
): Promise<Pick<Transaction, 'id' | 'amount' | 'created_at' | 'note' | 'merchant_name'>[]> {
  const { data, error } = await supabase
    .from('transactions')
    .select('id, amount, created_at, note, merchant_name')
    .eq('card_id', cardId)
    .gte('created_at', from.toISOString())
    .lte('created_at', to.toISOString())
    .limit(1000)
  if (error) throw error
  return data || []
}

export interface SearchParams {
  offset: number
  limit: number
  /** Words to find: merchant, note, category, card, address, amount ("250"), date ("12.09"), month ("вересень") */
  query?: string
  from?: string | null
  to?: string | null
  cardIds?: string[]
  categories?: string[]
  transactionType?: 'all' | 'expense' | 'income'
  /** Hidden cards: left out unless picked in cardIds */
  excludeCardIds?: string[]
}

const deviceTimeZone = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Kyiv'
  } catch {
    return 'Europe/Kyiv'
  }
})()

/**
 * Server-side search (SQL function search_transactions): same rows as the home feed — no archived
 * ones, no transfers — narrowed by the query and filters, newest first.
 */
export async function searchTransactions(p: SearchParams): Promise<Transaction[]> {
  const { data, error } = await supabase.rpc('search_transactions', {
    p_query: p.query?.trim() || null,
    p_from: p.from ?? null,
    p_to: p.to ?? null,
    p_card_ids: p.cardIds?.length ? p.cardIds : null,
    p_categories: p.categories?.length ? p.categories : null,
    p_type: p.transactionType ?? 'all',
    p_exclude_card_ids: p.excludeCardIds?.length ? p.excludeCardIds : null,
    p_tz: deviceTimeZone, // "12.09" means that day where the user is
    p_limit: p.limit,
    p_offset: p.offset,
    // «Всі» shows transfers (as pairs), so its search finds them too
    p_include_transfers: (p.transactionType ?? 'all') === 'all',
  })
  if (error) throw error
  return (data || []) as Transaction[]
}

/** Refunds linked to these expenses (refund_for), oldest first — shown nested under them. */
/** Both legs of the given transfers (by transfer_id), whatever card or page they're on */
export async function listTransferLegs(transferIds: string[]): Promise<Transaction[]> {
  const ids = [...new Set(transferIds.filter(Boolean))]
  if (ids.length === 0) return []
  const out: Transaction[] = []
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await supabase
      .from('transactions')
      .select('*')
      .in('transfer_id', ids.slice(i, i + 100))
      .not('archives', 'is', true)
      .order('created_at', { ascending: true })
    if (error) throw error
    out.push(...((data || []) as Transaction[]))
  }
  return out
}

/** transfer_id → its legs, the money out ('from') first */
export function groupTransferLegs(legs: Transaction[]): Record<string, Transaction[]> {
  const map: Record<string, Transaction[]> = {}
  for (const l of legs) if (l.transfer_id) (map[l.transfer_id] ||= []).push(l)
  for (const list of Object.values(map)) list.sort((a, b) => (a.transfer_role === 'from' ? -1 : 0) - (b.transfer_role === 'from' ? -1 : 0))
  return map
}

export async function listRefundsFor(expenseIds: string[]): Promise<Transaction[]> {
  if (expenseIds.length === 0) return []
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return []
  const out: Transaction[] = []
  for (let i = 0; i < expenseIds.length; i += 100) {
    const { data, error } = await supabase
      .from('transactions')
      .select('*')
      .eq('user_id', user.id)
      .in('refund_for', expenseIds.slice(i, i + 100))
      .not('archives', 'is', true)
      .order('created_at', { ascending: true })
    if (error) throw error
    out.push(...((data || []) as Transaction[]))
  }
  return out
}

export interface CardPeriod {
  cardId: string
  /** ISO bounds; null = open-ended */
  start: string | null
  end: string | null
}

function cardPeriodQuery(userId: string, columns: string, { cardId, start, end }: CardPeriod) {
  let q = supabase
    .from('transactions')
    .select(columns)
    .eq('user_id', userId)
    .eq('card_id', cardId)
    .not('archives', 'is', true)
  if (start) q = q.gte('created_at', start)
  if (end) q = q.lte('created_at', end)
  return q
}

/** One page of a card's transactions in a period, newest first (transfers included). */
export async function listCardTransactions(period: CardPeriod, from: number, to: number): Promise<Transaction[]> {
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return []
  const { data, error } = await cardPeriodQuery(user.id, '*', period)
    .order('created_at', { ascending: false })
    .range(from, to)
  if (error) throw error
  return (data || []) as unknown as Transaction[]
}

/** Income / expense of a card over the whole period (not just the loaded page). */
export async function getCardPeriodTotals(
  period: CardPeriod,
  includeExcluded: boolean
): Promise<{ income: number; expense: number; count: number }> {
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { income: 0, expense: 0, count: 0 }
  const totals = { income: 0, expense: 0, count: 0 }
  const PAGE = 1000
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await cardPeriodQuery(user.id, 'amount, amount_stat, exclude_from_stats, category', period)
      .order('created_at', { ascending: false })
      .range(from, from + PAGE - 1)
    if (error) throw error
    const rows = (data || []) as unknown as Pick<Transaction, 'amount' | 'amount_stat' | 'exclude_from_stats' | 'category'>[]
    for (const t of rows) {
      totals.count++
      // Not in stats: the transaction itself or its category (Налаштування → «Категорії поза статистикою»)
      if (!includeExcluded && (t.exclude_from_stats || isCategoryExcluded(t.category))) continue
      // amount_stat: expense minus its refunds
      const v = Number(includeExcluded ? t.amount : t.amount_stat ?? t.amount)
      if (v > 0) totals.income += v
      else totals.expense += v
    }
    if (rows.length < PAGE) break
  }
  return totals
}

/**
 * Pinned transactions (note tag "[pinned]" or a pinned category), newest first.
 * Two plain queries merged client-side — avoids quoting category names inside an `or()` filter.
 */
export async function listPinnedTransactions({
  pinnedCategories = [],
  excludeCardIds = [],
}: { pinnedCategories?: string[]; excludeCardIds?: string[] }): Promise<Transaction[]> {
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return []

  const base = () => {
    let q = supabase
      .from('transactions')
      .select('*')
      .eq('user_id', user.id)
      .not('archives', 'is', true)
    if (excludeCardIds.length > 0) {
      q = q.or(`card_id.is.null,card_id.not.in.(${excludeCardIds.join(',')})`)
    }
    return q
  }

  const requests = [
    base().ilike('note', '%[pinned]%').order('created_at', { ascending: false }).limit(100),
    // Bank imports not categorized yet ("Revolut Sync", "Monobank Sync", …)
    base().ilike('category', '%sync').order('created_at', { ascending: false }).limit(100),
  ]
  const cats = pinnedCategories.filter(c => c && c.trim())
  if (cats.length > 0) {
    requests.push(base().in('category', cats).order('created_at', { ascending: false }).limit(100))
  }

  const results = await Promise.all(requests)
  const byId = new Map<string, Transaction>()
  for (const { data, error } of results) {
    if (error) throw error
    for (const tx of (data || []) as Transaction[]) byId.set(tx.id, tx)
  }
  return [...byId.values()].sort((a, b) => b.created_at.localeCompare(a.created_at))
}

export async function listArchivedTransactions(params: Omit<ListTransactionsParams, 'archived'> = {}): Promise<Transaction[]> {
  return listTransactions({ ...params, archived: true, from: 0, to: 9999 })
}

export async function getTransaction(id: string): Promise<Transaction> {
  try {
    return await apiFetch<Transaction>(`/api/transactions/${id}`)
  } catch {
    const { data, error } = await supabase
      .from('transactions')
      .select('*')
      .eq('id', id)
      .single()
    if (error) throw error
    return data as Transaction
  }
}

export async function createTransaction(payload: Partial<Transaction>): Promise<Transaction> {
  try {
    const data = await apiFetch<Transaction>('/api/transactions', {
      method: 'POST',
      body: JSON.stringify(payload),
    })
    invalidateSumByCardCache()
    return data
  } catch (err) {
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) throw new Error('Користувач не авторизований')
    const { data, error } = await supabase
      .from('transactions')
      .insert([{ ...payload, user_id: user.id }])
      .select()
      .single()
    if (error) throw error
    invalidateSumByCardCache()
    return data as Transaction
  }
}

/** An expense worked out again after its refunds changed: `amount_stat` is what it costs now */
export interface RecomputedExpense {
  id: string
  amount: number
  amount_stat: number
}

/** Saves the change; when it touches a refund, resolves to the expenses that cost something else now */
export async function updateTransaction(id: string, payload: Partial<Transaction>): Promise<RecomputedExpense[]> {
  let expenses: RecomputedExpense[] = []
  try {
    const res = await apiFetch<{ expenses?: RecomputedExpense[] }>(`/api/transactions/${id}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    })
    expenses = res?.expenses ?? []
  } catch {
    const { error } = await supabase
      .from('transactions')
      .update(payload)
      .eq('id', id)
    if (error) throw error
  }
  invalidateSumByCardCache()
  return expenses
}

/**
 * Marks `refund` (an income) as the refund of `expense`, like the web app: the refund leaves the
 * stats and the backend recomputes the expense's amount_stat (amount + its refunds, in the
 * expense's currency) — returned when it answered.
 */
export async function linkRefund(expenseId: string, refundId: string): Promise<RecomputedExpense | undefined> {
  const expenses = await updateTransaction(refundId, {
    refund_for: expenseId,
    exclude_from_stats: true,
    count_as_income: false,
    category: 'ПОВЕРНЕННЯ',
  })
  return expenses.find(e => e.id === expenseId)
}

/**
 * «Мені повернули гроші»: writes down money that came back for an expense on the account it came
 * to (cash, another bank…). The account that paid isn't touched; the expense costs less.
 */
export async function returnMoney(
  expenseId: string,
  back: { amount: number; card_id: string; created_at?: string; note?: string }
): Promise<{ refund: Transaction; expense: RecomputedExpense & { currency: string } }> {
  const res = await apiFetch<{ refund: Transaction; expense: RecomputedExpense & { currency: string } }>(
    `/api/transactions/${expenseId}/returned`,
    { method: 'POST', body: JSON.stringify(back) }
  )
  invalidateSumByCardCache()
  return res
}

/** Turns a refund back into regular income (the backend recomputes the old expense). */
export async function unlinkRefund(refundId: string): Promise<void> {
  await updateTransaction(refundId, {
    refund_for: null,
    exclude_from_stats: false,
    count_as_income: true,
    category: null as unknown as string,
  })
}

export async function deleteTransaction(id: string): Promise<void> {
  try {
    await apiFetch(`/api/transactions/${id}`, { method: 'DELETE' })
  } catch {
    const { error } = await supabase
      .from('transactions')
      .delete()
      .eq('id', id)
    if (error) throw error
  }
  invalidateSumByCardCache()
}

/**
 * The same change for several transactions at once (selection on Home): category, card,
 * statistics or archive. One request; the database's row rules keep it to the user's own rows.
 */
export async function updateTransactionsBulk(ids: string[], patch: Partial<Transaction>): Promise<void> {
  if (ids.length === 0) return
  const { error } = await supabase.from('transactions').update(patch).in('id', ids)
  if (error) throw error
  invalidateSumByCardCache()
}

export async function deleteTransactions(ids: string[]): Promise<void> {
  try {
    await apiFetch('/api/transactions/bulk-delete', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    })
  } catch {
    const { error } = await supabase
      .from('transactions')
      .delete()
      .in('id', ids)
    if (error) throw error
  }
  invalidateSumByCardCache()
}

export async function archiveTransaction(id: string): Promise<void> {
  try {
    await apiFetch(`/api/transactions/${id}/archive`, { method: 'PATCH' })
  } catch {
    const { error } = await supabase
      .from('transactions')
      .update({ archives: true })
      .eq('id', id)
    if (error) throw error
  }
  invalidateSumByCardCache()
}

export async function unarchiveTransaction(id: string): Promise<void> {
  try {
    await apiFetch(`/api/transactions/${id}/unarchive`, { method: 'PATCH' })
  } catch {
    const { error } = await supabase
      .from('transactions')
      .update({ archives: false })
      .eq('id', id)
    if (error) throw error
  }
  invalidateSumByCardCache()
}

async function _sumByCardInternal(): Promise<Record<string, any>> {
  try {
    return await apiFetch<Record<string, any>>('/api/transactions/sum-by-card') || {}
  } catch {
    try {
      const { data: { user } } = await supabase.auth.getUser()
      if (!user) return {}
      const { data, error } = await supabase.rpc('sum_tx_by_card', { user_id_param: user.id })
      if (!error && data) {
        const map: Record<string, number> = {}
        data.forEach((r: any) => { map[r.card_id] = Number(r.total || 0) })
        return map
      }
      const { data: txs } = await supabase
        .from('transactions')
        .select('card_id, amount')
        .eq('user_id', user.id)
        .or('archives.is.null,archives.eq.false')
      const map: Record<string, number> = {}
      ;(txs || []).forEach((t: any) => {
        if (t.card_id) {
          map[t.card_id] = (map[t.card_id] || 0) + Number(t.amount || 0)
        }
      })
      return map
    } catch {
      return {}
    }
  }
}

export async function sumTransactionsByCard(): Promise<Record<string, any>> {
  return getCachedSumByCard(_sumByCardInternal)
}

// Categories cache
let categoriesCache: string[] | null = null
let categoriesCacheTs = 0
const CATEGORIES_TTL = 60000

export async function getTransactionCategories(): Promise<string[]> {
  const now = Date.now()
  if (categoriesCache && (now - categoriesCacheTs) < CATEGORIES_TTL) return categoriesCache
  try {
    const cats = await apiFetch<string[]>('/api/transactions/categories') || []
    categoriesCache = cats
    categoriesCacheTs = now
    return cats
  } catch {
    return [
      'Їжа та продукти',
      'Кафе та ресторани',
      'Здоров\'я та краса',
      'Авто та транспорт',
      'Одяг та взуття',
      'Комунальні послуги',
      'Зв\'язок та інтернет',
      'Дім та затишок',
      'Інше'
    ]
  }
}

export interface RecentUsage {
  /** Expense categories, most recently used first */
  expense: string[]
  /** Income categories, most recently used first */
  income: string[]
  /** Card ids, most recently used first */
  cardIds: string[]
}

type UsageRow = { category: string | null; amount: number; card_id: string | null; is_transfer: boolean | null }
let recentUsageCache: { rows: UsageRow[]; ts: number } | null = null

/**
 * The user's own categories (split by expense/income) and cards, ordered by last use.
 * Skips transfers, excluded cards and service "… Sync" categories.
 * Reads Supabase directly (one light query), so it works even when the backend is down.
 */
export async function getRecentUsage(excludeCardIds: string[] = []): Promise<RecentUsage> {
  if (!recentUsageCache || Date.now() - recentUsageCache.ts >= CATEGORIES_TTL) {
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return { expense: [], income: [], cardIds: [] }

    const { data, error } = await supabase
      .from('transactions')
      .select('category, amount, card_id, is_transfer')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false })
      .limit(3000)
    if (error) throw error
    recentUsageCache = { rows: (data || []) as UsageRow[], ts: Date.now() }
  }

  const excluded = new Set(excludeCardIds)
  // Rows are newest-first, so first-seen order == most-recently-used order
  const expense = new Set<string>()
  const income = new Set<string>()
  const cardIds = new Set<string>()
  for (const row of recentUsageCache.rows) {
    if (row.is_transfer || (row.card_id && excluded.has(row.card_id))) continue
    const cat = (row.category || '').trim()
    if (cat && !isSyncCategory(cat)) (Number(row.amount) > 0 ? income : expense).add(cat)
    if (row.card_id) cardIds.add(row.card_id)
  }
  return { expense: [...expense], income: [...income], cardIds: [...cardIds] }
}

export function invalidateCategoriesCache() {
  categoriesCache = null
  categoriesCacheTs = 0
  recentUsageCache = null
}

// Debt parties
let debtPartiesCache: string[] | null = null
let debtPartiesCacheTs = 0
const DEBT_TTL = 60000

export async function getDebtParties(): Promise<string[]> {
  const now = Date.now()
  if (debtPartiesCache && (now - debtPartiesCacheTs) < DEBT_TTL) return debtPartiesCache
  try {
    const parties = await apiFetch<string[]>('/api/transactions/debt-parties') || []
    debtPartiesCache = parties
    debtPartiesCacheTs = now
    return parties
  } catch { return [] }
}

export function invalidateDebtPartiesCache() {
  debtPartiesCache = null
  debtPartiesCacheTs = 0
}

export async function getTransactionsBySubscription(subscriptionId: string): Promise<Transaction[]> {
  const { data, error } = await supabase
    .from('transactions')
    .select('id, amount, created_at, note, category, card, card_id')
    .eq('subscription_id', subscriptionId)
    .order('created_at', { ascending: false })
  if (error) throw error
  return data || []
}

// Aliases for HomeScreen compatibility
export const listRecentTransactions = (params?: ListTransactionsParams) =>
  listTransactions({ from: 0, to: 49, ...params })

export const getSumByCard = sumTransactionsByCard

export interface MonthStat {
  id: string;
  label: string;
  income: number;
  expense: number;
  incomeDiffPercent: number;
  expenseDiffPercent: number;
}

/**
 * Added-up months (income / spending by "YYYY-MM") → Home's month cards, newest first, each with
 * its change against the month before.
 */
export function statsFromBuckets(
  monthBuckets: Map<string, { income: number; expense: number }>,
  numMonths: number
): MonthStat[] {
  const now = new Date()
  const result: MonthStat[] = []
  const formatter = new Intl.DateTimeFormat('uk-UA', { month: 'long', year: 'numeric' })

  for (let i = 0; i < numMonths; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1)
    const mKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
    
    const stats = monthBuckets.get(mKey) || { income: 0, expense: 0 }
    
    // Calculate diffs with previous month
    const prevD = new Date(now.getFullYear(), now.getMonth() - i - 1, 1)
    const prevMKey = `${prevD.getFullYear()}-${String(prevD.getMonth() + 1).padStart(2, '0')}`
    const prevStats = monthBuckets.get(prevMKey) || { income: 0, expense: 0 }

    let incDiff = 0
    if (prevStats.income > 0) {
      incDiff = ((stats.income - prevStats.income) / prevStats.income) * 100
    } else if (stats.income > 0) {
      incDiff = 100 // From 0 to something is a 100% increase conceptually for UI
    }

    let expDiff = 0
    if (prevStats.expense > 0) {
      expDiff = ((stats.expense - prevStats.expense) / prevStats.expense) * 100
    } else if (stats.expense > 0) {
      expDiff = 100
    }

    // capitalize month name
    let label = formatter.format(d)
    label = label.charAt(0).toUpperCase() + label.slice(1)

    result.push({
      id: mKey,
      label,
      income: stats.income,
      expense: stats.expense,
      incomeDiffPercent: incDiff,
      expenseDiffPercent: expDiff,
    })
  }

  return result
}

export async function getRecentMonthsStats(
  targetCurrency: string = "UAH",
  cards: any[] = [],
  rates: any = null,
  numMonths: number = 6,
  excludeUsdt: boolean = false,
  excludeCardIds: string[] = []
): Promise<MonthStat[]> {
  try {
    const now = new Date()
    const startDate = new Date(now.getFullYear(), now.getMonth() - numMonths + 1, 1)
    const endDate = new Date(now.getFullYear(), now.getMonth() + 1, 1)

    const txs = await listTransactions({
      from: 0,
      to: 9999,
      startDate: startDate.toISOString(),
      endDate: endDate.toISOString(),
      excludeUsdt,
    })

    // Piggy banks and investments stay out of the month's income and spending (like the web)
    const cardMap = new Map<string, { outOfStats: boolean; currency: string }>()
    ;(cards || []).forEach(c => {
      cardMap.set(c.id, { outOfStats: kindOutOfStats(c), currency: (c.currency || 'UAH').toUpperCase() })
    })

    const isExcludedFromStats = (tx: any) => {
      if (!tx) return false
      if (tx.exclude_from_stats === true || tx.exclude_from_stats === 'true' || tx.exclude_from_stats === 1) return true
      if (isCategoryExcluded(tx.category)) return true
      if (tx.refund_for) return true
      const note = String(tx.note || '')
      if (note.includes('[refund_for:')) return true
      return false
    }

    const monthBuckets = new Map<string, { income: number; expense: number }>()

    const excludedCards = new Set(excludeCardIds)
    for (const tx of txs) {
      if (tx.archives || tx.is_transfer || isExcludedFromStats(tx)) continue
      if (tx.card_id && excludedCards.has(tx.card_id)) continue

      const cardInfo = (tx.card_id ? cardMap.get(tx.card_id) : null) || { outOfStats: false, currency: 'UAH' }
      if (cardInfo.outOfStats) continue

      const amt = Number(tx.amount_stat ?? tx.amount ?? 0)
      const txCur = cardInfo.currency

      let convertedAmt = amt
      if (rates && txCur !== targetCurrency) {
        const { convertCurrency } = require('../utils/currency')
        convertedAmt = convertCurrency(amt, txCur, targetCurrency, rates)
      }

      const txDate = new Date(tx.created_at)
      const mKey = `${txDate.getFullYear()}-${String(txDate.getMonth() + 1).padStart(2, '0')}`

      if (!monthBuckets.has(mKey)) {
        monthBuckets.set(mKey, { income: 0, expense: 0 })
      }

      const b = monthBuckets.get(mKey)!
      if (amt > 0) {
        b.income += convertedAmt
      } else if (amt < 0) {
        b.expense += Math.abs(convertedAmt)
      }
    }

    return statsFromBuckets(monthBuckets, numMonths)
  } catch (err) {
    console.error('getRecentMonthsStats error:', err)
    return []
  }
}
