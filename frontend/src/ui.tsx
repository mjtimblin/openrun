import { Button, CardHeader } from './design'
import { cloneElement, useEffect, useId, useRef, useState, type ReactElement, type ReactNode } from 'react'
import FloatingTip from './components/FloatingTip'
import { t } from './i18n'
import { createPortal } from 'react-dom'

import {
  House, Calendar, Flag, Trophy, MessageSquare, Settings, Watch, RefreshCw,
  History, Plus, ChevronLeft, Pencil, Copy, ArrowRight, ScanBarcode, Target,
  ChefHat, Apple, Utensils, X, Check, ChevronDown, ChevronRight, Ellipsis,
  Heart, Activity, Dumbbell, Trash2, ExternalLink, Search, Sun, Moon, Send,
  Zap, CalendarPlus, SkipForward, Bluetooth, Upload, User, TriangleAlert,
  Sparkles, Eye, EyeOff, Download, Smartphone, Shield, Key, CircleHelp,
  Share, Link,
} from 'lucide-react'

const icons = {
  home: House, calendar: Calendar, flag: Flag, trophy: Trophy, message: MessageSquare,
  settings: Settings, watch: Watch, refresh: RefreshCw, history: History, plus: Plus,
  chevronLeft: ChevronLeft, pencil: Pencil, copy: Copy, transfer: ArrowRight,
  barcode: ScanBarcode, target: Target, recipe: ChefHat, newFood: Apple, utensils: Utensils,
  x: X, check: Check, chevronDown: ChevronDown, chevronRight: ChevronRight, more: Ellipsis,
  heart: Heart, activity: Activity, dumbbell: Dumbbell, trash: Trash2, external: ExternalLink,
  search: Search, sun: Sun, moon: Moon, send: Send, zap: Zap, move: CalendarPlus,
  skip: SkipForward, bluetooth: Bluetooth, upload: Upload, user: User, alert: TriangleAlert,
  sparkles: Sparkles, eye: Eye, eyeOff: EyeOff, download: Download, smartphone: Smartphone,
  shield: Shield, key: Key, help: CircleHelp, share: Share, link: Link,
}
export type IconName = keyof typeof icons

const sizes = { sm: 16, md: 20, lg: 24, display: 36 }

export function Icon({ name, size = 'md', className, label }: { name: IconName; size?: keyof typeof sizes; className?: string; label?: string }) {
  const Glyph = icons[name]
  return <Glyph size={sizes[size]} strokeWidth={1.8} className={className} aria-hidden={!label}
    role={label ? 'img' : undefined} aria-label={label} />
}

export function Help({ text, label }: { text: string; label: string }) {
  const id = useId()
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  const timer = useRef<number | undefined>(undefined)
  const cancel = () => window.clearTimeout(timer.current)
  useEffect(() => {
    if (!anchor) return
    const dismiss = (event: PointerEvent) => {
      if (!anchor.contains(event.target as Node) && !document.getElementById(id)?.contains(event.target as Node)) setAnchor(null)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setAnchor(null)
    }
    document.addEventListener('pointerdown', dismiss, true)
    document.addEventListener('keydown', escape, true)
    return () => {
      window.clearTimeout(timer.current)
      document.removeEventListener('pointerdown', dismiss, true)
      document.removeEventListener('keydown', escape, true)
    }
  }, [anchor, id])
  return <span onPointerEnter={cancel} onPointerLeave={e => {
    if (e.pointerType === 'mouse' && anchor && !anchor.matches(':focus')) timer.current = window.setTimeout(() => setAnchor(null), 180)
  }}>
    <button type="button" className="help-trigger" aria-label={t('common.helpAbout', { term: label })} aria-describedby={anchor ? id : undefined}
      onPointerEnter={e => { if (e.pointerType === 'mouse') setAnchor(e.currentTarget) }}
      onFocus={e => { if (e.currentTarget.matches(':focus-visible')) setAnchor(e.currentTarget) }}
      onBlur={() => setAnchor(null)}
      onClick={e => { e.stopPropagation(); setAnchor(anchor ? null : e.currentTarget) }}>
      <Icon name="help" size="sm" />
    </button>
    {anchor && <FloatingTip anchor={anchor} x={12} y={12} id={id}>{text}</FloatingTip>}
  </span>
}

