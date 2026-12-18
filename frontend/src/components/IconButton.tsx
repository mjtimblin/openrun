import type { ComponentProps } from 'react'
import { Icon, type IconName } from '../ui'

import { Button } from '../design'

type Props = ComponentProps<typeof Button> & { icon: IconName; label: string; text?: boolean }

export default function IconButton({ icon, label, text, className = '', type = 'button', ...props }: Props) {
  return <Button type={type} iconOnly={!text} className={className} aria-label={label} title={label} {...props}>
    <Icon name={icon} />{text && label}
  </Button>
}
