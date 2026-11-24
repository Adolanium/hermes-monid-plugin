/**
 * Monid for Hermes Desktop.
 *
 *  - a quote card in the chat: what a run will cost, from Monid's own price, with Run and Cancel;
 *  - a runs pane: recent runs, live progress for the ones in flight, what each one was charged;
 *  - a balance chip in the status bar;
 *  - a page for searching Monid's tools, with each tool's input as a form and a live estimate.
 *
 * Nothing here starts a paid run. Run sends the person's yes into the chat as their own message,
 * and the agent runs it from there. Every backend call is a free read, except Stop, which the
 * person clicks.
 *
 * AUTHORING RULES (this file is loaded uncompiled):
 *  - Single file, no JSX. Use jsx() / jsxs().
 *  - Only the plugin SDK, react and the react jsx runtime resolve as modules.
 *  - Every identifier used in a jsx() call must be in the list of names pulled from the SDK.
 *  - Colors go through inline style with var(--ui-*). Never a hex, never a named color.
 */

import {
  atom,
  Button,
  GlyphSpinner,
  host,
  Input,
  PALETTE_AREA,
  Popover,
  PopoverContent,
  PopoverTrigger,
  ROUTES_AREA,
  SearchField,
  SIDEBAR_NAV_AREA,
  STATUSBAR_AREAS,
  Textarea,
  Tip,
  TRANSCRIPT_DIRECTIVE_AREA,
  useValue
} from '@hermes/plugin-sdk'
import { useEffect, useRef, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

const ID = 'monid'
const QUOTE_ID = /^q_[a-f0-9]{12}$/
const TERMINAL = new Set(['COMPLETED', 'FAILED', 'BLOCKED', 'STOPPED', 'TIMED_OUT'])
const DASHBOARD = 'https://app.monid.ai'
const WALLET = 'https://app.monid.ai/wallet'
const KEYS = 'https://app.monid.ai/access/api-keys'

// ---------------------------------------------------------------------------
// State shared by the chip, the pane and every card
// ---------------------------------------------------------------------------

const $overview = atom(null) // { cli, wallet, runs, error } from the backend, or null before the first load
const $spend = atom(null) // { amount, at } for the latest drop in balance

let rest = null
let os = null
let pet = null
let inflight = null
let lastLoad = 0
let watchUntil = 0
let seenStatus = new Map()

const isActive = run => Boolean(run) && !TERMINAL.has(run.status)

/** Poll quickly for a while: a run was just confirmed, or a Monid call just went by. */
function watch(ms = 90000) {
  watchUntil = Math.max(watchUntil, Date.now() + ms)
}

function applyOverview(next) {
  const previous = $overview.get()
  const before = previous?.wallet?.balance
  const after = next?.wallet?.balance

  if (typeof before === 'number' && typeof after === 'number' && before - after > 1e-7) {
    const amount = before - after

    $spend.set({ amount, at: Date.now() })
    pet?.say?.(`Spent ${money(amount)} · ${money(after)} left`, { id: 'spend', ttlMs: 7000 })
  }

  const statuses = new Map()

  for (const run of next?.runs ?? []) {
    statuses.set(run.runId, run.status)

    const was = seenStatus.get(run.runId)

    if (was && !TERMINAL.has(was) && TERMINAL.has(run.status)) {
      const ok = run.status === 'COMPLETED'
      const line = `${run.providerName || run.provider} ${run.endpoint}: ${statusLabel(run.status).toLowerCase()}${
        typeof run.cost?.value === 'number' ? ` · ${money(run.cost.value)}` : ''
      }`

      os?.notify?.({ title: ok ? 'Monid run finished' : 'Monid run ended', body: line })
    }
  }

  seenStatus = statuses
  $overview.set(next)
}

function refresh() {
  if (!rest) {
    return Promise.resolve()
  }

  if (inflight) {
    return inflight
  }

  lastLoad = Date.now()
  inflight = rest('/overview')
    .then(applyOverview)
    .catch(error => {
      $overview.set({
        cli: null,
        wallet: $overview.get()?.wallet ?? null,
        runs: $overview.get()?.runs ?? [],
        error: { code: 'BACKEND', message: error?.message || 'The Monid backend is not reachable.' }
      })
    })
    .finally(() => {
      inflight = null
    })

  return inflight
}

function tick() {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    return
  }

  const busy = ($overview.get()?.runs ?? []).some(isActive) || Date.now() < watchUntil
  const every = busy ? 3000 : 120000

  if (Date.now() - lastLoad >= every) {
    void refresh()
  }
}

function mentionsMonid(payload) {
  try {
    const name = String(payload?.name ?? payload?.tool_name ?? '')

    if (name.includes('monid')) {
      return true
    }

    return JSON.stringify(payload?.args ?? payload?.arguments ?? payload?.input ?? '').slice(0, 4000).includes('monid')
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

function money(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return '–'
  }

  if (value === 0) {
    return '$0'
  }

  if (Math.abs(value) >= 1) {
    return `$${value.toFixed(2)}`
  }

  let text = value.toFixed(5).replace(/0+$/, '')

  if (text.split('.')[1].length < 2) {
    text = value.toFixed(2)
  }

  return `$${text}`
}

function seconds(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
    return '–'
  }

  if (ms < 60000) {
    return `${(ms / 1000).toFixed(1)}s`
  }

  const total = Math.round(ms / 1000)

  return `${Math.floor(total / 60)}m ${String(total % 60).padStart(2, '0')}s`
}

function priceLabel(estimate) {
  if (!estimate) {
    return 'No price'
  }

  const { min, max, exact } = estimate

  if (typeof max === 'number' && (exact || min === max)) {
    return money(max)
  }

  if (typeof max === 'number' && (min === 0 || min == null)) {
    return `up to ${money(max)}`
  }

  if (typeof max === 'number' && typeof min === 'number') {
    return `${money(min)} – ${money(max)}`
  }

  if (typeof min === 'number') {
    return `from ${money(min)}`
  }

  return 'Open-ended'
}

const STATUS = {
  READY: ['Queued', 'var(--ui-accent)'],
  RUNNING: ['Running', 'var(--ui-accent)'],
  STOPPING: ['Stopping', 'var(--ui-yellow)'],
  COMPLETED: ['Completed', 'var(--ui-green)'],
  FAILED: ['Failed', 'var(--ui-red)'],
  BLOCKED: ['Blocked', 'var(--ui-yellow)'],
  STOPPED: ['Stopped', 'var(--ui-text-tertiary)'],
  TIMED_OUT: ['Timed out', 'var(--ui-red)']
}

const statusLabel = status => (STATUS[status] || [String(status || 'Unknown')])[0]
const statusColor = status => (STATUS[status] || [null, 'var(--ui-text-tertiary)'])[1]

const HEALTH = {
  healthy: 'var(--ui-green)',
  stable: 'var(--ui-green)',
  degraded: 'var(--ui-yellow)',
  outage: 'var(--ui-red)'
}

function runTimes(run, now) {
  const start = Date.parse(run.startedAt || run.createdAt || '')
  const end = Date.parse(run.completedAt || '')

  if (!Number.isFinite(start)) {
    return { elapsed: null }
  }

  return { elapsed: Math.max(0, (Number.isFinite(end) ? end : now) - start) }
}

/** One line for a finished run: what it was charged and why. */
function outcome(run) {
  const cost = run.cost?.value
  const parts = []

  if (typeof cost === 'number') {
    parts.push(cost === 0 ? 'Not charged' : `Charged ${money(cost)}`)
  }

  if (typeof run.httpStatus === 'number' && run.httpStatus >= 400) {
    parts.push(`provider answered ${run.httpStatus}`)
  } else if (typeof run.resultCount === 'number') {
    parts.push(`${run.resultCount} result${run.resultCount === 1 ? '' : 's'}`)
  }

  return parts.join(' · ')
}

function useNow(active) {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!active) {
      return undefined
    }

    const timer = window.setInterval(() => setNow(Date.now()), 200)

    return () => window.clearInterval(timer)
  }, [active])

  return now
}

// ---------------------------------------------------------------------------
// Styles
// ---------------------------------------------------------------------------

