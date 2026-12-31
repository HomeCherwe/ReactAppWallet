import { useMemo, useState } from 'react'
import { Plus, Search, X } from 'lucide-react'

const isSync = c => /sync$/i.test(String(c || '').trim())
// The app's own categories: not offered for a purchase (typing the name still finds them)
const SERVICE = new Set(['ТРАНСФЕР', 'ПОВЕРНЕННЯ', 'БОРГ'])

/**
 * Choosing a category (same as the iPhone app): type to search or to name a new one, or tap a chip.
 * The chosen one is always first; `suggestions` — what similar purchases were filed under — come
 * right after it, marked ✨. `categories`: the user's own, most recently used first.
 */
export default function CategoryPicker({ value = '', onChange, categories = [], suggestions = [] }) {
  const [query, setQuery] = useState('')
  const typed = query.trim()
  const q = typed.toLowerCase()
  const chosen = value.trim()

  const options = useMemo(() => {
    const all = [...new Set([...suggestions, ...categories])].filter(c => c && !isSync(c))
    if (q) {
      // Names that begin with the typed text first
      const found = all.filter(c => c.toLowerCase().includes(q))
      return [...found.filter(c => c.toLowerCase().startsWith(q)), ...found.filter(c => !c.toLowerCase().startsWith(q))].slice(0, 20)
    }
    const rest = all.filter(c => c !== chosen && !SERVICE.has(c.toUpperCase())).slice(0, 14)
    return chosen ? [chosen, ...rest] : rest
  }, [categories, suggestions, q, chosen])

  const canCreate = !!q && ![...categories, ...suggestions].some(c => c.toLowerCase() === q)

  const choose = category => {
    onChange(category)
    setQuery('')
  }

  return (
    <div className="grid gap-2">
      <div className="flex items-center gap-2 px-3 rounded-xl bg-white/[0.06] focus-within:ring-2 focus-within:ring-brand">
        <Search size={15} className="text-white/40 shrink-0" />
        <input
          type="text"
          value={query}
          onChange={e => setQuery(e.target.value)}
          onKeyDown={e => {
            if (e.key !== 'Enter' || !typed) return
            e.preventDefault()
            choose(options.find(c => c.toLowerCase() === q) ?? (canCreate ? typed : options[0] ?? typed))
          }}
          placeholder="Пошук або нова категорія"
          className="flex-1 min-w-0 py-2 text-sm !bg-transparent !border-0 !ring-0 !shadow-none focus:outline-none"
        />
        {query && (
          <button type="button" onClick={() => setQuery('')} aria-label="Очистити пошук" className="text-white/40 hover:text-white/80">
            <X size={14} />
          </button>
        )}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {options.map(c => {
          const active = c === chosen
          const hinted = suggestions.includes(c)
          return (
            <button
              key={c}
              type="button"
              onClick={() => (active ? setQuery('') : choose(c))}
              className={`max-w-full truncate px-3 py-1.5 rounded-full text-[13px] font-semibold border transition ${
                active
                  ? 'bg-brand/20 border-brand/60 text-white'
                  : `bg-white/[0.07] hover:bg-white/[0.12] text-white/80 ${hinted ? 'border-brand/35' : 'border-transparent'}`
              }`}
            >
              {hinted ? '✨ ' : ''}
              {c}
            </button>
          )
        })}
        {canCreate && (
          <button
            type="button"
            onClick={() => choose(typed)}
            className="max-w-full inline-flex items-center gap-1 px-3 py-1.5 rounded-full text-[13px] font-semibold text-brand border border-dashed border-brand/45 hover:bg-brand/10 transition"
          >
            <Plus size={13} className="shrink-0" />
            <span className="truncate">Створити «{typed}»</span>
          </button>
        )}
      </div>
    </div>
  )
}
