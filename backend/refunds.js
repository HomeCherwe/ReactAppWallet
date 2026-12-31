// Money that came back for an expense: from the shop, or a friend's share of the restaurant bill.
// The expense keeps its full amount (that is what left the account, and what the bank says), and
// its `amount_stat` — what statistics count — is the amount minus everything that came back. The
// money itself is an income on the account it came to, which may be another one than the expense's:
// paid with Revolut, given back in cash. Then cash grows, Revolut stays as it is, and the expense
// costs less. In another currency it counts by the rate of the day it came.

import { cardLabelOf } from './transfers.js'
import { convertOn, normCurrency } from './rates.js'

export const REFUND_CATEGORY = 'ПОВЕРНЕННЯ'

const round = v => Math.round(v * 1e4) / 1e4

/** The currency of each account (no account = cash in hryvnias, as everywhere in the app) */
async function currencyLookup(supabase, userId, cardIds) {
  const ids = [...new Set(cardIds.filter(Boolean))]
  const byId = new Map()
  if (ids.length) {
    const { data, error } = await supabase.from('cards').select('id, currency').eq('user_id', userId).in('id', ids)
    if (error) throw error
    for (const c of data || []) byId.set(c.id, normCurrency(c.currency))
  }
  return cardId => byId.get(cardId) || 'UAH'
}

/**
 * Everything that came back for an expense, in the currency of `cardId` (the expense's account).
 * null when some of it is in a currency there is no rate for: then nothing should be overwritten.
 */
export async function refundsWorth(supabase, userId, expenseId, cardId) {
  const { data, error } = await supabase
    .from('transactions')
    .select('id, amount, card_id, created_at')
    .eq('user_id', userId)
    .eq('refund_for', expenseId)
    .or('archives.is.null,archives.eq.false')
  if (error) throw error
  const refunds = (data || []).filter(r => Number(r.amount) > 0)
  if (!refunds.length) return 0
  const currencyOf = await currencyLookup(supabase, userId, [cardId, ...refunds.map(r => r.card_id)])
  let sum = 0
  for (const r of refunds) {
    const worth = await convertOn(r.created_at, Number(r.amount), currencyOf(r.card_id), currencyOf(cardId))
    if (worth === null) return null
    sum += worth
  }
  return sum
}

/** Works out an expense's amount_stat again after its refunds changed → { id, amount, amount_stat } */
export async function recomputeExpense(supabase, userId, expenseId) {
  const { data: expense, error } = await supabase
    .from('transactions')
    .select('id, amount, amount_stat, card_id')
    .eq('id', expenseId)
    .eq('user_id', userId)
    .maybeSingle()
  if (error) throw error
  if (!expense) return null
  const worth = await refundsWorth(supabase, userId, expenseId, expense.card_id)
  if (worth === null) return { id: expense.id, amount: Number(expense.amount), amount_stat: Number(expense.amount_stat ?? expense.amount) }
  const amountStat = round(Number(expense.amount || 0) + worth)
  if (expense.amount_stat === null || Math.abs(Number(expense.amount_stat) - amountStat) > 1e-6) {
    const { error: saveError } = await supabase
      .from('transactions')
      .update({ amount_stat: amountStat })
      .eq('id', expenseId)
      .eq('user_id', userId)
    if (saveError) throw saveError
  }
  return { id: expense.id, amount: Number(expense.amount), amount_stat: amountStat }
}

/** Same for several; one that fails doesn't stop the rest (the transaction itself is saved already) */
export async function recomputeExpenses(supabase, userId, expenseIds) {
  const out = []
  for (const id of new Set([...expenseIds].filter(Boolean))) {
    try {
      const expense = await recomputeExpense(supabase, userId, id)
      if (expense) out.push(expense)
    } catch (e) {
      console.warn('[Refunds] could not work the expense out again:', e.message)
    }
  }
  return out
}

