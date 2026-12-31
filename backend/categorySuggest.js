// Which of the user's own categories a purchase belongs to, from how they sorted earlier ones.
// Home does this for bank imports in the database (category_rules); scanned receipts name the same
// shops differently («Bocazur» on the receipt, «SAS BOCAZUR CANNES» at the bank), so here the names
// are compared by their words.

/** The app's own categories (and the "… Sync" ones waiting for a real one): never what was bought */
const SERVICE = new Set(['трансфер', 'повернення', 'борг'])
export function isServiceCategory(category) {
  const s = String(category || '').trim().toLowerCase()
  return !s || /sync$/.test(s) || SERVICE.has(s)
}

// The user's own names for money that came back («ВЕРНУЛО», «Має вернути»): says what happened to a
// purchase later, not what it was
const CAME_BACK = /верну|поверн|refund/i

/** Offered to someone who has few categories of their own yet */
export const BASE_CATEGORIES = {
  expense: ['Продукти', 'Транспорт', 'Шопінг', "Здоров'я", 'Розваги', 'Комунальні', 'Кафе', 'Підписки', 'Інше'],
  income: ['Зарплата', 'Подарунки', 'Інше'],
}

const PAGES = 6
const PAGE = 1000
const DAY = 864e5

/** The user's latest categorized transactions, newest first */
export async function loadCategoryHistory(supabase, userId) {
  const pages = await Promise.all(
    Array.from({ length: PAGES }, (_, i) =>
      supabase
        .from('transactions')
        .select('category, amount, note, merchant_name, created_at, is_transfer, refund_for, archives')
        .eq('user_id', userId)
        .not('category', 'is', null)
        .order('created_at', { ascending: false })
        .range(i * PAGE, (i + 1) * PAGE - 1)
    )
  )
  const rows = []
  for (const { data, error } of pages) {
    if (error) throw error
    rows.push(...(data || []))
  }
  return rows
}

// Words that say nothing about the shop
const NOISE = new Set(
  'the and les des aux chez sas sarl eurl sasu snc ltd llc inc gmbh spa srl com www тов фоп пп оплата покупка магазин payment purchase card carte achat paiement'.split(' ')
)

