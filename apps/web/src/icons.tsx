import { Icon, addCollection } from '@iconify/react'
import lucideIcons from 'virtual:iconify-lucide'

// Register used Iconify Lucide subset locally at build/dev time so all icons from
// icon-sets.iconify.design render synchronously offline with minimal bundle size.
addCollection(lucideIcons)

export function UiIcon({
  icon,
  size = 16,
  className,
  style,
}: {
  icon: string
  size?: number
  className?: string
  style?: React.CSSProperties
}) {
  return (
    <Icon
      icon={icon.includes(':') ? icon : `lucide:${icon}`}
      width={size}
      height={size}
      className={className}
      style={style}
      aria-hidden="true"
    />
  )
}