const mono = 'var(--font-mono, ui-monospace, monospace)'
const line = '1px solid var(--ui-stroke-secondary)'
const tint = (color, pct) => `color-mix(in srgb, ${color} ${pct}%, transparent)`

const S = {
  card: {
    border: line,
    borderRadius: 10,
    background: 'var(--ui-widget-surface-background, transparent)',
    overflow: 'hidden',
    maxWidth: 560,
    fontSize: 13,
    lineHeight: 1.45,
    color: 'var(--ui-text-primary)'
  },
  pad: { padding: '12px 14px' },
  row: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 },
  between: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, minWidth: 0 },
  eyebrow: {
    fontSize: 10,
    letterSpacing: '0.08em',
    textTransform: 'uppercase',
    color: 'var(--ui-text-tertiary)',
    fontWeight: 600
  },
  muted: { color: 'var(--ui-text-tertiary)' },
  soft: { color: 'var(--ui-text-secondary)' },
  mono: { fontFamily: mono, fontSize: 12 },
  clip: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
  divider: { borderTop: line },
  big: { fontSize: 26, fontWeight: 650, letterSpacing: '-0.02em', lineHeight: 1.1, fontVariantNumeric: 'tabular-nums' },
  num: { fontVariantNumeric: 'tabular-nums' }
}

function Dot({ color, pulse = false }) {
  return jsx('span', {
    'aria-hidden': true,
    style: {
      display: 'inline-block',
      width: 7,
      height: 7,
      borderRadius: 999,
      flex: 'none',
      background: color,
      boxShadow: pulse ? `0 0 0 3px ${tint(color, 25)}` : 'none'
    }
  })
}

function Pill({ color, children }) {
  return jsxs('span', {
    style: {
      display: 'inline-flex',
      alignItems: 'center',
      gap: 6,
      padding: '2px 8px',
      borderRadius: 999,
      fontSize: 11,
      fontWeight: 550,
      color,
      background: tint(color, 14),
      whiteSpace: 'nowrap'
    },
    children: [jsx(Dot, { color }), children]
  })
}

/** The Monid mark for the chip and the card header: a coin with a slot. */
function Coin({ size = 13 }) {
  return jsxs('svg', {
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    'aria-hidden': true,
    style: { flex: 'none' },
    children: [jsx('circle', { cx: 8, cy: 8, r: 6.25 }), jsx('path', { d: 'M5.5 10.5V6l2.5 3 2.5-3v4.5' })]
  })
}

const HUES = [
  'var(--ui-blue, var(--ui-accent))',
  'var(--ui-purple, var(--ui-accent))',
  'var(--ui-green)',
  'var(--ui-orange, var(--ui-yellow))',
  'var(--ui-cyan, var(--ui-accent))',
  'var(--ui-yellow)',
  'var(--ui-red)',
  'var(--ui-accent)'
]

/** The same name always gets the same color, so a provider is recognizable across the page. */
function hueFor(name) {
  let hash = 0

  for (const char of String(name || '')) {
    hash = (hash * 31 + char.codePointAt(0)) >>> 0
  }

  return HUES[hash % HUES.length]
}

/** A provider's mark: its initial on its own color. Monid has no logo data to draw instead. */
function Monogram({ name, size = 26 }) {
  const color = hueFor(name)
  const letter = (String(name || '?').match(/[A-Za-z0-9]/) || ['?'])[0].toUpperCase()

  return jsx('span', {
    'aria-hidden': true,
    style: {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      flex: 'none',
      width: size,
      height: size,
      borderRadius: Math.round(size * 0.28),
      background: tint(color, 20),
      color,
      fontSize: Math.round(size * 0.5),
      fontWeight: 700,
      lineHeight: 1
    },
    children: letter
  })
}

// ---------------------------------------------------------------------------
// Progress
// ---------------------------------------------------------------------------

/**
 * Time so far against how long this endpoint usually takes. With no history for the endpoint
 * there is nothing honest to fill, so the bar only shows that the run is moving.
 */
function Progress({ run, metrics, now }) {
  const active = isActive(run)
  const { elapsed } = runTimes(run, now)
  const color = statusColor(run.status)
  const p50 = metrics?.runTimeMs?.p50
  const p95 = metrics?.runTimeMs?.p95
  const known = typeof p50 === 'number' && typeof p95 === 'number' && p95 > 0
  let fill

  if (!active) {
    fill = { left: 0, width: '100%' }
  } else if (known && elapsed != null) {
    fill = { left: 0, width: `${Math.min(elapsed / p95, 1) * 94 + 2}%` }
  } else {
    fill = { left: `${((now / 1400) % 1) * 78}%`, width: '22%' }
  }

  const late = active && known && elapsed != null && elapsed > p95

  return jsxs('div', {
    style: { display: 'grid', gap: 5 },
    children: [
      jsxs('div', {
        style: { position: 'relative', height: 5, borderRadius: 999, background: tint(color, 16), overflow: 'hidden' },
        children: [
          jsx('div', {
            style: {
              position: 'absolute',
              top: 0,
              bottom: 0,
              borderRadius: 999,
              background: color,
              transition: 'left 200ms linear, width 200ms linear',
              ...fill
            }
          }),
          active && known
            ? jsx('div', {
                title: 'Typical run time',
                style: {
                  position: 'absolute',
                  top: 0,
                  bottom: 0,
                  width: 1.5,
                  left: `${(p50 / p95) * 94 + 2}%`,
                  background: 'var(--ui-text-tertiary)'
                }
              })
            : null
        ]
      }),
      jsxs('div', {
        style: { ...S.between, fontSize: 11, ...S.muted, ...S.num },
        children: [
          jsx('span', { children: elapsed == null ? '' : seconds(elapsed) }),
          jsx('span', {
            children: !active
              ? ''
              : late
                ? 'Longer than usual'
                : known
                  ? `typical ${seconds(p50)} · tail ${seconds(p95)}`
                  : 'No timing history for this endpoint'
          })
        ]
      })
    ]
  })
}

// ---------------------------------------------------------------------------
// Quote card
// ---------------------------------------------------------------------------

function inputRows(input) {
  const rows = []

  for (const part of ['pathParams', 'queryParams', 'body']) {
    const values = input?.[part]

    if (!values || typeof values !== 'object') {
      continue
    }

    for (const [key, value] of Object.entries(values)) {
      const text = typeof value === 'string' ? value : JSON.stringify(value)

      rows.push([key, text.length > 140 ? `${text.slice(0, 140)}…` : text])
    }
  }

  return rows
}

function useQuote(id) {
  const [state, setState] = useState({ quote: null, error: null, loaded: false })
  const stateRef = useRef(state)

  stateRef.current = state

  useEffect(() => {
    let live = true
    let timer = null
    const started = Date.now()

    const load = async () => {
      try {
        const data = await rest(`/quotes/${id}`)

        if (!live) {
          return
        }

        setState({ quote: data.quote, error: data.error, loaded: true })

        const quote = data.quote
        const waiting = quote && quote.state === 'confirmed' && (!quote.run || isActive(quote.run))
        // A quote the tool wrote a moment ago can reach the card before the file does.
        const missing = !quote && Date.now() - started < 8000

        if ((waiting && Date.now() - started < 15 * 60000) || missing) {
          timer = window.setTimeout(load, missing ? 1200 : 2500)
        }
      } catch (error) {
        if (live) {
          setState({
            quote: stateRef.current.quote,
            error: { code: 'BACKEND', message: error?.message || 'The Monid backend is not reachable.' },
            loaded: true
          })
        }
      }
    }

    void load()

    return () => {
      live = false
      window.clearTimeout(timer)
    }
  }, [id, state.quote?.state])

  return [state, setState]
}

