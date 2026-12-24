/**
 * ACCTOKEN 用量 —— 桌面插件
 *  - 状态栏：会话 token 统计芯片（整合自 tokstat）+ ACCTOKEN 余额芯片
 *  - 详情页（/acctoken-usage）：额度、今日/近 7 天花费、按模型、当前会话
 *  - 数据来自插件后端 GET /api/plugins/acctoken-usage/summary（ctx.rest）
 *
 * Token 统计部分来自 tokstat（https://github.com/heerey525/tokstat，MIT，© heerey525）。
 */

import {
  ROUTES_AREA,
  SIDEBAR_NAV_AREA,
  host,
  useQuery,
  usePluginI18n,
  useValue,
  atom,
} from '@hermes/plugin-sdk'
import { jsx, jsxs } from 'react/jsx-runtime'
import { useEffect } from 'react'

const ID = 'acctoken-usage'
const REFETCH_MS = 5 * 60 * 1000

// ---------------------------------------------------------------------------
// formatting (acctoken)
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
    staleTime: 0,
  })
}

// ===========================================================================
// Token stat — integrated from tokstat (MIT, © heerey525)
// ===========================================================================
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 })
const exact = new Intl.NumberFormat('en-US')

function tnum(v) { return typeof v === 'number' && Number.isFinite(v) ? v : null }
function fmtExact(v) { return v === null ? '-' : exact.format(v) }
function fmtCompact(v) { return v === null ? '-' : compact.format(v) }

const STRINGS = {
  en: {
    token: {
      label: { total: 'Total', turn: 'Turn', last: 'Last', ctx: 'Context', cache: 'Cache' },
      tip: {
        total: (total, input, output) => `Total: ${total} (input ${input} / output ${output})`,
        turn: (total, input, output) => `This turn (running): ${total} (input ${input} / output ${output})`,
        last: (total, input, output) => `Last turn: ${total} (input ${input} / output ${output})`,
        cache: pct => `Cache hit: ${pct}% (higher means cheaper)`,
        ctx: pct => `Context used: ${pct}%`,
        model: name => `Model: ${name}`,
        legend: '"Turn" counts the reply currently generating; "Last" is the previous one.',
        idle: 'No usage reported yet for the focused session.',
      },
    },
  },
  zh: {
    token: {
      label: { total: '总量', turn: '本轮', last: '上轮', ctx: '上下文', cache: '缓存' },
      tip: {
        total: (total, input, output) => `总量：累计 ${total}（输入 ${input} / 输出 ${output}）`,
        turn: (total, input, output) => `本轮（进行中）：${total}（输入 ${input} / 输出 ${output}）`,
        last: (total, input, output) => `上轮：${total}（输入 ${input} / 输出 ${output}）`,
        cache: pct => `缓存命中：${pct}%（命中越多越省钱）`,
        ctx: pct => `上下文占用：${pct}%`,
        model: name => `模型：${name}`,
        legend: '「本轮」= 正在生成的这一回；「上轮」= 上一个回答',
        idle: '聚焦会话还没有上报用量。',
      },
    },
  },
}

// Normalize a usage source into { input, output, total, cacheHit, ctxPct, model }.
function normalize(usage) {
  if (!usage || typeof usage !== 'object') return null
  const input = tnum(usage.input) ?? tnum(usage.input_tokens)
  const output = tnum(usage.output) ?? tnum(usage.output_tokens)
  let total = tnum(usage.total) ?? tnum(usage.total_tokens)
  if (total === null && input !== null && output !== null) total = input + output
  let cacheHit = tnum(usage.cache_hit_pct)
  let ctxPct = tnum(usage.context_percent)
  const model = usage.model ?? ''
  if (cacheHit === null) {
    const cr = tnum(usage.cache_read_tokens), pr = tnum(usage.prompt_tokens)
    if (cr !== null && pr !== null && pr > 0) cacheHit = (cr / pr) * 100
  }
  if (ctxPct === null && tnum(usage.context_tokens) !== null && tnum(usage.context_length) !== null) {
    const u = usage.context_tokens, m = usage.context_length
    if (m > 0) ctxPct = (u / m) * 100
  }
  return { input, output, total, cacheHit, ctxPct, model }
}

