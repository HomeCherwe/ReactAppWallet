import { useEffect, useRef, useState } from 'react'
import toast from 'react-hot-toast'
import { ChevronRight } from 'lucide-react'
import BaseModal from '../BaseModal'
import { returnMoney } from '../../api/transactions'
import { useReturnAccounts } from '../../hooks/useReturnAccounts'
import { accountKind, KIND_META } from '../../utils/accountKind'
import { cardLabel } from '../../utils/cardLabel'
import { fmtAmount } from '../../utils/format'
import { txBus } from '../../utils/txBus'

export const parseMoney = s => Math.abs(parseFloat(String(s ?? '').replace(/\s/g, '').replace(',', '.')) || 0)

/** What the expense costs once this much more comes back, in words */
export function leftAfter(cost, back, currency) {
  const left = Math.round((cost - back) * 100) / 100
  if (left > 0.004) return `У статистиці залишиться −${fmtAmount(left, currency)}`
  if (left > -0.004) return 'Витрату повернули повністю'
  return `Повернули на ${fmtAmount(-left, currency)} більше, ніж вона коштувала`
}

const titleOf = tx =>
  tx?.merchant_name || String(tx?.note || '').replace(/\[pinned\]/g, '').split('|')[0].split('\n')[0].trim() || tx?.category || 'витрата'

const toLocalInput = d => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16)

/** Chips of the accounts the money could have come to */
export function ReturnAccounts({ accounts, value, onChange }) {
  if (accounts.length === 0) {
    return <p className="text-xs text-white/45">Немає рахунку для готівки. Додайте його: Рахунки → «+» → Готівка.</p>
  }
  return (
    <div className="flex flex-wrap gap-2">
      {accounts.map(c => {
        const active = c.id === value
        return (
          <button
            key={c.id}
            type="button"
            onClick={() => onChange(c.id)}
            className={`max-w-full inline-flex items-center gap-2 px-3 py-2 rounded-xl border text-sm font-bold transition ${
              active ? 'bg-brand/15 border-brand/55 text-white' : 'bg-white/[0.06] border-transparent hover:bg-white/10 text-white/80'
            }`}
          >
            <span>{KIND_META[accountKind(c)].icon}</span>
            <span className="truncate">{cardLabel(c)}</span>
          </button>
        )
      })}
    </div>
  )
}

/**
 * «Мені повернули гроші» (same as the iPhone app): paid for everyone, and friends gave their share
 * back — in cash or to another account. The money goes to that account, the card that paid stays as
 * the bank has it, and the expense costs less in statistics. `onPick`: the money came to a bank
 * card, so its transaction is in the list — pick it there.
 */