function QuoteCard({ id, sessionId }) {
  const [{ quote, error, loaded }, setState] = useQuote(id)
  const [busy, setBusy] = useState(false)
  const run = quote?.run ?? null
  const now = useNow(isActive(run) || (quote?.state === 'confirmed' && !run))

  if (!quote) {
    return jsxs('div', {
      style: { ...S.card, ...S.pad, ...S.row, ...S.muted },
      children: loaded
        ? [
            jsx(Coin, {}),
            jsx('span', {
              children:
                error?.code === 'BACKEND'
                  ? 'Monid quote: the Monid plugin backend is not enabled in this Hermes.'
                  : 'Monid quote: this quote is no longer available.'
            })
          ]
        : [jsx(GlyphSpinner, {}), jsx('span', { children: 'Loading the Monid quote…' })]
    })
  }

  const estimate = quote.estimate || {}
  const label = priceLabel(estimate)
  const worst = typeof estimate.max === 'number' ? estimate.max : typeof estimate.min === 'number' ? estimate.min : null
  const balance = typeof quote.balance === 'number' ? quote.balance : null
  const openEnded = estimate.max == null
  const short = balance != null && typeof estimate.min === 'number' && estimate.min > balance
  const tight = !short && balance != null && worst != null && worst > balance
  const health = quote.metrics?.status
  const rows = inputRows(quote.input)
  const shown = rows.slice(0, 8)

  // Saved before the card changes, so the next load cannot answer with the old state.
  const decide = async state => {
    try {
      await rest(`/quotes/${id}/state`, { method: 'POST', body: { state } })
    } catch {
      // Still show the choice: the message in the chat is what the agent acts on.
    }

    setState(current => ({ ...current, quote: { ...current.quote, state } }))
  }

  const confirm = async () => {
    setBusy(true)

    const sent = host.composer.submit(
      sessionId ?? null,
      `Yes, run it: ${quote.providerName} ${quote.endpoint} (quote ${quote.id}, ${label}).`
    )

    if (!sent) {
      setBusy(false)
      host.notify({ kind: 'warning', message: 'Open that chat to confirm the run.' })

      return
    }

    watch()
    await decide('confirmed')
    setBusy(false)
  }

  const cancel = async () => {
    setBusy(true)
    host.composer.submit(sessionId ?? null, `Don't run it (quote ${quote.id}).`)
    await decide('dismissed')
    setBusy(false)
  }

  const footer = (() => {
    if (quote.state === 'dismissed') {
      return jsx('div', { style: { ...S.pad, ...S.divider, ...S.muted }, children: 'Cancelled. Nothing was run.' })
    }

    if (quote.state === 'confirmed') {
      if (!run) {
        return jsxs('div', {
          style: { ...S.pad, ...S.divider, ...S.row, ...S.soft },
          children: [jsx(GlyphSpinner, {}), jsx('span', { children: 'Confirmed. Waiting for the run to start…' })]
        })
      }

      return jsxs('div', {
        style: { ...S.pad, ...S.divider, display: 'grid', gap: 9 },
        children: [
          jsxs('div', {
            style: S.between,
            children: [
              jsx(Pill, { color: statusColor(run.status), children: statusLabel(run.status) }),
              jsx('span', { style: { ...S.soft, ...S.num, fontSize: 12 }, children: isActive(run) ? '' : outcome(run) })
            ]
          }),
          jsx(Progress, { run, metrics: quote.metrics, now }),
          run.status === 'BLOCKED'
            ? jsxs('div', {
                style: { ...S.row, fontSize: 12, color: 'var(--ui-yellow)' },
                children: [
                  jsx('span', { children: 'A workspace budget or run cap stopped this run.' }),
                  jsx(Button, { variant: 'link', size: 'xs', onClick: () => os?.openExternal?.(DASHBOARD), children: 'Open Monid' })
                ]
              })
            : null
        ]
      })
    }

    if (quote.expired) {
      return jsx('div', {
        style: { ...S.pad, ...S.divider, ...S.muted },
        children: 'This quote is more than 30 minutes old. Ask again for a current price.'
      })
    }

    return jsxs('div', {
      style: { ...S.pad, ...S.divider, ...S.row },
      children: [
        jsx(Button, {
          size: 'sm',
          disabled: busy || short,
          onClick: confirm,
          children: estimate.exact && typeof estimate.max === 'number' ? `Run · ${label}` : 'Run'
        }),
        jsx(Button, { size: 'sm', variant: 'ghost', disabled: busy, onClick: cancel, children: 'Cancel' }),
        short
          ? jsx(Button, { size: 'xs', variant: 'link', onClick: () => os?.openExternal?.(WALLET), children: 'Top up' })
          : null
      ]
    })
  })()

  return jsxs('div', {
    style: S.card,
    children: [
      jsxs('div', {
        // A quote that can no longer be acted on steps back.
        style: { ...S.pad, display: 'grid', gap: 10, opacity: quote.state === 'dismissed' || quote.expired ? 0.55 : 1 },
        children: [
          jsxs('div', {
            style: S.between,
            children: [
              jsxs('span', { style: { ...S.row, gap: 6, ...S.eyebrow }, children: [jsx(Coin, { size: 12 }), 'Monid quote'] }),
              health
                ? jsxs('span', {
                    style: { ...S.row, gap: 6, fontSize: 11, ...S.soft },
                    children: [jsx(Dot, { color: HEALTH[health] || 'var(--ui-text-tertiary)' }), health]
                  })
                : null
            ]
          }),
          jsxs('div', {
            style: { display: 'grid', gap: 2 },
            children: [
              jsxs('div', {
                style: { ...S.row, alignItems: 'baseline' },
                children: [
                  jsx('span', { style: { alignSelf: 'center', display: 'inline-flex' }, children: jsx(Monogram, { name: quote.providerName || quote.provider, size: 22 }) }),
                  jsx('span', { style: { fontWeight: 600, fontSize: 14, whiteSpace: 'nowrap' }, children: quote.providerName }),
                  jsx('span', { style: { ...S.mono, ...S.soft, ...S.clip }, children: quote.endpoint })
                ]
              }),
              quote.description ? jsx('div', { style: { ...S.muted, fontSize: 12 }, children: quote.description }) : null
            ]
          }),
          shown.length
            ? jsxs('div', {
                style: {
                  display: 'grid',
                  gridTemplateColumns: 'max-content minmax(0, 1fr)',
                  columnGap: 12,
                  rowGap: 3,
                  padding: '8px 10px',
                  borderRadius: 7,
                  background: tint('var(--ui-text-tertiary)', 9),
                  ...S.mono
                },
                children: [
                  ...shown.flatMap(([key, value]) => [
                    jsx('span', { style: S.muted, children: key }, `k:${key}`),
                    jsx('span', { style: { overflowWrap: 'anywhere' }, children: value }, `v:${key}`)
                  ]),
                  rows.length > shown.length
                    ? jsx('span', {
                        style: { ...S.muted, gridColumn: '1 / -1' },
                        children: `+${rows.length - shown.length} more`
                      })
                    : null
                ]
              })
            : null,
          jsxs('div', {
            style: { ...S.between, alignItems: 'flex-end' },
            children: [
              jsxs('div', {
                style: { display: 'grid', gap: 3, minWidth: 0 },
                children: [
                  jsx('div', { style: S.big, children: label }),
                  jsx('div', { style: { ...S.soft, fontSize: 12 }, children: estimate.basis })
                ]
              }),
              quote.metrics?.runTimeMs
                ? jsxs('div', {
                    style: { textAlign: 'right', fontSize: 11, ...S.muted, ...S.num, whiteSpace: 'nowrap' },
                    children: [
                      jsx('div', { children: `typical ${seconds(quote.metrics.runTimeMs.p50)}` }),
                      jsx('div', { children: `tail ${seconds(quote.metrics.runTimeMs.p95)}` })
                    ]
                  })
                : null
            ]
          }),
          balance != null
            ? jsx('div', {
                style: { fontSize: 12, ...S.num, color: short || tight ? 'var(--ui-yellow)' : 'var(--ui-text-tertiary)' },
                children: short
                  ? `Your balance is ${money(balance)}, which does not cover this run.`
                  : tight
                    ? `Your balance is ${money(balance)}. This run could cost more than that.`
                    : worst != null && !openEnded
                      ? `Balance ${money(balance)} → ${money(Math.max(0, balance - worst))}${estimate.exact ? '' : ' at most'}`
                      : `Balance ${money(balance)}`
              })
            : null,
          openEnded && estimate.min == null
            ? jsx('div', {
                style: { fontSize: 12, color: 'var(--ui-yellow)' },
                children: 'No limit on results is set, so the cost of this run is open-ended.'
              })
            : null,
          ...(estimate.notes || []).slice(0, 2).map((note, index) =>
            jsx('div', { style: { fontSize: 11, ...S.muted }, children: note }, `note:${index}`)
          )
        ]
      }),
      footer
    ]
  })
}