function usageFromEvent(ev) {
  if (!ev || typeof ev !== 'object') return null
  const p = ev.payload ?? ev
  return normalize(p.usage ?? p)
}

function eventSid(ev) {
  return ev?.session_id ?? ev?.sessionId ?? null
}

function focusedKey() {
  return host.state.focusedStoredSessionId?.get?.() ?? host.state.focusedSessionId?.get?.() ?? null
}

const turnState = atom({
  sid: null,
  cumTotal: null,
  cumIn: null,
  cumOut: null,
  liveTotal: null,    // THIS turn, counting up while running
  liveIn: null,
  liveOut: null,
  lastDelta: null,    // previous turn (finalized at message.complete)
  lastDeltaIn: null,
  lastDeltaOut: null,
  cacheHit: null,
  ctxPct: null,
  model: '',
})

const prevBySession = new Map()
const turnBase = new Map()
const pendingBaseline = new Set()

function ingest(sid, snap, finalTurn) {
  if (!sid || !snap || snap.total === null) return
  if (pendingBaseline.has(sid)) {
    turnBase.set(sid, { input: snap.input ?? 0, output: snap.output ?? 0, total: snap.total })
    pendingBaseline.delete(sid)
  }
  const prev = prevBySession.get(sid)
  let finDelta = prev ? prev.finalizedDelta : null
  let finIn = prev ? prev.finalizedIn : null
  let finOut = prev ? prev.finalizedOut : null

  if (finalTurn) {
    const base = turnBase.get(sid) ?? prev
    if (base && snap.total >= base.total) {
      finDelta = snap.total - base.total
      finIn = (snap.input ?? 0) - (base.input ?? 0)
      finOut = (snap.output ?? 0) - (base.output ?? 0)
    }
    turnBase.delete(sid)
  }

  const entry = {
    input: snap.input ?? 0,
    output: snap.output ?? 0,
    total: snap.total,
    cacheHit: snap.cacheHit,
    ctxPct: snap.ctxPct,
    model: snap.model || (prev?.model || ''),
    finalizedDelta: finDelta,
    finalizedIn: finIn,
    finalizedOut: finOut,
  }
  prevBySession.set(sid, entry)
  if (prevBySession.size > 64) prevBySession.clear()

  if (sid === focusedKey()) {
    const cur = turnState.get()
    const base = turnBase.get(sid)
    turnState.set({
      sid,
      cumTotal: snap.total,
      cumIn: snap.input ?? null,
      cumOut: snap.output ?? null,
      liveTotal: base ? Math.max(0, snap.total - base.total) : null,
      liveIn: base ? Math.max(0, (snap.input ?? 0) - base.input) : null,
      liveOut: base ? Math.max(0, (snap.output ?? 0) - base.output) : null,
      lastDelta: finDelta,
      lastDeltaIn: finIn,
      lastDeltaOut: finOut,
      cacheHit: snap.cacheHit,
      ctxPct: snap.ctxPct,
      model: snap.model || cur.model || '',
    })
  }
}

function onMessageStart(ev) {
  const sid = eventSid(ev)
  if (!sid) return
  const prev = prevBySession.get(sid)
  const ts = turnState.get()
  if (prev) {
    turnBase.set(sid, { input: prev.input, output: prev.output, total: prev.total })
    pendingBaseline.delete(sid)
  } else if (sid === ts.sid && ts.cumTotal !== null) {
    turnBase.set(sid, { input: ts.cumIn ?? 0, output: ts.cumOut ?? 0, total: ts.cumTotal })
    pendingBaseline.delete(sid)
  } else {
    pendingBaseline.add(sid)
  }
  if (sid === focusedKey()) {
    const cur = turnState.get()
    turnState.set({ ...cur, liveTotal: 0, liveIn: 0, liveOut: 0 })
  }
}

