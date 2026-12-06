import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import {
  CalendarIcon,
  GreenArrow,
  LookupIcon,
  OrangeArrow,
  SearchLens,
  ToolGlyph,
  type ToolKey,
} from './icons'
import { dmy, parseDmy } from './data'

/* ── Buttons ───────────────────────────────────────────────────────────── */
export function Btn({
  children,
  onClick,
  disabled,
  style,
  round,
  pill,
  title,
  type = 'button',
}: {
  children: ReactNode
  onClick?: () => void
  disabled?: boolean
  style?: CSSProperties
  round?: boolean
  pill?: boolean
  title?: string
  type?: 'button' | 'submit'
}) {
  return (
    <button
      type={type}
      className={`ma-btn${round ? ' is-round' : ''}${pill ? ' is-pill' : ''}`}
      onClick={onClick}
      disabled={disabled}
      style={style}
      title={title}
    >
      {children}
    </button>
  )
}

export function IBtn({
  children,
  onClick,
  title,
  lg,
  bare,
  style,
}: {
  children: ReactNode
  onClick?: () => void
  title?: string
  lg?: boolean
  bare?: boolean
  style?: CSSProperties
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      className={`ma-ibtn${lg ? ' is-lg' : ''}${bare ? ' is-bare' : ''}`}
      onClick={onClick}
      style={style}
    >
      {children}
    </button>
  )
}

export function ToolBtn({ k, title, onClick }: { k: ToolKey; title: string; onClick?: () => void }) {
  return (
    <IBtn title={title} onClick={onClick}>
      <ToolGlyph k={k} />
    </IBtn>
  )
}

/* ── Inputs ────────────────────────────────────────────────────────────── */
export function Input({
  value,
  onChange,
  width,
  grey,
  type = 'text',
  placeholder,
  readOnly,
  onEnter,
  style,
  autoFocus,
  inputRef,
}: {
  value: string
  onChange?: (v: string) => void
  width?: number | string
  grey?: boolean
  type?: string
  placeholder?: string
  readOnly?: boolean
  onEnter?: () => void
  style?: CSSProperties
  autoFocus?: boolean
  inputRef?: React.Ref<HTMLInputElement>
}) {
  return (
    <input
      ref={inputRef}
      className={`ma-input${grey ? ' is-grey' : ''}`}
      style={{ width, ...style }}
      type={type}
      value={value}
      readOnly={readOnly}
      placeholder={placeholder}
      autoFocus={autoFocus}
      onChange={(e) => onChange?.(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onEnter?.()
      }}
    />
  )
}

let suggestSeq = 0
/** Free text input that suggests values already used (no fixed list): the
 * placeholder says what to type, the suggestions come from the shop's data. */
export function SuggestInput({
  value,
  onChange,
  suggestions,
  placeholder,
  width = 140,
  onEnter,
}: {
  value: string
  onChange: (v: string) => void
  suggestions: string[]
  placeholder: string
  width?: number
  onEnter?: () => void
}) {
  const [id] = useState(() => `ma-suggest-${++suggestSeq}`)
  const list = [...new Set(suggestions.map((x) => x.trim()).filter(Boolean))].sort()
  return (
    <>
      <input
        className="ma-input"
        style={{ width }}
        value={value}
        list={id}
        placeholder={placeholder}
        title={placeholder}
        onChange={(e) => onChange(e.target.value.toUpperCase())}
        onKeyDown={(e) => e.key === 'Enter' && onEnter?.()}
      />
      <datalist id={id}>
        {list.map((x) => (
          <option key={x} value={x} />
        ))}
      </datalist>
    </>
  )
}

export type Opt = string | { value: string; label: string }
const optValue = (o: Opt) => (typeof o === 'string' ? o : o.value)
const optLabel = (o: Opt) => (typeof o === 'string' ? o : o.label)