// ---------------------------------------------------------------------------
// Setup notice, shared by the pane and the chip's popover
// ---------------------------------------------------------------------------

function setupMessage(error) {
  switch (error?.code) {
    case 'BACKEND':
      return 'The Monid plugin backend is not running. Enable the monid plugin for this profile and restart the gateway.'
    case 'CLI_MISSING':
      return 'The monid CLI is not installed. Ask Hermes to set up Monid, or run: npm install -g @monid-ai/cli'
    case 'NO_KEY':
      return 'No Monid API key is active. Create one, then run "monid keys add" in your own terminal.'
    default:
      return error?.message || 'Monid is not available.'
  }
}

function Setup({ error }) {
  return jsxs('div', {
    style: { display: 'grid', gap: 8, padding: 14, fontSize: 12, ...S.soft },
    children: [
      jsx('div', { children: setupMessage(error) }),
      error?.code === 'NO_KEY'
        ? jsx('div', {
            children: jsx(Button, {
              size: 'xs',
              variant: 'secondary',
              onClick: () => os?.openExternal?.(KEYS),
              children: 'Create an API key'
            })
          })
        : null
    ]
  })
}

// ---------------------------------------------------------------------------
// Runs pane
// ---------------------------------------------------------------------------

function RunRow({ run, now }) {
  const [stopping, setStopping] = useState(false)
  const active = isActive(run)
  const { elapsed } = runTimes(run, now)
  const color = statusColor(run.status)

  const stop = async () => {
    setStopping(true)

    try {
      const result = await rest(`/runs/${run.runId}/stop`, { method: 'POST' })

      if (!result.ok) {
        host.notify({ kind: 'warning', message: result.error?.message || 'This run could not be stopped.' })
      }

      watch(30000)
      void refresh()
    } catch (error) {
      host.notify({ kind: 'error', message: error?.message || 'This run could not be stopped.' })
    } finally {
      setStopping(false)
    }
  }

  return jsxs('div', {
    style: { display: 'grid', gap: 6, padding: '9px 12px', borderBottom: line },
    children: [
      jsxs('div', {
        style: S.between,
        children: [
          jsxs('div', {
            style: { ...S.row, gap: 7 },
            children: [
              jsx(Tip, { label: statusLabel(run.status), children: jsx('span', { style: { display: 'inline-flex' }, children: jsx(Dot, { color, pulse: active }) }) }),
              jsx('span', { style: { fontWeight: 550, fontSize: 12, whiteSpace: 'nowrap' }, children: run.providerName || run.provider }),
              jsx('span', { style: { ...S.mono, fontSize: 11, ...S.muted, ...S.clip }, children: run.endpoint })
            ]
          }),
          jsx('span', {
            style: { fontSize: 12, ...S.num, whiteSpace: 'nowrap', color: active ? color : 'var(--ui-text-secondary)' },
            children: active ? statusLabel(run.status) : typeof run.cost?.value === 'number' ? money(run.cost.value) : statusLabel(run.status)
          })
        ]
      }),
      active
        ? jsx(Progress, { run, metrics: run.metrics, now })
        : jsxs('div', {
            style: { ...S.between, fontSize: 11, ...S.muted, ...S.num },
            children: [
              jsx('span', {
                style: run.status === 'COMPLETED' ? null : { color },
                children:
                  run.status === 'COMPLETED'
                    ? typeof run.httpStatus === 'number' && run.httpStatus >= 400
                      ? `Provider answered ${run.httpStatus}`
                      : typeof run.resultCount === 'number'
                        ? `${run.resultCount} result${run.resultCount === 1 ? '' : 's'}`
                        : ''
                    : statusLabel(run.status)
              }),
              jsx('span', { children: elapsed == null ? '' : seconds(elapsed) })
            ]
          }),
      active && run.stoppable
        ? jsx('div', {
            children: jsx(Button, { size: 'xs', variant: 'outline', disabled: stopping, onClick: stop, children: stopping ? 'Stopping…' : 'Stop' })
          })
        : null
    ]
  })
}

function BalanceHeader({ wallet, runs }) {
  const spend = useValue($spend)
  const total = runs.reduce((sum, run) => sum + (typeof run.cost?.value === 'number' ? run.cost.value : 0), 0)
  const fresh = spend && Date.now() - spend.at < 8000

  return jsxs('div', {
    style: { ...S.pad, display: 'grid', gap: 4, borderBottom: line },
    children: [
      jsxs('div', {
        style: S.between,
        children: [
          jsxs('span', { style: { ...S.row, gap: 6, ...S.eyebrow }, children: [jsx(Coin, { size: 12 }), 'Monid balance'] }),
          jsxs('span', {
            style: S.row,
            children: [
              jsx(Button, { size: 'xs', variant: 'ghost', onClick: () => host.navigate(PAGE), children: 'Find a tool' }),
              jsx(Button, { size: 'xs', variant: 'ghost', onClick: () => os?.openExternal?.(WALLET), children: 'Top up' })
            ]
          })
        ]
      }),
      jsxs('div', {
        style: { ...S.row, alignItems: 'baseline', gap: 10 },
        children: [
          jsx('span', { style: S.big, children: money(wallet?.balance) }),
          fresh ? jsx('span', { style: { color: 'var(--ui-accent)', fontSize: 12, ...S.num }, children: `−${money(spend.amount)}` }) : null
        ]
      }),
      jsx('div', {
        style: { fontSize: 11, ...S.muted, ...S.num },
        children: [
          wallet?.held ? `${money(wallet.held)} held` : null,
          runs.length ? `${money(total)} across the last ${runs.length} run${runs.length === 1 ? '' : 's'}` : null
        ]
          .filter(Boolean)
          .join(' · ')
      })
    ]
  })
}

function RunsPane() {
  const overview = useValue($overview)
  const runs = overview?.runs ?? []
  const now = useNow(runs.some(isActive))

  useEffect(() => {
    void refresh()
  }, [])

  if (!overview) {
    return jsxs('div', { style: { ...S.row, padding: 14, ...S.muted, fontSize: 12 }, children: [jsx(GlyphSpinner, {}), 'Loading Monid…'] })
  }

  if (overview.error && !overview.wallet) {
    return jsx(Setup, { error: overview.error })
  }

  return jsxs('div', {
    style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, color: 'var(--ui-text-primary)' },
    children: [
      jsx(BalanceHeader, { wallet: overview.wallet, runs }),
      jsx('div', {
        style: { flex: 1, minHeight: 0, overflowY: 'auto' },
        children: runs.length
          ? runs.map(run => jsx(RunRow, { run, now }, run.runId))
          : jsx('div', {
              style: { padding: 14, fontSize: 12, ...S.muted },
              children: 'No runs yet. Ask Hermes to use Monid, and each run shows up here with what it cost.'
            })
      })
    ]
  })
}

// ---------------------------------------------------------------------------
// Status-bar chip
// ---------------------------------------------------------------------------