function onMessageComplete(ev) {
  const sid = eventSid(ev)
  const snap = usageFromEvent(ev)
  if (snap && snap.total !== null) {
    ingest(sid, snap, true)
  } else {
    const prev = prevBySession.get(sid)
    if (prev) {
      ingest(sid, { total: prev.total, input: prev.input, output: prev.output, cacheHit: prev.cacheHit, ctxPct: prev.ctxPct, model: prev.model }, true)
    }
  }
}

function TokenStat() {
  const t = usePluginI18n(ID)
  const ts = useValue(turnState)
  const focusedRt = useValue(host.state.focusedSessionId)
  const focusedSt = useValue(host.state.focusedStoredSessionId)

  useEffect(() => {
    const offU = host.onEvent('session.usage', (ev) => {
      const snap = usageFromEvent(ev)
      if (snap) ingest(eventSid(ev), snap, false)
    })
    const offS = host.onEvent('message.start', onMessageStart)
    const offC = host.onEvent('message.complete', onMessageComplete)
    return () => { offU?.(); offS?.(); offC?.() }
  }, [])

  // Republish on focus change from the per-session map (no RPC in every build).
  const focusKey = focusedSt ?? focusedRt ?? null
  useEffect(() => {
    if (!focusKey) return
    const prev = prevBySession.get(focusKey)
    if (prev) {
      turnState.set({
        sid: focusKey,
        cumTotal: prev.total,
        cumIn: prev.input || null,
        cumOut: prev.output || null,
        liveTotal: null, liveIn: null, liveOut: null,
        lastDelta: prev.finalizedDelta,
        lastDeltaIn: prev.finalizedIn,
        lastDeltaOut: prev.finalizedOut,
        cacheHit: prev.cacheHit,
        ctxPct: prev.ctxPct,
        model: prev.model,
      })
    }
  }, [focusKey])

  const active = (ts.sid === focusedSt || ts.sid === focusedRt) && ts.cumTotal !== null

  // ── Label ──  Total · Turn(live) · Last · context% · cache%
  let label = `${t('token.label.total')} —`
  if (active) {
    const parts = [`${t('token.label.total')} ${fmtCompact(ts.cumTotal)}`]
    if (ts.liveTotal !== null) parts.push(`${t('token.label.turn')} ${fmtCompact(ts.liveTotal)}`)
    else if (ts.lastDelta !== null && ts.lastDelta > 0) parts.push(`${t('token.label.last')} ${fmtCompact(ts.lastDelta)}`)
    if (ts.ctxPct !== null) parts.push(`${t('token.label.ctx')} ${Math.round(ts.ctxPct)}%`)
    if (ts.cacheHit !== null) parts.push(`${t('token.label.cache')} ${Math.round(ts.cacheHit)}%`)
    label = parts.join(' · ')
  }

  // ── Tooltip ──
  let title
  if (active) {
    title = [
      t('token.tip.total', fmtExact(ts.cumTotal), fmtExact(ts.cumIn), fmtExact(ts.cumOut)),
      ts.liveTotal !== null
        ? t('token.tip.turn', fmtExact(ts.liveTotal), fmtExact(ts.liveIn), fmtExact(ts.liveOut))
        : null,
      ts.lastDelta !== null
        ? t('token.tip.last', fmtExact(ts.lastDelta), fmtExact(ts.lastDeltaIn), fmtExact(ts.lastDeltaOut))
        : null,
      ts.cacheHit !== null ? t('token.tip.cache', Math.round(ts.cacheHit)) : null,
      ts.ctxPct !== null ? t('token.tip.ctx', Math.round(ts.ctxPct)) : null,
      ts.model ? t('token.tip.model', ts.model) : null,
      t('token.tip.legend'),
    ].filter(l => l !== null).join('\n')
  } else {
    title = t('token.tip.idle')
  }

  return jsx('span', {
    className: 'inline-flex h-full items-center gap-1 px-1.5 text-[0.6875rem] text-(--ui-text-tertiary)',
    title,
    'aria-label': title,
    children: label,
  })
}

