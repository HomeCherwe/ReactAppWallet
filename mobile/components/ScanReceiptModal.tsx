import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Alert,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native'
import * as ImagePicker from 'expo-image-picker'
import Toast from 'react-native-toast-message'
import { Colors } from '../constants/theme'
import {
  createTransaction,
  getRecentUsage,
  getTransactionCategories,
  invalidateCategoriesCache,
  listCardTransactionsBetween,
  returnMoney,
  ScannedTransaction,
  scanTransactions,
} from '../api/transactions'
import { useReturnAccounts } from '../hooks/useReturnAccounts'
import { cardLabel } from '../utils/cardLabel'
import { matchExisting, matchWindow, ScanCandidate } from '../utils/scanDuplicates'
import { Card } from '../api/cards'
import { triggerErrorHaptic, triggerLightHaptic, triggerSuccessHaptic } from '../utils/haptics'
import CategoryPicker from './CategoryPicker'
import GlassButton from './GlassButton'
import { GlassPressable } from './LiquidGlass'
import SheetModal from './SheetModal'
import Icon from './Icon'
import { leftAfter, parseMoney, ReturnAccounts } from './ReturnedMoney'
import { fmtMoney } from './TxRow'

interface ScanReceiptModalProps {
  visible: boolean
  cards: Card[]
  onClose: () => void
  onSaved: () => void
}

// uri for the preview; base64 is always JPEG (the picker re-encodes HEIC/PNG), which GPT can read
type Picked = { uri: string; base64: string }
type Row = ScannedTransaction & {
  key: string
  selected: boolean
  amountText: string
  /** Already on the chosen card (same amount, date ±1 day): left unchecked. `own` — this window wrote it */
  existing?: { id: string; date: string; note: string; own?: boolean } | null
  /** The user ticked/unticked it: the "вже є" check no longer decides */
  touched?: boolean
  /** The category was picked by hand: picking one for the same shop in another row leaves it alone */
  categoryTouched?: boolean
  /** «Мені повернули частину»: how much and to which account (null — nothing came back) */
  back?: { amountText: string; cardId: string } | null
}

const MAX_IMAGES = 5
// Each image is its own request; the backend (Vercel) takes up to ~4.5 MB per request
const MAX_IMAGE_CHARS = 4_000_000
// Images read at the same time
const SCAN_PARALLEL = 2
const BASE_CATEGORIES = ['Продукти', 'Транспорт', 'Шопінг', "Здоров'я", 'Розваги', 'Комунальні', 'Кафе', 'Підписки', 'Інше']

// "DD/MM/YYYY" → midday that day (so no time zone moves it to another date)
function dateFromScan(s: string): Date {
  const [dd, mm, yyyy] = String(s || '').split('/').map(Number)
  const d = dd && mm && yyyy ? new Date(yyyy, mm - 1, dd, 12) : new Date()
  return isNaN(d.getTime()) ? new Date() : d
}

const signedAmount = (r: Row) => {
  const abs = parseMoney(r.amountText)
  return r.type === 'income' ? abs : -abs
}

/** The part of this expense that friends gave back (0 — nothing) */
const backOf = (r: Row) => (r.type === 'expense' && r.back ? parseMoney(r.back.amountText) : 0)

const shopOf = (r: Row) => r.merchant.trim().toLowerCase()

const times = (n: number) => `${n} ${n % 10 === 1 && n % 100 !== 11 ? 'раз' : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? 'рази' : 'разів'}`

const shortDate = (d: Date) => d.toLocaleDateString('uk-UA', { day: 'numeric', month: 'short' })

/**
 * "Сканувати чек або скрін" (same as the web): photos of receipts or screenshots of any bank app go
 * to GPT (/api/scan-transactions), which lists every transaction it finds. Each comes with the
 * category this shop had before (a new place — with GPT's guess among the user's own categories);
 * the user checks them, picks the card and saves. A bill paid for everyone can have the part that
 * friends gave back right away, in cash or on another account.
 */
