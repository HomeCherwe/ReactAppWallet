import { useEffect, useRef, useState, useCallback } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { scanTransactions, createTransaction, getTransactionCategories, listCardTransactionsBetween, returnMoney } from '../../api/transactions'
import { matchExisting, matchWindow } from '../../utils/scanDuplicates'
import { listCards } from '../../api/cards'
import { cardLabel } from '../../utils/cardLabel'
import { txBus } from '../../utils/txBus'
import BaseModal from '../BaseModal'
import CategoryPicker from '../CategoryPicker'
import { leftAfter, parseMoney, ReturnAccounts } from './ReturnedMoneyModal'
import { useReturnAccounts } from '../../hooks/useReturnAccounts'
import toast from 'react-hot-toast'
import { Camera, Upload, X, Check, Trash2, Edit3, ChevronDown, ChevronUp, Loader2, ScanLine, ImagePlus, RotateCcw } from 'lucide-react'

// Only for someone who has no categories of their own yet
const CATEGORY_OPTIONS = [
  'Продукти', 'Транспорт', 'Шопінг', "Здоров'я", 'Розваги',
  'Комунальні', 'Кафе', 'Підписки', 'Борг', 'Інше'
]

function parseDateDDMMYYYY(str) {
  if (!str) return new Date()
  const parts = str.split('/')
  if (parts.length !== 3) return new Date()
  const [dd, mm, yyyy] = parts
  // Midday, so no time zone moves it to another date (same as the iPhone app)
  return new Date(Number(yyyy), Number(mm) - 1, Number(dd), 12)
}

/** The part of this expense that friends gave back (0 — nothing) */
const backOf = tx => (tx.type !== 'income' && tx.back ? parseMoney(tx.back.amount) : 0)
const shopOf = tx => String(tx.merchant || '').trim().toLowerCase()
const times = n => `${n} ${n % 10 === 1 && n % 100 !== 11 ? 'раз' : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? 'рази' : 'разів'}`

// Where the category came from, while it is still the suggested one (same words as the iPhone app)
function categoryHint(tx) {
  if (!tx.category) return 'Нове місце — оберіть категорію, наступного разу підставиться сама'
  if (tx._categoryTouched || tx.category !== tx.category_options?.[0]) return ''
  if (tx.category_like) return `✨ Схоже на «${tx.category_like}»`
  if (tx.category_source === 'history') return `✨ Як і раніше в «${tx.merchant}»${tx.category_seen ? ` — ${times(tx.category_seen)}` : ''}`
  return tx.category_source === 'ai' ? '✨ Нове місце: здогадка AI з ваших категорій' : ''
}

const signedOf = tx => (tx.type === 'income' ? 1 : -1) * Math.abs(Number(tx.amount || 0))
const shortDate = d => d.toLocaleDateString('uk-UA', { day: 'numeric', month: 'short' })

function toDatetimeLocal(date) {
  const d = new Date(date)
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset())
  return d.toISOString().slice(0, 16)
}