// ---------------------------------------------------------------------------
// ACCTOKEN status bar chip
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
// detail page — 布局用 inline style（不依赖 app 的 tailwind 类是否被编译）
// ---------------------------------------------------------------------------
const CARD = {
  borderRadius: 16,
  border: '1px solid var(--ui-stroke-secondary)',
  padding: 20,
  display: 'flex',
  flexDirection: 'column',
  gap: 12,
}
const DIVIDER = { height: 1, width: '100%', backgroundColor: 'var(--ui-stroke-secondary)', margin: '4px 0' }
const LABEL = { fontSize: 11, color: 'var(--ui-text-quaternary)' }
const BIG_NUM = { fontSize: 36, fontWeight: 600, lineHeight: 1.1, fontVariantNumeric: 'tabular-nums' }

function statCell(label, value, hint, size) {
  return jsxs('div', {
    style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 },
    children: [
      jsx('div', { style: LABEL, children: label }),
      jsx('div', {
        style: {
          fontSize: size || 18,
          fontWeight: 600,
          fontVariantNumeric: 'tabular-nums',
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        },
        children: value,
      }),
      hint ? jsx('div', { style: LABEL, children: hint }) : null,
    ],
  })
}

function WeekBars({ week }) {
  const days = (week && week.days) || []
  const max = Math.max(0.01, ...days.map(d => num(d.cost) || 0))
  const grid = [0.25, 0.5, 0.75, 1]
  return jsxs('div', {
    style: { position: 'relative', height: 200, width: '100%' },
    children: [
      ...grid.map(g => jsx('div', {
        key: `g${g}`,
        style: {
          position: 'absolute',
          left: 0,
          right: 0,
          bottom: `${g * 100}%`,
          borderTop: '1px dashed var(--ui-stroke-secondary)',
          opacity: 0.5,
        },
      })),
      jsx('div', {
        style: {
          position: 'relative',
          display: 'flex',
          alignItems: 'flex-end',
          justifyContent: 'space-around',
          gap: 12,
          height: '100%',
          paddingTop: 16,
        },
        children: days.map(d => {
          const cost = num(d.cost)
          const pct = cost === null ? 0 : Math.max(3, Math.round((cost / max) * 100))
          return jsxs('div', {
            style: { flex: 1, height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, minWidth: 0 },
            children: [
              jsx('div', {
                style: { flex: 1, width: '100%', display: 'flex', alignItems: 'flex-end', justifyContent: 'center', minHeight: 0 },
                children: jsx('div', {
                  style: {
                    width: 10,
                    borderRadius: '2px 2px 0 0',
                    height: `${pct}%`,
                    backgroundColor: 'var(--foreground)',
                    opacity: d.source === 'none' ? 0.12 : d.source === 'estimate' ? 0.4 : 0.9,
                  },
                  title: `${d.date} ${fmtMoney(cost)}（${SOURCE_LABEL[d.source] || d.source}）`,
                }),
              }),
              jsx('div', { style: { fontSize: 10, color: 'var(--ui-text-quaternary)' }, children: `${d.day}` }),
            ],
          })
        }),
      }),
    ],
  })
}