export default function ReturnedMoneyModal({ tx: expense, cards = [], onClose, onDone, onPick, zIndex = 120 }) {
  // Keep showing it while the modal closes
  const last = useRef(null)
  if (expense) last.current = expense
  const tx = last.current

  const accounts = useReturnAccounts(cards, !!expense)
  const [amount, setAmount] = useState('')
  const [cardId, setCardId] = useState('')
  const [when, setWhen] = useState('')
  // Tried to save without them (the account is never picked for the user)
  const [missing, setMissing] = useState(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!expense) return
    setAmount('')
    setCardId('')
    setWhen(toLocalInput(new Date()))
    setMissing(null)
    setBusy(false)
  }, [expense?.id])

  const paidFrom = tx?.card_id ? cards.find(c => c.id === tx.card_id) : null
  const currency = tx?.currency || paidFrom?.currency || 'UAH'
  const account = accounts.find(c => c.id === cardId)
  const sameCurrency = !account || (account.currency || 'UAH') === currency
  // What it costs now: earlier refunds are already taken off
  const cost = -Number(tx?.amount_stat ?? tx?.amount ?? 0)
  const back = parseMoney(amount)

  const save = async () => {
    if (busy) return
    if (!back) return setMissing('amount')
    if (!account) return setMissing('account')
    setBusy(true)
    try {
      const date = when ? new Date(when) : new Date()
      const { expense: after } = await returnMoney(tx.id, { amount: back, card_id: account.id, created_at: date.toISOString() })
      const left = -Number(after.amount_stat)
      toast.success(
        `${cardLabel(account)}: +${fmtAmount(back, account.currency)}. ` +
          (left > 0.004 ? `«${titleOf(tx)}» у статистиці тепер −${fmtAmount(left, currency)}` : `«${titleOf(tx)}» повністю повернено`)
      )
      // Balances, totals and lists follow
      txBus.emit({ type: 'UPDATE' })
      onDone?.(after)
      onClose()
    } catch (e) {
      toast.error(e?.message || 'Не вдалося записати повернення')
    } finally {
      setBusy(false)
    }
  }

  return (
    <BaseModal open={!!expense} onClose={() => !busy && onClose()} title="Мені повернули гроші" zIndex={zIndex} maxWidth="md">
      {tx && (
        <div className="grid gap-3 text-sm">
          <p className="text-white/55 -mt-2 truncate">
            «{titleOf(tx)}» · −{fmtAmount(Math.abs(Number(tx.amount)), currency)}
            {paidFrom ? ` · ${cardLabel(paidFrom)}` : ''}
          </p>

          <div className={`rounded-2xl bg-white/[0.04] border p-4 text-center ${missing === 'amount' ? 'border-rose-500/70' : 'border-transparent'}`}>
            <div className="text-[11px] font-bold tracking-wider text-white/55 uppercase">Скільки повернули</div>
            <label className="mt-1 flex items-center justify-center gap-2 text-emerald-400">
              <span className="text-3xl font-extrabold">+</span>
              <input
                autoFocus
                type="text"
                inputMode="decimal"
                value={amount}
                onChange={e => {
                  setAmount(e.target.value.replace(/[^\d.,]/g, ''))
                  if (missing === 'amount') setMissing(null)
                }}
                onKeyDown={e => e.key === 'Enter' && save()}
                placeholder="0"
                aria-label="Скільки повернули"
                style={{ width: `${Math.max(amount.length, 1) + 0.4}ch` }}
                className="!bg-transparent !border-0 !ring-0 !shadow-none p-0 text-center text-4xl font-extrabold tabular-nums text-emerald-400 focus:outline-none"
              />
              <span className="text-lg font-bold text-white/60">{account?.currency || currency}</span>
            </label>
            <div className="mt-1.5 text-[13px] font-semibold text-white/60">
              {!back
                ? `Зараз у статистиці: −${fmtAmount(Math.max(cost, 0), currency)}`
                : sameCurrency
                  ? leftAfter(cost, back, currency)
                  : `У статистиці відніметься в ${currency} за курсом того дня`}
            </div>
          </div>

          <div className="rounded-2xl bg-white/[0.04] p-4 grid gap-2.5">
            <div className={`text-[11px] font-bold tracking-wider uppercase ${missing === 'account' ? 'text-rose-400' : 'text-white/55'}`}>
              {missing === 'account' ? 'Оберіть, куди прийшли гроші' : 'Куди прийшли гроші'}
            </div>
            <ReturnAccounts
              accounts={accounts}
              value={cardId}
              onChange={id => {
                setCardId(id)
                setMissing(null)
              }}
            />
            <p className="text-xs text-white/45">
              {paidFrom ? `Баланс «${cardLabel(paidFrom)}» не зміниться — гроші додадуться сюди.` : 'Гроші додадуться на цей рахунок.'}
            </p>
          </div>

          <label className="rounded-2xl bg-white/[0.04] p-4 grid gap-2">
            <span className="text-[11px] font-bold tracking-wider text-white/55 uppercase">Коли</span>
            <input type="datetime-local" value={when} onChange={e => setWhen(e.target.value)} className="border rounded-xl px-3 py-2 w-full" />
          </label>

          <button
            type="button"
            onClick={save}
            disabled={busy}
            className="w-full px-3 py-3 rounded-xl bg-brand hover:bg-brand-dark text-white font-bold transition disabled:opacity-50"
          >
            {busy ? 'Записую…' : 'Записати повернення'}
          </button>

          {onPick ? (
            <button
              type="button"
              onClick={() => {
                onClose()
                onPick(tx)
              }}
              className="flex items-center gap-3 p-4 rounded-2xl border border-white/10 hover:bg-white/[0.04] text-left transition"
            >
              <span className="flex-1 min-w-0">
                <span className="block font-bold text-white/80">Переказали на картку банку?</span>
                <span className="block text-xs text-white/45">Така транзакція приходить сама — оберіть її у списку</span>
              </span>
              <ChevronRight size={18} className="text-white/40 shrink-0" />
            </button>
          ) : (
            <p className="text-xs text-white/45 text-center px-2">
              Якщо переказали на картку банку, транзакція прийде сама: на головній натисніть витрату правою кнопкою → «Мені повернули гроші».
            </p>
          )}
        </div>
      )}
    </BaseModal>
  )
}