function WalletChip() {
  const overview = useValue($overview)
  const spend = useValue($spend)
  const [open, setOpen] = useState(false)
  const now = useNow(Boolean(spend) && Date.now() - spend.at < 6000)

  if (!overview || (overview.error && !overview.wallet && overview.error.code !== 'NO_KEY')) {
    // Not set up, or the backend half is off: stay out of the status bar.
    return null
  }

  const runs = overview.runs ?? []
  const active = runs.filter(isActive).length
  const fresh = spend && now - spend.at < 6000
  const needsKey = !overview.wallet

  return jsxs(Popover, {
    open,
    onOpenChange: next => {
      setOpen(next)

      if (next) {
        void refresh()
      }
    },
    children: [
      jsx(PopoverTrigger, {
        asChild: true,
        children: jsxs('button', {
          type: 'button',
          'aria-label': 'Monid balance',
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            height: '100%',
            padding: '0 7px',
            border: 'none',
            background: 'transparent',
            cursor: 'pointer',
            fontSize: '0.6875rem',
            fontVariantNumeric: 'tabular-nums',
            color: active || fresh ? 'var(--ui-accent)' : 'var(--ui-text-tertiary)'
          },
          children: [
            jsx(Coin, { size: 12 }),
            jsx('span', { children: needsKey ? 'Monid' : fresh ? `−${money(spend.amount)}` : money(overview.wallet.balance) }),
            active ? jsx('span', { children: `· ${active} running` }) : null
          ]
        })
      }),
      jsx(PopoverContent, {
        align: 'end',
        side: 'top',
        style: { width: 320, padding: 0, maxHeight: 420, overflow: 'hidden', display: 'flex', flexDirection: 'column' },
        children: needsKey
          ? jsx(Setup, { error: overview.error })
          : [
              jsx(BalanceHeader, { wallet: overview.wallet, runs }, 'head'),
              jsx(
                'div',
                {
                  style: { overflowY: 'auto', minHeight: 0 },
                  children: runs.length
                    ? runs.slice(0, 6).map(run => jsx(RunRow, { run, now: Date.now() }, run.runId))
                    : jsx('div', { style: { padding: 14, fontSize: 12, ...S.muted }, children: 'No runs yet.' })
                },
                'list'
              ),
              jsx(
                'div',
                {
                  style: { padding: '6px 8px', borderTop: line },
                  children: jsx(Button, { size: 'xs', variant: 'ghost', onClick: () => os?.openExternal?.(DASHBOARD), children: 'Open the Monid dashboard' })
                },
                'foot'
              )
            ]
      })
    ]
  })
}

// ---------------------------------------------------------------------------
// Catalog page
// ---------------------------------------------------------------------------

const PAGE = '/monid'
// Monid's own catalog sections. Each opens a search; the results are live.
const CATEGORIES = [
  ['Social Media', 'social media posts', 'X, LinkedIn, TikTok, Instagram'],
  ['Lead Gen', 'people and company leads', 'People, companies, contacts'],
  ['Search & SEO', 'search engine results', 'Google, Bing, keywords, backlinks'],
  ['News', 'news articles', 'Headlines and full stories'],
  ['E-commerce', 'product prices', 'Amazon, listings, reviews'],
  ['Travel', 'flights and hotels', 'Flights, stays, places'],
  ['Maps & Local', 'google maps places', 'Places, reviews, directions'],
  ['Crypto & DeFi', 'crypto prices', 'Tokens, wallets, protocols'],
  ['Finance', 'stock market data', 'Quotes, filings, fundamentals'],
  ['Gen AI', 'image and video generation', 'Images, video, voice, 3D'],
  ['Email', 'send email', 'Inboxes your agent can use'],
  ['Phone & Messaging', 'phone number sms', 'Numbers, calls, texts'],
  ['Web Tools', 'scrape a web page', 'Fetch, render, extract'],
  ['Data', 'public datasets', 'Weather, academic, government'],
  ['Compute & Storage', 'compute and storage', 'Sandboxes and files'],
  ['Scrapers', 'web scraper', 'Site-specific scrapers']
]
const PARTS = [
  ['pathParams', 'Path'],
  ['queryParams', 'Query'],
  ['body', 'Body']
]

// What the page was showing, kept while the plugin is loaded so coming back does not start over.
const $catalog = atom({ query: '', results: null, error: null, loading: false, open: null })

// The tools this workspace has already run, for the page's starting view.
const $recent = atom(null)

function loadRecent() {
  return rest('/recent')
    .then(data => $recent.set(data.tools ?? []))
    .catch(() => $recent.set($recent.get() ?? []))
}

function ago(stamp) {
  const then = Date.parse(stamp || '')

  if (!Number.isFinite(then)) {
    return ''
  }

  const minutes = Math.max(0, Math.round((Date.now() - then) / 60000))

  if (minutes < 1) {
    return 'just now'
  }

  if (minutes < 60) {
    return `${minutes}m ago`
  }

  if (minutes < 60 * 24) {
    return `${Math.round(minutes / 60)}h ago`
  }

  return `${Math.round(minutes / (60 * 24))}d ago`
}

/** A past run's input as the form holds it: text for everything but yes/no fields. */
function valuesFrom(input) {
  const values = {}

  for (const [part] of PARTS) {
    for (const [key, value] of Object.entries(input?.[part] ?? {})) {
      values[`${part}.${key}`] =
        typeof value === 'boolean'
          ? value
          : typeof value === 'string'
            ? value
            : Array.isArray(value) && value.every(item => typeof item === 'string')
              ? value.join(', ')
              : typeof value === 'number'
                ? String(value)
                : JSON.stringify(value)
    }
  }

  return values
}

let searchSeq = 0

async function search(query) {
  const text = query.trim()
  const seq = ++searchSeq

  if (!text) {
    $catalog.set({ ...$catalog.get(), query, results: null, error: null, loading: false })

    return
  }

  $catalog.set({ ...$catalog.get(), query, loading: true, error: null })

  let next

  try {
    const data = await rest(`/discover?q=${encodeURIComponent(text)}&limit=24`)

    next = { results: data.results ?? [], error: data.error ?? null }
  } catch (error) {
    next = { results: [], error: { code: 'BACKEND', message: error?.message || 'The Monid backend is not reachable.' } }
  }

  if (seq === searchSeq) {
    $catalog.set({ ...$catalog.get(), ...next, loading: false })
  }
}

/** The short price for a card: the unit price when there is one, else the range. */
function shortPrice(tool) {
  const price = tool.price || {}
  const amount = price.amount?.value

  if (price.type === 'PER_CALL' && typeof amount === 'number') {
    return `${money(amount)} / call`
  }

  if (price.type === 'PER_RESULT' && typeof amount === 'number') {
    return `${money(amount)} / result`
  }

  return priceLabel(tool.estimate)
}

function fieldsOf(tool) {
  const fields = []

  for (const [part, partLabel] of PARTS) {
    const schema = tool.input?.[part]

    if (!schema || typeof schema.properties !== 'object') {
      continue
    }

    const required = new Set(Array.isArray(schema.required) ? schema.required : [])

    for (const [key, spec] of Object.entries(schema.properties)) {
      if (spec && typeof spec === 'object') {
        fields.push({ id: `${part}.${key}`, part, partLabel, key, spec, required: required.has(key) })
      }
    }
  }

  const selectors = new Set((tool.price?.selectors ?? []).map(s => `${s.in === 'query' ? 'queryParams' : s.in === 'path' ? 'pathParams' : s.in || 'body'}.${s.key}`))
  const rank = field => (field.required ? 0 : selectors.has(field.id) ? 1 : /limit|max|count/i.test(field.key) ? 2 : 3)

  return fields.map(field => ({ ...field, rank: rank(field) })).sort((a, b) => a.rank - b.rank)
}

/** Form values to the input `monid run` takes. `bad` lists fields whose text is not valid yet. */
function buildInput(fields, values) {
  const input = {}
  const bad = []
  const missing = []

  for (const field of fields) {
    const raw = values[field.id]
    const type = Array.isArray(field.spec.type) ? field.spec.type[0] : field.spec.type
    let value

    if (type === 'boolean') {
      value = typeof raw === 'boolean' ? raw : undefined
    } else if (raw == null || String(raw).trim() === '') {
      value = undefined
    } else if (type === 'integer' || type === 'number') {
      const parsed = Number(raw)

      if (!Number.isFinite(parsed) || (type === 'integer' && !Number.isInteger(parsed))) {
        bad.push(field.key)
      } else {
        value = parsed
      }
    } else if (type === 'array' && (field.spec.items?.type ?? 'string') === 'string') {
      value = String(raw).split(',').map(item => item.trim()).filter(Boolean)
    } else if (type === 'string' || field.spec.enum) {
      value = String(raw)
    } else {
      try {
        value = JSON.parse(raw)
      } catch {
        bad.push(field.key)
      }
    }

    if (value === undefined) {
      if (field.required && !bad.includes(field.key)) {
        missing.push(field.key)
      }

      continue
    }

    input[field.part] = { ...(input[field.part] || {}), [field.key]: value }
  }

  return { input, bad, missing }
}

const sleep = ms => new Promise(resolve => window.setTimeout(resolve, ms))

