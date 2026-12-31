import React, { useEffect, useRef, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import Toast from 'react-native-toast-message'
import { Card } from '../api/cards'
import { returnMoney, Transaction } from '../api/transactions'
import { Colors } from '../constants/theme'
import { useReturnAccounts } from '../hooks/useReturnAccounts'
import { accountKind, KIND_META } from '../utils/accountKind'
import { cardLabel } from '../utils/cardLabel'
import { triggerErrorHaptic, triggerLightHaptic, triggerSuccessHaptic } from '../utils/haptics'
import { txDisplayTitle } from '../utils/pinned'
import DateTimeField from './DateTimeField'
import GlassButton from './GlassButton'
import Icon from './Icon'
import { GlassPressable } from './LiquidGlass'
import SheetModal from './SheetModal'
import { fmtMoney } from './TxRow'

export const parseMoney = (s: string) => Math.abs(parseFloat(String(s || '').replace(/\s/g, '').replace(',', '.')) || 0)

/** What the expense costs once this much more comes back, in words */
export function leftAfter(cost: number, back: number, currency?: string): string {
  const left = Math.round((cost - back) * 100) / 100
  if (left > 0.004) return `У статистиці залишиться −${fmtMoney(left, currency)}`
  if (left > -0.004) return 'Витрату повернули повністю'
  return `Повернули на ${fmtMoney(-left, currency)} більше, ніж вона коштувала`
}

interface AccountsProps {
  accounts: Card[]
  value: string
  onChange: (cardId: string) => void
}

/** Chips of the accounts the money could have come to */
export function ReturnAccounts({ accounts, value, onChange }: AccountsProps) {
  if (accounts.length === 0) {
    return <Text style={styles.hint}>Немає рахунку для готівки. Додайте його: Рахунки → «+» → Готівка.</Text>
  }
  return (
    <View style={styles.accounts}>
      {accounts.map(c => {
        const active = c.id === value
        return (
          <Pressable
            key={c.id}
            onPress={() => {
              triggerLightHaptic()
              onChange(c.id)
            }}
            style={[styles.account, active && styles.accountActive]}
          >
            <Text style={styles.accountIcon}>{KIND_META[accountKind(c)].icon}</Text>
            <Text style={[styles.accountText, active && styles.accountTextActive]} numberOfLines={1}>
              {cardLabel(c)}
            </Text>
          </Pressable>
        )
      })}
    </View>
  )
}

interface Props {
  /** The expense some money came back for; null closes the sheet */
  expense: Transaction | null
  cards: Card[]
  hidden?: boolean
  onClose: () => void
  /** Written down: the lists reload */
  onSaved: (expense: Transaction) => void
  /** The money came to a bank card, so its transaction is (or will be) in the list: pick it there */
  onPick?: (expense: Transaction) => void
}

/**
 * «Мені повернули гроші»: paid for everyone, and friends gave their share back — in cash or to
 * another account. The money goes to that account, the card that paid stays as the bank has it, and
 * the expense costs less in statistics.
 */
export default function ReturnedMoneySheet({ expense, cards, hidden, onClose, onSaved, onPick }: Props) {
  // Keep showing it while the sheet slides out
  const last = useRef<Transaction | null>(null)
  if (expense) last.current = expense
  const tx = last.current

  const accounts = useReturnAccounts(cards, !!expense)
  const [amount, setAmount] = useState('')
  const [cardId, setCardId] = useState('')
  const [date, setDate] = useState(() => new Date())
  // Tried to save without them (the account is never picked for the user)
  const [missing, setMissing] = useState<'amount' | 'account' | null>(null)
  const [saving, setSaving] = useState(false)
  const input = useRef<TextInput>(null)

  useEffect(() => {
    if (!expense) return
    setAmount('')
    setCardId('')
    setDate(new Date())
    setMissing(null)
    setSaving(false)
  }, [expense?.id])

  if (!tx) return null

  const paidFrom = tx.card_id ? cards.find(c => c.id === tx.card_id) : undefined
  const currency = tx.currency || paidFrom?.currency || 'UAH'
  const account = accounts.find(c => c.id === cardId)
  const sameCurrency = !account || (account.currency || 'UAH') === currency
  // What it costs now: earlier refunds are already taken off
  const cost = -Number(tx.amount_stat ?? tx.amount)
  const back = parseMoney(amount)

  const save = async () => {
    if (!back) {
      triggerErrorHaptic()
      setMissing('amount')
      input.current?.focus()
      return
    }
    if (!account) {
      triggerErrorHaptic()
      setMissing('account')
      Toast.show({ type: 'error', text1: 'Оберіть, куди прийшли гроші' })
      return
    }
    setSaving(true)
    try {
      const { expense: after } = await returnMoney(tx.id, { amount: back, card_id: account.id, created_at: date.toISOString() })
      triggerSuccessHaptic()
      const left = -Number(after.amount_stat)
      Toast.show({
        type: 'success',
        text1: `${cardLabel(account)}: +${fmtMoney(back, account.currency)}`,
        text2: left > 0.004 ? `«${txDisplayTitle(tx)}» у статистиці тепер −${fmtMoney(left, currency)}` : `«${txDisplayTitle(tx)}» повністю повернено`,
      })
      onClose()
      onSaved({ ...tx, amount_stat: after.amount_stat })
    } catch (e: any) {
      triggerErrorHaptic()
      Toast.show({ type: 'error', text1: 'Не вдалося записати повернення', text2: e?.message })
    } finally {
      setSaving(false)
    }
  }

  return (
    <SheetModal visible={!!expense} onClose={onClose} sheetStyle={styles.sheet} onOpened={() => input.current?.focus()}>
      <View style={styles.header}>
        <View style={styles.headerIcon}>
          <Icon name="undo" size={20} color={Colors.green} strokeWidth={2.6} />
        </View>
        <View style={styles.headerText}>
          <Text style={styles.title}>Мені повернули гроші</Text>
          <Text style={styles.sub} numberOfLines={1}>
            «{txDisplayTitle(tx)}» · {hidden ? '••••' : `−${fmtMoney(Number(tx.amount), currency)}`}
            {paidFrom ? ` · ${cardLabel(paidFrom)}` : ''}
          </Text>
        </View>
        <GlassPressable onPress={onClose} style={styles.closeBtn}>
          <Icon name="close" size={15} color={Colors.white80} strokeWidth={2.6} />
        </GlassPressable>
      </View>

      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
        <View style={[styles.amountBox, missing === 'amount' && styles.boxMissing]}>
          <Text style={styles.label}>Скільки повернули</Text>
          <View style={styles.amountRow}>
            <Text style={styles.plus}>+</Text>
            <TextInput
              ref={input}
              value={amount}
              onChangeText={v => {
                setAmount(v.replace(/[^\d.,]/g, ''))
                if (missing === 'amount') setMissing(null)
              }}
              keyboardType="decimal-pad"
              keyboardAppearance="dark"
              placeholder="0"
              placeholderTextColor={Colors.white40}
              style={styles.amountInput}
            />
            <Text style={styles.currency}>{account?.currency || currency}</Text>
          </View>
          {hidden ? null : (
            <Text style={styles.left}>
              {!back
                ? `Зараз у статистиці: −${fmtMoney(Math.max(cost, 0), currency)}`
                : sameCurrency
                  ? leftAfter(cost, back, currency)
                  : `У статистиці відніметься в ${currency} за курсом того дня`}
            </Text>
          )}
        </View>

        <View style={styles.section}>
          <Text style={[styles.label, missing === 'account' && styles.labelMissing]}>
            {missing === 'account' ? 'Оберіть, куди прийшли гроші' : 'Куди прийшли гроші'}
          </Text>
          <ReturnAccounts
            accounts={accounts}
            value={cardId}
            onChange={id => {
              setCardId(id)
              setMissing(null)
            }}
          />
          <Text style={styles.hint}>
            {paidFrom ? `Баланс «${cardLabel(paidFrom)}» не зміниться — гроші додадуться сюди.` : 'Гроші додадуться на цей рахунок.'}
          </Text>
        </View>

        <View style={styles.section}>
          <Text style={styles.label}>Коли</Text>
          <DateTimeField value={date} onChange={setDate} title="" />
        </View>

        <GlassButton label="Записати повернення" variant="primary" size="lg" loading={saving} disabled={saving} style={styles.save} onPress={save} />

        {onPick ? (
          <Pressable
            onPress={() => {
              triggerLightHaptic()
              onClose()
              onPick(tx)
            }}
            style={({ pressed }) => [styles.pick, pressed && { opacity: 0.7 }]}
          >
            <View style={styles.pickText}>
              <Text style={styles.pickTitle}>Переказали на картку банку?</Text>
              <Text style={styles.hint}>Така транзакція приходить сама — оберіть її у списку</Text>
            </View>
            <Text style={styles.chevron}>›</Text>
          </Pressable>
        ) : (
          <Text style={[styles.hint, styles.center]}>
            Якщо переказали на картку банку, транзакція прийде сама: утримуйте цю витрату в списку → «Мені повернули гроші».
          </Text>
        )}
        <View style={{ height: 34 }} />
      </ScrollView>
    </SheetModal>
  )
}

const styles = StyleSheet.create({
  sheet: {
    borderTopLeftRadius: 32,
    borderTopRightRadius: 32,
    overflow: 'hidden',
    maxHeight: '90%',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 20,
    paddingTop: 4,
    paddingBottom: 12,
  },
  headerIcon: {
    width: 44,
    height: 44,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(34, 197, 94, 0.14)',
  },
  headerText: {
    flex: 1,
  },
  title: {
    fontSize: 18,
    fontWeight: '800',
    color: Colors.white,
  },
  sub: {
    fontSize: 12,
    color: Colors.textMuted,
    marginTop: 2,
  },
  closeBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: 'rgba(255, 255, 255, 0.10)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  content: {
    paddingHorizontal: 16,
    gap: 12,
  },
  amountBox: {
    alignItems: 'center',
    paddingVertical: 14,
    borderRadius: 20,
    backgroundColor: 'rgba(255, 255, 255, 0.04)',
    borderWidth: 1,
    borderColor: 'transparent',
  },
  boxMissing: {
    borderColor: 'rgba(255, 69, 58, 0.6)',
  },
  amountRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 6,
  },
  plus: {
    fontSize: 34,
    fontWeight: '800',
    color: Colors.green,
  },
  amountInput: {
    minWidth: 60,
    paddingVertical: 0,
    fontSize: 40,
    fontWeight: '800',
    textAlign: 'center',
    color: Colors.green,
    fontVariant: ['tabular-nums'],
  },
  currency: {
    fontSize: 18,
    fontWeight: '700',
    color: Colors.white60,
    marginLeft: 6,
  },
  left: {
    fontSize: 13,
    fontWeight: '600',
    color: Colors.white60,
    marginTop: 6,
  },
  section: {
    padding: 14,
    borderRadius: 18,
    backgroundColor: 'rgba(255, 255, 255, 0.04)',
    gap: 10,
  },
  label: {
    fontSize: 12,
    fontWeight: '800',
    color: Colors.white60,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  labelMissing: {
    color: Colors.red,
  },
  accounts: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  account: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    maxWidth: '100%',
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 14,
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
    borderWidth: 1,
    borderColor: 'transparent',
  },
  accountActive: {
    backgroundColor: 'rgba(255, 107, 0, 0.16)',
    borderColor: 'rgba(255, 107, 0, 0.55)',
  },
  accountIcon: {
    fontSize: 15,
  },
  accountText: {
    flexShrink: 1,
    fontSize: 14,
    fontWeight: '700',
    color: Colors.white80,
  },
  accountTextActive: {
    color: Colors.white,
  },
  hint: {
    fontSize: 12,
    lineHeight: 16,
    color: Colors.white40,
  },
  center: {
    textAlign: 'center',
    paddingHorizontal: 12,
  },
  save: {
    width: '100%',
  },
  pick: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 14,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.10)',
  },
  pickText: {
    flex: 1,
    gap: 2,
  },
  pickTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: Colors.white80,
  },
  chevron: {
    fontSize: 22,
    color: Colors.white40,
  },
})