/** Beige legacy dropdown. */
export function Select({
  value,
  onChange,
  options,
  width = 120,
  round,
  plain,
  disabled,
  style,
}: {
  value: string
  onChange?: (v: string) => void
  options: Opt[]
  width?: number
  round?: boolean
  plain?: boolean
  disabled?: boolean
  style?: CSSProperties
}) {
  return (
    <span
      className={`ma-select${round ? ' is-round' : ''}${plain ? ' is-plain' : ''}${disabled ? ' is-disabled' : ''}`}
      style={{ width, ...style }}
    >
      <select value={value} disabled={disabled} onChange={(e) => onChange?.(e.target.value)}>
        {options.map((o) => (
          <option key={optValue(o)} value={optValue(o)}>
            {optLabel(o)}
          </option>
        ))}
      </select>
    </span>
  )
}

/** dd/mm/yyyy text field with the little calendar grid that opens a picker. */
export function DateField({
  value,
  onChange,
  width = 66,
}: {
  value: string
  onChange: (v: string) => void
  width?: number
}) {
  const ref = useRef<HTMLInputElement>(null)
  const ts = parseDmy(value)
  const iso = ts !== undefined ? new Date(ts).toISOString().slice(0, 10) : ''
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, position: 'relative' }}>
      <input
        className="ma-input"
        style={{ width }}
        value={value}
        placeholder=""
        onChange={(e) => onChange(e.target.value)}
      />
      <span
        style={{ position: 'relative', display: 'inline-flex', cursor: 'pointer' }}
        title="Select date"
        onClick={() => {
          const el = ref.current
          if (!el) return
          try {
            el.showPicker()
          } catch {
            el.focus()
          }
        }}
      >
        <CalendarIcon />
        <input
          ref={ref}
          type="date"
          tabIndex={-1}
          aria-hidden
          value={iso}
          onChange={(e) => {
            const [y, m, d] = e.target.value.split('-').map(Number)
            if (y && m && d) onChange(dmy(new Date(y, m - 1, d), '/'))
          }}
          style={{ position: 'absolute', inset: 0, opacity: 0, width: 14, height: 13, border: 0, padding: 0 }}
        />
      </span>
    </span>
  )
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const WEEKDAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su']

/** Mini month calendar that picks one day (dd/mm/yyyy) — used to filter the
 * daily sales report by any specific day. */