/** Open a fresh chat with the request waiting in the composer. The person still presses send. */
async function draftInChat(text) {
  if (host.composer && typeof host.newChat === 'function') {
    host.newChat()

    for (let attempt = 0; attempt < 20; attempt += 1) {
      await sleep(150)

      if ((await host.composer.setDraft('new', text)) || (await host.composer.setDraft(null, text))) {
        host.composer.focus?.(null)

        return true
      }
    }
  }

  if (await os?.writeClipboard?.(text)) {
    host.notify({ kind: 'info', message: 'Copied the request. Paste it into a chat.' })
  } else {
    host.notify({ kind: 'warning', message: 'Could not open a chat for this request.' })
  }

  return false
}

const control = {
  width: '100%',
  minWidth: 0,
  minHeight: 30,
  padding: '4px 8px',
  borderRadius: 6,
  border: line,
  background: 'transparent',
  color: 'var(--ui-text-primary)',
  font: 'inherit',
  fontSize: 12
}

function Field({ field, value, onChange }) {
  const { spec } = field
  const type = Array.isArray(spec.type) ? spec.type[0] : spec.type
  const placeholder = spec.default != null ? `Default: ${typeof spec.default === 'string' ? spec.default : JSON.stringify(spec.default)}` : ''
  let input

  if (Array.isArray(spec.enum) && spec.enum.length) {
    input = jsxs('select', {
      value: value ?? '',
      onChange: event => onChange(event.target.value),
      style: control,
      children: [
        jsx('option', { value: '', children: spec.default != null ? `Default (${spec.default})` : 'Not set' }, ''),
        ...spec.enum.map(option => jsx('option', { value: String(option), children: String(option) }, String(option)))
      ]
    })
  } else if (type === 'boolean') {
    input = jsxs('select', {
      value: value === true ? 'true' : value === false ? 'false' : '',
      onChange: event => onChange(event.target.value === '' ? undefined : event.target.value === 'true'),
      style: control,
      children: [
        jsx('option', { value: '', children: 'Not set' }, ''),
        jsx('option', { value: 'true', children: 'Yes' }, 'true'),
        jsx('option', { value: 'false', children: 'No' }, 'false')
      ]
    })
  } else if (type === 'integer' || type === 'number') {
    input = jsx(Input, { type: 'number', value: value ?? '', placeholder, onChange: event => onChange(event.target.value) })
  } else if (type === 'array' && (spec.items?.type ?? 'string') === 'string') {
    input = jsx(Input, { value: value ?? '', placeholder: placeholder || 'One value, or several separated by commas', onChange: event => onChange(event.target.value) })
  } else if (type === 'string') {
    input = jsx(Input, { value: value ?? '', placeholder, onChange: event => onChange(event.target.value) })
  } else {
    input = jsx(Textarea, { rows: 2, value: value ?? '', placeholder: placeholder || 'JSON', onChange: event => onChange(event.target.value) })
  }

  return jsxs('label', {
    style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 4, minWidth: 0 },
    children: [
      jsxs('span', {
        style: { ...S.row, gap: 6, fontSize: 12 },
        children: [
          jsx('span', { style: { ...S.mono, fontWeight: 550 }, children: field.key }),
          field.required ? jsx('span', { style: { color: 'var(--ui-accent)', fontSize: 11 }, children: 'required' }) : null,
          jsx('span', { style: { ...S.muted, fontSize: 11 }, children: [type, field.partLabel === 'Body' ? null : field.partLabel.toLowerCase()].filter(Boolean).join(' · ') })
        ]
      }),
      input,
      spec.description ? jsx('span', { style: { ...S.muted, fontSize: 11 }, children: spec.description }) : null
    ]
  })
}

function ToolDetail({ pick, onBack }) {
  const [state, setState] = useState({ tool: null, error: null })
  const [values, setValues] = useState({})
  const [more, setMore] = useState(false)
  const [estimate, setEstimate] = useState(null)
  const [sending, setSending] = useState(false)
  const overview = useValue($overview)

  useEffect(() => {
    let live = true

    setState({ tool: null, error: null })
    setValues(pick.input ? valuesFrom(pick.input) : {})
    setMore(Boolean(pick.input))
    setEstimate(null)
    rest('/inspect', { method: 'POST', body: { provider: pick.provider, endpoint: pick.endpoint } })
      .then(data => live && setState({ tool: data.tool, error: data.error }))
      .catch(error => live && setState({ tool: null, error: { message: error?.message || 'Could not load this tool.' } }))

    return () => {
      live = false
    }
  }, [pick.provider, pick.endpoint, pick.input])

  const tool = state.tool
  const fields = tool ? fieldsOf(tool) : []
  const built = buildInput(fields, values)
  const inputJson = JSON.stringify(built.input)

  useEffect(() => {
    if (!tool) {
      return undefined
    }

    let live = true
    const timer = window.setTimeout(() => {
      rest('/estimate', { method: 'POST', body: { provider: tool.provider, endpoint: tool.endpoint, input: JSON.parse(inputJson) } })
        .then(data => live && data.estimate && setEstimate(data.estimate))
        .catch(() => {})
    }, 300)

    return () => {
      live = false
      window.clearTimeout(timer)
    }
  }, [tool, inputJson])

  const back = jsx('div', { children: jsx(Button, { size: 'xs', variant: 'ghost', onClick: onBack, children: '← Results' }) })

  if (!tool) {
    return jsxs('div', {
      style: { display: 'grid', gap: 12 },
      children: [
        back,
        jsxs('div', {
          style: { ...S.row, ...S.muted, fontSize: 12 },
          children: state.error ? [state.error.message] : [jsx(GlyphSpinner, {}), `Loading ${pick.providerName || pick.provider} ${pick.endpoint}…`]
        })
      ]
    })
  }

  const set = (id, value) => setValues(current => ({ ...current, [id]: value }))
  const main = fields.filter(field => field.rank < 3)
  const rest_ = fields.filter(field => field.rank === 3)
  const shown = more ? fields : main.length ? main : fields.slice(0, 6)
  const hidden = fields.length - shown.length
  const variants = (tool.price?.variants ?? []).filter(v => v && v.when && typeof v.price?.amount?.value === 'number')
  const perResult = variant => (variant.price.type === 'PER_RESULT' ? ' / result' : '')
  const selector = (tool.price?.selectors ?? [])[0]
  const selectorField = selector ? fields.find(field => field.key === selector.key) : null
  const health = tool.metrics?.status
  const balance = overview?.wallet?.balance
  const blocked = built.missing.length > 0 || built.bad.length > 0

  const send = async () => {
    setSending(true)
    await draftInChat(
      `Use Monid to run ${tool.providerName} ${tool.endpoint} (provider "${tool.provider}") with this input: ${JSON.stringify(built.input)}. Quote it first.`
    )
    setSending(false)
  }

  return jsxs('div', {
    style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 16 },
    children: [
      back,
      jsxs('div', {
        style: { display: 'grid', gap: 6 },
        children: [
          jsxs('div', {
            style: { ...S.row, alignItems: 'baseline', flexWrap: 'wrap', gap: 10 },
            children: [
              jsx('span', { style: { alignSelf: 'center', display: 'inline-flex' }, children: jsx(Monogram, { name: tool.providerName || tool.provider, size: 30 }) }),
              jsx('span', { style: { fontSize: 20, fontWeight: 650, letterSpacing: '-0.01em' }, children: tool.providerName }),
              jsx('span', { style: { ...S.mono, ...S.soft, fontSize: 13, overflowWrap: 'anywhere' }, children: tool.endpoint }),
              health ? jsxs('span', { style: { ...S.row, gap: 6, fontSize: 11, ...S.soft }, children: [jsx(Dot, { color: HEALTH[health] || 'var(--ui-text-tertiary)' }), health] }) : null
            ]
          }),
          jsx('div', { style: { ...S.soft, fontSize: 13, maxWidth: 760 }, children: tool.description }),
          tool.summary ? jsx('div', { style: { ...S.muted, fontSize: 12, maxWidth: 760 }, children: tool.summary }) : null
        ]
      }),
      jsxs('div', {
        style: { display: 'flex', flexWrap: 'wrap', gap: 20, alignItems: 'flex-start' },
        children: [
          jsxs('div', {
            style: { flex: '1 1 380px', minWidth: 0, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12 },
            children: [
              jsx('div', { style: S.eyebrow, children: 'Input' }),
              fields.length
                ? jsx('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12 }, children: shown.map(field => jsx(Field, { field, value: values[field.id], onChange: value => set(field.id, value) }, field.id)) })
                : jsx('div', { style: { ...S.muted, fontSize: 12 }, children: 'This tool takes no input.' }),
              hidden > 0 || (more && rest_.length)
                ? jsx('div', {
                    children: jsx(Button, { size: 'xs', variant: 'ghost', onClick: () => setMore(!more), children: more ? 'Fewer options' : `${hidden} more option${hidden === 1 ? '' : 's'}` })
                  })
                : null
            ]
          }),
          jsxs('div', {
            style: { flex: '0 1 320px', minWidth: 260, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12, position: 'sticky', top: 0 },
            children: [
              jsxs('div', {
                style: { ...S.card, ...S.pad, display: 'grid', gap: 8, maxWidth: 'none' },
                children: [
                  jsx('div', { style: S.eyebrow, children: 'Estimate' }),
                  jsx('div', { style: S.big, children: priceLabel(estimate || tool.estimate) }),
                  jsx('div', { style: { ...S.soft, fontSize: 12 }, children: (estimate || tool.estimate)?.basis }),
                  tool.metrics?.runTimeMs
                    ? jsx('div', { style: { ...S.muted, fontSize: 11, ...S.num }, children: `typical ${seconds(tool.metrics.runTimeMs.p50)} · tail ${seconds(tool.metrics.runTimeMs.p95)}` })
                    : null,
                  typeof balance === 'number' ? jsx('div', { style: { ...S.muted, fontSize: 11, ...S.num }, children: `Balance ${money(balance)}` }) : null,
                  jsx('div', {
                    style: { paddingTop: 4 },
                    children: jsx(Button, { size: 'sm', disabled: blocked || sending, onClick: send, children: 'Send to chat' })
                  }),
                  jsx('div', {
                    style: { fontSize: 11, color: blocked ? 'var(--ui-yellow)' : 'var(--ui-text-tertiary)' },
                    children: built.bad.length
                      ? `Check: ${built.bad.join(', ')}`
                      : built.missing.length
                        ? `Needs: ${built.missing.join(', ')}`
                        : 'Opens a new chat with the request ready. Nothing runs until you confirm the quote there.'
                  })
                ]
              }),
              variants.length
                ? jsxs('div', {
                    style: { display: 'grid', gap: 6 },
                    children: [
                      jsx('div', { style: S.eyebrow, children: selector?.label ? `Price by ${String(selector.label).toLowerCase()}` : 'Prices' }),
                      jsx('div', {
                        style: { border: line, borderRadius: 8, overflow: 'hidden' },
                        children: variants.map((variant, index) => {
                          const choice = selector ? variant.when[selector.key] : null
                          // `false` is Monid's way of writing "this field is not set": the default.
                          const target = choice === false || choice == null ? '' : String(choice)
                          const active = selectorField && (values[selectorField.id] ?? '') === target

                          return jsxs(
                            'button',
                            {
                              type: 'button',
                              disabled: !selectorField,
                              onClick: () => set(selectorField.id, active ? '' : target),
                              style: {
                                ...S.between,
                                width: '100%',
                                padding: '6px 10px',
                                border: 'none',
                                borderTop: index ? line : 'none',
                                background: active ? tint('var(--ui-accent)', 14) : 'transparent',
                                color: 'var(--ui-text-primary)',
                                cursor: selectorField ? 'pointer' : 'default',
                                font: 'inherit',
                                fontSize: 12,
                                textAlign: 'left'
                              },
                              children: [
                                jsx('span', { style: { ...S.soft, ...S.clip }, children: variant.label || target || 'default' }),
                                jsx('span', { style: { ...S.num, whiteSpace: 'nowrap' }, children: `${money(variant.price.amount.value)}${perResult(variant)}` })
                              ]
                            },
                            `${choice}:${index}`
                          )
                        })
                      })
                    ]
                  })
                : null,
              ...(tool.price?.notes ?? tool.notes ?? []).slice(0, 3).map((note, index) => jsx('div', { style: { ...S.muted, fontSize: 11 }, children: String(note) }, `n:${index}`))
            ]
          })
        ]
      })
    ]
  })
}

