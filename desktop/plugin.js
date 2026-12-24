/**
 * ACCTOKEN 用量 —— 桌面插件
 * 状态栏芯片（余额 + 今日花费）+ 详情页（/acctoken-usage）。
 * 数据来自插件后端 GET /api/plugins/acctoken-usage/summary（ctx.rest）。
 */

import { ROUTES_AREA, SIDEBAR_NAV_AREA, host, useQuery } from '@hermes/plugin-sdk'
import { jsx, jsxs } from 'react/jsx-runtime'

const ID = 'acctoken-usage'
const REFETCH_MS = 5 * 60 * 1000

// ---------------------------------------------------------------------------
// formatting
// ---------------------------------------------------------------------------
function num(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function fmtMoney(v, digits = 2) {
  const n = num(v)
  return n === null ? '—' : `¥${n.toFixed(digits)}`
}

function fmtTokens(v) {
  const n = num(v)
  if (n === null) return '—'
  if (n >= 1e8) return `${(n / 1e8).toFixed(2)} 亿`
  if (n >= 1e4) return `${(n / 1e4).toFixed(1)} 万`
  return String(Math.round(n))
}

function fmtClock(ts) {
  const n = num(ts)
  if (n === null) return ''
  return new Date(n * 1000).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}

const SOURCE_LABEL = {
  snapshot: '平台精确',
  estimate: '本地估算',
  none: '无数据',
}

// 今日花费：后端已决定 cost/source（快照覆盖全天 → snapshot，否则估算）
function todayCost(data) {
  if (!data || !data.ok) return { value: null, source: 'none' }
  const t = data.today || {}
  const value = num(t.cost)
  if (value !== null) return { value, source: t.source || 'none' }
  const est = num(t.estimate)
  if (est !== null) return { value: est, source: 'estimate' }
  return { value: null, source: 'none' }
}

function todayHint(data, t) {
  if (!data || !data.ok) return ''
  const parts = [SOURCE_LABEL[t.source] || t.source]
  const t0 = data.today || {}
  if (t0.snapshot_cost !== null && t0.snapshot_cost !== undefined && t.source !== 'snapshot') {
    parts.push(`平台快照 ${fmtMoney(t0.snapshot_cost)}（自 ${t0.snapshot_since || '?'} 起）`)
  }
  if (t0.tokens) parts.push(`${fmtTokens(t0.tokens)} tokens · ${t0.calls} 次`)
  return parts.filter(Boolean).join(' · ')
}

function useSummary(fetchSummary) {
  return useQuery({
    queryKey: ['acctoken-usage', 'summary'],
    queryFn: () => fetchSummary(),
    refetchInterval: REFETCH_MS,
    staleTime: 60 * 1000,
  })
}

// ---------------------------------------------------------------------------
// status bar chip
// ---------------------------------------------------------------------------
function Chip({ fetchSummary }) {
  const { data, error } = useSummary(fetchSummary)
  const ok = data && data.ok

  if (error || (data && !data.ok)) {
    const msg = (data && data.error) || (error && error.message) || '加载失败'
    return jsx('span', {
      className: 'inline-flex h-full items-center px-1.5 text-[0.6875rem] text-(--ui-text-quaternary)',
      title: `ACCTOKEN：${msg}`,
      children: 'ACCTOKEN —',
    })
  }

  const t = todayCost(data)
  const todayLabel = t.value === null
    ? '今日 —'
    : `今日 ${t.source === 'estimate' ? '~' : ''}${fmtMoney(t.value)}`
  const label = ok ? `ACCTOKEN ${fmtMoney(data.balance)} · ${todayLabel}` : 'ACCTOKEN …'

  const title = ok
    ? [
        `ACCTOKEN 用量（${fmtClock(data.updated_at)} 更新）`,
        `可用额度 ${fmtMoney(data.balance)}　总额度 ${fmtMoney(data.limit)} · 已用 ${fmtMoney(data.used)}`,
        `今日 ${t.source === 'estimate' ? '~' : ''}${fmtMoney(t.value)}（${todayHint(data, t)}）`,
        `近 7 天 ${fmtMoney(data.week && data.week.cost)}（覆盖 ${(data.week && data.week.covered_days) || 0} 天）`,
        data.avg_daily ? `日均 ${fmtMoney(data.avg_daily)} · 预计可用 ${data.days_left ?? '—'} 天` : null,
        '点击查看详情',
      ].filter(Boolean).join('\n')
    : 'ACCTOKEN 用量'

  return jsx('button', {
    type: 'button',
    className: 'inline-flex h-full items-center gap-1 px-1.5 text-[0.6875rem] text-(--ui-text-tertiary) hover:bg-(--chrome-action-hover) hover:text-foreground transition-colors',
    title,
    'aria-label': title,
    onClick: () => host.navigate('/acctoken-usage'),
    children: label,
  })
}

// ---------------------------------------------------------------------------
// detail page
// ---------------------------------------------------------------------------
function Card({ title, children, hint }) {
  return jsxs('div', {
    className: 'rounded-lg border border-(--ui-stroke-secondary) p-4 flex flex-col gap-1',
    children: [
      jsx('div', { className: 'text-xs text-(--ui-text-tertiary)', children: title }),
      children,
      hint ? jsx('div', { className: 'text-[0.6875rem] text-(--ui-text-quaternary)', children: hint }) : null,
    ],
  })
}

function WeekBars({ week }) {
  const days = (week && week.days) || []
  const max = Math.max(0.01, ...days.map(d => num(d.cost) || 0))
  return jsx('div', {
    className: 'flex items-end gap-2 h-36 pt-2',
    children: days.map(d => {
      const cost = num(d.cost)
      const pct = cost === null ? 0 : Math.max(2, Math.round((cost / max) * 100))
      return jsxs('div', {
        className: 'flex-1 h-full flex flex-col items-center justify-end gap-1',
        children: [
          jsx('div', {
            className: 'text-[0.625rem] text-(--ui-text-quaternary)',
            children: cost === null ? '' : fmtMoney(cost),
          }),
          jsx('div', {
            className: 'w-full rounded-t',
            style: {
              height: `${pct}%`,
              backgroundColor: d.source === 'snapshot' ? 'var(--ui-accent)' : 'var(--ui-accent)',
              opacity: d.source === 'none' ? 0.15 : d.source === 'estimate' ? 0.45 : 0.8,
            },
            title: `${d.date} ${fmtMoney(cost)}（${SOURCE_LABEL[d.source] || d.source}）`,
          }),
          jsxs('div', {
            className: 'text-[0.625rem] text-(--ui-text-quaternary) flex flex-col items-center',
            children: [
              jsx('span', { children: `${d.day}` }),
              jsx('span', { children: d.label.replace('周', '') }),
            ],
          }),
        ],
      })
    }),
  })
}

function ModelList({ models }) {
  if (!models || !models.length) {
    return jsx('div', { className: 'text-xs text-(--ui-text-quaternary)', children: '近 7 天没有本地用量记录' })
  }
  return jsxs('div', {
    className: 'flex flex-col gap-2',
    children: models.map(m => jsxs('div', {
      className: 'flex flex-col gap-1',
      children: [
        jsxs('div', {
          className: 'flex items-center justify-between text-xs',
          children: [
            jsx('span', { className: 'font-medium', children: m.model }),
            jsx('span', { className: 'text-(--ui-text-tertiary)', children: `${fmtMoney(m.cost)} · ${(m.share * 100).toFixed(1)}%` }),
          ],
        }),
        jsx('div', {
          className: 'h-1.5 w-full rounded-full bg-(--ui-stroke-secondary) overflow-hidden',
          children: jsx('div', {
            className: 'h-full rounded-full',
            style: { width: `${Math.max(1, Math.round(m.share * 100))}%`, backgroundColor: 'var(--ui-accent)' },
          }),
        }),
        jsx('div', {
          className: 'text-[0.6875rem] text-(--ui-text-quaternary)',
          children: `${fmtTokens(m.tokens)} tokens · ${m.calls} 次调用`,
        }),
      ],
    })),
  })
}

function UsagePage({ fetchSummary }) {
  const { data, error, isLoading, refetch, isFetching } = useSummary(fetchSummary)

  if (isLoading && !data) {
    return jsx('div', { className: 'p-6 text-sm text-(--ui-text-tertiary)', children: '正在加载 ACCTOKEN 用量…' })
  }
  if (error || (data && !data.ok)) {
    const msg = (data && data.error) || (error && error.message) || '未知错误'
    return jsxs('div', {
      className: 'p-6 flex flex-col gap-3 text-sm',
      children: [
        jsx('div', { className: 'font-medium', children: 'ACCTOKEN 用量' }),
        jsx('div', { className: 'text-(--ui-text-tertiary)', children: `加载失败：${msg}` }),
        jsx('button', {
          type: 'button',
          className: 'self-start rounded border border-(--ui-stroke-secondary) px-2 py-1 text-xs hover:bg-(--chrome-action-hover)',
          onClick: () => refetch(),
          children: '重试',
        }),
      ],
    })
  }

  const t = todayCost(data)
  const week = data.week || {}
  const daysLeft = data.days_left

  return jsxs('div', {
    className: 'p-6 flex flex-col gap-4 max-w-3xl',
    children: [
      jsxs('div', {
        className: 'flex items-center justify-between',
        children: [
          jsxs('div', {
            className: 'flex flex-col',
            children: [
              jsx('div', { className: 'text-base font-medium', children: 'ACCTOKEN 用量' }),
              jsx('div', {
                className: 'text-xs text-(--ui-text-quaternary)',
                children: `更新于 ${fmtClock(data.updated_at)}${isFetching ? ' · 刷新中…' : ''}`,
              }),
            ],
          }),
          jsx('button', {
            type: 'button',
            className: 'rounded border border-(--ui-stroke-secondary) px-2 py-1 text-xs hover:bg-(--chrome-action-hover)',
            onClick: () => refetch(),
            children: '刷新',
          }),
        ],
      }),

      jsxs('div', {
        className: 'grid grid-cols-3 gap-3',
        children: [
          jsx(Card, {
            title: '可用额度',
            children: jsx('div', { className: 'text-2xl font-semibold', children: fmtMoney(data.balance) }),
            hint: `总额度 ${fmtMoney(data.limit)} · 已用 ${fmtMoney(data.used)}`,
          }),
          jsx(Card, {
            title: '今日花费',
            children: jsx('div', {
              className: 'text-2xl font-semibold',
              children: `${t.source === 'estimate' ? '~' : ''}${fmtMoney(t.value)}`,
            }),
            hint: todayHint(data, t),
          }),
          jsx(Card, {
            title: '近 7 天花费',
            children: jsx('div', { className: 'text-2xl font-semibold', children: fmtMoney(week.cost) }),
            hint: data.avg_daily
              ? `日均 ${fmtMoney(data.avg_daily)} · 预计可用 ${daysLeft ?? '—'} 天`
              : `覆盖 ${week.covered_days || 0} 天`,
          }),
        ],
      }),

      jsx('div', {
        className: 'rounded-lg border border-(--ui-stroke-secondary) p-4 flex flex-col gap-2',
        children: jsxs('div', {
          className: 'flex flex-col gap-1',
          children: [
            jsx('div', { className: 'text-xs text-(--ui-text-tertiary)', children: '近 7 天（按天）' }),
            jsx(WeekBars, { week }),
            jsx('div', {
              className: 'text-[0.6875rem] text-(--ui-text-quaternary)',
              children: '实心 = 平台快照差分（精确）；半透明 = 本地 Hermes 用量估算',
            }),
          ],
        }),
      }),

      jsx('div', {
        className: 'rounded-lg border border-(--ui-stroke-secondary) p-4 flex flex-col gap-3',
        children: jsxs('div', {
          className: 'flex flex-col gap-3',
          children: [
            jsx('div', { className: 'text-xs text-(--ui-text-tertiary)', children: '按模型（近 7 天 · 本地估算）' }),
            jsx(ModelList, { models: data.models }),
          ],
        }),
      }),
    ],
  })
}

// ---------------------------------------------------------------------------
export default {
  id: ID,
  name: 'ACCTOKEN 用量',
  description: 'ACCTOKEN 中转站额度与用量：状态栏芯片 + 详情页',
  register(ctx) {
    const fetchSummary = () => ctx.rest('/summary')

    ctx.register({
      id: 'chip',
      area: 'statusBar.right',
      order: 136,
      render: () => jsx(Chip, { fetchSummary }),
    })

    ctx.register({
      id: 'page',
      area: ROUTES_AREA,
      data: { path: '/acctoken-usage' },
      render: () => jsx(UsagePage, { fetchSummary }),
    })

    ctx.register({
      id: 'nav',
      area: SIDEBAR_NAV_AREA,
      data: { path: '/acctoken-usage', label: 'ACCTOKEN 用量', codicon: 'credit-card' },
    })
  },
}
