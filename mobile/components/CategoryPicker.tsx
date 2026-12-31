import React, { useMemo, useState } from 'react'
import { LayoutAnimation, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import { Colors } from '../constants/theme'
import { isSyncCategory } from '../utils/cardExclusion'
import { triggerLightHaptic } from '../utils/haptics'
import Icon from './Icon'

interface Props {
  value: string
  onChange: (category: string) => void
  /** The user's categories, most recently used first */
  categories: string[]
  /** Offered right after the chosen one, marked ✨ (what similar purchases were filed under) */
  suggestions?: string[]
  /** The search got the keyboard: the screen brings the picker into view */
  onFocus?: () => void
}

// The app's own categories: not offered for a purchase (typing the name still finds them)
const SERVICE = new Set(['ТРАНСФЕР', 'ПОВЕРНЕННЯ', 'БОРГ'])

const moveToFront = () =>
  LayoutAnimation.configureNext(LayoutAnimation.create(220, LayoutAnimation.Types.easeInEaseOut, LayoutAnimation.Properties.opacity))

/**
 * Choosing a category everywhere it is edited (a transaction, a scanned receipt): type to search or
 * to name a new one, or tap a chip. The chosen one is always first, even a new one not saved yet.
 */
export default function CategoryPicker({ value, onChange, categories, suggestions = [], onFocus }: Props) {
  const [query, setQuery] = useState('')
  const typed = query.trim()
  const q = typed.toLowerCase()
  const chosen = value.trim()

  const options = useMemo(() => {
    const all = [...new Set([...suggestions, ...categories])].filter(c => c && !isSyncCategory(c))
    if (q) {
      // Names that begin with the typed text first
      const found = all.filter(c => c.toLowerCase().includes(q))
      return [...found.filter(c => c.toLowerCase().startsWith(q)), ...found.filter(c => !c.toLowerCase().startsWith(q))].slice(0, 20)
    }
    const rest = all.filter(c => c !== chosen && !SERVICE.has(c.toUpperCase())).slice(0, 14)
    return chosen ? [chosen, ...rest] : rest
  }, [categories, suggestions, q, chosen])

  const canCreate = !!q && ![...categories, ...suggestions].some(c => c.toLowerCase() === q)

  const choose = (category: string) => {
    triggerLightHaptic()
    moveToFront()
    onChange(category)
    setQuery('')
  }

  return (
    <View style={styles.wrap}>
      <View style={styles.search}>
        <Icon name="search" size={15} color={Colors.white40} strokeWidth={2.4} />
        <TextInput
          style={styles.input}
          value={query}
          onChangeText={setQuery}
          onFocus={onFocus}
          onSubmitEditing={() => typed && choose(options.find(c => c.toLowerCase() === q) ?? (canCreate ? typed : options[0] ?? typed))}
          placeholder="Пошук або нова категорія"
          placeholderTextColor={Colors.textMuted}
          autoCorrect={false}
          returnKeyType="done"
          keyboardAppearance="dark"
        />
        {query ? (
          <Pressable accessibilityLabel="Очистити пошук" hitSlop={10} onPress={() => setQuery('')}>
            <Icon name="close" size={13} color={Colors.white40} strokeWidth={2.8} />
          </Pressable>
        ) : null}
      </View>
      <View style={styles.chips}>
        {options.map(c => {
          const active = c === chosen
          const hinted = suggestions.includes(c)
          return (
            <Pressable
              key={c}
              onPress={() => (active ? setQuery('') : choose(c))}
              style={[styles.chip, hinted && styles.chipHinted, active && styles.chipActive]}
            >
              <Text style={[styles.chipText, active && styles.chipTextActive]} numberOfLines={1}>
                {hinted ? '✨ ' : ''}
                {c}
              </Text>
            </Pressable>
          )
        })}
        {canCreate && (
          <Pressable onPress={() => choose(typed)} style={[styles.chip, styles.chipCreate]}>
            <Icon name="plus" size={13} color={Colors.orange} strokeWidth={2.6} />
            <Text style={[styles.chipText, { color: Colors.orange }]} numberOfLines={1}>
              Створити «{typed}»
            </Text>
          </Pressable>
        )}
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  wrap: {
    gap: 10,
  },
  search: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    borderRadius: 12,
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
  },
  input: {
    flex: 1,
    paddingVertical: 10,
    color: Colors.white,
    fontSize: 15,
  },
  chips: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 7,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    maxWidth: '100%',
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: 100,
    backgroundColor: 'rgba(255, 255, 255, 0.07)',
    borderWidth: 1,
    borderColor: 'transparent',
  },
  chipHinted: {
    borderColor: 'rgba(255, 107, 0, 0.35)',
  },
  chipActive: {
    backgroundColor: 'rgba(255, 107, 0, 0.2)',
    borderColor: 'rgba(255, 107, 0, 0.6)',
  },
  chipCreate: {
    borderColor: 'rgba(255, 107, 0, 0.45)',
    borderStyle: 'dashed',
    backgroundColor: 'transparent',
  },
  chipText: {
    flexShrink: 1,
    fontSize: 13,
    fontWeight: '600',
    color: Colors.white80,
  },
  chipTextActive: {
    color: Colors.white,
  },
})
