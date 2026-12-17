import { useEffect, useId, useRef, type ReactNode } from 'react'
import { t } from './i18n'
import { createPortal } from 'react-dom'

// Lucide icons (ISC license), inlined as path data.
const PATHS: Record<string, string> = {
  home: 'M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z',
  calendar: 'M8 2v4M16 2v4M3 10h18M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z',
  flag: 'M4 22V15M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z',
  trophy: 'M6 9H4.5a2.5 2.5 0 0 1 0-5H6M18 9h1.5a2.5 2.5 0 0 0 0-5H18M4 22h16M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22M18 2H6v7a6 6 0 0 0 12 0V2z',
  message: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
  settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
  watch: 'M12 9v3l1.5 1.5M16.51 17.35l-.35 3.83a2 2 0 0 1-2 1.82H9.83a2 2 0 0 1-2-1.82l-.35-3.83m.01-10.7.35-3.83A2 2 0 0 1 9.83 1h4.35a2 2 0 0 1 2 1.82l.35 3.83M19 12a7 7 0 1 1-14 0 7 7 0 0 1 14 0z',
  refresh: 'M21 12a9 9 0 0 1-15.5 6.2L3 16M3 12a9 9 0 0 1 15.5-6.2L21 8M21 3v5h-5M3 21v-5h5',
  history: 'M3 12a9 9 0 1 1 2.6 6.4M3 4v8h8m1-5v5l3 2',
  plus: 'M12 5v14M5 12h14',
  chevronLeft: 'm15 18-6-6 6-6',
  pencil: 'm4 16 12-12a2.83 2.83 0 0 1 4 4L8 20l-5 1zM14 6l4 4',
  copy: 'M9 9h12v12H9zM15 6V3H3v12h3',
  transfer: 'M3 12h18m-6-6 6 6-6 6',
  barcode: 'M3 7V3h4m10 0h4v4M3 17v4h4m10 0h4v-4M6 8v8m3-8v8m4-8v8m2-8v8m3-8v8',
  target: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 12h.01',
  recipe: 'M6 15a5 5 0 1 1 2-9 4.5 4.5 0 0 1 8 0 5 5 0 1 1 2 9v6H6zM6 18h12',
  newFood: 'M12 8C3 3 0 13 6 20c2 2 4 0 6 0s3 2 5 0M12 8Q12 2 7 2M12 7q1-5 6-5-1 5-6 5M12 8q4-2 7 0M18 11v6m-3-3h6',
  utensils: 'M3 3v5a4 4 0 0 0 8 0V3M7 3v18M20 21V3c-3 1-5 5-5 10h5',
  x: 'M18 6 6 18M6 6l12 12',
  check: 'M20 6 9 17l-5-5',
  chevronDown: 'm6 9 6 6 6-6',
  chevronRight: 'm9 18 6-6-6-6',
  more: 'M12 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2zM19 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2zM5 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2z',
  heart: 'M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7z',
  activity: 'M22 12h-4l-3 9L9 3l-3 9H2',
  dumbbell: 'M14.4 14.4 9.6 9.6M18.66 21.51a2 2 0 1 1-2.83-2.83l-1.77 1.77a2 2 0 1 1-2.83-2.83l6.37-6.37a2 2 0 1 1 2.83 2.83l-1.77 1.77a2 2 0 1 1 2.83 2.83zM21.5 21.5l-1.4-1.4M3.9 3.9 2.5 2.5M6.4 12.77a2 2 0 1 1-2.83-2.83l1.77-1.77a2 2 0 1 1-2.83-2.83l2.83-2.83a2 2 0 1 1 2.83 2.83l1.77-1.77a2 2 0 1 1 2.83 2.83z',
  trash: 'M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2',
  external: 'M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6',
  search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.3-4.3',
  sun: 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41',
  moon: 'M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9z',
  send: 'm22 2-7 20-4-9-9-4zM22 2 11 13',
  zap: 'M13 2 3 14h9l-1 8 10-12h-9l1-8z',
  move: 'M8 2v4M16 2v4M3 10h18M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM10 16h4M12 14v4',
  skip: 'M5 4l10 8-10 8zM19 5v14',
  bluetooth: 'm7 7 10 10-5 5V2l5 5L7 17',
  upload: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12',
  user: 'M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z',
  alert: 'M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0zM12 9v4M12 17h.01',
  sparkles: 'M12 3l1.9 5.8L19.7 10.7l-5.8 1.9L12 18.4l-1.9-5.8L4.3 10.7l5.8-1.9zM5 3v4M19 17v4M3 5h4M17 19h4',
  eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  eyeOff: 'M9.88 9.88a3 3 0 1 0 4.24 4.24M10.73 5.08A10.4 10.4 0 0 1 12 5c6.5 0 10 7 10 7a13.2 13.2 0 0 1-1.67 2.68M6.61 6.61A13.5 13.5 0 0 0 2 12s3.5 7 10 7a9.7 9.7 0 0 0 5.39-1.61M2 2l20 20',
  download: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3',
  smartphone: 'M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zM12 18h.01',
  shield: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z',
  key: 'M2.59 18.41A2 2 0 0 0 2 19.83V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1h1a1 1 0 0 0 1-1v-1h1.17a2 2 0 0 0 1.41-.59l.81-.81A6.5 6.5 0 1 0 6.5 11.5zM16.5 7.5h.01',
  help: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3M12 17h.01',
  share: 'M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8M16 6l-4-4-4 4M12 2v13',
  link: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71',
}
export type IconName = keyof typeof PATHS

export function Icon({ name, size = 20, className, label }: { name: IconName; size?: number; className?: string; label?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75}
      strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden={label ? undefined : true}
      role={label ? 'img' : undefined} aria-label={label} style={{ flex: 'none' }}>
      <path d={PATHS[name]} />
    </svg>
  )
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
        <div className="sheet-header card-head">
          {heading !== undefined && <h2 id={labelId}>{heading}</h2>}
          {headerAction}
          <button className="btn btn-ghost btn-icon" onClick={onClose} aria-label={t('common.close')}><Icon name="x" /></button>
        </div>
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

export function StatTile({ label, value, unit, sub, tone }: { label: string; value: ReactNode; unit?: string; sub?: ReactNode; tone?: string }) {
  return (
    <div className="stat-tile">
      <div className="micro">{label}</div>
      <div className={`stat-value ${tone ?? ''}`}>{value}{unit && <small>{unit}</small>}</div>
      {sub && <div className="stat-sub">{sub}</div>}
    </div>
  )
}

export function Skeleton({ h = 20, w = '100%', style }: { h?: number; w?: number | string; style?: React.CSSProperties }) {
  return <div className="skeleton" style={{ height: h, width: w, ...style }} aria-hidden />
}

export function Empty({ icon, title, children }: { icon: IconName; title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <Icon name={icon} size={40} />
      <div style={{ fontWeight: 600, color: 'var(--text-2)' }}>{title}</div>
      {children && <div className="small" style={{ marginTop: 6 }}>{children}</div>}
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
