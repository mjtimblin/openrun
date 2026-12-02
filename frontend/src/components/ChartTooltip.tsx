import { useLayoutEffect, useRef, useState } from 'react'
import { DefaultTooltipContent, Tooltip, type TooltipContentProps, type TooltipProps, type TooltipValueType } from 'recharts'
import FloatingTip from './FloatingTip'

type ContentProps = TooltipContentProps<TooltipValueType, string | number>
type Props = Omit<TooltipProps<TooltipValueType, string | number>, 'content'> & {
  show?: boolean
  content?: (props: ContentProps) => React.ReactNode
}

function Content({ data, render, show }: { data: ContentProps; render: Props['content']; show: boolean }) {
  const marker = useRef<HTMLSpanElement>(null)
  const [anchor, setAnchor] = useState<Element | null>(null)
  const [interacting, setInteracting] = useState(false)
  useLayoutEffect(() => {
    const chart = marker.current?.closest('.recharts-wrapper')
    if (!chart) return
    setAnchor(chart)
    const enter = () => setInteracting(true)
    const leave = () => setInteracting(chart.matches(':focus-within'))
    const blur = (event: Event) => {
      const next = (event as FocusEvent).relatedTarget
      setInteracting((next instanceof Node && chart.contains(next)) || chart.matches(':hover'))
    }
    setInteracting(chart.matches(':hover, :focus-within'))
    chart.addEventListener('mouseenter', enter)
    chart.addEventListener('focusin', enter)
    chart.addEventListener('touchstart', enter, { passive: true })
    chart.addEventListener('mouseleave', leave)
    chart.addEventListener('focusout', blur)
    return () => {
      chart.removeEventListener('mouseenter', enter)
      chart.removeEventListener('focusin', enter)
      chart.removeEventListener('touchstart', enter)
      chart.removeEventListener('mouseleave', leave)
      chart.removeEventListener('focusout', blur)
    }
  }, [])
  return <>
    <span ref={marker} />
    {show && interacting && anchor && data.active && data.payload.length > 0 && data.coordinate && (
      <FloatingTip anchor={anchor} x={data.coordinate.x} y={data.coordinate.y}>
        {render ? render(data) : <DefaultTooltipContent {...data} />}
      </FloatingTip>
    )}
  </>
}

export default function ChartTooltip({ show = true, content, ...props }: Props) {
  return <Tooltip {...props} isAnimationActive={false}
    wrapperStyle={{ transform: 'none', inset: 0, width: 0, height: 0 }}
    content={(data) => <Content data={data} render={content} show={show} />} />
}
