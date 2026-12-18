import type { ComponentProps, ElementType } from 'react'
import BootstrapButton from 'react-bootstrap/Button'
import Badge from 'react-bootstrap/Badge'
import BootstrapStack from 'react-bootstrap/Stack'

export { default as Card } from 'react-bootstrap/Card'
export { default as CardHeader } from 'react-bootstrap/CardHeader'
export { default as Field } from 'react-bootstrap/FormLabel'
export { default as Stack } from 'react-bootstrap/Stack'

export function Inline<T extends ElementType = 'div'>({ as, ...props }: { as?: T } & ComponentProps<T>) {
  return <BootstrapStack as={as} direction="horizontal" {...props} />
}

export function Chip(props: ComponentProps<'span'>) {
  return <Badge bg="" bsPrefix="chip" {...props} />
}

export function Meter({ percent, color, className = '' }: { percent: number; color?: string; className?: string }) {
  const width = Math.max(0, Math.min(100, percent))
  return <div className={`progress ${className}`} aria-hidden><span style={{ width: `${width}%`, background: color }} /></div>
}

type Action = {
  variant?: 'secondary' | 'primary' | 'ghost' | 'danger'
  size?: 'sm'
  iconOnly?: boolean
}

export function Button({ variant = 'secondary', iconOnly, className = '', ...props }: Action & ComponentProps<'button'>) {
  return <BootstrapButton variant={variant} className={iconOnly ? `btn-icon ${className}` : className} {...props} />
}

// Navigation stays a native link (including open-in-new-tab and hash navigation).
export function ButtonLink({ variant = 'secondary', iconOnly, size, className = '', ...props }: Action & ComponentProps<'a'>) {
  return <a className={`btn btn-${variant}${iconOnly ? ' btn-icon' : ''}${size ? ' btn-sm' : ''} ${className}`} {...props} />
}