const plain = text =>
  String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’`ʼ]/g, '')

/** "SAS BOCAZUR CANNES 06" → ['bocazur', 'cannes'] */
export function merchantWords(text) {
  return plain(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(w => w.length >= 3 && !/^\d+$/.test(w) && !NOISE.has(w))
}

/** "Mc Donald's 1042" → 'mcdonalds': the name in one piece, however it is spaced */
const squash = text =>
  plain(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(w => w && !/^\d+$/.test(w) && !NOISE.has(w))
    .join('')

const nameOf = t =>
  String(t.merchant_name || '').trim() ||
  String(t.note || '')
    .replace(/\[pinned\]/g, '')
    .split('|')[0]
    .split('\n')[0]
    .trim()

/** Categories of these rows, the heaviest first, with the share of each */
function rank(rows) {
  const byCategory = new Map()
  let total = 0
  for (const r of rows) {
    const c = byCategory.get(r.category) || { category: r.category, weight: 0, count: 0 }
    c.weight += r.weight
    c.count += 1
    byCategory.set(r.category, c)
    total += r.weight
  }
  return [...byCategory.values()].map(c => ({ ...c, share: c.weight / total })).sort((a, b) => b.weight - a.weight)
}

/**
 * The habits in memory:
 * - `categories.expense` / `.income` — the user's own categories, the ones used most (lately) first;
 * - `habits` — "shop → category" pairs, for GPT to follow with shops it has to guess;
 * - `suggest(name, type)` — { categories (best first), seen, like } from purchases in the same place
 *   (`like`: null) or in a similar one (`like`: its name); null when nothing similar was ever sorted.
 */
export function categoryHistory(rows, now = Date.now()) {
  const kinds = { expense: [], income: [] }
  for (const t of rows) {
    if (t.is_transfer || t.refund_for || t.archives || isServiceCategory(t.category)) continue
    const amount = Number(t.amount)
    if (!amount || (amount < 0 && CAME_BACK.test(t.category))) continue
    const name = nameOf(t)
    const age = (now - Date.parse(t.created_at)) / DAY
    kinds[amount < 0 ? 'expense' : 'income'].push({
      category: String(t.category).trim(),
      name,
      words: merchantWords(name),
      whole: squash(name),
      // Habits change: what the user does now counts more than two years ago
      weight: age < 90 ? 3 : age < 365 ? 2 : 1,
    })
  }

  const categories = {
    expense: rank(kinds.expense).map(c => c.category),
    income: rank(kinds.income).map(c => c.category),
  }

  const suggest = (merchant, type = 'expense') => {
    const list = kinds[type === 'income' ? 'income' : 'expense']
    const whole = squash(merchant)
    const words = merchantWords(merchant)
    if (!whole) return null

    const answer = (found, minShare) => {
      const ranked = rank(found)
      if (!ranked.length || ranked[0].share < minShare) return null
      return { categories: ranked.filter((c, i) => i === 0 || c.share >= 0.1).slice(0, 3).map(c => c.category), seen: ranked[0].count }
    }

    // The same name, or one begins with the other ("Carrefour" — "Carrefour City Cannes")
    const same = list.filter(r => r.whole && (r.whole === whole || (Math.min(r.whole.length, whole.length) >= 5 && (r.whole.startsWith(whole) || whole.startsWith(r.whole)))))
    const exact = same.filter(r => r.whole === whole)
    const byName = answer(exact, 0.5) || answer(same, 0.5)
    if (byName) return { ...byName, seen: same.filter(r => r.category === byName.categories[0]).length, like: null }

    // The same word: the first one is usually the shop («Lidl …»), a later one has to be surer
    // («Paul Boulangerie» after other bakeries). A town's name goes with everything, so it never wins
    for (const [i, word] of words.entries()) {
      const found = list.filter(r => r.words.includes(word))
      const hit = i === 0 ? answer(found, 0.6) : found.length >= 2 ? answer(found, 0.75) : null
      if (hit) return { ...hit, like: found.find(r => r.category === hit.categories[0]).name.slice(0, 40) }
    }
    return null
  }

  const byShop = new Map()
  for (const r of kinds.expense) {
    if (!r.whole) continue
    const shop = byShop.get(r.whole) || { name: r.name, rows: [] }
    shop.rows.push(r)
    byShop.set(r.whole, shop)
  }
  const habits = [...byShop.values()]
    .map(s => ({ name: s.name.slice(0, 40), category: rank(s.rows)[0].category, weight: s.rows.reduce((w, r) => w + r.weight, 0) }))
    .sort((a, b) => b.weight - a.weight)
    .map(({ name, category }) => ({ name, category }))

  return { categories, habits, suggest }
}

/**
 * The database's rules for these merchants, the ones Home sorts bank imports by → Map name → category.
 * Only what the user taught (learned) or what history is sure about.
 */
export async function rulesFor(supabase, userId, merchants) {
  const out = new Map()
  const names = [...new Set(merchants.filter(Boolean))].slice(0, 60)
  if (!names.length) return out
  try {
    const keys = new Map()
    await Promise.all(
      names.map(async name => {
        const { data } = await supabase.rpc('merchant_key', { p_merchant: name, p_note: '' })
        if (data) keys.set(name, data)
      })
    )
    const wanted = [...new Set(keys.values())]
    if (!wanted.length) return out
    const { data, error } = await supabase
      .from('category_rules')
      .select('merchant_key, category, source, confidence')
      .eq('user_id', userId)
      .in('merchant_key', wanted)
    if (error) throw error
    const byKey = new Map()
    for (const r of data || []) {
      if (isServiceCategory(r.category)) continue
      if (r.source === 'learned' || Number(r.confidence) >= 0.6) byKey.set(r.merchant_key, r.category)
    }
    for (const [name, key] of keys) if (byKey.has(key)) out.set(name, byKey.get(key))
  } catch (e) {
    console.warn('[Categories] rules lookup failed:', e.message)
  }
  return out
}
