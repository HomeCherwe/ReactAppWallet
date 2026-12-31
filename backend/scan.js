// «Сканувати чек або скрін»: GPT reads the photo, and each transaction gets one of the user's own
// categories — first from how they sorted the same shop before (like Home does with bank imports),
// and only for a new place from GPT, which chooses from the user's list and knows their habits.

import { describeOpenAIError } from './openaiStatus.js'
import { BASE_CATEGORIES, categoryHistory, loadCategoryHistory, rulesFor } from './categorySuggest.js'

const OPENAI_MODEL = 'gpt-5.1'
// What OpenAI can read; iPhone photos (HEIC) are not among them
const SCAN_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif']
const SCAN_DATA_URL = /^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/
const MAX_CATEGORIES = 60
const MAX_HABITS = 150

function prompt({ today, expense, income, habits }) {
  return `You are a financial transaction extractor for a personal wallet app.

The user sends one or more photos of receipts, bank statements, or transaction history screenshots.

Extract ALL visible transactions and return a JSON object with a single key "transactions" containing an array of transaction objects.

Each object in the "transactions" array must have exactly these fields:
- "date": string, format "DD/MM/YYYY". If not visible, use today's date: "${today}".
- "merchant": string, cleaned merchant/payee name in title case (e.g. "Auchan", "Zara Cannes")
- "amount": number, always positive (e.g. 28.00)
- "currency": string, detected from image ("EUR", "USD", "UAH", "GBP", "PLN")
- "type": string, "expense" or "income". Most transactions on receipts are expenses.
- "categories": array of up to 3 of the user's own categories that fit, best first, exact names from the list for its type; [] if none fits
- "note": string, any extra detail visible on receipt, or empty string ""

The user's expense categories: ${JSON.stringify(expense)}
The user's income categories: ${JSON.stringify(income)}
${habits.length ? `How the user sorted earlier purchases. Follow these habits for the same and similar places:\n${habits.map(h => `${h.name} → ${h.category}`).join('\n')}\n` : ''}
If the image shows a list of multiple transactions (e.g. a bank app transaction history), extract each one as a separate object.
If the image is a single receipt, extract it as one object with the total amount.
If there are multiple images, extract all transactions from all images into one flat array under the "transactions" key.

Return ONLY the JSON object { "transactions": [...] }. Nothing else.`
}

/** GPT's answer → the list of transactions, however it wrapped it */
function listFrom(content) {
  const parsed = typeof content === 'string' ? JSON.parse(content) : content
  if (Array.isArray(parsed)) return parsed
  if (Array.isArray(parsed?.transactions)) return parsed.transactions
  return Object.values(parsed || {}).find(Array.isArray) || []
}

/** The user's categories to choose from: their own first, the usual ones while they have few */
function choices(own, usual) {
  const list = own.slice(0, MAX_CATEGORIES)
  if (list.length >= usual.length) return list
  const have = new Set(list.map(c => c.toLowerCase()))
  return [...list, ...usual.filter(c => !have.has(c.toLowerCase()))]
}