export function CalendarPicker({
  value,
  onChange,
}: {
  value: string
  onChange: (v: string) => void
}) {
  const [open, setOpen] = useState(false)
  const boxRef = useRef<HTMLSpanElement>(null)
  const ts = parseDmy(value)
  const [view, setView] = useState(() => {
    const d = ts !== undefined ? new Date(ts) : new Date()
    return new Date(d.getFullYear(), d.getMonth(), 1)
  })

  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [open])

  const sel = ts !== undefined ? new Date(ts) : undefined
  const first = new Date(view.getFullYear(), view.getMonth(), 1)
  const lead = (first.getDay() + 6) % 7 // Monday-first offset
  const days = new Date(view.getFullYear(), view.getMonth() + 1, 0).getDate()
  const cells = [...Array(lead).fill(0), ...Array.from({ length: days }, (_, i) => i + 1)]
  const shift = (n: number) => setView(new Date(view.getFullYear(), view.getMonth() + n, 1))
  const pick = (day: number) => {
    onChange(dmy(new Date(view.getFullYear(), view.getMonth(), day), '/'))
    setOpen(false)
  }

  return (
    <span ref={boxRef} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, position: 'relative' }}>
      <button
        type="button"
        className="ma-btn"
        style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: '2px 8px' }}
        title="Pick a day"
        onClick={() => setOpen(!open)}
      >
        <CalendarIcon />
        {value ? dmy(ts) : 'Select day'}
      </button>
      {open && (
        <span
          style={{
            position: 'absolute',
            top: '100%',
            left: 0,
            zIndex: 30,
            marginTop: 4,
            background: '#fff',
            border: '1px solid #c3c3c3',
            boxShadow: '0 6px 18px rgba(0,0,0,.18)',
            padding: 8,
            userSelect: 'none',
          }}
        >
          <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6, gap: 6 }}>
            <button type="button" className="ma-btn" style={{ padding: '0 6px' }} onClick={() => shift(-1)} title="Previous month">
              ‹
            </button>
            <b style={{ fontSize: 12 }}>
              {MONTHS[view.getMonth()]} {view.getFullYear()}
            </b>
            <button type="button" className="ma-btn" style={{ padding: '0 6px' }} onClick={() => shift(1)} title="Next month">
              ›
            </button>
          </span>
          <span style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 24px)', textAlign: 'center' }}>
            {WEEKDAYS.map((w) => (
              <span key={w} style={{ fontSize: 10, fontWeight: 700, color: '#666', lineHeight: '18px' }}>
                {w}
              </span>
            ))}
            {cells.map((d, i) =>
              d === 0 ? (
                <span key={i} />
              ) : (
                <button
                  key={i}
                  type="button"
                  onClick={() => pick(d)}
                  style={{
                    fontSize: 11,
                    lineHeight: '20px',
                    height: 20,
                    borderRadius: 11,
                    marginBottom: 1,
                    border: 'none',
                    cursor: 'pointer',
                    fontWeight: sel && sel.getFullYear() === view.getFullYear() && sel.getMonth() === view.getMonth() && sel.getDate() === d ? 700 : 400,
                    background: sel && sel.getFullYear() === view.getFullYear() && sel.getMonth() === view.getMonth() && sel.getDate() === d ? '#c8102e' : 'transparent',
                    color: sel && sel.getFullYear() === view.getFullYear() && sel.getMonth() === view.getMonth() && sel.getDate() === d ? '#fff' : '#222',
                  }}
                  onMouseEnter={(e) => {
                    const isSel = sel && sel.getFullYear() === view.getFullYear() && sel.getMonth() === view.getMonth() && sel.getDate() === d
                    if (!isSel) e.currentTarget.style.background = '#eee'
                  }}
                  onMouseLeave={(e) => {
                    const isSel = sel && sel.getFullYear() === view.getFullYear() && sel.getMonth() === view.getMonth() && sel.getDate() === d
                    e.currentTarget.style.background = isSel ? '#c8102e' : 'transparent'
                  }}
                >
                  {d}
                </button>
              ),
            )}
          </span>
        </span>
      )}
    </span>
  )
}

/** Text field with the orange lookup magnifier; opens a pick list. */
export function LookupField({
  value,
  onChange,
  options,
  width = 140,
  title = 'Select',
}: {
  value: string
  onChange: (v: string) => void
  options: string[]
  width?: number
  title?: string
}) {
  const [open, setOpen] = useState(false)
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center' }}>
      <Input value={value} onChange={onChange} width={width} />
      <button type="button" className="ma-lookup" title="Lookup" onClick={() => setOpen(true)}>
        <LookupIcon />
      </button>
      {open && (
        <PickList
          title={title}
          options={options}
          onClose={() => setOpen(false)}
          onPick={(v) => {
            onChange(v)
            setOpen(false)
          }}
        />
      )}
    </span>
  )
}

