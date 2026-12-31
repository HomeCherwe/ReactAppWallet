// The server's own tests: the real routes on a stand-in database (test/fakeSupabase.js), no
// secrets and no network. Run with `npm test` in backend/; CI runs them on every pull request.

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'

process.env.NODE_ENV = 'test'
process.env.SUPABASE_URL = 'http://fake.local'
process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake-service-key'
process.env.ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64')
process.env.OPENAI_API_KEY = 'fake-openai-key'

const A = 'aaaaaaaa-0000-4000-8000-000000000001'
const B = 'bbbbbbbb-0000-4000-8000-000000000002'
const PNG_BYTES = Buffer.from('89504e470d0a1a0a66616b65', 'hex')
const API_KEY_A = 'k'.repeat(64)

const seed = {
  banks: [
    { id: 'bank-a', user_id: A, name: 'Mono', iban: 'UA-A', exclude_from_stats: false },
    { id: 'bank-b', user_id: B, name: 'Privat', iban: 'UA-B-SECRET', exclude_from_stats: false },
  ],
  cards: [
    { id: 'card-a1', user_id: A, bank_id: 'bank-a', bank: 'Mono', name: 'Black', currency: 'UAH', initial_balance: 100, card_number: '4444333322221111', bg_url: `data:image/png;base64,${PNG_BYTES.toString('base64')}`, exclude_from_stats: false, created_at: '2026-01-01T00:00:00.000Z' },
    { id: 'card-a2', user_id: A, bank_id: null, bank: 'Інші', name: 'EUR', currency: 'EUR', initial_balance: 0, card_number: null, bg_url: null, exclude_from_stats: false, created_at: '2026-01-02T00:00:00.000Z' },
    { id: 'card-b1', user_id: B, bank_id: 'bank-b', bank: 'Privat', name: 'Gold', currency: 'UAH', initial_balance: 0, bg_url: null, created_at: '2026-01-03T00:00:00.000Z' },
  ],
  transactions: [
    { id: 'tx-1', user_id: A, card_id: 'card-a1', amount: -100, amount_stat: -100, category: 'Food', created_at: '2026-11-10T10:00:00.000Z' },
    { id: 'tx-2', user_id: A, card_id: 'card-a1', amount: 1000, amount_stat: 1000, category: 'Salary', created_at: '2026-11-05T10:00:00.000Z' },
    // a refund took 50 off: statistics count −150
    { id: 'tx-3', user_id: A, card_id: 'card-a1', amount: -200, amount_stat: -150, category: 'Food', created_at: '2026-11-12T10:00:00.000Z' },
    { id: 'tx-4', user_id: A, card_id: 'card-a1', amount: 50, amount_stat: 50, category: 'Food', refund_for: 'tx-3', created_at: '2026-11-13T10:00:00.000Z' },
    { id: 'tx-5', user_id: A, card_id: 'card-a1', amount: -70, amount_stat: -70, category: 'Moves', is_transfer: true, created_at: '2026-11-14T10:00:00.000Z' },
    { id: 'tx-6', user_id: A, card_id: 'card-a1', amount: -30, amount_stat: -30, category: 'Food', archives: true, created_at: '2026-11-15T10:00:00.000Z' },
    { id: 'tx-7', user_id: A, card_id: 'card-a1', amount: -40, amount_stat: -40, category: 'Food', exclude_from_stats: true, created_at: '2026-11-16T10:00:00.000Z' },
    { id: 'tx-8', user_id: A, card_id: 'card-a2', amount: -5, amount_stat: -5, category: 'Coffee', note: 'x [refund_for:abc]', created_at: '2026-11-17T10:00:00.000Z' },
    // 22:30 UTC on 31 October is 00:30 on 1 November in Kyiv
    { id: 'tx-9', user_id: A, card_id: 'card-a2', amount: -9, amount_stat: -9, category: 'Coffee', created_at: '2026-10-31T22:30:00.000Z' },
    { id: 'tx-10', user_id: A, card_id: null, amount: 300, amount_stat: 300, category: 'Gift', created_at: '2026-10-10T10:00:00.000Z' },
    { id: 'tx-b1', user_id: B, card_id: 'card-b1', amount: -999, amount_stat: -999, category: 'Food', created_at: '2026-11-10T10:00:00.000Z' },
  ],
  user_preferences: [
    {
      id: 'prefs-a',
      user_id: A,
      preferences: {
        primaryCurrency: 'UAH',
        api_key: API_KEY_A,
        claude_connections: [{ id: 'old', client_name: 'Claude', redirect_host: 'claude.ai', created_at: '2026-11-01T00:00:00.000Z', active: true }],
      },
    },
    { id: 'prefs-b', user_id: B, preferences: { primaryCurrency: 'EUR' } },
  ],
  bank_connections: [],
  bank_connection_accounts: [],
  subscriptions: [],
}