export default function ScanReceiptModal({ visible, cards, onClose, onSaved }: ScanReceiptModalProps) {
  const [step, setStep] = useState<'pick' | 'scanning' | 'review'>('pick')
  const [images, setImages] = useState<Picked[]>([])
  const [rows, setRows] = useState<Row[]>([])
  const [cardId, setCardId] = useState<string>('')
  // Tried to save without picking a card (it's never picked for the user)
  const [cardMissing, setCardMissing] = useState(false)
  const reviewScroll = useRef<ScrollView>(null)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [categories, setCategories] = useState<string[]>(BASE_CATEGORIES)
  // Accounts, the ones used lately first
  const [recentCards, setRecentCards] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [progress, setProgress] = useState({ done: 0, total: 0 })
  // What this window has written itself: an equal purchase next to one of these isn't a repeat
  const written = useRef(new Set<string>())
  // Failed saves: a lost answer may hide a saved purchase, so "вже є" is checked again after each
  const [failedSaves, setFailedSaves] = useState(0)

  // Where each row is in the list, to bring its category search above the keyboard
  const rowY = useRef<Record<string, number>>({})
  const returnAccounts = useReturnAccounts(cards, visible)

  // Fresh start every time it opens
  useEffect(() => {
    if (!visible) return
    setStep('pick')
    setImages([])
    setRows([])
    setExpanded(null)
    setCardId('')
    setCardMissing(false)
    written.current = new Set()
    // The user's own categories; the usual ones only for someone who has none yet
    getTransactionCategories()
      .then(list => list.length > 0 && setCategories(list.filter(Boolean)))
      .catch(() => {})
    getRecentUsage()
      .then(usage => setRecentCards(usage.cardIds))
      .catch(() => {})
  }, [visible])

  const card = cards.find(c => c.id === cardId)
  const selectedCount = rows.filter(r => r.selected).length
  // Already on the card, but with money that came back to write down
  const backOnly = rows.filter(r => !r.selected && r.existing && backOf(r) > 0)
  const saveCount = selectedCount + backOnly.length
  const existingCount = rows.filter(r => r.existing).length

  // "Вже є": look for each found transaction on the chosen card (again when the card, an amount or
  // a type changes); those are left unchecked unless the user ticks them
  const matchKey = rows.map(r => `${r.key}:${r.type}:${r.amountText}:${r.date}`).join('|')
  const matchRequest = useRef(0)
  useEffect(() => {
    if (step !== 'review' || !cardId || rows.length === 0) return
    const id = ++matchRequest.current
    const candidates: ScanCandidate[] = rows
      .filter(r => !r.existing?.own)
      .map(r => ({ key: r.key, amount: signedAmount(r), date: dateFromScan(r.date) }))
    const range = matchWindow(candidates)
    if (!range) return
    listCardTransactionsBetween(cardId, range.from, range.to)
      .then(existing => {
        if (id !== matchRequest.current) return
        const matches = matchExisting(candidates, existing.filter(e => !written.current.has(e.id)))
        setRows(prev =>
          prev.map(r => {
            if (r.existing?.own) return r
            const m = matches.get(r.key)
            const existingInfo = m
              ? { id: m.id, date: shortDate(new Date(m.created_at)), note: String(m.note || m.merchant_name || '').split('\n')[0] }
              : null
            return { ...r, existing: existingInfo, selected: r.touched ? r.selected : !m }
          })
        )
      })
      .catch(e => console.warn('[Scan] "вже є" check failed:', e))
  }, [step, cardId, matchKey, failedSaves])

  const addImages = async (camera: boolean) => {
    try {
      let result: ImagePicker.ImagePickerResult
      if (camera) {
        const { status } = await ImagePicker.requestCameraPermissionsAsync()
        if (status !== 'granted') {
          Alert.alert('Немає доступу до камери', 'Дозвольте MyWallet доступ до камери в Параметрах iPhone.')
          return
        }
        result = await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], quality: 0.4, base64: true })
      } else {
        result = await ImagePicker.launchImageLibraryAsync({
          mediaTypes: ['images'],
          quality: 0.5,
          base64: true,
          allowsMultipleSelection: true,
          selectionLimit: MAX_IMAGES,
        })
      }
      if (result.canceled || !result.assets?.length) return
      const usable = result.assets.filter(a => a.base64 && a.base64.length <= MAX_IMAGE_CHARS)
      if (usable.length < result.assets.length) {
        Toast.show({
          type: 'info',
          text1: 'Частину зображень не додано',
          text2: 'Вони завеликі — спробуйте скріншот замість фото',
        })
      }
      if (usable.length === 0) return
      triggerLightHaptic()
      setImages(prev => [...prev, ...usable.map(a => ({ uri: a.uri, base64: a.base64 as string }))].slice(0, MAX_IMAGES))
    } catch (e: any) {
      Alert.alert('Помилка', e?.message || 'Не вдалося відкрити зображення')
    }
  }

  // One request per image (each stays under the upload limit), a couple at a time
  const scanAll = async (): Promise<ScannedTransaction[]> => {
    const found: ScannedTransaction[] = []
    let failed = 0
    let lastError = ''
    setProgress({ done: 0, total: images.length })
    for (let i = 0; i < images.length; i += SCAN_PARALLEL) {
      const batch = await Promise.allSettled(images.slice(i, i + SCAN_PARALLEL).map(img => scanTransactions(img.base64)))
      for (const r of batch) {
        if (r.status === 'fulfilled') found.push(...r.value)
        else {
          failed++
          lastError = r.reason?.message || String(r.reason)
        }
      }
      setProgress({ done: Math.min(i + SCAN_PARALLEL, images.length), total: images.length })
    }
    if (failed === images.length) throw new Error(lastError)
    if (failed > 0) {
      Toast.show({ type: 'info', text1: `Не вдалося прочитати ${failed} з ${images.length} зображень`, text2: lastError })
    }
    return found
  }

  const scan = async () => {
    if (images.length === 0) return
    setStep('scanning')
    try {
      const found = await scanAll()
      if (found.length === 0) {
        triggerErrorHaptic()
        Toast.show({ type: 'info', text1: 'Транзакцій не знайдено', text2: 'Спробуйте чіткіше фото або інший скріншот' })
        setStep('pick')
        return
      }
      setRows(
        found.map((t, i) => ({
          ...t,
          key: `scan_${i}`,
          selected: true,
          amountText: String(Math.abs(Number(t.amount) || 0)).replace('.', ','),
        }))
      )
      triggerSuccessHaptic()
      setStep('review')
    } catch (e: any) {
      triggerErrorHaptic()
      Toast.show({ type: 'error', text1: 'Не вдалося розпізнати', text2: e?.message })
      setStep('pick')
    }
  }

  const update = (key: string, patch: Partial<Row>) => setRows(prev => prev.map(r => (r.key === key ? { ...r, ...patch } : r)))

  // The same shop's other rows in this scan follow, unless they were set by hand
  const pickCategory = (row: Row, category: string) =>
    setRows(prev =>
      prev.map(r => {
        if (r.key === row.key) return { ...r, category, categoryTouched: true }
        return !r.categoryTouched && r.type === row.type && shopOf(r) === shopOf(row) ? { ...r, category } : r
      })
    )

  const scrollToRow = (key: string) => reviewScroll.current?.scrollTo({ y: Math.max(0, (rowY.current[key] ?? 0) - 8), animated: true })

  // Something is missing in this row: open it and say what
  const complain = (row: Row, text1: string, text2?: string) => {
    triggerErrorHaptic()
    setExpanded(row.key)
    setTimeout(() => scrollToRow(row.key), 60)
    Toast.show({ type: 'error', text1, text2 })
  }

  const save = async () => {
    const chosen = rows.filter(r => r.selected)
    if (chosen.length + backOnly.length === 0) return
    if (!cardId) {
      triggerErrorHaptic()
      setCardMissing(true)
      reviewScroll.current?.scrollTo({ y: 0, animated: true })
      Toast.show({ type: 'error', text1: 'Ви не вибрали картку', text2: 'Оберіть, на яку картку записати транзакції' })
      return
    }
    const noAmount = chosen.find(r => !parseMoney(r.amountText))
    if (noAmount) return complain(noAmount, 'Вкажіть суму', `«${noAmount.merchant}»: на фото її не видно`)
    const noCategory = chosen.find(r => !r.category.trim())
    if (noCategory) return complain(noCategory, 'Оберіть категорію', `«${noCategory.merchant}» — нове місце, підказки ще немає`)
    const noAccount = [...chosen, ...backOnly].find(r => backOf(r) > 0 && !r.back?.cardId)
    if (noAccount) return complain(noAccount, 'Оберіть, куди повернули гроші', `«${noAccount.merchant}»: готівка чи інший рахунок`)

    setSaving(true)
    const done = new Set<string>() // rows with nothing left to write
    const half = new Map<string, string>() // written, but the money that came back isn't: the expense's id
    let saved = 0
    let backs = 0
    let backError = ''
    const writeBack = async (r: Row, expenseId: string) => {
      const amount = backOf(r)
      if (!amount || !r.back) return true
      try {
        await returnMoney(expenseId, { amount, card_id: r.back.cardId, created_at: dateFromScan(r.date).toISOString() })
        backs++
        return true
      } catch (e: any) {
        console.warn('[Scan] returned money failed:', e)
        backError = e?.message || ''
        return false
      }
    }
    for (const r of chosen) {
      try {
        const created = await createTransaction({
          amount: signedAmount(r),
          category: r.category.trim(),
          note: [r.merchant, r.note].filter(Boolean).join('\n') || undefined,
          card: card ? cardLabel(card) : undefined,
          card_id: cardId,
          created_at: dateFromScan(r.date).toISOString(),
          archives: false,
          exclude_from_stats: false,
          is_debt: false,
        })
        saved++
        written.current.add(created.id)
        if (await writeBack(r, created.id)) done.add(r.key)
        else half.set(r.key, created.id)
      } catch (e) {
        console.warn('[Scan] save failed:', e)
      }
    }
    // The bank brought these itself: only what came back is written down
    for (const r of backOnly) if (await writeBack(r, r.existing!.id)) done.add(r.key)
    setSaving(false)
    invalidateCategoriesCache()
    const left = chosen.length + backOnly.length - done.size
    if (left > 0) setFailedSaves(n => n + 1)
    if (left > 0 && saved + backs > 0) {
      // Nothing gets lost: what didn't save stays here for another try (of a purchase already
      // written — only the money that came back), the rest is done
      triggerErrorHaptic()
      setRows(prev =>
        prev
          .filter(r => !done.has(r.key))
          .map(r => {
            const id = half.get(r.key)
            if (!id) return r
            return { ...r, selected: false, touched: true, existing: { id, date: shortDate(dateFromScan(r.date)), note: r.merchant, own: true } }
          })
      )
      Toast.show({
        type: 'error',
        text1: `Не збереглося: ${left} з ${chosen.length + backOnly.length}`,
        text2:
          left > half.size
            ? 'Решту записано. Перевірте інтернет і натисніть «Зберегти» ще раз'
            : // The server says why («Немає курсу…»); a dead connection says it in English
              /[а-яіїєґ]/i.test(backError)
              ? `Повернення: ${backError}`
              : 'Покупку записано, а повернення ще ні. Натисніть «Зберегти» ще раз',
      })
      onSaved()
      return
    }
    if (saved + backs > 0) {
      triggerSuccessHaptic()
      const savedText = `Збережено ${saved} ${saved === 1 ? 'транзакцію' : saved < 5 ? 'транзакції' : 'транзакцій'}`
      const backText = backs === 1 ? 'Повернення записано' : `Повернень записано: ${backs}`
      Toast.show({
        type: 'success',
        text1: saved > 0 ? savedText : backText,
        text2: saved > 0 && backs > 0 ? backText : undefined,
      })
      onSaved()
      onClose()
    } else {
      triggerErrorHaptic()
      Toast.show({ type: 'error', text1: 'Не вдалося зберегти транзакції', text2: 'Перевірте інтернет і натисніть «Зберегти» ще раз' })
    }
  }

  const sortedCards = useMemo(() => {
    const place = (c: Card) => (recentCards.includes(c.id) ? recentCards.indexOf(c.id) : recentCards.length)
    return [...cards].sort((a, b) => place(a) - place(b) || cardLabel(a).localeCompare(cardLabel(b), 'uk'))
  }, [cards, recentCards])

  // Where the category came from, while it is still the suggested one
  const categoryHint = (r: Row): string => {
    if (!r.category) return 'Нове місце — оберіть категорію, наступного разу підставиться сама'
    if (r.categoryTouched || r.category !== r.category_options?.[0]) return ''
    if (r.category_like) return `✨ Схоже на «${r.category_like}»`
    if (r.category_source === 'history') return `✨ Як і раніше в «${r.merchant}»${r.category_seen ? ` — ${times(r.category_seen)}` : ''}`
    return r.category_source === 'ai' ? '✨ Нове місце: здогадка AI з ваших категорій' : ''
  }

  return (
    <SheetModal visible={visible} onClose={onClose} sheetStyle={styles.sheet}>
      <View style={styles.header}>
        <Text style={styles.title}>{step === 'review' ? 'Знайдені транзакції' : 'Сканування'}</Text>
        <GlassPressable onPress={onClose} style={styles.closeBtn}>
          <Text style={styles.closeText}>✕</Text>
        </GlassPressable>
      </View>

      {step === 'pick' && (
        <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
          <Text style={styles.lead}>
            Фото чека або скріншот з будь-якого банку — GPT знайде на ньому всі транзакції, а ви перевірите їх перед
            збереженням.
          </Text>

          {images.length > 0 ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.thumbs}>
              {images.map((img, i) => (
                <View key={img.uri} style={styles.thumbWrap}>
                  <Image source={{ uri: img.uri }} style={styles.thumb} />
                  <Pressable
                    accessibilityLabel="Прибрати зображення"
                    hitSlop={8}
                    onPress={() => setImages(prev => prev.filter((_, j) => j !== i))}
                    style={styles.thumbRemove}
                  >
                    <Icon name="close" size={11} color="#fff" strokeWidth={3} />
                  </Pressable>
                </View>
              ))}
            </ScrollView>
          ) : (
            <View style={styles.empty}>
              <Text style={styles.emptyIcon}>🧾</Text>
              <Text style={styles.emptyText}>Додайте до {MAX_IMAGES} зображень</Text>
            </View>
          )}

          <View style={styles.btnRow}>
            <GlassButton label="📷 Камера" variant="glass" size="md" style={styles.flex} onPress={() => addImages(true)} />
            <GlassButton label="🖼️ Фото / скріни" variant="glass" size="md" style={styles.flex} onPress={() => addImages(false)} />
          </View>
          <GlassButton
            label={images.length ? `Розпізнати (${images.length})` : 'Розпізнати'}
            variant="primary"
            size="lg"
            disabled={images.length === 0}
            style={styles.full}
            onPress={scan}
          />
        </ScrollView>
      )}

      {step === 'scanning' && (
        <View style={styles.scanning}>
          <ActivityIndicator size="large" color={Colors.orange} />
          <Text style={styles.scanningText}>Шукаємо транзакції…</Text>
          <Text style={styles.scanningSub}>
            {progress.total > 1 ? `Зображення ${Math.min(progress.done + 1, progress.total)} з ${progress.total} · ` : ''}
            зазвичай 10–30 секунд
          </Text>
        </View>
      )}

      {step === 'review' && (
        <>
          <ScrollView ref={reviewScroll} contentContainerStyle={styles.content} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
            <Text style={[styles.label, cardMissing && styles.labelError]}>{cardId ? 'Картка' : 'Оберіть картку'}</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>
              {sortedCards.map(c => {
                const active = c.id === cardId
                return (
                  <Pressable
                    key={c.id}
                    onPress={() => {
                      setCardId(c.id)
                      setCardMissing(false)
                    }}
                    style={[styles.chip, active && styles.chipActive]}
                  >
                    <Text style={[styles.chipText, active && styles.chipTextActive]} numberOfLines={1}>
                      {cardLabel(c)}
                    </Text>
                    {cardLabel(c).includes(c.currency) ? null : (
                      <Text style={[styles.chipHint, active && styles.chipTextActive]}>{c.currency}</Text>
                    )}
                  </Pressable>
                )
              })}
            </ScrollView>

            <View style={styles.listHead}>
              <Text style={styles.label}>
                Знайдено {rows.length} · обрано {selectedCount}
                {existingCount ? ` · вже є ${existingCount}` : ''}
              </Text>
              <Pressable
                hitSlop={8}
                onPress={() => setRows(prev => prev.map(r => ({ ...r, selected: selectedCount !== rows.length, touched: true })))}
              >
                <Text style={styles.link}>{selectedCount === rows.length ? 'Зняти всі' : 'Обрати всі'}</Text>
              </Pressable>
            </View>

            {rows.map(r => {
              const open = expanded === r.key
              const abs = parseMoney(r.amountText)
              const otherCurrency = card && r.currency && r.currency !== card.currency
              const back = backOf(r)
              const backAccount = returnAccounts.find(c => c.id === r.back?.cardId)
              const hint = categoryHint(r)
              return (
                <View
                  key={r.key}
                  onLayout={e => {
                    rowY.current[r.key] = e.nativeEvent.layout.y
                  }}
                  style={[styles.row, !r.selected && !(r.existing && back > 0) && !open && styles.rowOff]}
                >
                  <Pressable style={styles.rowMain} onPress={() => setExpanded(open ? null : r.key)}>
                    <Pressable
                      accessibilityLabel={r.selected ? 'Не зберігати' : 'Зберегти'}
                      hitSlop={8}
                      onPress={() => update(r.key, { selected: !r.selected, touched: true })}
                      style={[styles.check, r.selected && styles.checkOn]}
                    >
                      {r.selected && <Icon name="check" size={13} color="#fff" strokeWidth={3.2} />}
                    </Pressable>
                    <View style={styles.rowText}>
                      <View style={styles.titleLine}>
                        <Text style={[styles.rowTitle, styles.flexShrink]} numberOfLines={1}>
                          {r.merchant}
                        </Text>
                        {r.existing && (
                          <View style={styles.existsPill}>
                            <Text style={styles.existsText}>вже є</Text>
                          </View>
                        )}
                      </View>
                      <Text style={styles.rowMeta} numberOfLines={1}>
                        <Text style={r.category ? styles.rowCategory : styles.rowNoCategory}>
                          {r.category || 'Оберіть категорію'}
                        </Text>
                        {` · ${shortDate(dateFromScan(r.date))}`}
                        {back > 0 ? <Text style={styles.green}>{` · ↩︎ ${fmtMoney(back, backAccount?.currency || r.currency)}`}</Text> : null}
                      </Text>
                    </View>
                    <Text style={[styles.rowAmount, r.type === 'income' && styles.green]}>
                      {r.type === 'income' ? '+' : '−'}
                      {fmtMoney(abs, r.currency)}
                    </Text>
                  </Pressable>

                  {open && (
                    <View style={styles.edit}>
                      {r.existing && (
                        <Text style={styles.existsNote}>
                          {r.existing.own
                            ? 'Покупку вже записано. Лишилося записати, що вам повернули.'
                            : `На картці вже є: ${r.existing.date}${r.existing.note ? ` · ${r.existing.note}` : ''}. Поставте галочку, якщо це інша покупка.`}
                        </Text>
                      )}
                      <View style={styles.segment}>
                        {(['expense', 'income'] as const).map(t => (
                          <Pressable key={t} onPress={() => update(r.key, { type: t })} style={[styles.segBtn, r.type === t && styles.segBtnOn]}>
                            <Text style={[styles.segText, r.type === t && styles.segTextOn]}>{t === 'expense' ? 'Витрата' : 'Дохід'}</Text>
                          </Pressable>
                        ))}
                      </View>
                      <View style={styles.fieldRow}>
                        <TextInput
                          value={r.amountText}
                          onChangeText={v => update(r.key, { amountText: v.replace(/[^\d.,]/g, '') })}
                          keyboardType="decimal-pad"
                          style={[styles.input, styles.amountInput]}
                          placeholder="0,00"
                          placeholderTextColor={Colors.textMuted}
                          keyboardAppearance="dark"
                        />
                        <Text style={styles.currency}>{r.currency}</Text>
                      </View>
                      {otherCurrency && (
                        <Text style={styles.warn}>
                          Валюта {r.currency}, а картка в {card?.currency} — перевірте суму
                        </Text>
                      )}
                      <View style={styles.block}>
                        <Text style={[styles.label, !r.category && styles.labelAttention]}>{r.category ? 'Категорія' : 'Оберіть категорію'}</Text>
                        {hint ? <Text style={styles.hint}>{hint}</Text> : null}
                        <CategoryPicker
                          value={r.category}
                          onChange={c => pickCategory(r, c)}
                          categories={categories}
                          suggestions={r.category_options}
                          // Above the keyboard: the row goes to the top of the list
                          onFocus={() => setTimeout(() => scrollToRow(r.key), 250)}
                        />
                      </View>

                      <TextInput
                        value={r.note}
                        onChangeText={v => update(r.key, { note: v })}
                        style={styles.input}
                        placeholder="Нотатка"
                        placeholderTextColor={Colors.textMuted}
                        keyboardAppearance="dark"
                      />

                      {r.type === 'expense' && !r.back ? (
                        <Pressable
                          onPress={() => {
                            triggerLightHaptic()
                            update(r.key, { back: { amountText: '', cardId: '' } })
                          }}
                          style={({ pressed }) => [styles.backBtnRow, pressed && { opacity: 0.7 }]}
                        >
                          <Icon name="undo" size={15} color={Colors.green} strokeWidth={2.4} />
                          <Text style={styles.backBtnText}>Мені повернули частину</Text>
                        </Pressable>
                      ) : null}
                      {r.type === 'expense' && r.back ? (
                        <View style={[styles.block, styles.backBlock]}>
                          <View style={styles.backHead}>
                            <Text style={[styles.label, styles.green]}>Мені повернули</Text>
                            <Pressable hitSlop={10} onPress={() => update(r.key, { back: null })}>
                              <Text style={styles.backRemove}>Прибрати</Text>
                            </Pressable>
                          </View>
                          <View style={styles.fieldRow}>
                            <TextInput
                              // Just opened: straight to the amount
                              autoFocus={!r.back.amountText && !r.back.cardId}
                              value={r.back.amountText}
                              onChangeText={v => update(r.key, { back: { ...r.back!, amountText: v.replace(/[^\d.,]/g, '') } })}
                              keyboardType="decimal-pad"
                              style={[styles.input, styles.amountInput]}
                              placeholder="Скільки"
                              placeholderTextColor={Colors.textMuted}
                              keyboardAppearance="dark"
                            />
                            <Text style={styles.currency}>{backAccount?.currency || card?.currency || r.currency}</Text>
                          </View>
                          <Text style={[styles.hint, back > 0 && !r.back.cardId && styles.hintAttention]}>Куди прийшли гроші</Text>
                          <ReturnAccounts
                            accounts={returnAccounts}
                            value={r.back.cardId}
                            onChange={id => update(r.key, { back: { ...r.back!, cardId: id } })}
                          />
                          {back > 0 ? (
                            <Text style={styles.hint}>
                              {!backAccount || backAccount.currency === (card?.currency || r.currency)
                                ? leftAfter(abs, back, card?.currency || r.currency)
                                : 'У статистиці відніметься за курсом того дня'}
                              {r.existing ? '. Запишеться до транзакції, яка вже є на картці.' : ''}
                            </Text>
                          ) : null}
                        </View>
                      ) : null}
                    </View>
                  )}
                </View>
              )
            })}
          </ScrollView>

          <View style={styles.footer}>
            <GlassButton label="Назад" variant="glass" size="md" style={styles.backBtn} onPress={() => setStep('pick')} />
            <GlassButton
              label={saveCount ? `Зберегти (${saveCount})` : 'Зберегти'}
              variant="primary"
              size="md"
              loading={saving}
              disabled={saveCount === 0 || saving}
              style={styles.flex}
              onPress={save}
            />
          </View>
        </>
      )}
    </SheetModal>
  )
}

