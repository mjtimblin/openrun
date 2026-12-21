import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

/** Position an overlay in viewport coordinates without widening the page or a scrolling sheet. */
export default function FloatingTip({ anchor, x, y, relativeX, children, id }: {
  id?: string
  anchor: Element; x: number; y: number; relativeX?: boolean; children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const tip = ref.current!
    const sheet = anchor.closest('.sheet-body')
    const viewport = window.visualViewport
    const place = () => {
      const rect = anchor.getBoundingClientRect()
      const region = sheet?.getBoundingClientRect()
      const vx = viewport?.offsetLeft ?? 0, vy = viewport?.offsetTop ?? 0
      const left = Math.max(vx, region?.left ?? vx) + 8
      const right = Math.min(vx + (viewport?.width ?? document.documentElement.clientWidth), region?.right ?? Infinity) - 8
      const top = Math.max(vy, region?.top ?? vy) + 8
      const bottom = Math.min(vy + (viewport?.height ?? document.documentElement.clientHeight), region?.bottom ?? Infinity) - 8
      if (right <= left || bottom <= top || rect.bottom <= top || rect.top >= bottom) {
        tip.style.visibility = 'hidden'
        return
      }
      tip.style.maxWidth = `${Math.min(280, right - left)}px`
      tip.style.maxHeight = `${bottom - top}px`
      const { width, height } = tip.getBoundingClientRect()
      const px = rect.left + (relativeX ? rect.width * x : x), py = Math.max(top, Math.min(rect.top + y, bottom))
      const preferredX = id ? px - width / 2 : px + 10 + width <= right ? px + 10 : px - width - 10
      const above = (id ? rect.top - 4 : py - 10) - height
      const preferredY = above >= top ? above : id ? rect.bottom + 4 : py + 10
      tip.style.left = `${Math.max(left, Math.min(preferredX, right - width))}px`
      tip.style.top = `${Math.max(top, Math.min(preferredY, bottom - height))}px`
      tip.style.visibility = 'visible'
    }
    place()
    window.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
    viewport?.addEventListener('resize', place)
    viewport?.addEventListener('scroll', place)
    return () => {
      window.removeEventListener('scroll', place, true)
      window.removeEventListener('resize', place)
      viewport?.removeEventListener('resize', place)
      viewport?.removeEventListener('scroll', place)
    }
  }, [anchor, x, y, relativeX, children, id])

  return createPortal(<div className="floating-tip-layer"><div className="floating-tip" id={id} ref={ref} role="tooltip">{children}</div></div>, document.body)
}