function ModelList({ models }) {
  if (!models || !models.length) {
    return jsx('div', { style: { fontSize: 12, color: 'var(--ui-text-quaternary)' }, children: '近 7 天没有本地用量记录' })
  }
  const totalCalls = models.reduce((s, m) => s + (m.calls || 0), 0) || 1
  return jsx('div', {
    style: { display: 'flex', flexDirection: 'column', gap: 12 },
    children: models.slice(0, 6).map(m => {
      const pct = (m.calls / totalCalls) * 100
      return jsxs('div', {
        style: { display: 'flex', flexDirection: 'column', gap: 6 },
        children: [
          jsxs('div', {
            style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 12 },
            children: [
              jsx('span', { style: { fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, children: m.model }),
              jsx('span', { style: { color: 'var(--ui-text-tertiary)', flexShrink: 0 }, children: `${m.calls} 次` }),
            ],
          }),
          jsxs('div', {
            style: { display: 'flex', alignItems: 'center', gap: 8 },
            children: [
              jsx('div', {
                style: { height: 6, flex: 1, borderRadius: 999, overflow: 'hidden', backgroundColor: 'var(--ui-stroke-secondary)' },
                children: jsx('div', {
                  style: {
                    height: '100%',
                    borderRadius: 999,
                    width: `${Math.max(1, pct)}%`,
                    backgroundColor: 'var(--foreground)',
                    opacity: 0.85,
                  },
                }),
              }),
              jsx('span', {
                style: { fontSize: 11, color: 'var(--ui-text-quaternary)', width: 44, textAlign: 'right', fontVariantNumeric: 'tabular-nums' },
                children: `${pct.toFixed(1)}%`,
              }),
            ],
          }),
        ],
      })
    }),
  })
}

// 当前会话 token 统计（复用 TokenStat 的 turnState）
function SessionCard() {
  const ts = useValue(turnState)
  const focusedRt = useValue(host.state.focusedSessionId)
  const focusedSt = useValue(host.state.focusedStoredSessionId)
  const active = ts.cumTotal !== null && (ts.sid === focusedSt || ts.sid === focusedRt || focusedSt === null || focusedRt === null)

  return jsxs('div', {
    style: CARD,
    children: [
      jsxs('div', {
        style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between' },
        children: [
          jsx('div', { style: { fontSize: 14, color: 'var(--ui-text-secondary)' }, children: '当前会话' }),
          jsx('div', { style: LABEL, children: ts.model || '' }),
        ],
      }),
      active
        ? jsxs('div', {
            style: { display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 16 },
            children: [
              statCell('总量', fmtTokens(ts.cumTotal), `输入 ${fmtTokens(ts.cumIn)} / 输出 ${fmtTokens(ts.cumOut)}`),
              statCell(ts.liveTotal !== null ? '本轮（进行中）' : '上轮', fmtTokens(ts.liveTotal !== null ? ts.liveTotal : ts.lastDelta)),
              statCell('上下文', ts.ctxPct === null ? '—' : `${Math.round(ts.ctxPct)}%`),
              statCell('缓存命中', ts.cacheHit === null ? '—' : `${Math.round(ts.cacheHit)}%`),
            ],
          })
        : jsx('div', { style: { fontSize: 12, color: 'var(--ui-text-quaternary)' }, children: '聚焦会话还没有上报用量' }),
    ],
  })
}

