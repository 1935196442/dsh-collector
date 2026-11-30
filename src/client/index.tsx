/**
 * 采集插件 Browser 半侧：三处挂载点
 * 1. plugins.row.config —— 插件页里的行配置卡片；
 * 2. main —— 主面板“采集台”；
 * 3. sidebar.panellist —— 左侧栏入口（同一 id 寻址 main 面板）。
 */

import { ConfigCard, CONFIG_CSS } from './config-card.tsx'
import { CollectorDashboard, CollectorIcon, DASHBOARD_CSS } from './dashboard.tsx'
import {
  BROWSE_CSS,
  DataBrowse,
  candleColor,
  candleTone,
  computeRange,
  pctChange,
  toFiniteNumber,
} from './data-browse.tsx'
import { NS, en, getTranslate, setTranslate, zh, type Translate } from './locales.ts'

interface Slots {
  inject(name: string, factory: () => unknown): unknown
  register(options: Record<string, unknown>, component: unknown): unknown
}

interface LocaleService {
  register?: (ns: string, dictionaries: Record<string, Record<string, string>>) => () => void
  bind?: (ns: string) => Translate
}

interface ClientCtx {
  locale?: LocaleService
  slots: Slots
  effect?: (factory: () => () => void, label?: string) => void
  get?: (name: string) => unknown
  connection?: { rpc?: unknown }
}

export const name = 'dsh-collector-client'
export const inject = ['slots', 'locale', 'connection']

// 供渲染冒烟与静态预览直接挂载；正式使用仍由 slot 渲染器调用。
export { CollectorDashboard, DASHBOARD_CSS } from './dashboard.tsx'
export { ConfigCard, CONFIG_CSS } from './config-card.tsx'
export {
  DataBrowse,
  BROWSE_CSS,
  candleColor,
  candleTone,
  computeRange,
  pctChange,
  toFiniteNumber,
} from './data-browse.tsx'
export { zh, en } from './locales.ts'

export function apply(ctx: ClientCtx): void {
  const locale = ctx.locale
  if (locale?.bind) {
    try {
      setTranslate(locale.bind(NS))
    } catch {
      // 绑定失败时保留内置字典，页面仍可读。
    }
  }
  if (locale?.register && ctx.effect) {
    ctx.effect(() => {
      try {
        return locale.register!(NS, { zh, en })
      } catch {
        return () => {}
      }
    }, 'collector: dictionaries')
  }

  if (ctx.effect) {
    ctx.effect(() => {
      const style = document.createElement('style')
      style.dataset.plugin = 'dsh-collector'
      style.textContent = `${CONFIG_CSS}\n${DASHBOARD_CSS}\n${BROWSE_CSS}`
      document.head.append(style)
      return () => { style.remove() }
    }, 'collector: styles')
  }

  const connection = ctx.get?.('connection') ?? ctx.connection
  const rpc = (connection as { rpc?: unknown } | undefined)?.rpc
  const t = (): Translate => getTranslate()

  ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
    name: 'plugins.row.config',
    key: 'dsh-collector#collector',
    locale: NS,
  }, ConfigCard))

  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: 'collector',
    locale: NS,
    inject: () => ({ rpc }),
  }, CollectorDashboard))

  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: 'collector',
    order: 30,
    locale: NS,
    label: () => t()('panelLabel'),
  }, CollectorIcon))
}