function ToolCard({ tool, onOpen }) {
  const health = tool.metrics?.status

  return jsxs('button', {
    type: 'button',
    onClick: onOpen,
    style: {
      ...S.card,
      maxWidth: 'none',
      display: 'grid',
      gap: 8,
      alignContent: 'start',
      padding: '12px 14px',
      textAlign: 'left',
      cursor: 'pointer',
      font: 'inherit',
      fontSize: 13
    },
    children: [
      jsxs('div', {
        style: S.between,
        children: [
          jsxs('span', {
            style: { ...S.row, gap: 8 },
            children: [
              jsx(Monogram, { name: tool.providerName || tool.provider }),
              jsx('span', { style: { fontWeight: 600, ...S.clip }, children: tool.providerName || tool.provider })
            ]
          }),
          health ? jsxs('span', { style: { ...S.row, gap: 5, fontSize: 11, ...S.muted }, children: [jsx(Dot, { color: HEALTH[health] || 'var(--ui-text-tertiary)' }), health] }) : null
        ]
      }),
      jsx('div', { style: { ...S.mono, ...S.soft, ...S.clip, fontSize: 11 }, children: tool.endpoint }),
      jsx('div', {
        style: { ...S.muted, fontSize: 12, display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden', minHeight: '3.9em' },
        children: tool.description
      }),
      jsxs('div', {
        style: { ...S.between, ...S.num, fontSize: 12, paddingTop: 2 },
        children: [
          jsx('span', { style: { fontWeight: 600 }, children: shortPrice(tool) }),
          jsx('span', { style: { ...S.muted, fontSize: 11 }, children: tool.metrics?.runTimeMs ? `typical ${seconds(tool.metrics.runTimeMs.p50)}` : '' })
        ]
      })
    ]
  })
}

function RecentCard({ tool, onOpen }) {
  const [loading, setLoading] = useState(false)

  const again = async event => {
    event.stopPropagation()
    setLoading(true)

    let input = null

    try {
      input = (await rest(`/runs/${tool.lastRunId}/input`)).input
    } catch {
      input = null
    }

    setLoading(false)
    onOpen(input)
  }

  return jsxs('div', {
    role: 'button',
    tabIndex: 0,
    onClick: () => onOpen(null),
    onKeyDown: event => {
      if (event.key === 'Enter') {
        onOpen(null)
      }
    },
    style: { ...S.card, maxWidth: 'none', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8, padding: '12px 14px', cursor: 'pointer' },
    children: [
      jsxs('div', {
        style: { ...S.row, gap: 10 },
        children: [
          jsx(Monogram, { name: tool.providerName, size: 32 }),
          jsxs('div', {
            style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', minWidth: 0 },
            children: [
              jsx('span', { style: { fontWeight: 600, ...S.clip }, children: tool.providerName }),
              jsx('span', { style: { ...S.mono, ...S.soft, ...S.clip, fontSize: 11 }, children: tool.endpoint })
            ]
          })
        ]
      }),
      jsxs('div', {
        style: { ...S.between, fontSize: 11, ...S.muted, ...S.num },
        children: [
          jsx('span', { children: `${tool.runs} run${tool.runs === 1 ? '' : 's'} · ${money(tool.spent)} spent` }),
          jsx('span', { children: ago(tool.lastAt) })
        ]
      }),
      jsx('div', {
        children: jsx(Button, { size: 'xs', variant: 'secondary', disabled: loading, onClick: again, children: loading ? 'Loading…' : 'Use again' })
      })
    ]
  })
}

function CategoryTile({ name, hint, index, onPick }) {
  const color = HUES[index % HUES.length]

  return jsxs('button', {
    type: 'button',
    onClick: onPick,
    style: {
      display: 'grid',
      gridTemplateColumns: 'minmax(0, 1fr)',
      gap: 3,
      padding: '11px 13px',
      borderRadius: 10,
      border: `1px solid ${tint(color, 30)}`,
      background: tint(color, 10),
      color: 'var(--ui-text-primary)',
      cursor: 'pointer',
      font: 'inherit',
      textAlign: 'left'
    },
    children: [
      jsxs('span', { style: { ...S.row, gap: 7, fontSize: 13, fontWeight: 600 }, children: [jsx(Dot, { color }), name] }),
      jsx('span', { style: { ...S.muted, fontSize: 11, ...S.clip }, children: hint })
    ]
  })
}

function StartView({ onSearch, onOpen }) {
  const recent = useValue($recent)

  useEffect(() => {
    void loadRecent()
  }, [])

  return jsxs('div', {
    style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 22 },
    children: [
      recent && recent.length
        ? jsxs('section', {
            style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 10 },
            children: [
              jsx('div', { style: S.eyebrow, children: 'Your tools' }),
              jsx('div', {
                style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))', gap: 12 },
                children: recent.slice(0, 8).map(tool =>
                  jsx(
                    RecentCard,
                    { tool, onOpen: input => onOpen({ provider: tool.provider, providerName: tool.providerName, endpoint: tool.endpoint, input }) },
                    `${tool.provider}${tool.endpoint}`
                  )
                )
              })
            ]
          })
        : null,
      jsxs('section', {
        style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 10 },
        children: [
          jsx('div', { style: S.eyebrow, children: 'Browse by category' }),
          jsx('div', {
            style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', gap: 10 },
            children: CATEGORIES.map(([name, query, hint], index) => jsx(CategoryTile, { name, hint, index, onPick: () => onSearch(query) }, name))
          })
        ]
      })
    ]
  })
}