/** The expenses these transactions are refunds of (asked before they are deleted) */
export async function expensesOf(supabase, userId, ids) {
  if (!ids.length) return []
  const { data, error } = await supabase.from('transactions').select('id, refund_for').eq('user_id', userId).in('id', ids)
  if (error) {
    console.warn('[Refunds] parents lookup failed:', error.message)
    return []
  }
  return [...new Set((data || []).map(t => t.refund_for).filter(id => id && !ids.includes(id)))]
}

function titleOf(tx) {
  const note = String(tx.note || '').replace(/\[pinned\]/g, '').split('|')[0].split('\n')[0].trim()
  return String(tx.merchant_name || note || tx.category || '').trim().slice(0, 60)
}

export function registerRefunds(app, { supabase, getUserFromToken }) {
  // POST /api/transactions/:id/returned { amount, card_id, created_at?, note? }
  // «Мені повернули гроші»: records the money on the account it came to and takes it off the expense
  app.post('/api/transactions/:id/returned', getUserFromToken, async (req, res) => {
    const userId = req.user_id
    try {
      const amount = Math.round(Math.abs(Number(String(req.body?.amount ?? '').replace(',', '.'))) * 100) / 100
      if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Вкажіть, скільки повернули' })
      const cardId = String(req.body?.card_id || '')
      if (!cardId) return res.status(400).json({ error: 'Оберіть, куди прийшли гроші' })

      const [{ data: expense, error }, { data: card, error: cardError }] = await Promise.all([
        supabase
          .from('transactions')
          .select('id, amount, amount_stat, card_id, note, merchant_name, category, is_transfer, refund_for, archives')
          .eq('id', req.params.id)
          .eq('user_id', userId)
          .maybeSingle(),
        supabase.from('cards').select('id, name, bank, currency, banks(name)').eq('id', cardId).eq('user_id', userId).maybeSingle(),
      ])
      if (error && error.code !== '22P02') throw error
      if (cardError && cardError.code !== '22P02') throw cardError
      if (!expense) return res.status(404).json({ error: 'Транзакцію не знайдено' })
      if (!card) return res.status(404).json({ error: 'Рахунок не знайдено' })
      if (!(Number(expense.amount) < 0) || expense.refund_for) return res.status(400).json({ error: 'Повернення — тільки для витрат' })
      if (expense.is_transfer) return res.status(400).json({ error: 'Переказ не може мати повернення' })

      const when = req.body?.created_at ? new Date(req.body.created_at) : new Date()
      const createdAt = Number.isNaN(when.getTime()) ? new Date().toISOString() : when.toISOString()

      // Another currency and no rate for it: say so now instead of recording a wrong number
      const currencyOf = await currencyLookup(supabase, userId, [expense.card_id, cardId])
      if ((await convertOn(createdAt, amount, currencyOf(cardId), currencyOf(expense.card_id))) === null) {
        return res.status(503).json({ error: `Немає курсу ${currencyOf(cardId)} → ${currencyOf(expense.card_id)} — спробуйте ще раз за хвилину` })
      }

      const title = titleOf(expense)
      const { data: refund, error: insertError } = await supabase
        .from('transactions')
        .insert([
          {
            user_id: userId,
            amount,
            amount_stat: amount,
            category: REFUND_CATEGORY,
            note: String(req.body?.note || '').trim().slice(0, 500) || (title ? `Повернули за «${title}»` : 'Повернули гроші'),
            card_id: cardId,
            card: cardLabelOf(card),
            created_at: createdAt,
            archives: false,
            is_debt: false,
            refund_for: expense.id,
            exclude_from_stats: true,
            count_as_income: false,
          },
        ])
        .select()
        .single()
      if (insertError) throw insertError

      const recomputed = await recomputeExpense(supabase, userId, expense.id)
      res.json({ refund, expense: { ...recomputed, currency: currencyOf(expense.card_id) } })
    } catch (e) {
      console.error('[Refunds] returned money failed:', e.message)
      res.status(500).json({ error: 'Не вдалося записати повернення' })
    }
  })
}