export function registerScan(app, { supabase, getUserFromToken, upload }) {
  // POST /api/scan-transactions — photos of receipts or screenshots of a bank's app →
  // { transactions: [{ date, merchant, amount, currency, type, note,
  //     category, category_source: 'history' | 'ai' | null, category_seen, category_like, category_options }] }
  app.post('/api/scan-transactions', getUserFromToken, upload.array('images', 10), async (req, res) => {
    try {
      // Files (web) or JPEG data URLs in JSON (the iPhone app converts its HEIC photos on the phone)
      const files = req.files || []
      const dataUrls = Array.isArray(req.body?.images)
        ? req.body.images.filter(u => typeof u === 'string' && SCAN_DATA_URL.test(u)).slice(0, 10)
        : []
      if (files.length === 0 && dataUrls.length === 0) return res.status(400).json({ error: 'Додайте хоча б одне зображення' })
      const unreadable = files.find(f => !SCAN_IMAGE_TYPES.includes(String(f.mimetype).toLowerCase()))
      if (unreadable) {
        return res.status(400).json({ error: `Формат ${unreadable.mimetype || 'файлу'} не підтримується — потрібен JPEG або PNG` })
      }
      if (!process.env.OPENAI_API_KEY) return res.status(500).json({ error: 'Сканування не налаштоване на сервері (OPENAI_API_KEY)' })

      const images = [
        ...files.map(file => `data:${file.mimetype};base64,${file.buffer.toString('base64')}`),
        ...dataUrls,
      ].map(url => ({ type: 'image_url', image_url: { url } }))

      // The user's habits; without them the photo is still read
      const history = categoryHistory(
        await loadCategoryHistory(supabase, req.user_id).catch(e => {
          console.warn('[scan-transactions] history failed:', e.message)
          return []
        })
      )
      const expense = choices(history.categories.expense, BASE_CATEGORIES.expense)
      const income = choices(history.categories.income, BASE_CATEGORIES.income)

      const today = new Date().toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' })
      const r = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: OPENAI_MODEL,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: prompt({ today, expense, income, habits: history.habits.slice(0, MAX_HABITS) }) },
            { role: 'user', content: [{ type: 'text', text: 'Extract all transactions from these images.' }, ...images] },
          ],
        }),
      })
      const raw = await r.text()
      if (!r.ok) {
        console.error('[scan-transactions] OpenAI error:', raw)
        // The photo isn't the problem when OpenAI itself refuses: say what is
        const known = describeOpenAIError(raw, r.status)
        return res.status(known ? 503 : 502).json({ error: known?.message || 'Не вдалося розпізнати зображення — спробуйте інше фото', details: raw.slice(0, 500) })
      }

      let found
      try {
        found = listFrom(JSON.parse(raw)?.choices?.[0]?.message?.content)
      } catch (e) {
        console.error('[scan-transactions] Parse error:', e.message, raw.slice(0, 500))
        return res.status(502).json({ error: 'Не вдалося прочитати відповідь розпізнавання — спробуйте ще раз' })
      }

      const rules = await rulesFor(supabase, req.user_id, found.map(t => String(t?.merchant || '')))
      const transactions = found.map(t => {
        const type = t?.type === 'income' ? 'income' : 'expense'
        const merchant = String(t?.merchant || '').trim()
        // GPT's guesses, only real categories of the user
        const allowed = new Map((type === 'income' ? income : expense).map(c => [c.toLowerCase(), c]))
        const guesses = (Array.isArray(t?.categories) ? t.categories : [t?.category])
          .map(c => allowed.get(String(c || '').trim().toLowerCase()))
          .filter(Boolean)

        const past = history.suggest(merchant, type)
        // A rule is about the shop, not the direction: use it only for what the user files it under
        const rule = rules.get(merchant)
        const ruled = rule && allowed.has(rule.toLowerCase()) ? [rule] : []
        const known = [...new Set([...ruled, ...(past?.categories || [])])]
        const options = [...new Set([...known, ...guesses])].slice(0, 4)
        return {
          date: t?.date || today,
          merchant: merchant || 'Невідомий',
          amount: Math.abs(Number(t?.amount || 0)),
          currency: String(t?.currency || 'EUR').toUpperCase(),
          type,
          note: String(t?.note || ''),
          category: options[0] || '',
          category_source: options.length === 0 ? null : known.length ? 'history' : 'ai',
          // How many earlier purchases there are in the suggested category
          category_seen: past && past.categories[0] === options[0] ? past.seen : 0,
          // Never been to this one: the similar place the category comes from
          category_like: (!ruled.length && past?.categories[0] === options[0] && past?.like) || null,
          category_options: options,
        }
      })

      console.log(
        `[scan-transactions] ${transactions.length} transactions from ${images.length} images, ${transactions.filter(t => t.category_source === 'history').length} sorted by habit`
      )
      res.json({ transactions })
    } catch (e) {
      console.error('[scan-transactions] Error:', e)
      res.status(500).json({ error: e.message || 'server error' })
    }
  })
}