// Keep the help button outside the label so tapping it never activates the control.
export function HelpField({ label, help, className = '', children }: {
  label: string; help?: string; className?: string
  children: ReactElement<{ id?: string; 'aria-describedby'?: string }>
}) {
  const uid = useId()
  const id = children.props.id ?? uid
  const hint = `${uid}-hint`
  const description = [children.props['aria-describedby'], help && hint].filter(Boolean).join(' ')
  return <div className={`field ${className}`}>
    <span><label htmlFor={id}>{label}</label>{help && <Help text={help} label={label} />}</span>
    {cloneElement(children, { id, 'aria-describedby': description || undefined })}
    {help && <span hidden id={hint}>{help}</span>}
  </div>
}

export function Sheet({ title, headerAction, onClose, children, labelledBy }: { title?: ReactNode; headerAction?: ReactNode; onClose: () => void; children: ReactNode; labelledBy?: string }) {
  const titleId = useId()
  const heading = title ?? (labelledBy ? undefined : t('common.dialog'))
  const labelId = labelledBy ?? titleId
  const ref = useRef<HTMLDivElement>(null)
  const opener = useRef(document.activeElement as HTMLElement | null)  // read on first render, before any autoFocus
  const close = useRef(onClose)
  useEffect(() => { close.current = onClose }, [onClose])
  useEffect(() => {
    const prev = opener.current
    const el = ref.current
    const focusables = () => Array.from(el?.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, summary, [tabindex]') ?? [])
      .filter((item) => item.tabIndex >= 0 && !item.matches(':disabled') && item.getClientRects().length > 0)
    if (!el?.contains(document.activeElement)) focusables()[0]?.focus()  // keep a child's autoFocus
    const onKey = (e: KeyboardEvent) => {
      const sheets = document.querySelectorAll('.sheet')
      if (el !== sheets[sheets.length - 1]) return
      if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); close.current() }
      if (e.key === 'Tab') {
        const f = focusables()
        if (!f.length) return
        if (!el?.contains(document.activeElement)) { e.preventDefault(); (e.shiftKey ? f[f.length - 1] : f[0]).focus() }
        else if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus() }
        else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus() }
      }
    }
    document.addEventListener('keydown', onKey)
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.removeEventListener('keydown', onKey); document.body.style.overflow = previousOverflow; prev?.focus({ preventScroll: true }) }
  }, [])
  return createPortal(
    <div className="sheet-bg" onClick={(e) => { e.stopPropagation(); onClose() }}>
      <div className="sheet" ref={ref} role="dialog" aria-modal="true" aria-labelledby={labelId} onClick={(e) => e.stopPropagation()}>
        <div className="sheet-handle" />
        <CardHeader className="sheet-header">
          {heading !== undefined && <h2 id={labelId}>{heading}</h2>}
          {headerAction}
          <Button variant="ghost" iconOnly onClick={onClose} aria-label={t('common.close')}><Icon name="x" /></Button>
        </CardHeader>
        <div className="sheet-body">{children}</div>
      </div>
    </div>, document.body
  )
}

export function Segmented<T extends string>({ value, options, onChange, label, disabled }: { value: T; options: [T, string][]; onChange: (v: T) => void; label: string; disabled?: boolean }) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map(([v, l]) => <button key={v} type="button" aria-pressed={v === value} disabled={disabled} onClick={() => onChange(v)}>{l}</button>)}
    </div>
  )
}

export function StatTile({ label, value, unit, sub, tone, help }: { label: string; value: ReactNode; unit?: string; sub?: ReactNode; tone?: string; help?: string }) {
  return (
    <div className="stat-tile">
      <div className="micro">{label}{help && <Help label={label} text={help} />}</div>
      <div className={`stat-value ${tone ?? ''}`}>{value}{unit && <small>{unit}</small>}</div>
      {sub && <div className="stat-sub">{sub}</div>}
    </div>
  )
}

export function Skeleton({ h = 20, w = '100%', className = '' }: { h?: number; w?: number | string; className?: string }) {
  return <div className={`skeleton ${className}`} style={{ height: h, width: w }} aria-hidden />
}

export function Empty({ icon, title, children }: { icon: IconName; title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <Icon name={icon} size="display" />
      <div className="fw-semibold text-2">{title}</div>
      {children && <div className="small mt-2">{children}</div>}
    </div>
  )
}