export default function ScanReceiptModal({ open, onClose, onSaved }) {
  const [step, setStep] = useState('upload') // 'upload' | 'scanning' | 'review'
  const [files, setFiles] = useState([])
  const [previews, setPreviews] = useState([])
  const [transactions, setTransactions] = useState([])
  const [cards, setCards] = useState([])
  const [categories, setCategories] = useState(CATEGORY_OPTIONS)
  const [saving, setSaving] = useState(false)
  const [selectedAll, setSelectedAll] = useState(true)
  const [selectedIds, setSelectedIds] = useState(new Set())
  const [expandedId, setExpandedId] = useState(null)
  const [allExpanded, setAllExpanded] = useState(false)
  const [globalCardId, setGlobalCardId] = useState('')
  // Tried to save without picking a card
  const [cardMissing, setCardMissing] = useState(false)
  const [globalCategory, setGlobalCategory] = useState('')
  const [showGlobalCatDropdown, setShowGlobalCatDropdown] = useState(false)
  const globalCatInputRef = useRef(null)
  const globalCatDropdownRef = useRef(null)
  const fileInputRef = useRef(null)
  const dropRef = useRef(null)
  const [dragActive, setDragActive] = useState(false)
  // «Мені повернули частину»: accounts the money could have come to
  const returnAccounts = useReturnAccounts(cards, open)
  // "Вже є": found transactions already on their card (same amount, date ±1 day) → { id, date, note }
  const [existing, setExisting] = useState(new Map())
  const touchedRef = useRef(new Set()) // ticked/unticked by hand: the check no longer decides
  // What this window has written itself: an equal purchase next to one of these isn't a repeat
  const writtenRef = useRef(new Set())
  // Written, but the money that came back isn't yet: row → its expense
  const halfRef = useRef(new Map())
  // Failed saves: a lost answer may hide a saved purchase, so "вже є" is checked again after each
  const [failedSaves, setFailedSaves] = useState(0)
  const matchRequestRef = useRef(0)

  // Camera state
  const [cameraOpen, setCameraOpen] = useState(false)
  const videoRef = useRef(null)
  const canvasRef = useRef(null)
  const [stream, setStream] = useState(null)

  useEffect(() => {
    if (!open) {
      setStep('upload')
      setFiles([])
      setPreviews([])
      setTransactions([])
      setSelectedAll(true)
      setSelectedIds(new Set())
      setExpandedId(null)
      setAllExpanded(false)
      setGlobalCardId('')
      setCardMissing(false)
      setGlobalCategory('')
      setShowGlobalCatDropdown(false)
      setExisting(new Map())
      touchedRef.current = new Set()
      writtenRef.current = new Set()
      halfRef.current = new Map()
      stopCamera()
      return
    }
    ;(async () => {
      const [c, cats] = await Promise.all([listCards(), getTransactionCategories()])
      setCards((c || []).filter(card => !card.archived))
      setCategories(cats?.length ? cats : CATEGORY_OPTIONS)
    })()
  }, [open])

  // Close the category dropdown on outside click
  useEffect(() => {
    if (!showGlobalCatDropdown) return
    const handler = (e) => {
      if (globalCatInputRef.current && !globalCatInputRef.current.contains(e.target) &&
          globalCatDropdownRef.current && !globalCatDropdownRef.current.contains(e.target)) {
        setShowGlobalCatDropdown(false)
      }
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [showGlobalCatDropdown])

  // Create previews when files change
  useEffect(() => {
    const urls = files.map(f => URL.createObjectURL(f))
    setPreviews(urls)
    return () => urls.forEach(u => URL.revokeObjectURL(u))
  }, [files])

  const handleFiles = useCallback((newFiles) => {
    const images = Array.from(newFiles).filter(f => f.type.startsWith('image/'))
    if (images.length === 0) {
      toast.error('Оберіть зображення')
      return
    }
    setFiles(prev => [...prev, ...images])
  }, [])

  const removeFile = (idx) => {
    setFiles(prev => prev.filter((_, i) => i !== idx))
  }

  // Drag & Drop
  const onDragOver = (e) => { e.preventDefault(); e.stopPropagation(); setDragActive(true) }
  const onDragLeave = (e) => { e.preventDefault(); e.stopPropagation(); setDragActive(false) }
  const onDrop = (e) => {
    e.preventDefault(); e.stopPropagation(); setDragActive(false)
    handleFiles(e.dataTransfer.files)
  }

  // Camera
  const startCamera = async () => {
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        toast.error('Ваш браузер не підтримує камеру')
        return
      }
      const s = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: false
      })
      setStream(s)
      setCameraOpen(true)
      setTimeout(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = s
          videoRef.current.play().catch(() => {})
        }
      }, 50)
    } catch (e) {
      console.error('Camera error:', e)
      toast.error('Не вдалося відкрити камеру')
    }
  }

  const stopCamera = () => {
    try { stream?.getTracks()?.forEach(t => t.stop()) } catch {}
    setStream(null)
    setCameraOpen(false)
  }

  const capturePhoto = () => {
    const video = videoRef.current
    const canvas = canvasRef.current
    if (!video || !canvas) return
    canvas.width = video.videoWidth
    canvas.height = video.videoHeight
    canvas.getContext('2d').drawImage(video, 0, 0)
    canvas.toBlob((blob) => {
      stopCamera()
      if (blob) {
        const file = new File([blob], `photo_${Date.now()}.jpg`, { type: 'image/jpeg' })
        setFiles(prev => [...prev, file])
      }
    }, 'image/jpeg', 0.9)
  }

  // Scan
  const startScan = async () => {
    if (files.length === 0) {
      toast.error('Додайте хоча б одне зображення')
      return
    }
    setStep('scanning')
    try {
      const result = await scanTransactions(files)
      if (!result || result.length === 0) {
        toast.error('Транзакції не знайдено на зображеннях')
        setStep('upload')
        return
      }
      // Assign temporary ids; merge merchant into note. The card is never picked for the user
      const withIds = result.map((tx, i) => {
        const merchantPart = tx.merchant || ''
        const notePart = tx.note || ''
        const combinedNote = merchantPart && notePart ? `${merchantPart}\n${notePart}` : merchantPart || notePart
        return {
          ...tx,
          _id: `scan_${Date.now()}_${i}`,
          _selected: true,
          cardId: '',
          dateLocal: toDatetimeLocal(parseDateDDMMYYYY(tx.date)),
          note: combinedNote,
        }
      })
      setTransactions(withIds)
      setSelectedIds(new Set(withIds.map(t => t._id)))
      setStep('review')
      toast.success(`Знайдено ${withIds.length} транзакцій`)
    } catch (e) {
      console.error('Scan error:', e)
      toast.error(e?.message || 'Помилка сканування')
      setStep('upload')
    }
  }

  // "Вже є": look for each found transaction on its card (again when a card, amount, type or date
  // changes); those are left unchecked unless the user ticks them
  const matchKey = transactions.map(t => `${t._id}:${t.cardId}:${t.type}:${t.amount}:${t.dateLocal}`).join('|')
  useEffect(() => {
    if (step !== 'review' || transactions.length === 0) return
    const id = ++matchRequestRef.current
    const byCard = new Map()
    for (const t of transactions) {
      if (!t.cardId || halfRef.current.has(t._id)) continue
      const list = byCard.get(t.cardId) || []
      list.push({ key: t._id, amount: signedOf(t), date: new Date(t.dateLocal) })
      byCard.set(t.cardId, list)
    }
    Promise.all(
      [...byCard].map(async ([cardId, candidates]) => {
        const range = matchWindow(candidates)
        if (!range) return new Map()
        const onCard = await listCardTransactionsBetween(cardId, range.from, range.to)
        return matchExisting(candidates, onCard.filter(t => !writtenRef.current.has(t.id)))
      })
    )
      .then(results => {
        if (id !== matchRequestRef.current) return
        const found = new Map()
        for (const matches of results) {
          for (const [key, m] of matches) {
            found.set(key, { id: m.id, date: shortDate(new Date(m.created_at)), note: String(m.note || m.merchant_name || '').split('\n')[0] })
          }
        }
        setExisting(new Map([...found, ...halfRef.current]))
        setSelectedIds(prev => {
          const next = new Set(prev)
          for (const t of transactions) {
            if (touchedRef.current.has(t._id) || halfRef.current.has(t._id)) continue
            if (found.has(t._id)) next.delete(t._id)
            else next.add(t._id)
          }
          return next
        })
      })
      .catch(e => console.warn('[Scan] "вже є" check failed:', e?.message || e))
  }, [step, matchKey, failedSaves])

  // Toggle selection
  const toggleSelect = (id) => {
    touchedRef.current.add(id)
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleSelectAll = () => {
    transactions.forEach(t => touchedRef.current.add(t._id))
    if (selectedIds.size === transactions.length) {
      setSelectedIds(new Set())
    } else {
      setSelectedIds(new Set(transactions.map(t => t._id)))
    }
  }

  // Edit transaction field
  const updateTx = (id, field, value) => {
    setTransactions(prev => prev.map(tx => tx._id === id ? { ...tx, [field]: value } : tx))
  }

  // The same shop's other rows in this scan follow, unless they were set by hand
  const pickCategory = (row, category) => {
    setTransactions(prev => prev.map(tx => {
      if (tx._id === row._id) return { ...tx, category, _categoryTouched: true }
      return !tx._categoryTouched && tx.type === row.type && shopOf(tx) === shopOf(row) ? { ...tx, category } : tx
    }))
  }

  // Already on the card, but with money that came back to write down
  const backOnly = transactions.filter(tx => !selectedIds.has(tx._id) && existing.has(tx._id) && backOf(tx) > 0)
  const saveCount = selectedIds.size + backOnly.length

  // Remove transaction
  const removeTx = (id) => {
    halfRef.current.delete(id)
    setTransactions(prev => prev.filter(tx => tx._id !== id))
    setSelectedIds(prev => { const n = new Set(prev); n.delete(id); return n })
  }

  // Save selected transactions
  const saveAll = async () => {
    const toSave = transactions.filter(tx => selectedIds.has(tx._id))
    if (toSave.length + backOnly.length === 0) {
      toast.error('Оберіть хоча б одну транзакцію')
      return
    }

    // Validate all have card selected
    const noCard = toSave.find(tx => !tx.cardId)
    if (noCard) {
      toast.error('Ви не вибрали картку: оберіть її для всіх транзакцій або для кожної окремо')
      setCardMissing(true)
      setExpandedId(noCard._id)
      return
    }
    const noAmount = toSave.find(tx => !parseMoney(tx.amount))
    if (noAmount) {
      toast.error(`Вкажіть суму для «${noAmount.merchant}»`)
      setExpandedId(noAmount._id)
      return
    }
    const noCategory = toSave.find(tx => !String(tx.category || '').trim())
    if (noCategory) {
      toast.error(`Оберіть категорію для «${noCategory.merchant}»`)
      setExpandedId(noCategory._id)
      return
    }
    const noAccount = [...toSave, ...backOnly].find(tx => backOf(tx) > 0 && !tx.back.cardId)
    if (noAccount) {
      toast.error(`«${noAccount.merchant}»: оберіть, куди повернули гроші`)
      setExpandedId(noAccount._id)
      return
    }

    setSaving(true)
    const done = new Set() // rows with nothing left to write
    let savedCount = 0
    let backs = 0
    const writeBack = async (tx, expenseId) => {
      const amount = backOf(tx)
      if (!amount) return true
      try {
        await returnMoney(expenseId, { amount, card_id: tx.back.cardId, created_at: tx.dateLocal ? new Date(tx.dateLocal).toISOString() : undefined })
        backs++
        return true
      } catch (e) {
        console.error(`Returned money for "${tx.merchant}" failed:`, e)
        // The server says why («Немає курсу…»); a dead connection says it in English
        const why = /[а-яіїєґ]/i.test(e?.message || '') ? e.message : 'немає зв’язку з сервером'
        toast.error(`Повернення для «${tx.merchant}» не записано: ${why}`, { duration: 5000 })
        return false
      }
    }

    try {
      for (const tx of toSave) {
        const card = cards.find(c => c.id === tx.cardId)
        const cardText = card ? cardLabel(card) : null
        const raw = parseMoney(tx.amount)
        const signed = tx.type === 'income' ? raw : -raw

        const payload = {
          amount: signed,
          category: String(tx.category).trim(),
          note: tx.note || null,
          card: cardText,
          card_id: tx.cardId || null,
          created_at: tx.dateLocal ? new Date(tx.dateLocal).toISOString() : new Date().toISOString(),
          archives: false,
          is_debt: false,
          exclude_from_stats: false,
        }

        try {
          const data = await createTransaction(payload)
          savedCount++
          writtenRef.current.add(data.id)
          txBus.emit({
            type: 'CREATE',
            transaction: data,
            card_id: data.card_id || null,
            delta: Number(data.amount || 0),
          })
          if (await writeBack(tx, data.id)) done.add(tx._id)
          else halfRef.current.set(tx._id, { id: data.id, date: shortDate(new Date(payload.created_at)), note: tx.merchant, own: true })
        } catch (e) {
          console.error(`Failed to save "${tx.merchant}":`, e)
        }
      }
      // The bank brought these itself: only what came back is written down
      for (const tx of backOnly) {
        if (!(await writeBack(tx, existing.get(tx._id).id))) continue
        done.add(tx._id)
        halfRef.current.delete(tx._id)
      }

      const all = toSave.length + backOnly.length
      if (done.size < all) setFailedSaves(n => n + 1)
      if (done.size < all && savedCount + backs > 0) {
        // Nothing gets lost: what didn't save stays here for another try (of a purchase already
        // written — only the money that came back), the rest is done
        setExisting(prev => new Map([...prev, ...halfRef.current]))
        setTransactions(prev => prev.filter(tx => !done.has(tx._id)))
        setSelectedIds(prev => new Set([...prev].filter(id => !done.has(id) && !halfRef.current.has(id))))
        toast.error(`Не збереглося: ${all - done.size} з ${all}. Решту записано — перевірте інтернет і натисніть «Зберегти» ще раз`, { duration: 6000 })
        if (backs) txBus.emit({ type: 'UPDATE' })
        return
      }

      if (savedCount + backs > 0) {
        const savedText = `Збережено транзакцій: ${savedCount}`
        const backText = backs === 1 ? 'Повернення записано' : `Повернень записано: ${backs}`
        toast.success(!savedCount ? backText : backs ? `${savedText}, повернень: ${backs}` : savedText)
        // The expenses cost less now: balances, totals and lists follow
        if (backs) txBus.emit({ type: 'UPDATE' })
        onSaved?.()
        onClose()
      } else {
        toast.error('Не вдалося зберегти. Перевірте інтернет і натисніть «Зберегти» ще раз', { duration: 6000 })
      }
    } catch (e) {
      console.error('Save error:', e)
      toast.error('Помилка збереження')
    } finally {
      setSaving(false)
    }
  }

  const getCurrencySymbol = (cur) => {
    const map = { EUR: '€', USD: '$', UAH: '₴', GBP: '£', PLN: 'zł' }
    return map[cur] || cur
  }

  return (
    <>
      <BaseModal
        open={open}
        onClose={onClose}
        title={step === 'review' ? 'Перегляд транзакцій' : 'Сканування чеків'}
        zIndex={100}
        maxWidth="lg"
      >
        {/* STEP: Upload */}
        {step === 'upload' && (
          <div className="grid gap-4">
            {/* Drop Zone */}
            <div
              ref={dropRef}
              onDragOver={onDragOver}
              onDragLeave={onDragLeave}
              onDrop={onDrop}
              onClick={() => fileInputRef.current?.click()}
              className={`
                relative border-2 border-dashed rounded-2xl p-8 text-center cursor-pointer
                transition-all duration-200
                ${dragActive
                  ? 'border-brand/60 bg-brand/10 scale-[1.02]'
                  : 'border-white/[0.14] hover:border-brand/40 hover:bg-white/[0.03]'
                }
              `}
            >
              <div className="flex flex-col items-center gap-3">
                <div className={`w-14 h-14 rounded-full flex items-center justify-center transition-colors ${dragActive ? 'bg-brand/15' : 'bg-white/[0.06]'}`}>
                  <ImagePlus size={28} className={dragActive ? 'text-brand' : 'text-white/40'} />
                </div>
                <div>
                  <p className="text-sm font-medium text-white/85">
                    Перетягніть зображення сюди
                  </p>
                  <p className="text-xs text-white/55 mt-1">
                    або натисніть для вибору файлів
                  </p>
                </div>
              </div>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                hidden
                onChange={(e) => { handleFiles(e.target.files); e.target.value = '' }}
              />
            </div>

            {/* Camera button */}
            <button
              type="button"
              onClick={startCamera}
              className="flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border border-white/[0.14] hover:bg-white/[0.03] text-sm font-medium text-white/85 transition-colors"
            >
              <Camera size={18} />
              Зробити фото
            </button>

            {/* Preview grid */}
            {previews.length > 0 && (
              <div className="grid grid-cols-3 gap-2">
                {previews.map((url, idx) => (
                  <div key={idx} className="relative group rounded-xl overflow-hidden aspect-square bg-white/[0.06]">
                    <img src={url} alt="" className="w-full h-full object-cover" />
                    <button
                      onClick={(e) => { e.stopPropagation(); removeFile(idx) }}
                      className="absolute top-1 right-1 w-6 h-6 rounded-full bg-black/60 text-white flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                    >
                      <X size={14} />
                    </button>
                    <div className="absolute bottom-0 left-0 right-0 bg-gradient-to-t from-black/50 to-transparent p-1">
                      <span className="text-[10px] text-white/80 truncate block">{files[idx]?.name}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* Scan button */}
            <button
              type="button"
              onClick={startScan}
              disabled={files.length === 0}
              className={`
                w-full py-3 rounded-xl font-semibold text-white transition-all flex items-center justify-center gap-2
                ${files.length > 0
                  ? 'bg-brand hover:bg-brand-dark active:scale-[0.98]'
                  : 'bg-white/15 cursor-not-allowed'
                }
              `}
            >
              <ScanLine size={20} />
              Сканувати {files.length > 0 ? `(${files.length} фото)` : ''}
            </button>
          </div>
        )}

        {/* STEP: Scanning */}
        {step === 'scanning' && (
          <div className="flex flex-col items-center justify-center py-12 gap-4">
            <div className="relative">
              <div className="w-16 h-16 rounded-full bg-brand/10 flex items-center justify-center">
                <Loader2 size={32} className="text-brand animate-spin" />
              </div>
            </div>
            <div className="text-center">
              <p className="text-sm font-medium text-white/85">Аналіз зображень…</p>
              <p className="text-xs text-white/55 mt-1">AI витягує транзакції з {files.length} фото</p>
            </div>
          </div>
        )}

        {/* STEP: Review */}
        {step === 'review' && (
          <div className="grid gap-3">
            {/* Summary bar */}
            <div className="flex items-center justify-between px-3 py-2 bg-white/[0.03] rounded-xl">
              <label className="flex items-center gap-2 text-sm text-white/85 cursor-pointer">
                <input
                  type="checkbox"
                  checked={selectedIds.size === transactions.length}
                  onChange={toggleSelectAll}
                  className="w-4 h-4 rounded border-white/[0.14] text-brand focus:ring-brand"
                />
                <span className="font-medium">Обрати всі</span>
              </label>
              <span className="text-xs text-white/55">
                {selectedIds.size} з {transactions.length} обрано
                {existing.size > 0 && <span className="text-amber-200/90"> · вже є {existing.size}</span>}
              </span>
              <button
                type="button"
                onClick={() => setAllExpanded(v => !v)}
                className="text-xs text-brand hover:text-brand-light font-medium"
              >
                {allExpanded ? 'Згорнути всі' : 'Розгорнути всі'}
              </button>
            </div>

            {/* Global card & category selectors */}
            <div className="grid gap-2">
              <div className="flex items-center gap-1.5">
                <span className="text-xs text-white/55 whitespace-nowrap">Карта:</span>
                <select
                  className={`flex-1 border rounded-lg px-2 py-1.5 text-sm focus:ring-2 focus:ring-brand min-w-0 ${cardMissing && !globalCardId ? 'border-rose-500' : ''}`}
                  value={globalCardId}
                  onChange={(e) => {
                    const cardId = e.target.value
                    setGlobalCardId(cardId)
                    if (!cardId) return
                    setTransactions(prev => prev.map(tx => ({ ...tx, cardId })))
                  }}
                >
                  <option value="">— Обрати карту для всіх —</option>
                  {cards.map(c => (
                    <option key={c.id} value={c.id}>{cardLabel(c)} ({c.currency})</option>
                  ))}
                </select>
              </div>
              <div className="flex items-center gap-1.5 relative" ref={globalCatInputRef}>
                <span className="text-xs text-white/55 whitespace-nowrap">Категорія:</span>
                <input
                  className="flex-1 border rounded-lg px-2 py-1.5 text-sm focus:ring-2 focus:ring-brand min-w-0"
                  placeholder="Категорія для всіх"
                  value={globalCategory}
                  onChange={(e) => setGlobalCategory(e.target.value)}
                  onFocus={() => setShowGlobalCatDropdown(true)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      if (globalCategory.trim()) {
                        setTransactions(prev => prev.map(tx => ({ ...tx, category: globalCategory.trim(), _categoryTouched: true })))
                        setShowGlobalCatDropdown(false)
                      }
                    }
                  }}
                />
                <AnimatePresence>
                  {showGlobalCatDropdown && (() => {
                    const q = globalCategory.trim().toLowerCase()
                    const filtered = q ? categories.filter(c => c.toLowerCase().includes(q)) : categories
                    return filtered.length > 0 && (
                      <motion.div
                        ref={globalCatDropdownRef}
                        className="absolute z-20 top-full left-0 right-0 mt-1 bg-surface/90 border rounded-xl max-h-48 overflow-y-auto shadow-lg"
                        initial={{ opacity: 0, y: -8 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -8 }}
                      >
                        {filtered.map((cat, idx) => (
                          <button
                            key={idx}
                            type="button"
                            className="w-full text-left px-3 py-2 text-sm hover:bg-white/[0.03] first:rounded-t-xl last:rounded-b-xl"
                            onClick={() => {
                              setGlobalCategory(cat)
                              setTransactions(prev => prev.map(tx => ({ ...tx, category: cat, _categoryTouched: true })))
                              setShowGlobalCatDropdown(false)
                            }}
                          >
                            {cat}
                          </button>
                        ))}
                      </motion.div>
                    )
                  })()}
                </AnimatePresence>
              </div>
            </div>

            {/* Transaction list */}
            <div className="max-h-[50vh] overflow-y-auto space-y-2 pr-1">
              <AnimatePresence initial={false}>
                {transactions.map((tx) => {
                  const isSelected = selectedIds.has(tx._id)
                  const isExpanded = allExpanded || expandedId === tx._id
                  return (
                    <motion.div
                      key={tx._id}
                      initial={{ opacity: 0, height: 0 }}
                      animate={{ opacity: 1, height: 'auto' }}
                      exit={{ opacity: 0, height: 0 }}
                      className={`border rounded-xl overflow-hidden transition-colors ${
                        isSelected ? 'border-brand/25 bg-surface/90' : 'border-white/10 bg-white/[0.03] opacity-60'
                      }`}
                    >
                      {/* Row header */}
                      <div className="flex items-center gap-2 px-3 py-2.5">
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => toggleSelect(tx._id)}
                          className="w-4 h-4 rounded border-white/[0.14] text-brand focus:ring-brand flex-shrink-0"
                        />
                        <div className="flex-1 min-w-0 cursor-pointer" onClick={() => setExpandedId(isExpanded ? null : tx._id)}>
                          <div className="flex items-center justify-between">
                            <span className="flex items-center gap-1.5 min-w-0">
                              <span className="text-sm font-medium text-white truncate">{tx.note?.split('\n')[0] || 'Транзакція'}</span>
                              {existing.has(tx._id) && (
                                <span className="shrink-0 px-1.5 py-0.5 rounded-full text-[10px] font-extrabold bg-amber-400/15 text-amber-200">
                                  вже є
                                </span>
                              )}
                            </span>
                            <span className={`text-sm font-semibold whitespace-nowrap ml-2 ${tx.type === 'income' ? 'text-emerald-400' : 'text-white'}`}>
                              {tx.type === 'income' ? '+' : '-'}{Number(tx.amount || 0).toFixed(2)} {getCurrencySymbol(tx.currency)}
                            </span>
                          </div>
                          <div className="flex items-center gap-2 mt-0.5">
                            <span className="text-[11px] text-white/55">{tx.date}</span>
                            <span className={`text-[11px] px-1.5 py-0.5 rounded font-semibold ${tx.category ? 'bg-white/[0.06] text-white/70' : 'bg-brand/15 text-brand'}`}>
                              {tx.category || 'Оберіть категорію'}
                            </span>
                            {backOf(tx) > 0 && (
                              <span className="text-[11px] font-semibold text-emerald-400">↩︎ {backOf(tx).toFixed(2)}</span>
                            )}
                          </div>
                        </div>
                        <div className="flex items-center gap-1 flex-shrink-0">
                          <button
                            type="button"
                            onClick={() => setExpandedId(isExpanded ? null : tx._id)}
                            className="p-1 rounded-lg hover:bg-white/[0.06] text-white/40"
                          >
                            {isExpanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                          </button>
                          <button
                            type="button"
                            onClick={() => removeTx(tx._id)}
                            className="p-1 rounded-lg hover:bg-red-500/10 text-white/40 hover:text-red-400"
                          >
                            <Trash2 size={16} />
                          </button>
                        </div>
                      </div>

                      {/* Expanded edit form */}
                      <AnimatePresence>
                        {isExpanded && (
                          <motion.div
                            initial={{ height: 0, opacity: 0 }}
                            animate={{ height: 'auto', opacity: 1 }}
                            exit={{ height: 0, opacity: 0 }}
                            className="border-t overflow-hidden"
                          >
                            <div className="grid gap-2 p-3 bg-white/[0.015]">
                              {existing.has(tx._id) && (
                                <p className="text-xs text-amber-200/90 leading-snug">
                                  {existing.get(tx._id).own
                                    ? 'Покупку вже записано. Лишилося записати, що вам повернули.'
                                    : `На картці вже є: ${existing.get(tx._id).date}${existing.get(tx._id).note ? ` · ${existing.get(tx._id).note}` : ''}. Поставте галочку, якщо це інша покупка.`}
                                </p>
                              )}
                              <div className="grid gap-1.5">
                                <label className={`text-[11px] block ${tx.category ? 'text-white/55' : 'text-brand font-bold'}`}>
                                  {tx.category ? 'Категорія' : 'Оберіть категорію'}
                                </label>
                                {categoryHint(tx) && <p className="text-xs text-white/60">{categoryHint(tx)}</p>}
                                <CategoryPicker
                                  value={tx.category || ''}
                                  onChange={c => pickCategory(tx, c)}
                                  categories={categories}
                                  suggestions={tx.category_options}
                                />
                              </div>
                              <div className="grid grid-cols-2 gap-2">
                                <div>
                                  <label className="text-[11px] text-white/55 mb-0.5 block">Сума</label>
                                  <input
                                    type="text"
                                    inputMode="decimal"
                                    className="border rounded-lg px-2 py-1.5 w-full text-sm"
                                    value={tx.amount}
                                    onChange={e => updateTx(tx._id, 'amount', e.target.value.replace(',', '.'))}
                                  />
                                </div>
                                <div>
                                  <label className="text-[11px] text-white/55 mb-0.5 block">Тип</label>
                                  <select
                                    className="border rounded-lg px-2 py-1.5 w-full text-sm"
                                    value={tx.type}
                                    onChange={e => updateTx(tx._id, 'type', e.target.value)}
                                  >
                                    <option value="expense">Витрата</option>
                                    <option value="income">Дохід</option>
                                  </select>
                                </div>
                              </div>
                              <div>
                                <label className="text-[11px] text-white/55 mb-0.5 block">Дата</label>
                                <input
                                  type="datetime-local"
                                  className="border rounded-lg px-2 py-1.5 w-full text-sm"
                                  value={tx.dateLocal}
                                  onChange={e => updateTx(tx._id, 'dateLocal', e.target.value)}
                                />
                              </div>
                              <div>
                                <label className="text-[11px] text-white/55 mb-0.5 block">Карта</label>
                                <select
                                  className={`border rounded-lg px-2 py-1.5 w-full text-sm ${cardMissing && !tx.cardId ? 'border-rose-500' : ''}`}
                                  value={tx.cardId}
                                  onChange={e => updateTx(tx._id, 'cardId', e.target.value)}
                                >
                                  <option value="">— Оберіть карту —</option>
                                  {cards.map(c => (
                                    <option key={c.id} value={c.id}>{cardLabel(c)} ({c.currency})</option>
                                  ))}
                                </select>
                              </div>
                              <div>
                                <label className="text-[11px] text-white/55 mb-0.5 block">Нотатка</label>
                                <textarea
                                  className="border rounded-lg px-2 py-1.5 w-full text-sm min-h-[60px]"
                                  value={tx.note}
                                  onChange={e => updateTx(tx._id, 'note', e.target.value)}
                                  placeholder="Нотатка"
                                />
                              </div>
                              {tx.type !== 'income' && !tx.back && (
                                <button
                                  type="button"
                                  onClick={() => updateTx(tx._id, 'back', { amount: '', cardId: '' })}
                                  className="inline-flex items-center justify-center gap-1.5 py-2 rounded-xl bg-emerald-500/10 hover:bg-emerald-500/15 text-emerald-400 text-sm font-bold border border-emerald-500/25 transition"
                                >
                                  <RotateCcw size={14} />
                                  Мені повернули частину
                                </button>
                              )}
                              {tx.type !== 'income' && tx.back && (() => {
                                const cardCurrency = cards.find(c => c.id === tx.cardId)?.currency || tx.currency
                                const account = returnAccounts.find(c => c.id === tx.back.cardId)
                                return (
                                  <div className="grid gap-2 p-3 rounded-xl bg-emerald-500/[0.06] border border-emerald-500/25">
                                    <div className="flex items-center justify-between">
                                      <span className="text-[11px] font-bold tracking-wider uppercase text-emerald-400">Мені повернули</span>
                                      <button type="button" onClick={() => updateTx(tx._id, 'back', null)} className="text-xs font-semibold text-white/60 hover:text-white">
                                        Прибрати
                                      </button>
                                    </div>
                                    <div className="flex items-center gap-2">
                                      <input
                                        type="text"
                                        inputMode="decimal"
                                        placeholder="Скільки"
                                        className="border rounded-lg px-2 py-1.5 flex-1 min-w-0 text-sm"
                                        value={tx.back.amount}
                                        onChange={e => updateTx(tx._id, 'back', { ...tx.back, amount: e.target.value.replace(/[^\d.,]/g, '') })}
                                      />
                                      <span className="text-sm font-bold text-white/60">{account?.currency || cardCurrency}</span>
                                    </div>
                                    <span className={`text-xs ${backOf(tx) > 0 && !tx.back.cardId ? 'text-brand font-bold' : 'text-white/60'}`}>Куди прийшли гроші</span>
                                    <ReturnAccounts
                                      accounts={returnAccounts}
                                      value={tx.back.cardId}
                                      onChange={cardId => updateTx(tx._id, 'back', { ...tx.back, cardId })}
                                    />
                                    {backOf(tx) > 0 && (
                                      <p className="text-xs text-white/60">
                                        {!account || account.currency === cardCurrency
                                          ? leftAfter(Math.abs(Number(tx.amount || 0)), backOf(tx), cardCurrency)
                                          : 'У статистиці відніметься за курсом того дня'}
                                        {existing.has(tx._id) ? '. Запишеться до транзакції, яка вже є на картці.' : ''}
                                      </p>
                                    )}
                                  </div>
                                )
                              })()}
                            </div>
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </motion.div>
                  )
                })}
              </AnimatePresence>
            </div>

            {/* Action buttons */}
            <div className="flex gap-2 pt-1">
              <button
                type="button"
                onClick={() => { setStep('upload'); setTransactions([]) }}
                className="btn btn-soft flex-shrink-0"
              >
                ← Назад
              </button>
              <button
                type="button"
                onClick={saveAll}
                disabled={saving || saveCount === 0}
                className={`
                  btn flex-1 font-semibold text-white rounded-xl py-2.5 transition-all flex items-center justify-center gap-2
                  ${saveCount > 0 && !saving
                    ? 'bg-brand hover:bg-brand-dark active:scale-[0.98]'
                    : 'bg-white/15 cursor-not-allowed'
                  }
                `}
              >
                {saving ? (
                  <><Loader2 size={18} className="animate-spin" /> Збереження…</>
                ) : (
                  <><Check size={18} /> Зберегти ({saveCount})</>
                )}
              </button>
            </div>
          </div>
        )}
      </BaseModal>

      {/* Camera overlay */}
      <AnimatePresence>
        {cameraOpen && (
          <motion.div
            className="fixed inset-0 z-[120] bg-brand flex flex-col"
            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
          >
            <div className="flex-1 relative flex items-center justify-center">
              <video ref={videoRef} autoPlay playsInline className="w-full h-full object-cover" />
              <canvas ref={canvasRef} className="hidden" />
            </div>
            <div
              className="p-4 flex items-center justify-between"
              style={{ paddingBottom: 'max(1rem, env(safe-area-inset-bottom))', background: 'linear-gradient(to top, rgba(0,0,0,0.7), transparent)' }}
            >
              <button className="w-10 h-10 rounded-full bg-black/50 flex items-center justify-center text-white" onClick={stopCamera}>
                <X size={20} />
              </button>
              <button
                className="w-16 h-16 rounded-full bg-surface/90 border-4 border-white/20 shadow-lg flex items-center justify-center hover:scale-105 active:scale-95 transition-transform"
                onClick={capturePhoto}
                style={{ boxShadow: '0 0 0 2px rgba(255,255,255,0.3), 0 4px 12px rgba(0,0,0,0.3)' }}
              >
                <div className="w-12 h-12 rounded-full bg-surface/90"></div>
              </button>
              <div className="w-10"></div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  )
}