// No network: outside calls (currency rates, banks, OpenAI) fail at once unless a test answers for
// that host (outside.set); the test's own server works
const realFetch = globalThis.fetch
const outside = new Map()
globalThis.fetch = (url, opts) => {
  if (/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(String(url))) return realFetch(url, opts)
  const answer = outside.get(new URL(String(url)).host)
  return answer ? Promise.resolve(answer(String(url), opts)) : Promise.reject(new Error('no network in tests'))
}
const jsonAnswer = data => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } })

const { installFakeSupabase } = await import('./fakeSupabase.js')
const db = installFakeSupabase({ seed, tokens: { 'TOKEN-A': A, 'TOKEN-B': B } })
const { default: app } = await import('../index.js')

let server
let base
before(
  () =>
    new Promise(resolve => {
      server = app.listen(0, '127.0.0.1', () => {
        base = `http://127.0.0.1:${server.address().port}`
        resolve()
      })
    })
)
after(() => new Promise(resolve => server.close(resolve)))

const call = async (method, path, { token, body, headers = {}, form } = {}) => {
  const h = { ...headers }
  if (token) h.Authorization = `Bearer ${token}`
  let payload
  if (form) {
    h['Content-Type'] = 'application/x-www-form-urlencoded'
    payload = new URLSearchParams(form).toString()
  } else if (body !== undefined) {
    h['Content-Type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  const r = await realFetch(base + path, { method, headers: h, body: payload, redirect: 'manual' })
  const text = await r.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: r.status, json, text, headers: r.headers, raw: Buffer.from(text, 'latin1') }
}

// fetch() won't send a body with GET; the old sign-in hole took user_id from exactly that
const getWithBody = (path, body) =>
  new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const r = http.request(base + path, { method: 'GET', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, res => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    })
    r.on('error', reject)
    r.end(data)
  })

test('a user_id sent by the client is never a sign-in', async () => {
  assert.equal(await getWithBody('/api/cards', { user_id: A }), 401)
  const before = db.transactions.length
  assert.equal((await call('POST', '/api/transactions', { body: { user_id: A, amount: -1, category: 'x' } })).status, 401)
  assert.equal(db.transactions.length, before)
})

test('the token counts only in the Authorization header', async () => {
  assert.equal((await call('GET', '/api/cards?token=TOKEN-A')).status, 401)
  assert.equal((await call('POST', '/api/preferences', { body: { token: 'TOKEN-A', preferences: {} } })).status, 401)
  assert.equal((await call('GET', '/api/cards', { headers: { Authorization: 'Bearer ' } })).status, 401)
  assert.equal((await call('GET', '/api/cards', { token: 'not-a-real-token' })).status, 401)
})

test('signed in: only your own cards, pictures by link', async () => {
  const r = await call('GET', '/api/cards', { token: 'TOKEN-A' })
  assert.equal(r.status, 200)
  assert.deepEqual(r.json.map(c => c.id).sort(), ['card-a1', 'card-a2'])
  const a1 = r.json.find(c => c.id === 'card-a1')
  assert.match(a1.bg_url, /\/api\/cards\/card-a1\/bg\?s=[\w-]{32}$/)
  assert.ok(!r.text.includes('data:image'), 'the list carries no picture data')
})