function CatalogPage() {
  const catalog = useValue($catalog)
  const overview = useValue($overview)
  const [text, setText] = useState(catalog.query)

  useEffect(() => {
    if (text.trim() === catalog.query.trim()) {
      return undefined
    }

    const timer = window.setTimeout(() => void search(text), 450)

    return () => window.clearTimeout(timer)
  }, [text, catalog.query])

  const open = pick => $catalog.set({ ...$catalog.get(), open: pick })
  const results = catalog.results
  const setup = overview?.error && !overview.wallet ? overview.error : null

  return jsx('div', {
    style: { height: '100%', overflow: 'auto', color: 'var(--ui-text-primary)' },
    children: jsxs('div', {
      style: { maxWidth: 1080, margin: '0 auto', padding: '28px 28px 56px', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 20 },
      children: [
        jsxs('header', {
          style: { ...S.between, alignItems: 'flex-end', flexWrap: 'wrap' },
          children: [
            jsxs('div', {
              style: { display: 'grid', gap: 4 },
              children: [
                jsxs('span', { style: { ...S.row, gap: 6, ...S.eyebrow }, children: [jsx(Coin, { size: 12 }), 'Monid'] }),
                jsx('div', { style: { fontSize: 22, fontWeight: 650, letterSpacing: '-0.02em' }, children: 'Find a tool' }),
                jsx('div', { style: { ...S.muted, fontSize: 12 }, children: 'Searching and looking at a tool is free. A run is paid, and always asks first.' })
              ]
            }),
            typeof overview?.wallet?.balance === 'number'
              ? jsxs('div', {
                  style: { textAlign: 'right', ...S.num },
                  children: [jsx('div', { style: S.eyebrow, children: 'Balance' }), jsx('div', { style: { fontSize: 18, fontWeight: 650 }, children: money(overview.wallet.balance) })]
                })
              : null
          ]
        }),
        setup
          ? jsx('div', { style: { ...S.card, maxWidth: 'none' }, children: jsx(Setup, { error: setup }) })
          : catalog.open
            ? jsx(ToolDetail, { pick: catalog.open, onBack: () => open(null) })
            : jsxs('div', {
                style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 16 },
                children: [
                  jsx(SearchField, {
                    variant: 'box',
                    'aria-label': 'Search Monid tools',
                    placeholder: 'What do you need? Try "twitter posts" or "image generation"',
                    value: text,
                    loading: catalog.loading,
                    onChange: setText,
                    onClear: () => {
                      setText('')
                      void search('')
                    },
                    onKeyDown: event => {
                      if (event.key === 'Enter') {
                        void search(text)
                      }
                    }
                  }),
                  catalog.error
                    ? jsx('div', { style: { fontSize: 12, color: 'var(--ui-yellow)' }, children: catalog.error.message })
                    : results == null
                      ? catalog.loading
                        ? jsx('div', { style: { ...S.muted, fontSize: 12 }, children: 'Searching…' })
                        : jsx(StartView, {
                            onOpen: open,
                            onSearch: query => {
                              setText(query)
                              void search(query)
                            }
                          })
                      : results.length === 0
                        ? jsx('div', { style: { ...S.muted, fontSize: 12 }, children: catalog.loading ? 'Searching…' : `Nothing matched "${catalog.query.trim()}". Try fewer words.` })
                        : jsx('div', {
                            style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: 12, opacity: catalog.loading ? 0.6 : 1 },
                            children: results.map(tool =>
                              jsx(ToolCard, { tool, onOpen: () => open({ provider: tool.provider, providerName: tool.providerName, endpoint: tool.endpoint }) }, `${tool.provider}${tool.endpoint}`)
                            )
                          })
                ]
              })
      ]
    })
  })
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default {
  id: ID,
  name: 'Monid',
  register(ctx) {
    rest = (path, options) => ctx.rest(path, options)
    os = ctx.os ?? null
    pet = ctx.pet ?? null
    lastLoad = 0
    watchUntil = 0
    seenStatus = new Map()

    ctx.onDispose(() => {
      rest = null
      os = null
      pet = null
      $overview.set(null)
      $spend.set(null)
      $catalog.set({ query: '', results: null, error: null, loading: false, open: null })
      $recent.set(null)
    })

    void refresh()
    ctx.setInterval(tick, 1000)

    // A quote was just made, or a Monid call just went by: look again soon.
    ctx.onEvent(`plugin.${ID}.quote.created`, () => watch(60000))

    for (const type of ['tool.start', 'tool.complete']) {
      ctx.onEvent(type, event => {
        if (mentionsMonid(event?.payload)) {
          watch(60000)
          ctx.setTimeout(() => void refresh(), 900)
        }
      })
    }

    ctx.registerMany([
      {
        id: 'quote',
        area: TRANSCRIPT_DIRECTIVE_AREA,
        data: {
          name: 'monid-quote',
          render: ({ attrs, sessionId }) => {
            const id = String((attrs && attrs.id) || '')

            // Attributes are model output. Anything that is not a quote id renders nothing.
            return QUOTE_ID.test(id)
              ? jsx('div', { style: { margin: '6px 0' }, children: jsx(QuoteCard, { id, sessionId }) })
              : null
          }
        }
      },
      {
        id: 'runs',
        area: 'panes',
        title: 'Monid',
        data: { placement: 'right', width: '300px' },
        render: () => jsx(RunsPane, {})
      },
      {
        id: 'chip',
        area: STATUSBAR_AREAS.right,
        order: 75,
        render: () => jsx(WalletChip, {})
      },
      {
        id: 'page',
        area: ROUTES_AREA,
        data: { path: PAGE },
        render: () => jsx(CatalogPage, {})
      },
      {
        id: 'nav',
        area: SIDEBAR_NAV_AREA,
        order: 65,
        data: { path: PAGE, label: 'Monid', codicon: 'compass' }
      },
      {
        id: 'browse',
        area: PALETTE_AREA,
        data: {
          id: 'monid.browse',
          label: 'Monid: Find a tool',
          keywords: ['monid', 'tools', 'catalog', 'search', 'discover'],
          run: () => host.navigate(PAGE)
        }
      },
      {
        id: 'refresh',
        area: PALETTE_AREA,
        data: {
          id: 'monid.refresh',
          label: 'Monid: Refresh balance and runs',
          keywords: ['monid', 'balance', 'wallet', 'runs'],
          run: () => void refresh()
        }
      },
      {
        id: 'dashboard',
        area: PALETTE_AREA,
        data: {
          id: 'monid.dashboard',
          label: 'Monid: Open the dashboard',
          keywords: ['monid', 'dashboard', 'top up'],
          run: () => void os?.openExternal?.(DASHBOARD)
        }
      }
    ])
  }
}
