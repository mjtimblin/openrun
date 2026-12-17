import type { ComponentProps } from 'react'
import { Icon, type IconName } from '../ui'

type Props = ComponentProps<'button'> & { icon: IconName; label: string }

export default function FoodAction({ icon, label, className = '', type = 'button', ...props }: Props) {
  return <button type={type} className={`btn btn-icon ${className}`} aria-label={label} title={label} {...props}>
    <Icon name={icon} />
  </button>
}