export function Banner({ tone = 'warn', children }: { tone?: 'warn' | 'info' | 'ok' | 'bad'; children: ReactNode }) {
  return <div className={`banner ${tone === 'warn' ? '' : tone}`} role={tone === 'bad' ? 'alert' : 'status'}>{children}</div>
}

// Minimal, safe Markdown rendered as React elements. No HTML injection.
function inline(text: string): ReactNode[] {
  const out: ReactNode[] = []
  const re = /(\*\*[^*]+\*\*|`[^`]+`)/g
  let last = 0, m: RegExpExecArray | null, i = 0
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index))
    const tok = m[0]
    out.push(tok.startsWith('**') ? <strong key={i++}>{tok.slice(2, -2)}</strong> : <code key={i++}>{tok.slice(1, -1)}</code>)
    last = m.index + tok.length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

function tableCells(line: string): string[] | null {
  const row = line.trim()
  const cells: string[] = []
  let cell = ''
  let hasPipe = false
  for (let i = 0; i < row.length; i++) {
    const char = row[i]
    if (char === '\\' && (row[i + 1] === '|' || row[i + 1] === '\\')) {
      cell += row[++i]
    } else if (char === '|') {
      hasPipe = true
      if (i > 0) cells.push(cell.trim())
      cell = ''
    } else cell += char
  }
  if (!hasPipe) return null
  // A trailing unescaped pipe already closed the last cell.
  if (cell || row[row.length - 1] !== '|') cells.push(cell.trim())
  return cells
}

export function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = []
  const lines = text.split('\n')
  let list: { ordered: boolean; items: string[] } | null = null
  let para: string[] = []
  const flush = () => {
    if (para.length) blocks.push(<p key={blocks.length}>{inline(para.join(' '))}</p>)
    para = []
    if (list) {
      const items = list.items.map((it, j) => <li key={j}>{inline(it)}</li>)
      blocks.push(list.ordered ? <ol key={blocks.length}>{items}</ol> : <ul key={blocks.length}>{items}</ul>)
      list = null
    }
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trimEnd()
    const b = line.match(/^\s*[-*•]\s+(.*)/), n = line.match(/^\s*\d+[.)]\s+(.*)/), h = line.match(/^#{1,4}\s+(.*)/)
    const fence = line.match(/^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/)
    if (fence) {
      flush()
      const marker = fence[1]
      const close = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}\\s*$`)
      const code: string[] = []
      while (++i < lines.length && !close.test(lines[i])) code.push(lines[i])
      blocks.push(<pre key={blocks.length}><code>{code.join('\n')}</code></pre>)
    } else if (b || n) {
      if (para.length) { blocks.push(<p key={blocks.length}>{inline(para.join(' '))}</p>); para = [] }
      const ordered = !!n
      if (!list || list.ordered !== ordered) { flush(); list = { ordered, items: [] } }
      list.items.push((b ?? n)![1])
    } else if (h) {
      flush()
      blocks.push(<p key={blocks.length}><strong>{inline(h[1])}</strong></p>)
    } else if (!line.trim()) flush()
    else {
      const header = tableCells(line)
      const next = lines[i + 1]?.trim() ?? ''
      const delimiters = header?.length ? tableCells(next) ?? [next] : []
      if (header?.length && header.length === delimiters.length && delimiters.every((cell) => /^:?-+:?$/.test(cell))) {
        flush()
        const alignments = delimiters.map((cell) => cell.endsWith(':') ? (cell.startsWith(':') ? 'center' : 'right') : 'left')
        const rows: string[][] = []
        i++
        while (i + 1 < lines.length) {
          const row = tableCells(lines[i + 1])
          if (!row?.length) break
          rows.push(row)
          i++
        }
        blocks.push(
          <div key={blocks.length} className="markdown-table" tabIndex={0}>
            <table>
              <thead><tr>{header.map((cell, col) => <th key={col} scope="col" style={{ textAlign: alignments[col] }}>{inline(cell)}</th>)}</tr></thead>
              {rows.length > 0 && <tbody>{rows.map((row, rowIndex) => (
                <tr key={rowIndex}>{header.map((_, col) => <td key={col} style={{ textAlign: alignments[col] }}>{inline(row[col] ?? '')}</td>)}</tr>
              ))}</tbody>}
            </table>
          </div>,
        )
      } else {
        if (list) flush()
        para.push(line)
      }
    }
  }
  flush()
  return <div className="markdown">{blocks}</div>
}