test("another user's card, bank or refund parent is refused", async () => {
  const before = db.transactions.length
  let r = await call('POST', '/api/transactions', { token: 'TOKEN-A', body: { card_id: 'card-b1', amount: -1, category: 'x' } })
  assert.equal(r.status, 404)
  r = await call('POST', '/api/transactions', { token: 'TOKEN-A', body: { refund_for: 'tx-b1', amount: 1, category: 'x' } })
  assert.equal(r.status, 404)
  assert.equal(db.transactions.length, before)
  r = await call('PUT', '/api/cards/card-a1', { token: 'TOKEN-A', body: { bank_id: 'bank-b' } })
  assert.equal(r.status, 404)
  assert.equal(db.cards.find(c => c.id === 'card-a1').bank_id, 'bank-a')
  r = await call('POST', '/api/transfers', { token: 'TOKEN-A', body: { fromCardId: 'card-a1', toCardId: 'card-b1', amount: 1 } })
  assert.equal(r.status, 404)
})

test('your own card is fine, and the row is yours whatever user_id is sent', async () => {
  const r = await call('POST', '/api/transactions', { token: 'TOKEN-A', body: { card_id: 'card-a1', amount: -1, category: 'Test', user_id: B } })
  assert.equal(r.status, 200)
  const row = db.transactions.find(t => t.id === r.json.id)
  assert.equal(row.user_id, A)
  db.transactions.splice(db.transactions.indexOf(row), 1)
})

test('card pictures: a signed link works, a forged one does not, a cached copy gets 304', async () => {
  const { json } = await call('GET', '/api/cards', { token: 'TOKEN-A' })
  const link = new URL(json.find(c => c.id === 'card-a1').bg_url)
  const r = await realFetch(base + link.pathname + link.search)
  assert.equal(r.status, 200)
  assert.equal(r.headers.get('content-type'), 'image/png')
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), PNG_BYTES)
  const again = await realFetch(base + link.pathname + link.search, { headers: { 'If-None-Match': r.headers.get('etag') } })
  assert.equal(again.status, 304)
  assert.equal((await realFetch(`${base}/api/cards/card-a1/bg?s=${'x'.repeat(32)}`)).status, 404)
  assert.equal((await realFetch(base + link.pathname.replace('card-a1', 'card-b1') + link.search)).status, 404)
})

test("a card sent back with its picture's link keeps its picture", async () => {
  const { json } = await call('GET', '/api/cards', { token: 'TOKEN-A' })
  const a1 = json.find(c => c.id === 'card-a1')
  const r = await call('PUT', '/api/cards/card-a1', { token: 'TOKEN-A', body: { name: 'Black', bg_url: a1.bg_url } })
  assert.equal(r.status, 200)
  assert.match(db.cards.find(c => c.id === 'card-a1').bg_url, /^data:image\/png;base64,/)
})

test('/api/home adds up the months by the apps rules, in the user time zone', async () => {
  const start = encodeURIComponent('2026-09-30T21:00:00.000Z')
  const end = encodeURIComponent('2026-11-30T22:00:00.000Z')
  const r = await call('GET', `/api/home?start=${start}&end=${end}&tz=Europe/Kyiv`, { token: 'TOKEN-A' })
  assert.equal(r.status, 200)
  const cells = Object.fromEntries(r.json.months.rows.map(c => [`${c.m}|${c.c || ''}|${c.k || ''}`, [c.i, c.e]]))
  assert.deepEqual(cells, {
    '2026-11|card-a1|Food': [0, 250], // −100 and −150 after its refund; refund, archive and "not in stats" left out
    '2026-11|card-a1|Salary': [1000, 0],
    '2026-11|card-a2|Coffee': [0, 9], // 00:30 on 1 November in Kyiv; the "[refund_for:" note left out
    '2026-10||Gift': [300, 0], // cash
  })
  assert.deepEqual(r.json.sums, { 'card-a1': 640, 'card-a2': -14 })
  assert.equal(r.json.cash, 300)
  assert.equal(r.json.cards.find(c => c.id === 'card-a1').card_number, '1111')
  assert.ok(!('claude_connections' in r.json.preferences) && !('api_key' in r.json.preferences))
  assert.ok(!r.text.includes('UA-B-SECRET') && !r.text.includes('tx-b1'))
  const noMonths = await call('GET', '/api/home?months=0', { token: 'TOKEN-A' })
  assert.deepEqual(noMonths.json.months.rows, [])
})