const styles = StyleSheet.create({
  sheet: {
    backgroundColor: 'rgba(14, 14, 18, 0.97)',
    borderTopLeftRadius: 32,
    borderTopRightRadius: 32,
    overflow: 'hidden',
    paddingTop: 8,
    maxHeight: '90%',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingTop: 8,
    paddingBottom: 6,
  },
  title: {
    fontSize: 22,
    fontWeight: '700',
    color: Colors.white,
  },
  closeBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
  closeText: {
    fontSize: 15,
    color: Colors.white80,
  },
  content: {
    paddingHorizontal: 16,
    paddingBottom: 24,
    gap: 12,
  },
  lead: {
    fontSize: 14,
    lineHeight: 20,
    color: Colors.white60,
    paddingHorizontal: 4,
  },
  empty: {
    alignItems: 'center',
    paddingVertical: 28,
    borderRadius: 18,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: 'rgba(255, 255, 255, 0.15)',
    gap: 6,
  },
  emptyIcon: {
    fontSize: 34,
  },
  emptyText: {
    fontSize: 14,
    color: Colors.white60,
  },
  thumbs: {
    gap: 10,
    paddingVertical: 4,
  },
  thumbWrap: {
    position: 'relative',
  },
  thumb: {
    width: 96,
    height: 150,
    borderRadius: 12,
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
  },
  thumbRemove: {
    position: 'absolute',
    top: 6,
    right: 6,
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: 'rgba(0, 0, 0, 0.65)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  btnRow: {
    flexDirection: 'row',
    gap: 10,
  },
  flex: {
    flex: 1,
  },
  full: {
    width: '100%',
  },
  scanning: {
    alignItems: 'center',
    paddingVertical: 60,
    gap: 10,
  },
  scanningText: {
    fontSize: 17,
    fontWeight: '600',
    color: Colors.white,
    marginTop: 8,
  },
  scanningSub: {
    fontSize: 13,
    color: Colors.white40,
  },
  label: {
    fontSize: 12,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    color: Colors.white40,
    paddingHorizontal: 4,
  },
  labelError: {
    color: Colors.red,
  },
  labelAttention: {
    color: Colors.orange,
  },
  chips: {
    gap: 8,
    paddingRight: 4,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    height: 34,
    paddingHorizontal: 12,
    borderRadius: 100,
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255, 255, 255, 0.12)',
  },
  chipActive: {
    backgroundColor: 'rgba(255, 107, 0, 0.16)',
    borderColor: 'rgba(255, 107, 0, 0.5)',
  },
  chipText: {
    maxWidth: 150,
    fontSize: 13,
    fontWeight: '600',
    color: Colors.white80,
  },
  chipHint: {
    fontSize: 11,
    fontWeight: '600',
    color: Colors.white40,
  },
  chipTextActive: {
    color: Colors.orangeLight,
  },
  listHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 4,
  },
  link: {
    fontSize: 13,
    fontWeight: '600',
    color: Colors.orangeLight,
    paddingHorizontal: 4,
  },
  row: {
    borderRadius: 16,
    backgroundColor: 'rgba(255, 255, 255, 0.04)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255, 255, 255, 0.10)',
    overflow: 'hidden',
  },
  rowOff: {
    opacity: 0.45,
  },
  rowMain: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 12,
    paddingVertical: 12,
  },
  check: {
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 1.5,
    borderColor: 'rgba(255, 255, 255, 0.3)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkOn: {
    backgroundColor: Colors.orange,
    borderColor: Colors.orange,
  },
  rowText: {
    flex: 1,
  },
  titleLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  flexShrink: {
    flexShrink: 1,
  },
  existsPill: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 100,
    backgroundColor: 'rgba(255, 176, 32, 0.16)',
  },
  existsText: {
    fontSize: 10,
    fontWeight: '800',
    color: '#FFD18A',
  },
  existsNote: {
    fontSize: 12,
    lineHeight: 17,
    color: '#FFD18A',
  },
  rowTitle: {
    fontSize: 15,
    fontWeight: '600',
    color: Colors.white,
  },
  rowMeta: {
    fontSize: 12,
    color: Colors.white40,
    marginTop: 2,
  },
  rowCategory: {
    fontWeight: '600',
    color: Colors.white80,
  },
  rowNoCategory: {
    fontWeight: '700',
    color: Colors.orange,
  },
  rowAmount: {
    fontSize: 15,
    fontWeight: '700',
    color: Colors.white,
    fontVariant: ['tabular-nums'],
  },
  green: {
    color: Colors.green,
  },
  edit: {
    paddingHorizontal: 12,
    paddingBottom: 12,
    gap: 10,
  },
  block: {
    gap: 8,
  },
  hint: {
    fontSize: 12,
    lineHeight: 16,
    color: Colors.white60,
    paddingHorizontal: 4,
  },
  hintAttention: {
    fontWeight: '700',
    color: Colors.orange,
  },
  backBtnRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
    height: 40,
    borderRadius: 12,
    backgroundColor: 'rgba(34, 197, 94, 0.10)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(34, 197, 94, 0.30)',
  },
  backBtnText: {
    fontSize: 14,
    fontWeight: '700',
    color: Colors.green,
  },
  backBlock: {
    padding: 12,
    borderRadius: 14,
    backgroundColor: 'rgba(34, 197, 94, 0.06)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(34, 197, 94, 0.25)',
  },
  backHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  backRemove: {
    fontSize: 13,
    fontWeight: '600',
    color: Colors.white60,
  },
  segment: {
    flexDirection: 'row',
    padding: 3,
    borderRadius: 12,
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
  },
  segBtn: {
    flex: 1,
    paddingVertical: 7,
    borderRadius: 9,
    alignItems: 'center',
  },
  segBtnOn: {
    backgroundColor: 'rgba(255, 255, 255, 0.14)',
  },
  segText: {
    fontSize: 13,
    fontWeight: '600',
    color: Colors.white60,
  },
  segTextOn: {
    color: Colors.white,
  },
  fieldRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  input: {
    height: 42,
    paddingHorizontal: 12,
    borderRadius: 12,
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255, 255, 255, 0.12)',
    fontSize: 15,
    color: Colors.white,
  },
  amountInput: {
    flex: 1,
    fontVariant: ['tabular-nums'],
  },
  currency: {
    fontSize: 14,
    fontWeight: '700',
    color: Colors.white60,
    minWidth: 40,
  },
  warn: {
    fontSize: 12,
    color: '#FFD18A',
  },
  footer: {
    flexDirection: 'row',
    gap: 10,
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 34,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: 'rgba(255, 255, 255, 0.08)',
  },
  backBtn: {
    width: 100,
  },
})
