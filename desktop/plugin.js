/**
 * Monid for Hermes Desktop.
 *
 *  - a quote card in the chat: what a run will cost, from Monid's own price, with Run and Cancel;
 *  - a runs pane: recent runs, live progress for the ones in flight, what each one was charged;
 *  - a balance chip in the status bar.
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
  PALETTE_AREA,
  Popover,
  PopoverContent,
  PopoverTrigger,
  STATUSBAR_AREAS,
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
          jsx(Button, { size: 'xs', variant: 'ghost', onClick: () => os?.openExternal?.(WALLET), children: 'Top up' })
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