test('preferences: Claude connections and the automation key stay on the server', async () => {
  const r = await call('GET', '/api/preferences', { token: 'TOKEN-A' })
  assert.equal(r.status, 200)
  assert.ok(!('claude_connections' in r.json) && !('api_key' in r.json))
  // A client saving its whole settings object (without those keys) must not wipe them
  await call('POST', '/api/preferences', { token: 'TOKEN-A', body: { preferences: { primaryCurrency: 'EUR' } } })
  await call('PATCH', '/api/preferences', { token: 'TOKEN-A', body: { updates: { claude_connections: [], api_key: 'x'.repeat(64) } } })
  const prefs = db.user_preferences.find(p => p.user_id === A).preferences
  assert.equal(prefs.primaryCurrency, 'EUR')
  assert.equal(prefs.claude_connections.length, 1)
  assert.equal(prefs.api_key, API_KEY_A)
})

test('the automation key signs in; a wrong one or a key-shaped object does not', async () => {
  assert.equal((await call('POST', '/api/bank-connections/sync', { headers: { 'X-API-Key': API_KEY_A }, body: {} })).status, 200)
  assert.equal((await call('POST', '/api/bank-connections/sync', { headers: { 'X-API-Key': 'z'.repeat(64) }, body: {} })).status, 401)
  assert.equal((await call('POST', '/api/syncMonoBank', { body: { api_key: { $ne: null } } })).status, 401)
})

test('paid and removed endpoints', async () => {
  assert.equal((await call('POST', '/api/parse-receipt')).status, 401)
  for (const path of ['/api/truelayer/data', '/api/truelayer/exchange']) {
    assert.equal((await call('POST', path, { token: 'TOKEN-A', body: {} })).status, 404)
  }
  assert.equal((await call('GET', '/api/truelayer/check-token', { token: 'TOKEN-A' })).status, 404)
})