function UsagePage({ fetchSummary }) {
  const { data, error, isLoading, refetch, isFetching } = useSummary(fetchSummary)

  if (isLoading && !data) {
    return jsx('div', { style: { padding: 24, fontSize: 14, color: 'var(--ui-text-tertiary)' }, children: '正在加载 ACCTOKEN 用量…' })
  }
  if (error || (data && !data.ok)) {
    const msg = (data && data.error) || (error && error.message) || '未知错误'
    return jsxs('div', {
      style: { padding: 24, display: 'flex', flexDirection: 'column', gap: 12, fontSize: 14 },
      children: [
        jsx('div', { style: { fontWeight: 500 }, children: 'ACCTOKEN 用量' }),
        jsx('div', { style: { color: 'var(--ui-text-tertiary)' }, children: `加载失败：${msg}` }),
        jsx('button', {
          type: 'button',
          style: { alignSelf: 'flex-start', borderRadius: 6, border: '1px solid var(--ui-stroke-secondary)', padding: '4px 10px', fontSize: 12 },
          onClick: () => refetch(),
          children: '重试',
        }),
      ],
    })
  }

  const t = todayCost(data)
  const week = data.week || {}
  const daysLeft = data.days_left
  const today = data.today || {}
  const totals = data.totals || {}
  const now = new Date()
  const dayLabel = `${now.getMonth() + 1} 月 ${now.getDate()} 日`

  const models = data.models || []
  // 兜底：后端旧版本没有 week.calls/tokens/rpm/tpm 时，用 models 汇总 + 前端计算
  const weekCalls = week.calls ?? models.reduce((s, m) => s + (m.calls || 0), 0)
  const weekTokens = week.tokens ?? models.reduce((s, m) => s + (m.tokens || 0), 0)
  const weekMin = Math.max(1, (now.getTime() - new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6).getTime()) / 60000)
  const todayMin = Math.max(1, (now.getTime() - new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) / 60000)
  const weekRpm = week.rpm ?? Math.round((weekCalls / weekMin) * 100) / 100
  const weekTpm = week.tpm ?? Math.round(weekTokens / weekMin)
  const todayRpm = today.rpm ?? Math.round(((today.calls || 0) / todayMin) * 100) / 100
  const todayTpm = today.tpm ?? Math.round((today.tokens || 0) / todayMin)

  return jsxs('div', {
    style: { padding: 24, display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 1000, width: '100%' },
    children: [
      // ── 顶栏 ──
      jsxs('div', {
        style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between' },
        children: [
          jsxs('div', {
            style: { display: 'flex', flexDirection: 'column', gap: 2 },
            children: [
              jsx('div', { style: { fontSize: 15, fontWeight: 500 }, children: 'ACCTOKEN 用量' }),
              jsx('div', {
                style: { fontSize: 11, color: 'var(--ui-text-quaternary)' },
                children: `更新于 ${fmtClock(data.updated_at)}${isFetching ? ' · 刷新中…' : ''}`,
              }),
            ],
          }),
          jsx('button', {
            type: 'button',
            style: { borderRadius: 6, border: '1px solid var(--ui-stroke-secondary)', padding: '4px 10px', fontSize: 12 },
            onClick: () => refetch(),
            children: '刷新',
          }),
        ],
      }),

      // ── 上排：能用的额度 + 今天 ──
      jsxs('div', {
        style: { display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 16, alignItems: 'stretch' },
        children: [
          jsxs('div', {
            style: CARD,
            children: [
              jsxs('div', {
                style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between' },
                children: [
                  jsx('div', { style: { fontSize: 13, color: 'var(--ui-text-secondary)' }, children: '能用的额度' }),
                  jsxs('div', {
                    style: {
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                      borderRadius: 6,
                      padding: '2px 8px',
                      fontSize: 11,
                      color: 'var(--ui-accent)',
                      backgroundColor: 'color-mix(in srgb, var(--ui-accent) 12%, transparent)',
                    },
                    children: [
                      jsx('span', { style: { display: 'inline-block', width: 6, height: 6, borderRadius: 999, backgroundColor: 'var(--ui-accent)' } }),
                      '正常',
                    ],
                  }),
                ],
              }),
              jsx('div', { style: BIG_NUM, children: fmtMoney(data.balance) }),
              jsx('div', {
                style: { fontSize: 12, color: 'var(--ui-text-tertiary)' },
                children: `总额度 ${fmtMoney(data.limit)} · 累计已用 ${fmtMoney(data.used)}`,
              }),
              jsx('div', { style: DIVIDER }),
              jsxs('div', {
                style: { display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 16 },
                children: [
                  statCell('大约还能用', daysLeft === null ? '—' : `${daysLeft} 天`),
                  statCell('累计花费', fmtMoney(data.used)),
                  statCell('累计调用', totals.calls != null ? `${totals.calls.toLocaleString()} 次` : '—', 'Hermes 本地'),
                ],
              }),
              jsx('div', {
                style: { fontSize: 12, color: 'var(--ui-text-quaternary)' },
                children: data.avg_daily ? `按近 7 天平均每天 ${fmtMoney(data.avg_daily)}` : `快照覆盖 ${week.covered_days || 0} 天`,
              }),
            ],
          }),

          jsxs('div', {
            style: CARD,
            children: [
              jsxs('div', {
                style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between' },
                children: [
                  jsx('div', { style: { fontSize: 13, fontWeight: 500 }, children: '今天' }),
                  jsx('div', { style: { fontSize: 11, color: 'var(--ui-text-quaternary)' }, children: dayLabel }),
                ],
              }),
              jsx('div', { style: BIG_NUM, children: `${t.source === 'estimate' ? '~' : ''}${fmtMoney(t.value)}` }),
              jsx('div', { style: { fontSize: 11, color: 'var(--ui-text-quaternary)' }, children: todayHint(data, t) }),
              jsx('div', { style: DIVIDER }),
              jsxs('div', {
                style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 12 },
                children: [
                  statCell('调用次数', `${today.calls || 0}`),
                  statCell('Token', fmtTokens(today.tokens)),
                  statCell('平均 RPM', `${todayRpm}`),
                  statCell('平均 TPM', fmtTokens(todayTpm)),
                ],
              }),
            ],
          }),
        ],
      }),

      // ── 用量大卡（对照网站：标题行 + 横排指标条 + 左图右排行）──
      jsxs('div', {
        style: CARD,
        children: [
          jsxs('div', {
            style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between' },
            children: [
              jsx('div', { style: { fontSize: 15, fontWeight: 500 }, children: '用量' }),
              jsx('div', { style: { fontSize: 12, color: 'var(--ui-text-quaternary)' }, children: '近 7 天 · 按天' }),
            ],
          }),
          jsxs('div', {
            style: {
              borderRadius: 12,
              padding: '12px 16px',
              display: 'grid',
              gridTemplateColumns: 'repeat(5, minmax(0, 1fr))',
              gap: 16,
              backgroundColor: 'color-mix(in srgb, var(--foreground) 5%, transparent)',
            },
            children: [
              statCell('调用次数', `${weekCalls}`),
              statCell('花费', fmtMoney(week.cost)),
              statCell('Token', fmtTokens(weekTokens)),
              statCell('平均 RPM', `${weekRpm}`),
              statCell('平均 TPM', fmtTokens(weekTpm)),
            ],
          }),
          jsxs('div', {
            style: { display: 'grid', gridTemplateColumns: '3fr 2fr', gap: 24 },
            children: [
              jsxs('div', {
                style: { display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 },
                children: [
                  jsx('div', { style: { fontSize: 12, color: 'var(--ui-text-secondary)' }, children: '花费 · 按天' }),
                  jsx(WeekBars, { week }),
                  jsx('div', {
                    style: { fontSize: 11, color: 'var(--ui-text-quaternary)' },
                    children: '实心 = 平台快照差分（精确）；半透明 = 本地 Hermes 用量估算',
                  }),
                ],
              }),
              jsxs('div', {
                style: { display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0 },
                children: [
                  jsx('div', { style: { fontSize: 12, color: 'var(--ui-text-secondary)' }, children: '调用次数排行' }),
                  jsx(ModelList, { models: models }),
                ],
              }),
            ],
          }),
        ],
      }),

      // ── 当前会话 ──
      jsx(SessionCard, {}),
    ],
  })
}

// ---------------------------------------------------------------------------
export default {
  id: ID,
  name: 'ACCTOKEN 用量',
  description: 'ACCTOKEN 中转站额度与用量 + 会话 token 统计：状态栏芯片 + 详情页',
  register(ctx) {
    ctx.i18n.register(STRINGS)

    const fetchSummary = () => ctx.rest('/summary')

    // 会话 token 统计（原 tokstat）
    ctx.register({
      id: 'tokenstat',
      area: 'statusBar.right',
      order: 135,
      render: () => jsx(TokenStat, {}),
    })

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