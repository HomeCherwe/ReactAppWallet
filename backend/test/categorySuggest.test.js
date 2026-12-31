// How a shop's name on a receipt is matched with earlier purchases (categorySuggest.js)

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { categoryHistory, isServiceCategory, merchantWords } from '../categorySuggest.js'

const NOW = Date.parse('2026-12-31T12:00:00Z')
const ago = days => new Date(NOW - days * 864e5).toISOString()
const tx = (name, category, { amount = -10, days = 10, ...rest } = {}) => ({ note: name, category, amount, created_at: ago(days), ...rest })
const best = (rows, name, type) => categoryHistory(rows, NOW).suggest(name, type)?.categories[0] ?? null

test('the same shop, however its name is written', () => {
  const rows = [tx("McDonald’s", 'Фаст Фуд'), tx('SAS BOCAZUR CANNES 06', 'Продукти'), tx('Carrefour', 'Продукти'), tx('Сільпо', 'Продукти'), tx('Аптека', 'Здоров’я')]
  assert.equal(best(rows, "Mc Donald's 1042"), 'Фаст Фуд')
  assert.equal(best(rows, 'Bocazur'), 'Продукти')
  assert.equal(best(rows, 'Carrefour City Cannes'), 'Продукти')
  assert.equal(best(rows, 'СІЛЬПО №12'), 'Продукти')
  assert.equal(best(rows, 'Nowhere'), null)
  assert.equal(best(rows, ''), null)
})

test("a town's name or one accident doesn't decide", () => {
  const rows = [
    ...['Продукти', 'Розваги', 'Тралік', 'На себе'].map((c, i) => tx(`Shop${'abcd'[i]} Cannes`, c)),
    ...Array.from({ length: 9 }, () => tx('Lidl', 'Продукти')),
    tx('Lidl', 'Подарунки'),
  ]
  assert.equal(best(rows, 'Cannes Tourisme'), null)
  assert.equal(best(rows, 'Lidl'), 'Продукти')
  assert.equal(categoryHistory(rows, NOW).suggest('Lidl').seen, 9)
  assert.equal(categoryHistory(rows, NOW).suggest('Lidl').like, null)
})

test('a kind of place helps with a new one, when it is always the same category', () => {
  const rows = [tx('Boulangerie Paul', 'Випічка'), tx('Boulangerie Jean', 'Випічка'), tx('La Mie Câline', 'Випічка')]
  assert.equal(best(rows, 'Boulangerie du Port'), 'Випічка')
  assert.equal(best(rows, 'Artisan Boulangerie'), 'Випічка')
  // …and it is said to be like the other one, not «as before»
  assert.equal(categoryHistory(rows, NOW).suggest('Boulangerie du Port').like, 'Boulangerie Paul')
})

test('what the user does lately wins over old habits', () => {
  const rows = [...Array.from({ length: 4 }, () => tx('Bolt', 'Таксі', { days: 700 })), tx('Bolt', 'Самокат', { days: 5 }), tx('Bolt', 'Самокат', { days: 9 })]
  assert.equal(best(rows, 'Bolt'), 'Самокат')
})

test('income and spending are apart; transfers, refunds and waiting imports teach nothing', () => {
  const rows = [
    tx('Uber', 'Таксі'),
    tx('Uber', 'Вернуло', { amount: 12 }),
    tx('Monobank', 'ТРАНСФЕР', { is_transfer: true }),
    tx('Zara', 'ПОВЕРНЕННЯ', { amount: 30, refund_for: 'x' }),
    tx('Decathlon', 'Revolut Sync'),
    tx('Amazon', 'ВЕРНУЛО'), // a purchase that was sent back: says nothing about the next one
  ]
  const h = categoryHistory(rows, NOW)
  assert.equal(h.suggest('Uber').categories[0], 'Таксі')
  assert.equal(h.suggest('Uber', 'income').categories[0], 'Вернуло')
  for (const name of ['Monobank', 'Zara', 'Decathlon', 'Amazon']) assert.equal(h.suggest(name), null)
  assert.deepEqual(h.categories, { expense: ['Таксі'], income: ['Вернуло'] })
  assert.deepEqual(h.habits, [{ name: 'Uber', category: 'Таксі' }])
  assert.ok(isServiceCategory('MonoBank Sync') && isServiceCategory('Борг') && !isServiceCategory('Продукти'))
  assert.deepEqual(merchantWords('SAS BOCAZUR CANNES 06'), ['bocazur', 'cannes'])
})