test('Claude connector: sign-in, tools, and cut-off', async () => {
  const REDIRECT = 'https://claude.ai/api/mcp/auth_callback'
  const meta = await call('GET', '/.well-known/oauth-protected-resource/mcp')
  assert.match(meta.json.resource, /\/mcp$/)
  const noToken = await call('POST', '/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'initialize' } })
  assert.equal(noToken.status, 401)
  assert.match(noToken.headers.get('www-authenticate'), /resource_metadata=/)

  const reg = await call('POST', '/oauth/register', { body: { client_name: 'Claude', redirect_uris: [REDIRECT] } })
  assert.equal(reg.status, 201)
  const verifier = crypto.randomBytes(32).toString('base64url')
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
  const auth = await call('GET', `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(reg.json.client_id)}&redirect_uri=${encodeURIComponent(REDIRECT)}&code_challenge=${challenge}&code_challenge_method=S256&state=s1`)
  assert.equal(auth.status, 302)
  const req = decodeURIComponent(auth.headers.get('location').split('req=')[1])

  assert.equal((await call('POST', '/api/claude/approve', { body: { req, approve: true, user_id: A } })).status, 401)
  const approved = await call('POST', '/api/claude/approve', { token: 'TOKEN-A', body: { req, approve: true } })
  const code = new URL(approved.json.redirect).searchParams.get('code')
  const tokenForm = { grant_type: 'authorization_code', code, client_id: reg.json.client_id, redirect_uri: REDIRECT }
  assert.equal((await call('POST', '/oauth/token', { form: { ...tokenForm, code_verifier: 'wrong' } })).json.error, 'invalid_grant')
  const tok = await call('POST', '/oauth/token', { form: { ...tokenForm, code_verifier: verifier } })
  assert.ok(tok.json.access_token)
  assert.equal((await call('POST', '/oauth/token', { form: { ...tokenForm, code_verifier: verifier } })).json.error, 'invalid_grant')

  const mcp = body => call('POST', '/mcp', { token: tok.json.access_token, body })
  const tools = await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.ok(tools.json.result.tools.some(t => t.name === 'add_transaction'))
  const accounts = await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_accounts', arguments: {} } })
  const listed = JSON.parse(accounts.json.result.content[0].text).accounts.map(a => a.id).sort()
  assert.deepEqual(listed, ['card-a1', 'card-a2'])

  const conns = await call('GET', '/api/claude/connections', { token: 'TOKEN-A' })
  const mine = conns.json.connections.find(c => c.id !== 'old')
  await call('DELETE', `/api/claude/connections/${mine.id}`, { token: 'TOKEN-A' })
  assert.equal((await mcp({ jsonrpc: '2.0', id: 4, method: 'tools/list' })).status, 401)
  assert.equal((await call('POST', '/oauth/token', { form: { grant_type: 'refresh_token', refresh_token: tok.json.refresh_token, client_id: reg.json.client_id } })).json.error, 'invalid_grant')
})

// ---- Money that came back for an expense ----

// Paid 100 € with a bank card; cash in euros and in hryvnias to get it back to
const withRestaurant = async run => {
  const cards = [
    { id: 'cash-eur', user_id: A, bank: 'Готівка', name: 'EUR', kind: 'cash', currency: 'EUR', initial_balance: 0, created_at: '2026-01-04T00:00:00.000Z' },
    { id: 'cash-uah', user_id: A, bank: 'Готівка', name: 'UAH', kind: 'cash', currency: 'UAH', initial_balance: 0, created_at: '2026-01-05T00:00:00.000Z' },
  ]
  const dinner = { id: 'dinner', user_id: A, card_id: 'card-a2', amount: -100, amount_stat: -100, category: 'Restaurants', merchant_name: 'Le Petit Paris', created_at: '2026-12-10T19:00:00.000Z' }
  const before = db.transactions
  db.cards.push(...cards)
  db.transactions = [...before, dinner]
  try {
    await run(() => db.transactions.find(t => t.id === 'dinner'))
  } finally {
    db.transactions = before
    db.cards = db.cards.filter(c => !cards.some(x => x.id === c.id))
  }
}
const returned = (id, body, token = 'TOKEN-A') => call('POST', `/api/transactions/${id}/returned`, { token, body })

test('paid by card, given back in cash: cash grows, the card stays, the expense costs less', () =>
  withRestaurant(async dinner => {
    const r = await returned('dinner', { amount: 60, card_id: 'cash-eur', created_at: '2026-12-10T21:00:00.000Z' })
    assert.equal(r.status, 200)
    assert.deepEqual(r.json.expense, { id: 'dinner', amount: -100, amount_stat: -40, currency: 'EUR' })
    const cash = db.transactions.find(t => t.id === r.json.refund.id)
    assert.equal(cash.user_id, A)
    assert.equal(cash.card_id, 'cash-eur')
    assert.equal(cash.amount, 60)
    assert.equal(cash.refund_for, 'dinner')
    assert.equal(cash.exclude_from_stats, true)
    assert.equal(cash.note, 'Повернули за «Le Petit Paris»')
    // What the bank took stays what the bank took
    assert.equal(dinner().amount, -100)

    const home = await call('GET', '/api/home?start=2026-12-01T00:00:00.000Z&end=2027-01-01T00:00:00.000Z&tz=Europe/Kyiv', { token: 'TOKEN-A' })
    assert.equal(home.json.sums['cash-eur'], 60)
    assert.equal(home.json.sums['card-a2'], -114)
    assert.deepEqual(home.json.months.rows, [{ m: '2026-12', c: 'card-a2', k: 'Restaurants', i: 0, e: 40 }])
  }))

test('a second friend pays later; deleting or archiving a refund gives the expense its cost back', () =>
  withRestaurant(async dinner => {
    const first = (await returned('dinner', { amount: '30,50', card_id: 'cash-eur' })).json.refund.id
    const second = (await returned('dinner', { amount: 20, card_id: 'cash-eur' })).json.refund.id
    assert.equal(dinner().amount_stat, -49.5)
    await call('PATCH', `/api/transactions/${second}/archive`, { token: 'TOKEN-A' })
    assert.equal(dinner().amount_stat, -69.5)
    await call('PATCH', `/api/transactions/${second}/unarchive`, { token: 'TOKEN-A' })
    assert.equal(dinner().amount_stat, -49.5)
    await call('DELETE', `/api/transactions/${first}`, { token: 'TOKEN-A' })
    assert.equal(dinner().amount_stat, -80)
    await call('POST', '/api/transactions/bulk-delete', { token: 'TOKEN-A', body: { ids: [second] } })
    assert.equal(dinner().amount_stat, -100)
  }))

test('given back in another currency: counted by the rate of that day', () =>
  withRestaurant(async dinner => {
    const asked = []
    outside.set('bank.gov.ua', url => {
      asked.push(new URL(url).searchParams.get('date'))
      return jsonAnswer([{ cc: 'EUR', rate: 50 }, { cc: 'USD', rate: 40 }])
    })
    try {
      const r = await returned('dinner', { amount: 1000, card_id: 'cash-uah', created_at: '2026-12-11T10:00:00.000Z' })
      assert.equal(r.json.expense.amount_stat, -80) // 1000 ₴ = 20 €
      assert.deepEqual([...new Set(asked)], ['20261211'])
      // Editing the bill later keeps it: the rate is that day's, not today's
      await call('PUT', '/api/transactions/dinner', { token: 'TOKEN-A', body: { amount: -120 } })
      assert.equal(dinner().amount_stat, -100)
      // An income that is already there can be linked too
      db.transactions.push({ id: 'usd', user_id: A, card_id: 'cash-uah', amount: 500, amount_stat: 500, category: 'x', created_at: '2026-12-11T12:00:00.000Z' })
      const linked = await call('PUT', '/api/transactions/usd', { token: 'TOKEN-A', body: { refund_for: 'dinner', exclude_from_stats: true } })
      assert.deepEqual(linked.json.expenses, [{ id: 'dinner', amount: -120, amount_stat: -90 }])
      const unlinked = await call('PUT', '/api/transactions/usd', { token: 'TOKEN-A', body: { refund_for: null } })
      assert.equal(unlinked.json.expenses[0].amount_stat, -100)
    } finally {
      outside.delete('bank.gov.ua')
    }
  }))

test('no rate for the currency: nothing is recorded, and nothing is miscounted', () =>
  withRestaurant(async dinner => {
    const rows = db.transactions.length
    // A Sunday long ago: not remembered from the test above
    const r = await returned('dinner', { amount: 1000, card_id: 'cash-uah', created_at: '2020-03-01T10:00:00.000Z' })
    assert.equal(r.status, 503)
    assert.equal(db.transactions.length, rows)
    db.transactions.push({ id: 'uah', user_id: A, card_id: 'cash-uah', amount: 500, amount_stat: 500, category: 'x', created_at: '2020-03-01T12:00:00.000Z' })
    await call('PUT', '/api/transactions/uah', { token: 'TOKEN-A', body: { refund_for: 'dinner' } })
    assert.equal(dinner().amount_stat, -100) // not −100 + 500
  }))

test('money back is only for your own expense, on your own account', () =>
  withRestaurant(async () => {
    const rows = db.transactions.length
    const status = async (...args) => (await returned(...args)).status
    assert.equal(await status('dinner', { amount: 10, card_id: 'card-b1' }), 404)
    assert.equal(await status('tx-b1', { amount: 10, card_id: 'cash-eur' }), 404)
    assert.equal(await status('dinner', { amount: 10, card_id: 'card-b1' }, 'TOKEN-B'), 404)
    assert.equal(await status('tx-2', { amount: 10, card_id: 'cash-eur' }), 400) // an income
    assert.equal(await status('tx-5', { amount: 10, card_id: 'cash-eur' }), 400) // a transfer
    assert.equal(await status('dinner', { amount: 0, card_id: 'cash-eur' }), 400)
    assert.equal(await status('dinner', { amount: 10 }), 400) // the account is never picked for the user
    assert.equal((await call('POST', '/api/transactions/dinner/returned', { body: { amount: 10, card_id: 'cash-eur', user_id: A } })).status, 401)
    assert.equal(db.transactions.length, rows)
  }))

// ---- Receipts: the user's own categories ----

test('a scanned receipt gets the category this shop had before; GPT only for new places', async () => {
  const before = db.transactions
  const past = (id, note, category, extra = {}) => ({ id, user_id: A, card_id: 'card-a2', amount: -10, category, note, created_at: '2026-12-01T10:00:00.000Z', ...extra })
  db.transactions = [
    ...before,
    past('p1', 'SAS BOCAZUR CANNES 06', 'Groceries'),
    past('p2', 'BOCAZUR | Конвертовано: -9.11 EUR → -448.22 UAH', 'Groceries'),
    past('p3', 'Paul', 'Bakery'),
    past('p4', 'Uber', 'Taxi'),
    past('p5', 'Uber', 'Came back', { amount: 10 }),
    past('p6', 'Waiting', 'Revolut Sync'),
    past('p7', 'Secret shop of B', 'Private', { user_id: B }),
  ]
  db.category_rules = [{ user_id: A, merchant_key: 'zara', category: 'Clothes', source: 'learned', confidence: 1 }]
  for (const c of ['Clothes', 'Rent', 'Phone', 'Fuel', 'Gym']) db.transactions.push(past(`own-${c}`, `${c} place`, c))
  let sent = null
  outside.set('api.openai.com', (url, opts) => {
    sent = JSON.parse(opts.body)
    const tx = (merchant, categories, extra = {}) => ({ date: '10/12/2026', merchant, amount: 12.5, currency: 'eur', type: 'expense', note: '', categories, ...extra })
    return jsonAnswer({
      choices: [{ message: { content: JSON.stringify({ transactions: [
        tx('Bocazur', ['Bakery']),
        tx('Zara', ['Groceries']),
        tx('Boulangerie du Port', ['Made up', 'Bakery', 'Groceries']),
        tx('Uber', []),
        tx('Nobody Knows', ['Made up']),
      ] }) } }],
    })
  })
  try {
    const r = await call('POST', '/api/scan-transactions', { token: 'TOKEN-A', body: { images: ['data:image/jpeg;base64,AAAA'] } })
    assert.equal(r.status, 200)
    const got = Object.fromEntries(r.json.transactions.map(t => [t.merchant, [t.category, t.category_source, t.category_seen]]))
    assert.deepEqual(got, {
      Bocazur: ['Groceries', 'history', 2],
      Zara: ['Clothes', 'history', 0], // the rule Home uses
      'Boulangerie du Port': ['Bakery', 'ai', 0],
      Uber: ['Taxi', 'history', 1], // not what came back from Uber
      'Nobody Knows': ['', null, 0],
    })
    assert.deepEqual(r.json.transactions[0].category_options, ['Groceries', 'Bakery'])
    assert.equal(r.json.transactions[0].currency, 'EUR')

    const system = sent.messages[0].content
    assert.match(system, /"Groceries"/)
    assert.match(system, /BOCAZUR.* → Groceries/)
    for (const no of ['Private', 'Secret shop', 'Revolut Sync', 'Шопінг']) assert.ok(!system.includes(no), `${no} must not be offered`)
  } finally {
    outside.delete('api.openai.com')
    db.transactions = before
    delete db.category_rules
  }
})

test('scanning needs a sign-in and a readable picture, and says when the AI has no credits', async () => {
  assert.equal((await call('POST', '/api/scan-transactions', { body: { images: ['data:image/jpeg;base64,AAAA'] } })).status, 401)
  assert.equal((await call('POST', '/api/scan-transactions', { token: 'TOKEN-A', body: { images: ['https://evil.example/x.jpg'] } })).status, 400)
  outside.set('api.openai.com', () => new Response('{"error":{"code":"insufficient_quota"}}', { status: 429 }))
  const r = await call('POST', '/api/scan-transactions', { token: 'TOKEN-A', body: { images: ['data:image/jpeg;base64,AAAA'] } })
  outside.delete('api.openai.com')
  assert.equal(r.status, 503)
  assert.match(r.json.error, /кредити/)
})
