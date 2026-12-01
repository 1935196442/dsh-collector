/**
 * Canvas 绘图：K 线 / 折线 / 迷你线。
 *
 * 全部空安全：无 canvas、无 2d 上下文、桩环境缺方法时静默跳过，不影响页面其余部分。
 * 不引入任何图表库。
 */

import { useEffect, useRef } from 'react'
import {
  CANDLE_DOWN_COLOR, CANDLE_UP_COLOR, candleTone, computeRange, fmtNumber, fmtShort, pctChange,
  type Candle, type SeriesPoint,
} from './model.ts'

interface PreparedCanvas {
  ctx: CanvasRenderingContext2D
  width: number
  height: number
  dpr: number
}

function prepareCanvas(
  canvas: HTMLCanvasElement | null,
  fallbackWidth: number,
  height: number,
): PreparedCanvas | null {
  if (!canvas) return null
  if (typeof canvas.getContext !== 'function') return null
  let ctx: CanvasRenderingContext2D | null
  try {
    ctx = canvas.getContext('2d')
  } catch {
    return null
  }
  if (!ctx || typeof ctx !== 'object') return null

  const measured = typeof canvas.clientWidth === 'number' && canvas.clientWidth > 0
    ? canvas.clientWidth
    : fallbackWidth
  const width = Number.isFinite(measured) && measured > 0 ? Math.floor(measured) : fallbackWidth
  const dpr = typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
    ? Math.min(2, window.devicePixelRatio)
    : 1

  try {
    canvas.width = Math.floor(width * dpr)
    canvas.height = Math.floor(height * dpr)
    if (typeof canvas.style === 'object' && canvas.style !== null) {
      canvas.style.width = `${width}px`
      canvas.style.height = `${height}px`
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width, height)
  } catch {
    return null
  }
  return { ctx, width, height, dpr }
}

// ---- K 线 -------------------------------------------------------------------

function drawCandles(ctx: CanvasRenderingContext2D, candles: Candle[], width: number, height: number): void {
  const range = computeRange(candles.map(c => Math.max(c.high, c.low)))
  if (!range) return

  const padTop = 18
  const padBottom = 22
  const padX = 10
  const plotW = Math.max(1, width - padX * 2)
  const plotH = Math.max(1, height - padTop - padBottom)
  const span = range.max - range.min || 1
  const y = (value: number) => padTop + ((range.max - value) / span) * plotH

  const n = candles.length
  const slot = plotW / Math.max(1, n)
  const bodyW = Math.max(2, Math.min(14, slot * 0.6))

  let highest = -Infinity
  let lowest = Infinity
  const latest = candles[n - 1]

  candles.forEach((candle, index) => {
    if (candle.high > highest) highest = candle.high
    if (candle.low < lowest) lowest = candle.low
    const x = padX + slot * index + slot / 2
    const tone = candleTone(candle.open, candle.close)
    const color = tone === 'up' ? CANDLE_UP_COLOR : CANDLE_DOWN_COLOR
    try {
      ctx.strokeStyle = color
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(x, y(candle.high))
      ctx.lineTo(x, y(candle.low))
      ctx.stroke()

      const top = y(Math.max(candle.open, candle.close))
      const bottom = y(Math.min(candle.open, candle.close))
      ctx.fillStyle = color
      ctx.fillRect(x - bodyW / 2, top, bodyW, Math.max(1, bottom - top))
    } catch {
      // 桩环境缺少 2d 方法时静默跳过，不影响页面其余部分。
    }
  })

  // 顶部标注：最高、最低、最新收盘。
  try {
    ctx.font = '10px ui-monospace, Menlo, Consolas, monospace'
    ctx.fillStyle = 'rgba(127,127,137,.85)'
    ctx.fillText(`H ${fmtNumber(highest)}`, padX, 12)
    ctx.fillText(`L ${fmtNumber(lowest)}`, padX + plotW * 0.32, 12)
    ctx.fillText(`C ${fmtNumber(latest.close)}`, padX + plotW * 0.62, 12)

    // 时间轴刻度：首、中、尾三根。
    ctx.fillStyle = 'rgba(127,127,137,.6)'
    const tickIndexes = n <= 1 ? [0] : [0, Math.floor(n / 2), n - 1]
    for (const index of tickIndexes) {
      const x = padX + slot * index + slot / 2
      ctx.fillText(fmtShort(candles[index].time), Math.min(x - 24, width - 56), height - 6)
    }
  } catch {
    // 文本绘制在桩环境可能不可用，忽略。
  }
}

// ---- 折线 -------------------------------------------------------------------

function drawLine(ctx: CanvasRenderingContext2D, points: SeriesPoint[], width: number, height: number, color: string): void {
  const range = computeRange(points.map(p => p.value))
  if (!range) return
  const padTop = 10
  const padBottom = 16
  const padX = 8
  const plotW = Math.max(1, width - padX * 2)
  const plotH = Math.max(1, height - padTop - padBottom)
  const span = range.max - range.min || 1
  const x = (index: number) => padX + (points.length === 1 ? plotW / 2 : (index / (points.length - 1)) * plotW)
  const y = (value: number) => padTop + ((range.max - value) / span) * plotH

  try {
    ctx.strokeStyle = color
    ctx.lineWidth = 1.6
    ctx.beginPath()
    points.forEach((point, index) => {
      if (index === 0) ctx.moveTo(x(index), y(point.value))
      else ctx.lineTo(x(index), y(point.value))
    })
    ctx.stroke()
    const last = points[points.length - 1]
    ctx.fillStyle = color
    ctx.beginPath()
    ctx.arc(x(points.length - 1), y(last.value), 3, 0, Math.PI * 2)
    ctx.fill()
  } catch {
    // 桩环境跳过。
  }
}

// ---- 组件 -------------------------------------------------------------------

export function CandleChart({ candles }: { candles: Candle[] }) {
  const ref = useRef<HTMLCanvasElement | null>(null)
  useEffect(() => {
    const prepared = prepareCanvas(ref.current, 680, 220)
    if (!prepared) return
    drawCandles(prepared.ctx, candles, prepared.width, prepared.height)
  }, [candles])
  if (candles.length === 0) return null
  return <canvas ref={ref} className="browse-canvas" data-kind="candles" aria-label="candles" />
}

export function LineChart({ points, color }: { points: SeriesPoint[]; color: string }) {
  const ref = useRef<HTMLCanvasElement | null>(null)
  useEffect(() => {
    const prepared = prepareCanvas(ref.current, 680, 160)
    if (!prepared) return
    drawLine(prepared.ctx, points, prepared.width, prepared.height, color)
  }, [points, color])
  if (points.length === 0) return null
  return <canvas ref={ref} className="browse-canvas browse-canvas-line" data-kind="line" aria-label="line" />
}

export function Sparkline({ points }: { points: SeriesPoint[] }) {
  const ref = useRef<HTMLCanvasElement | null>(null)
  useEffect(() => {
    const prepared = prepareCanvas(ref.current, 96, 28)
    if (!prepared) return
    const last = points[points.length - 1]?.value ?? null
    const first = points[0]?.value ?? null
    const change = pctChange(last, first)
    const color = change === null
      ? 'rgba(127,127,137,.7)'
      : change >= 0 ? CANDLE_UP_COLOR : CANDLE_DOWN_COLOR
    drawLine(prepared.ctx, points, prepared.width, prepared.height, color)
  }, [points])
  if (points.length === 0) return null
  return <canvas ref={ref} className="browse-spark" data-kind="sparkline" aria-label="sparkline" />
}