export function PickList({
  title,
  options,
  onPick,
  onClose,
  onAdd,
  addLabel,
  detail,
  width = 300,
}: {
  title: string
  options: string[]
  onPick: (v: string) => void
  onClose: () => void
  /** Offer an Add button: called with the typed text (upper-cased) when it isn't in the list. */
  onAdd?: (v: string) => void | Promise<void>
  /** e.g. "group" → "Add new group". */
  addLabel?: string
  /** Optional right-aligned note per option (e.g. "12 in stock"). */
  detail?: Record<string, string>
  /** Width of the search box and list (default 300). */
  width?: number
}) {
  const [q, setQ] = useState('')
  const list = options.filter((o) => o.toLowerCase().includes(q.toLowerCase()))
  const typed = q.trim().toUpperCase()
  const exact = options.find((o) => o.trim().toUpperCase() === typed)
  const canAdd = !!onAdd && !!typed && !exact
  const add = () => {
    if (!onAdd) return
    if (!typed) return
    if (exact) return onPick(exact)
    void onAdd(typed)
  }
  return (
    <Dialog title={title} onClose={onClose}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <SearchBar value={q} onChange={setQ} width={width} autoFocus onEnter={() => (list.length === 1 ? onPick(list[0]) : exact ? onPick(exact) : canAdd ? add() : undefined)} />
        {onAdd && (
          <button
            type="button"
            className="ma-ibtn"
            title={typed ? (exact ? `${exact} is already in the list` : `Add "${typed}" as a new ${addLabel ?? 'entry'}`) : `Type the new ${addLabel ?? 'entry'} in the search box, then press Add`}
            aria-label={`Add new ${addLabel ?? 'entry'}`}
            disabled={!canAdd}
            onClick={add}
            style={{ opacity: canAdd ? 1 : 0.45 }}
          >
            <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden>
              <circle cx="9" cy="9" r="8" fill="#43a047" />
              <path d="M9 4.5v9M4.5 9h9" stroke="#fff" strokeWidth="2.2" />
            </svg>
          </button>
        )}
      </div>
      <div className="ma-listbox" style={{ height: 260, width, marginTop: 6 }}>
        {list.length === 0 && !canAdd && <div className="li" style={{ color: '#888', cursor: 'default' }}>{onAdd ? `No records — type a new ${addLabel ?? 'entry'} above and press +` : 'No records'}</div>}
        {canAdd && (
          <div className="li" style={{ color: '#2e7d32', fontWeight: 'bold' }} onClick={add} title="Add it to the list">
            + Add &quot;{typed}&quot; as a new {addLabel ?? 'entry'}
          </div>
        )}
        {list.map((o) => {
          const note = detail?.[o]
          return (
            <div key={o} className="li" style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }} onDoubleClick={() => onPick(o)} onClick={() => onPick(o)}>
              <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{o}</span>
              {note && <span style={{ flexShrink: 0, color: /out of stock/i.test(note) ? '#c62828' : /in stock/i.test(note) ? '#2e7d32' : '#666', fontWeight: 'bold' }}>{note}</span>}
            </div>
          )
        })}
      </div>
    </Dialog>
  )
}

/** Blue magnifier tile + filter input. */
export function SearchBar({
  value,
  onChange,
  width = 450,
  autoFocus,
  onEnter,
}: {
  value: string
  onChange: (v: string) => void
  width?: number
  autoFocus?: boolean
  onEnter?: () => void
}) {
  return (
    <span className="ma-search" style={{ width }}>
      <span className="ma-search-ico">
        <SearchLens />
      </span>
      <input
        value={value}
        autoFocus={autoFocus}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && onEnter?.()}
        aria-label="Search"
      />
    </span>
  )
}

export function Rows({ n }: { n: number }) {
  return <span className="ma-rows">| {n} rows retrieved |</span>
}

export function Radio({
  checked,
  onChange,
  children,
  name,
}: {
  checked: boolean
  onChange: () => void
  children: ReactNode
  name?: string
}) {
  return (
    <label className="ma-radio">
      <input type="radio" name={name} checked={checked} onChange={onChange} />
      <span className="dot" />
      {children}
    </label>
  )
}

export function Check({
  checked,
  onChange,
  children,
  dark,
  disabled,
  title,
}: {
  checked: boolean
  onChange: (v: boolean) => void
  children?: ReactNode
  dark?: boolean
  disabled?: boolean
  title?: string
}) {
  return (
    <label className={`ma-check${dark ? ' is-dark' : ''}`} style={disabled ? { opacity: 0.55, cursor: 'default' } : undefined} title={title}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="box" />
      {children}
    </label>
  )
}

/* ── Grid ──────────────────────────────────────────────────────────────── */
export interface Col {
  key: string
  label: string
  width: number
  align?: 'right'
}
export type Row = { id: string | number; cells: Record<string, ReactNode> }

