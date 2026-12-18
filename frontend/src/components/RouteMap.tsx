import { GPUInitializationError, LngLatBounds, Map, Marker, MercatorCoordinate, NavigationControl, setWorkerUrl } from 'maplibre-gl'
import 'maplibre-gl/dist/maplibre-gl.css'
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url'
import { useEffect, useMemo, useRef, useState } from 'react'
import { t } from '../i18n'

setWorkerUrl(workerUrl)

const lightStyle = import.meta.env.VITE_MAP_STYLE_LIGHT || '/maps/styles/positron.json'
const darkStyle = import.meta.env.VITE_MAP_STYLE_DARK || '/maps/styles/dark.json'
type Point = [number, number]
const lngLat = ([lat, lon]: Point): Point => [lon, lat]

// Route on an OpenStreetMap base map. `coords` are [lat, lon]; `marks` are labelled points
// (km markers, start/finish). `highlight` is an index into coords drawn as a moving dot.
export type Mark = { at: [number, number]; label: string; kind?: 'start' | 'finish' | 'km' }

const EMPTY_MARKS: Mark[] = []

// Keep chart tracking usable even without WebGL or a reachable style server.
function RoutePreview({ coords, highlight, height }: { coords: Point[]; highlight?: number | null; height: number }) {
  const { points, line, viewBox, radius } = useMemo(() => {
    const points = coords.map(p => MercatorCoordinate.fromLngLat(lngLat(p)))
    const bounds = points.reduce((b, { x, y }) => ({
      left: Math.min(b.left, x), right: Math.max(b.right, x), top: Math.min(b.top, y), bottom: Math.max(b.bottom, y),
    }), { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity })
    const width = bounds.right - bounds.left, depth = bounds.bottom - bounds.top
    const pad = Math.max(width, depth, 1e-8) * 0.08
    const viewBox = `${bounds.left - pad} ${bounds.top - pad} ${width + 2 * pad} ${depth + 2 * pad}`
    return { points, line: points.map(p => `${p.x},${p.y}`).join(' '), viewBox, radius: pad / 2 }
  }, [coords])
  const point = highlight == null ? null : points[highlight]
  return <svg className="routemap" height={height} role="img" aria-label={t('map.routeMap')} viewBox={viewBox}>
    <polyline fill="none" stroke="var(--accent)" strokeWidth={4} vectorEffect="non-scaling-stroke" points={line} />
    {point && <circle cx={point.x} cy={point.y} r={radius} fill="var(--text)" />}
  </svg>
}

export default function RouteMap({ coords, marks = EMPTY_MARKS, highlight, height = 280 }: {
  coords: [number, number][]; marks?: Mark[]; highlight?: number | null; height?: number
}) {
  const el = useRef<HTMLDivElement>(null)
  const map = useRef<Map | null>(null)
  const dot = useRef<Marker | null>(null)
  const [preview, setPreview] = useState(false)

  useEffect(() => {
    if (!el.current || coords.length < 2 || preview) return
    const coordinates = coords.map(lngLat)
    const bounds = new LngLatBounds()
    for (const p of coordinates) bounds.extend(p)
    const root = document.documentElement
    const theme = () => getComputedStyle(root).colorScheme
    let current = theme()
    let m: Map
    try {
      m = new Map({
        container: el.current, style: current === 'dark' ? darkStyle : lightStyle,
        // MapLibre requires an absolute sprite URL, including on theme changes.
        transformStyle: (_, style) => {
          if (typeof style.sprite !== 'string' || !style.sprite.startsWith('/maps/sprites/')) return style
          return { ...style, sprite: new URL(style.sprite, window.location.origin).href }
        },
        bounds, fitBoundsOptions: { padding: { top: 24, bottom: 44, left: 40, right: 48 }, maxZoom: 18 },
        scrollZoom: false, dragRotate: false, touchPitch: false, maxPitch: 0,
        attributionControl: { compact: false },
      })
    } catch (error) {
      if (!(error instanceof GPUInitializationError)) throw error
      const frame = requestAnimationFrame(() => setPreview(true))
      return () => cancelAnimationFrame(frame)
    }
    map.current = m
    m.touchZoomRotate.disableRotation()
    m.keyboard.disableRotation()
    m.addControl(new NavigationControl({ showCompass: false }), 'top-right')
    m.on('error', () => { if (!m.getStyle()) setPreview(true) })
    m.on('style.load', () => {
      if (m.getSource('openrun-route')) return
      m.addSource('openrun-route', { type: 'geojson', data: { type: 'LineString', coordinates } })
      m.addLayer({ id: 'openrun-route', type: 'line', source: 'openrun-route',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': getComputedStyle(root).getPropertyValue('--accent').trim(), 'line-width': 4 },
      })
    })
    for (const k of marks) {
      const element = document.createElement('div')
      element.className = k.kind === 'km' ? 'map-km' : 'map-pin'
      element.textContent = k.label
      new Marker({ element }).setLngLat(lngLat(k.at)).addTo(m)
    }
    const updateTheme = () => {
      if (theme() === current) return
      current = theme()
      m.setStyle(current === 'dark' ? darkStyle : lightStyle, { diff: false })
    }
    const observer = new MutationObserver(updateTheme)
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] })
    const system = window.matchMedia('(prefers-color-scheme: dark)')
    system.addEventListener('change', updateTheme)
    return () => {
      system.removeEventListener('change', updateTheme)
      observer.disconnect()
      m.remove()
      map.current = null
      dot.current = null
    }
  }, [coords, marks, preview])

  useEffect(() => {
    const m = map.current
    if (!m) return
    if (highlight == null || !coords[highlight]) { dot.current?.remove(); dot.current = null; return }
    const position = lngLat(coords[highlight])
    if (!dot.current) {
      const element = document.createElement('div')
      element.className = 'map-highlight'
      dot.current = new Marker({ element }).setLngLat(position).addTo(m)
    } else dot.current.setLngLat(position)
  }, [highlight, coords, marks])

  if (coords.length < 2) return null
  if (preview) return <RoutePreview coords={coords} highlight={highlight} height={height} />
  return <div ref={el} className="routemap" style={{ height }} role="region" aria-label={t('map.routeMap')} />
}
