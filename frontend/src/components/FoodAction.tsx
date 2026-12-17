import type { ComponentProps } from 'react'
import { Icon, type IconName } from '../ui'

type Props = ComponentProps<'button'> & { icon: IconName; label: string; text?: boolean }

export default function FoodAction({ icon, label, text, className = '', type = 'button', ...props }: Props) {
  return <button type={type} className={`btn ${text ? 'food-action' : 'btn-icon'} ${className}`} aria-label={label} title={label} {...props}>
    <Icon name={icon} />{text && label}
  </button>
}