export function Grid({
  cols,
  rows,
  height,
  width,
  checkbox,
  yellowCheckHeader,
  checked,
  onCheck,
  selected,
  onSelect,
  onOpen,
  minRows,
  compact,
  fillWidth = true,
  style,
}: {
  cols: Col[]
  rows: Row[]
  height?: number
  width?: number | string
  checkbox?: boolean
  yellowCheckHeader?: boolean
  checked?: Set<string | number>
  onCheck?: (id: string | number) => void
  selected?: string | number
  onSelect?: (id: string | number) => void
  onOpen?: (id: string | number) => void
  minRows?: number
  compact?: boolean
  fillWidth?: boolean
  style?: CSSProperties
}) {
  const rowH = compact ? 23 : 28
  const fill = Math.max(0, (minRows ?? (height ? Math.ceil((height - 34) / rowH) : 0)) - rows.length)
  const total = cols.reduce((s, c) => s + c.width, 0) + (checkbox ? 20 : 0)
  // Phones: a double tap opens the row, like a double click with the mouse.
  const lastTap = useRef<{ id: string | number; t: number } | null>(null)
  const moved = useRef(false)
  const tapped = (e: React.TouchEvent, id: string | number) => {
    if (!onOpen || e.changedTouches.length !== 1) return
    if (moved.current) {
      lastTap.current = null // a swipe to scroll, not a tap
      return
    }
    const now = Date.now()
    const prev = lastTap.current
    if (prev && prev.id === id && now - prev.t < 400) {
      lastTap.current = null
      e.preventDefault() // no synthetic click / dblclick after this
      onSelect?.(id)
      onOpen(id)
    } else lastTap.current = { id, t: now }
  }
  return (
    <div className={`ma-grid${compact ? ' is-compact' : ''}`} style={{ height, width, ...style }}>
      <table style={{ width: fillWidth ? '100%' : total, minWidth: total }}>
        <colgroup>
          {checkbox && <col style={{ width: 20 }} />}
          {cols.map((c, i) => (
            <col key={c.key} style={{ width: fillWidth && i === cols.length - 1 ? undefined : c.width }} />
          ))}
        </colgroup>
        <thead>
          <tr>
            {checkbox && <th className={`chk${yellowCheckHeader ? ' is-yellow' : ''}`} />}
            {cols.map((c) => (
              <th key={c.key} className={c.align === 'right' ? 'r' : undefined} title={c.label}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr
              key={r.id}
              className={`is-data${selected === r.id ? ' is-selected' : ''}`}
              onClick={() => onSelect?.(r.id)}
              onDoubleClick={() => onOpen?.(r.id)}
              onTouchStart={() => (moved.current = false)}
              onTouchMove={() => (moved.current = true)}
              onTouchEnd={(e) => tapped(e, r.id)}
            >
              {checkbox && (
                <td className="chk">
                  <span
                    className={`cbox${checked?.has(r.id) ? ' is-on' : ''}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      onCheck?.(r.id)
                    }}
                  />
                </td>
              )}
              {cols.map((c) => (
                <td key={c.key} className={c.align === 'right' ? 'r' : undefined}>
                  {r.cells[c.key] ?? ''}
                </td>
              ))}
            </tr>
          ))}
          {Array.from({ length: fill }, (_, i) => (
            <tr key={`f${i}`}>
              {checkbox && <td className="chk" />}
              {cols.map((c) => (
                <td key={c.key} />
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** Thin scroll strip drawn under legacy grids. */
export function HScroll({ thumb = 0.5 }: { thumb?: number }) {
  return (
    <div className="ma-hscroll ma-noprint">
      <span className="arr">◂</span>
      <span style={{ flex: 1, display: 'flex' }}>
        <span className="thumb" style={{ flex: `0 0 ${Math.round(thumb * 100)}%` }}>
          ||||
        </span>
      </span>
      <span className="arr">▸</span>
    </div>
  )
}

/** Orange single-move arrows and green move-all arrows between two lists. */
export function TransferArrows({
  onRight,
  onLeft,
  onAllRight,
  onAllLeft,
  gap = 18,
}: {
  onRight?: () => void
  onLeft?: () => void
  onAllRight?: () => void
  onAllLeft?: () => void
  gap?: number
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap }}>
      {onRight && (
        <IBtn bare title="Move selected" onClick={onRight}>
          <OrangeArrow dir="right" />
        </IBtn>
      )}
      {onLeft && (
        <IBtn bare title="Remove selected" onClick={onLeft}>
          <OrangeArrow dir="left" />
        </IBtn>
      )}
      {onAllRight && (
        <button type="button" className="ma-ibtn is-bare" style={{ width: 36, height: 36 }} title="Move all" onClick={onAllRight}>
          <GreenArrow dir="right" />
        </button>
      )}
      {onAllLeft && (
        <button type="button" className="ma-ibtn is-bare" style={{ width: 36, height: 36 }} title="Remove all" onClick={onAllLeft}>
          <GreenArrow dir="left" />
        </button>
      )}
    </div>
  )
}

/** Dialog window in the old blue-titlebar style. */
export function Dialog({
  title,
  onClose,
  children,
  footer,
  width,
  sizable,
  fullScreenByDefault,
}: {
  title: ReactNode
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  width?: number
  /** Resizable from the corner, with a full-screen button (remembered under this key). */
  sizable?: string
  /** Open this sizable dialog in full-screen mode each time. */
  fullScreenByDefault?: boolean
}) {
  const fullKey = sizable ? `ma-dialog-full:${sizable}` : ''
  const [full, setFull] = useState(() => {
    if (fullScreenByDefault) return true
    try {
      const saved = fullKey ? localStorage.getItem(fullKey) : null
      return saved === '1'
    } catch {
      return false
    }
  })
  const toggleFull = () =>
    setFull((f) => {
      try {
        if (fullKey) localStorage.setItem(fullKey, f ? '0' : '1')
      } catch {
        /* not remembered */
      }
      return !f
    })
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', k)
    return () => window.removeEventListener('keydown', k)
  }, [onClose])
  const cls = `ma-modal${sizable ? ' ma-modal--sizable' : ''}${full ? ' ma-modal--full' : ''}`
  return (
    <div className="ma-modal-back" onMouseDown={full ? undefined : onClose}>
      <div className={cls} style={full ? undefined : { width }} onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="ma-modal-head" onDoubleClick={sizable ? toggleFull : undefined}>
          <span>{title}</span>
          <span style={{ display: 'flex', gap: 4 }}>
            {sizable && (
              <button type="button" onClick={toggleFull} aria-label={full ? 'Restore size' : 'Full screen'} title={full ? 'Restore size' : 'Full screen'} style={{ width: 'auto', padding: '0 6px' }}>
                {full ? '❐ Restore' : '⛶ Full screen'}
              </button>
            )}
            <button type="button" onClick={onClose} aria-label="Close">
              ×
            </button>
          </span>
        </div>
        <div className="ma-modal-body">{children}</div>
        {footer && <div className="ma-modal-foot">{footer}</div>}
      </div>
    </div>
  )
}

/** Two-list chooser (left = available, right = chosen) used across reports. */
export function useTransfer<T extends string | number>(all: T[]) {
  const [chosen, setChosen] = useState<T[]>([])
  const [pickLeft, setPickLeft] = useState<T | undefined>()
  const [pickRight, setPickRight] = useState<T | undefined>()
  const available = all.filter((a) => !chosen.includes(a))
  return {
    available,
    chosen,
    pickLeft,
    pickRight,
    setPickLeft,
    setPickRight,
    right: () => {
      if (pickLeft !== undefined && !chosen.includes(pickLeft)) setChosen([...chosen, pickLeft])
      setPickLeft(undefined)
    },
    left: () => {
      if (pickRight !== undefined) setChosen(chosen.filter((c) => c !== pickRight))
      setPickRight(undefined)
    },
    allRight: () => setChosen([...all]),
    allLeft: () => setChosen([]),
    setChosen,
  }
}

/** Filter helper for the search bars above grids. */
export function matches(q: string, ...vals: (string | number | undefined)[]): boolean {
  if (!q.trim()) return true
  const s = q.trim().toLowerCase()
  return vals.some((v) => v !== undefined && String(v).toLowerCase().includes(s))
}
