/**
 * Monid for Hermes Desktop.
 *
 *  - a quote card in the chat: what a run will cost, from Monid's own price, with Run and Cancel;
 *  - a runs pane: recent runs, live progress for the ones in flight, what each one was charged;
 *  - a balance chip in the status bar;
 *  - a page for searching Monid's tools, with each tool's input as a form and a live estimate;
 *  - a finished run's results, drawn by kind: places, products, posts, media, or a table;
 *  - a per-chat allowance, tools side by side, spend by day, and pinned tools;
 *  - plans (several runs, one yes), a real map for places, and a studio for image and video models.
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
  COMPOSER_AREAS,
  GlyphSpinner,
  host,
  Input,
  PALETTE_AREA,
  Popover,
  PopoverContent,
  PopoverTrigger,
  ROUTES_AREA,
  SearchField,
  SESSION_ROW_AREAS,
  SIDEBAR_NAV_AREA,
  STATUSBAR_AREAS,
  Textarea,
  Tip,
  TRANSCRIPT_DIRECTIVE_AREA,
  useValue
} from '@hermes/plugin-sdk'
import { useEffect, useRef, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

const ID = 'hermes-monid'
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

// For a screen share or a recording: amounts are drawn as dots, and where a line would be only
// a price or a run time it is left out. Runs still ask first.
const $private = atom(false)

function money(value) {
  if ($private.get()) {
    return '•••'
  }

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

/** Monid's word for a tool's health, or nothing when it has none: "unknown" on a card says nothing useful. */
const healthOf = item => {
  const status = String(item?.metrics?.status || '').toLowerCase()

  return status && status !== 'unknown' ? item.metrics.status : null
}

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

  // Monid's result count is what it billed for, not how many things came back, so it is not shown.
  if (typeof run.httpStatus === 'number' && run.httpStatus >= 400) {
    parts.push(`provider answered ${run.httpStatus}`)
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

// ---------------------------------------------------------------------------
// Monid's own artwork, unaltered, from the brand kit at monid.ai/brand.
// The kit's rules: one colour per instance, white on dark grounds and Monid Blue on light ones,
// the mark always after the wordmark, nothing rotated, stretched, outlined or re-typed.
// These two inks are Monid's, not theme colours, so they are fixed values on purpose.
// ---------------------------------------------------------------------------

const ASTRID_PATH = 'M68 44.6777L70 0.824707C66.7578 0.282227 63.4268 0 60.0303 0C56.6123 0 53.2617 0.285645 50 0.834473L52 44.6816L10.0078 20.8594C5.7666 25.9844 2.36133 31.8257 0 38.1753L45.001 60L0 83C2.36133 89.3496 5.7666 95.1909 10.0078 100.316L52 75.3184L50 119.166C53.2617 119.714 56.6123 120 60.0303 120C63.4268 120 66.7578 119.718 70 119.175L68 75.3228L109.982 100.509C111.691 98.4463 113.265 96.2671 114.689 93.9854L116.758 90.4019C117.22 89.5332 117.661 88.6514 118.082 87.7578C118.781 86.2705 119.422 84.75 120 83.1992L75 60L120 37.3101C119.104 34.9062 118.06 32.5757 116.876 30.3291L114.556 26.3101C113.167 24.106 111.638 21.9985 109.982 20L68 44.6777Z'
const LOCKUP_PATHS = [
  'M430.267 66.9976L431.833 32.646C429.294 32.2211 426.684 32 424.024 32C421.346 32 418.722 32.2238 416.167 32.6537L417.733 67.0006L384.839 48.3398C381.517 52.3544 378.85 56.9301 377 61.904L412.251 79L377 97.0167C378.85 101.991 381.517 106.566 384.839 110.581L417.733 90.9994L416.167 125.346C418.722 125.776 421.346 126 424.024 126C426.684 126 429.294 125.779 431.833 125.354L430.267 91.0028L463.153 110.732C464.492 109.116 465.724 107.409 466.84 105.622L468.46 102.815C468.822 102.134 469.168 101.444 469.498 100.744C470.045 99.5786 470.547 98.3875 471 97.1727L435.75 79L471 61.2262C470.299 59.3432 469.48 57.5176 468.553 55.7578L466.735 52.6095C465.647 50.883 464.45 49.2322 463.153 47.6667L430.267 66.9976Z',
  'M9.576 126V37.8H19.656L56.322 98.154H49.77L86.436 37.8H96.516V126H82.026V63.252L85.302 64.134L58.086 108.864H48.006L20.79 64.134L24.066 63.252V126H9.576ZM141.472 127.26C135.592 127.26 130.258 125.874 125.47 123.102C120.682 120.246 116.86 116.424 114.004 111.636C111.232 106.848 109.846 101.514 109.846 95.634C109.846 89.754 111.232 84.462 114.004 79.758C116.86 75.054 120.682 71.316 125.47 68.544C130.258 65.688 135.592 64.26 141.472 64.26C147.436 64.26 152.812 65.646 157.6 68.418C162.388 71.19 166.168 74.97 168.94 79.758C171.796 84.462 173.224 89.754 173.224 95.634C173.224 101.514 171.796 106.848 168.94 111.636C166.168 116.424 162.388 120.246 157.6 123.102C152.812 125.874 147.436 127.26 141.472 127.26ZM141.472 113.904C144.916 113.904 147.94 113.148 150.544 111.636C153.232 110.04 155.29 107.856 156.718 105.084C158.23 102.312 158.986 99.162 158.986 95.634C158.986 92.106 158.23 88.998 156.718 86.31C155.206 83.622 153.148 81.522 150.544 80.01C147.94 78.414 144.916 77.616 141.472 77.616C138.112 77.616 135.088 78.414 132.4 80.01C129.796 81.522 127.738 83.622 126.226 86.31C124.798 88.998 124.084 92.106 124.084 95.634C124.084 99.162 124.798 102.312 126.226 105.084C127.738 107.856 129.796 110.04 132.4 111.636C135.088 113.148 138.112 113.904 141.472 113.904ZM226.204 126V91.098C226.204 87.066 224.902 83.748 222.298 81.144C219.778 78.54 216.502 77.238 212.47 77.238C209.782 77.238 207.388 77.826 205.288 79.002C203.188 80.178 201.55 81.816 200.374 83.916C199.198 86.016 198.61 88.41 198.61 91.098L193.192 88.074C193.192 83.454 194.2 79.38 196.216 75.852C198.232 72.24 201.004 69.426 204.532 67.41C208.144 65.31 212.176 64.26 216.628 64.26C221.164 64.26 225.196 65.436 228.724 67.788C232.252 70.056 235.024 73.038 237.04 76.734C239.056 80.346 240.064 84.126 240.064 88.074V126H226.204ZM184.75 126V65.52H198.61V126H184.75ZM254.275 126V65.52H268.135V126H254.275ZM261.205 54.432C258.853 54.432 256.879 53.634 255.283 52.038C253.771 50.442 253.015 48.468 253.015 46.116C253.015 43.764 253.771 41.79 255.283 40.194C256.879 38.598 258.853 37.8 261.205 37.8C263.641 37.8 265.615 38.598 267.127 40.194C268.639 41.79 269.395 43.764 269.395 46.116C269.395 48.468 268.639 50.442 267.127 52.038C265.615 53.634 263.641 54.432 261.205 54.432ZM309.006 127.26C303.546 127.26 298.59 125.874 294.138 123.102C289.77 120.33 286.284 116.592 283.68 111.888C281.16 107.1 279.9 101.766 279.9 95.886C279.9 89.922 281.16 84.588 283.68 79.884C286.284 75.096 289.77 71.316 294.138 68.544C298.59 65.688 303.546 64.26 309.006 64.26C313.626 64.26 317.7 65.268 321.228 67.284C324.84 69.216 327.696 71.904 329.796 75.348C331.896 78.792 332.946 82.698 332.946 87.066V104.454C332.946 108.822 331.896 112.728 329.796 116.172C327.78 119.616 324.966 122.346 321.354 124.362C317.742 126.294 313.626 127.26 309.006 127.26ZM311.274 114.156C314.718 114.156 317.7 113.4 320.22 111.888C322.824 110.292 324.84 108.108 326.268 105.336C327.696 102.564 328.41 99.372 328.41 95.76C328.41 92.148 327.696 88.956 326.268 86.184C324.84 83.412 322.824 81.27 320.22 79.758C317.7 78.162 314.718 77.364 311.274 77.364C307.914 77.364 304.932 78.162 302.328 79.758C299.808 81.27 297.792 83.412 296.28 86.184C294.852 88.956 294.138 92.148 294.138 95.76C294.138 99.372 294.852 102.564 296.28 105.336C297.792 108.108 299.808 110.292 302.328 111.888C304.932 113.4 307.914 114.156 311.274 114.156ZM341.388 126H327.528V109.746L329.922 95.004L327.528 80.388V35.28H341.388V126Z'
]
const MONID_INK = { dark: 'rgb(255 255 255)', light: 'rgb(0 22 215)' }
const NAV_ICON = 'monid-astrid'
const $dark = atom(true)

/**
 * Light text means a dark theme. The app sets its text colour below the body, so read it from
 * one of the app's own icons; the body alone answers "dark" in every theme.
 */
function readDark() {
  if (typeof document === 'undefined') {
    return true
  }

  const probe = document.querySelector('.codicon') || document.body
  const ink = probe ? getComputedStyle(probe).color.match(/[\d.]+/g) : null

  return ink ? (Number(ink[0]) + Number(ink[1]) + Number(ink[2])) / 3 > 128 : true
}

/**
 * Hermes draws a sidebar row's icon from a built-in icon name, with no way to pass artwork.
 * This gives our own name a shape: the mark as a mask, in the row's own text colour and at the
 * optical size of the icons around it, so the row reads as one of the set.
 */
function navIconCss() {
  const art = encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><path d="${ASTRID_PATH}"/></svg>`)
  const mask = `url("data:image/svg+xml,${art}") center / 76% no-repeat`

  return `.codicon.codicon-${NAV_ICON}::before { content: ""; display: block; width: 1em; height: 1em; background: currentColor; -webkit-mask: ${mask}; mask: ${mask}; }`
}

/** Motion for the flow: tiles step in, pins drop, pictures come into focus, a live wire runs. */
function flowCss() {
  const delays = Array.from({ length: 12 }, (_, index) => `.monid-arrive .monid-item:nth-child(${index + 1}), .monid-arrive .monid-pin:nth-of-type(${index + 1}) { animation-delay: ${120 + index * 110}ms; }`).join('\n')

  return `
@keyframes monid-rise { from { opacity: 0; transform: translateY(12px); } to { opacity: 1; transform: none; } }
@keyframes monid-drop { 0% { opacity: 0; transform: translateY(-30px) scale(0.6); } 70% { opacity: 1; transform: translateY(2px) scale(1.06); } 100% { opacity: 1; transform: none; } }
@keyframes monid-focus { from { opacity: 0; filter: blur(16px) saturate(0.4); transform: scale(1.05); } to { opacity: 1; filter: none; transform: none; } }
@keyframes monid-sheen { from { background-position: 200% 0; } to { background-position: -200% 0; } }
@keyframes monid-run { to { stroke-dashoffset: -24; } }
.monid-tile-in { animation: monid-rise 480ms cubic-bezier(0.2, 0.8, 0.2, 1) both; }
.monid-arrive .monid-item { animation: monid-rise 420ms cubic-bezier(0.2, 0.8, 0.2, 1) both; }
.monid-arrive .monid-pin { animation: monid-drop 480ms cubic-bezier(0.2, 0.8, 0.2, 1) both; }
.monid-arrive .monid-media { animation: monid-focus 1200ms ease-out both; }
${delays}
.monid-sheen { background: linear-gradient(90deg, var(--ui-stroke-secondary) 25%, var(--ui-stroke-primary, var(--ui-text-tertiary)) 50%, var(--ui-stroke-secondary) 75%); background-size: 200% 100%; animation: monid-sheen 1.6s linear infinite; opacity: 0.6; }
.monid-wire-live { animation: monid-run 700ms linear infinite; }
.monid-stage .monid-media img, .monid-stage video.monid-media { max-height: calc(clamp(290px, 100vh - 545px, 480px) - 96px); width: 100%; object-fit: contain !important; background: transparent !important; }
@keyframes monid-spot-in { from { opacity: 0; transform: translateY(40px) scale(0.94); } to { opacity: 1; transform: none; } }
@keyframes monid-spot-out { from { opacity: 1; transform: none; } to { opacity: 0; transform: translateY(34%) scale(0.22); } }
.monid-spot-in { animation: monid-spot-in 520ms cubic-bezier(0.2, 0.8, 0.2, 1) both; }
.monid-spot-out { animation: monid-spot-out 460ms cubic-bezier(0.6, 0, 0.8, 0.2) both; }
@keyframes monid-ping { 0% { transform: scale(0.4); opacity: 0; } 35% { opacity: 1; } 100% { transform: scale(1.7); opacity: 0; } }
@keyframes monid-turn { to { transform: rotate(360deg); } }
@keyframes monid-fade { from { opacity: 0; } to { opacity: 1; } }
@keyframes monid-hand { from { opacity: 0; transform: translateX(-46px) scale(0.8); } to { opacity: 1; transform: none; } }
.monid-ping { animation: monid-ping 1.6s ease-out infinite; }
.monid-spin { animation: monid-turn 1.1s linear infinite; }
.monid-wire-in { animation: monid-fade 420ms ease-out both; }
.monid-chip { animation: monid-hand 620ms cubic-bezier(0.2, 0.8, 0.2, 1) both; }
@media (prefers-reduced-motion: reduce) { .monid-tile-in, .monid-arrive .monid-item, .monid-arrive .monid-pin, .monid-arrive .monid-media, .monid-sheen, .monid-wire-live, .monid-wire-in, .monid-chip, .monid-ping, .monid-spin { animation: none; } }
`
}

/** The Monid mark (the "Astrid"). */
function Astrid({ size = 13 }) {
  const dark = useValue($dark)

  return jsx('svg', {
    width: size,
    height: size,
    viewBox: '0 0 120 120',
    role: 'img',
    'aria-label': 'Monid',
    style: { flex: 'none' },
    children: jsx('path', { d: ASTRID_PATH, fill: dark ? MONID_INK.dark : MONID_INK.light })
  })
}

/** The Monid lockup: wordmark, then the mark. The file is cropped to the ink, so the caller leaves the clear space. */
function Lockup({ height = 18 }) {
  const dark = useValue($dark)
  const fill = dark ? MONID_INK.dark : MONID_INK.light

  return jsx('svg', {
    width: (height * 461.42) / 94,
    height,
    viewBox: '9.58 32 461.42 94',
    role: 'img',
    'aria-label': 'Monid',
    style: { flex: 'none', display: 'block' },
    children: LOCKUP_PATHS.map((d, index) => jsx('path', { d, fill }, index))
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
        // An open quote can be settled elsewhere: by the chat's allowance, or Hermes's approval prompt.
        const undecided = quote && quote.state === 'open' && !quote.expired && Date.now() - started < 5 * 60000
        // A quote the tool wrote a moment ago can reach the card before the file does.
        const missing = !quote && Date.now() - started < 8000

        if ((waiting && Date.now() - started < 15 * 60000) || missing || undecided) {
          timer = window.setTimeout(load, missing ? 1200 : undecided ? 3500 : 2500)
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
  useValue($private)

  const [{ quote, error, loaded }, setState] = useQuote(id)
  const [busy, setBusy] = useState(false)
  const run = quote?.run ?? null
  const now = useNow(isActive(run) || (quote?.state === 'confirmed' && !run))

  if (!quote) {
    return jsxs('div', {
      style: { ...S.card, ...S.pad, ...S.row, ...S.muted },
      children: loaded
        ? [
            jsx(Astrid, {}),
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

  const estimate = quote.estimate
  const label = priceLabel(estimate)
  const worst = typeof estimate.max === 'number' ? estimate.max : typeof estimate.min === 'number' ? estimate.min : null
  const balance = typeof quote.balance === 'number' ? quote.balance : null
  const openEnded = estimate.max == null
  const short = balance != null && typeof estimate.min === 'number' && estimate.min > balance
  const tight = !short && balance != null && worst != null && worst > balance
  const health = healthOf(quote)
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
            : null,
          quote.usedVia === 'allowance'
            ? jsx('div', { style: { ...S.muted, fontSize: 11 }, children: "Ran without asking: this chat's allowance covered it." })
            : null,
          run.status === 'COMPLETED' && run.resultCount !== 0 ? jsx(ResultView, { runId: run.runId, brief: true, bare: true }) : null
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
      style: { ...S.pad, ...S.divider, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 },
      children: [
        jsxs('div', {
          style: S.row,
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
        }),
        quote.canAllow
          ? jsx(AllowanceRow, { quote, onChange: allowance => setState(current => ({ ...current, quote: { ...current.quote, allowance } })) })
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
              jsxs('span', { style: { ...S.row, gap: 6, ...S.eyebrow }, children: [jsx(Astrid, { size: 12 }), 'Monid quote'] }),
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

  const viewable = run.status === 'COMPLETED' && run.resultCount !== 0

  return jsxs('div', {
    onClick: viewable ? () => openResult(run.runId) : undefined,
    title: viewable ? 'Show the results' : undefined,
    style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 6, padding: '9px 12px', borderBottom: line, cursor: viewable ? 'pointer' : 'default' },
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
                      : run.resultCount === 0
                        ? 'Nothing came back'
                        : 'Show results'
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
          jsxs('span', { style: { ...S.row, gap: 6, ...S.eyebrow }, children: [jsx(Astrid, { size: 12 }), 'Monid balance'] }),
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
  useValue($private)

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
  useValue($private)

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
            jsx(Astrid, { size: 12 }),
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
// Results: what a finished run found, drawn by kind
// ---------------------------------------------------------------------------

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/

function compact(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return ''
  }

  if (value >= 1e6) {
    return `${(value / 1e6).toFixed(value >= 1e7 ? 0 : 1)}M`
  }

  if (value >= 1e3) {
    return `${(value / 1e3).toFixed(value >= 1e4 ? 0 : 1)}K`
  }

  return String(Math.round(value))
}

/** Result text comes from a third party. It is only ever drawn as text; links open outside. */
const openLink = url => {
  if (typeof url === 'string' && url.startsWith('https://')) {
    void os?.openExternal?.(url)
  }
}

function Stars({ rating, reviews }) {
  if (typeof rating !== 'number') {
    return null
  }

  return jsxs('span', {
    style: { ...S.row, gap: 4, fontSize: 12, ...S.num, whiteSpace: 'nowrap' },
    children: [
      jsx('span', { style: { color: 'var(--ui-yellow)' }, children: '★' }),
      jsx('span', { style: { fontWeight: 600 }, children: rating.toFixed(1) }),
      typeof reviews === 'number' ? jsx('span', { style: S.muted, children: `(${compact(reviews)})` }) : null
    ]
  })
}

// A real map: OpenStreetMap's own street tiles, laid out by hand so the file needs no map
// library. In a dark theme the tiles are inverted so the map sits in the app instead of glaring. Pins and rows answer each other; a pin opens a small place card.
const TILE = 256
const DARK_TILES = 'invert(1) hue-rotate(180deg) brightness(0.92) contrast(0.86) saturate(0.55)'

const worldX = (lng, zoom) => ((lng + 180) / 360) * TILE * 2 ** zoom
const worldY = (lat, zoom) => {
  const rad = (Math.max(-85, Math.min(85, lat)) * Math.PI) / 180

  return ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * TILE * 2 ** zoom
}

/** The closest zoom at which every point fits the box, and the centre to show it from. */
function fitMap(points, width, height, pad = 44) {
  const lats = points.map(point => point.lat)
  const lngs = points.map(point => point.lng)
  const box = { n: Math.max(...lats), s: Math.min(...lats), e: Math.max(...lngs), w: Math.min(...lngs) }
  // One place alone would otherwise fill the frame with a single block.
  let zoom = points.length > 1 ? 17 : 15

  for (; zoom > 2; zoom -= 1) {
    const wide = worldX(box.e, zoom) - worldX(box.w, zoom)
    const tall = worldY(box.s, zoom) - worldY(box.n, zoom)

    if (wide <= width - pad * 2 && tall <= height - pad * 2) {
      break
    }
  }

  return { zoom, x: (worldX(box.w, zoom) + worldX(box.e, zoom)) / 2, y: (worldY(box.n, zoom) + worldY(box.s, zoom)) / 2 }
}

function TileMap({ items, active, onActive, height = 260 }) {
  const points = items.map((item, index) => ({ ...item, index })).filter(item => typeof item.lat === 'number' && typeof item.lng === 'number')
  const frame = useRef(null)
  const drag = useRef(null)
  const [width, setWidth] = useState(520)
  const dark = useValue($dark)
  const [view, setView] = useState(null)
  const [picked, setPicked] = useState(null)

  useEffect(() => {
    const node = frame.current

    if (!node) {
      return undefined
    }

    setWidth(node.clientWidth || 520)

    if (typeof ResizeObserver !== 'function') {
      return undefined
    }

    const observer = new ResizeObserver(() => setWidth(node.clientWidth || 520))

    observer.observe(node)

    return () => observer.disconnect()
  }, [])

  const count = points.length
  const fitted = count ? fitMap(points, width, height) : null
  const at = view || fitted

  if (!at) {
    return null
  }

  const size = 2 ** at.zoom
  const left = at.x - width / 2
  const top = at.y - height / 2
  const tiles = []

  for (let tx = Math.floor(left / TILE); tx <= Math.floor((left + width) / TILE); tx += 1) {
    for (let ty = Math.floor(top / TILE); ty <= Math.floor((top + height) / TILE); ty += 1) {
      if (ty >= 0 && ty < size) {
        tiles.push({ tx, ty, wrapped: ((tx % size) + size) % size })
      }
    }
  }

  const zoomBy = step => {
    const zoom = Math.max(2, Math.min(18, at.zoom + step))
    const factor = 2 ** (zoom - at.zoom)

    setView({ zoom, x: at.x * factor, y: at.y * factor })
  }

  const down = event => {
    drag.current = { px: event.clientX, py: event.clientY, x: at.x, y: at.y, zoom: at.zoom, moved: false }
    event.currentTarget.setPointerCapture?.(event.pointerId)
  }

  const move = event => {
    const start = drag.current

    if (!start) {
      return
    }

    const dx = event.clientX - start.px
    const dy = event.clientY - start.py

    if (Math.abs(dx) + Math.abs(dy) > 3) {
      start.moved = true
      setView({ zoom: start.zoom, x: start.x - dx, y: start.y - dy })
    }
  }

  const up = () => {
    drag.current = null
  }

  const shown = picked != null ? points.find(point => point.index === picked) : null
  const control = {
    width: 26,
    height: 26,
    border: 'none',
    borderRadius: 6,
    background: 'var(--ui-bg-elevated, var(--ui-widget-surface-background))',
    color: 'var(--ui-text-primary)',
    boxShadow: '0 0 0 1px var(--ui-stroke-secondary)',
    cursor: 'pointer',
    font: 'inherit',
    fontSize: 15,
    lineHeight: 1
  }

  return jsxs('div', {
    ref: frame,
    style: {
      position: 'relative',
      height,
      borderRadius: 9,
      overflow: 'hidden',
      background: tint('var(--ui-text-tertiary)', 10),
      color: 'var(--ui-text-primary)',
      userSelect: 'none',
      touchAction: 'none'
    },
    children: [
      jsx(
        'div',
        {
          onPointerDown: down,
          onPointerMove: move,
          onPointerUp: up,
          onPointerLeave: up,
          onWheel: event => zoomBy(event.deltaY < 0 ? 1 : -1),
          style: { position: 'absolute', inset: 0, cursor: 'grab' },
          children: tiles.map(tile =>
            jsx(
              'img',
              {
                src: `https://tile.openstreetmap.org/${at.zoom}/${tile.wrapped}/${tile.ty}.png`,
                alt: '',
                draggable: false,
                style: {
                  position: 'absolute',
                  left: Math.round(tile.tx * TILE - left),
                  top: Math.round(tile.ty * TILE - top),
                  width: TILE,
                  height: TILE,
                  pointerEvents: 'none',
                  filter: dark ? DARK_TILES : 'saturate(0.8)'
                }
              },
              `${at.zoom}/${tile.tx}/${tile.ty}`
            )
          )
        },
        'tiles'
      ),
      ...points
        .slice()
        .sort((a, b) => (a.index === active || a.index === picked ? 1 : 0) - (b.index === active || b.index === picked ? 1 : 0))
        .map(point => {
          const on = point.index === active || point.index === picked
          const side = on ? 30 : 24

          return jsx(
            'button',
            {
              type: 'button',
              className: 'monid-pin',
              'aria-label': point.title,
              onMouseEnter: () => onActive(point.index),
              onMouseLeave: () => onActive(null),
              onClick: () => setPicked(picked === point.index ? null : point.index),
              style: {
                position: 'absolute',
                left: worldX(point.lng, at.zoom) - left - side / 2,
                top: worldY(point.lat, at.zoom) - top - side / 2,
                width: side,
                height: side,
                borderRadius: 999,
                border: 'none',
                background: 'var(--ui-text-primary)',
                color: 'var(--ui-text-primary)',
                outline: on ? '3px solid var(--ui-accent)' : 'none',
                font: 'inherit',
                fontSize: on ? 13 : 11,
                fontWeight: 700,
                lineHeight: 1,
                padding: 0,
                cursor: 'pointer',
                boxShadow: `0 1px 6px ${tint('var(--ui-text-tertiary)', 70)}`,
                transition: 'width 120ms ease, height 120ms ease, left 120ms ease, top 120ms ease'
              },
              children: jsx('span', { style: { filter: 'invert(1)', display: 'inline-block' }, children: point.index + 1 })
            },
            point.index
          )
        }),
      jsxs(
        'div',
        {
          style: { position: 'absolute', right: 8, top: 8, display: 'grid', gap: 4 },
          children: [
            jsx('button', { type: 'button', 'aria-label': 'Zoom in', style: control, onClick: () => zoomBy(1), children: '+' }),
            jsx('button', { type: 'button', 'aria-label': 'Zoom out', style: control, onClick: () => zoomBy(-1), children: '−' }),
            view ? jsx('button', { type: 'button', 'aria-label': 'Show all places', style: { ...control, fontSize: 12 }, onClick: () => setView(null), children: '⤢' }) : null
          ]
        },
        'controls'
      ),
      shown
        ? jsxs(
            'div',
            {
              style: {
                position: 'absolute',
                left: 8,
                bottom: 8,
                maxWidth: 'calc(100% - 60px)',
                display: 'grid',
                gridTemplateColumns: shown.image ? '54px minmax(0, 1fr)' : 'minmax(0, 1fr)',
                gap: 10,
                alignItems: 'center',
                padding: 8,
                borderRadius: 9,
                background: 'var(--ui-bg-elevated, var(--ui-widget-surface-background))',
                boxShadow: '0 0 0 1px var(--ui-stroke-secondary)'
              },
              children: [
                shown.image ? jsx(Thumb, { src: shown.image, size: 54 }) : null,
                jsxs('div', {
                  style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 2 },
                  children: [
                    jsx('span', { dir: 'auto', style: { fontWeight: 600, fontSize: 13, ...S.clip }, children: shown.title }),
                    jsx(Stars, { rating: shown.rating, reviews: shown.reviews }),
                    shown.subtitle ? jsx('span', { dir: 'auto', style: { ...S.muted, fontSize: 11, ...S.clip }, children: shown.subtitle }) : null,
                    shown.url ? jsx('div', { children: jsx(Button, { size: 'xs', variant: 'link', onClick: () => openLink(shown.url), children: 'Open in Maps' }) }) : null
                  ]
                })
              ]
            },
            'place'
          )
        : null,
      jsx(
        'button',
        {
          type: 'button',
          onClick: () => void os?.openExternal?.('https://www.openstreetmap.org/copyright'),
          style: {
            position: 'absolute',
            right: 6,
            bottom: 4,
            border: 'none',
            background: 'transparent',
            color: 'var(--ui-text-secondary)',
            font: 'inherit',
            fontSize: 9,
            padding: '1px 5px',
            borderRadius: 4,
            cursor: 'pointer'
          },
          children: '© OpenStreetMap contributors'
        },
        'credit'
      )
    ]
  })
}

function Places({ items, limit, stage = 0 }) {
  const [active, setActive] = useState(null)
  const shown = items.slice(0, limit)
  const mapped = shown.filter(item => typeof item.lat === 'number').length

  return jsxs('div', {
    // On the flow's stage the map takes the room and the list sits beside it.
    style: { display: 'grid', gridTemplateColumns: stage && mapped ? 'minmax(0, 1.45fr) minmax(0, 1fr)' : 'minmax(0, 1fr)', gap: stage ? 16 : 10, alignItems: 'start' },
    children: [
      mapped ? jsx(TileMap, { items: shown, active, onActive: setActive, height: stage ? stage - 118 : limit > 5 ? 340 : 260 }) : null,
      jsx('div', {
        style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)' },
        children: shown.map((item, index) =>
          jsxs(
            'div',
            {
              className: 'monid-item',
              onMouseEnter: () => setActive(index),
              onMouseLeave: () => setActive(null),
              onClick: () => openLink(item.url),
              style: {
                display: 'grid',
                gridTemplateColumns: item.image ? '20px 36px minmax(0, 1fr) auto' : '20px minmax(0, 1fr) auto',
                columnGap: 9,
                alignItems: 'center',
                padding: '5px 6px',
                borderRadius: 6,
                cursor: item.url ? 'pointer' : 'default',
                background: active === index ? tint('var(--ui-accent)', 12) : 'transparent'
              },
              children: [
                jsx('span', { style: { ...S.muted, ...S.num, fontSize: 11 }, children: index + 1 }),
                item.image ? jsx(Thumb, { src: item.image, size: 36 }) : null,
                jsxs('span', {
                  style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)' },
                  children: [
                    jsx('span', { dir: 'auto', style: { fontWeight: 550, fontSize: 13, ...S.clip }, children: item.title }),
                    item.subtitle || item.closed
                      ? jsx('span', {
                          dir: 'auto',
                          style: { ...S.muted, fontSize: 11, ...S.clip, color: item.closed ? 'var(--ui-red)' : undefined },
                          children: item.closed ? 'Permanently closed' : item.subtitle
                        })
                      : null
                  ]
                }),
                jsx(Stars, { rating: item.rating, reviews: item.reviews })
              ]
            },
            index
          )
        )
      })
    ]
  })
}

function Thumb({ src, ratio = '1 / 1', size = null }) {
  const [broken, setBroken] = useState(false)
  const box = size ? { width: size, height: size } : { width: '100%', aspectRatio: ratio }

  if (!src || broken) {
    return jsx('div', { style: { ...box, borderRadius: 7, background: tint('var(--ui-text-tertiary)', 10) } })
  }

  return jsx('img', {
    src,
    alt: '',
    loading: 'lazy',
    referrerPolicy: 'no-referrer',
    onError: () => setBroken(true),
    // The chat's own styles give every picture a margin; inside a card that leaves gaps between rows.
    style: { ...box, margin: 0, objectFit: 'cover', borderRadius: 7, display: 'block', background: tint('var(--ui-text-tertiary)', 10) }
  })
}

function Products({ items, limit }) {
  return jsx('div', {
    style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(132px, 1fr))', gap: 10 },
    children: items.slice(0, limit).map((item, index) =>
      jsxs(
        'div',
        {
          className: 'monid-item',
          onClick: () => openLink(item.url),
          style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 5, alignContent: 'start', cursor: item.url ? 'pointer' : 'default' },
          children: [
            jsx(Thumb, { src: item.image }),
            jsx('span', {
              dir: 'auto',
              style: { fontSize: 12, fontWeight: 550, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' },
              children: item.title
            }),
            jsxs('span', {
              style: { ...S.between, fontSize: 12 },
              children: [jsx('span', { style: { fontWeight: 650, ...S.num }, children: item.price || '' }), jsx(Stars, { rating: item.rating, reviews: item.reviews })]
            }),
            item.subtitle ? jsx('span', { dir: 'auto', style: { ...S.muted, fontSize: 11, ...S.clip }, children: item.subtitle }) : null
          ]
        },
        index
      )
    )
  })
}

// The picture that is open, if one is. The viewer itself is drawn once, at the top of the Monid
// page: drawn where the picture sits, it would be clipped by the card around it.
const $viewer = atom(null)
let viewerHosts = 0

/** A picture you can open. Click it and it fills the page; in a chat, where there is no page, it opens the file. */
function Zoomable({ src, fit = 'cover', style, children }) {
  return jsx('div', {
    style: { position: 'relative', cursor: 'zoom-in', ...style },
    onClick: event => {
      event.stopPropagation()

      if (viewerHosts > 0) {
        $viewer.set(src)
      } else {
        openLink(src)
      }
    },
    children: children || jsx('img', { src, alt: '', referrerPolicy: 'no-referrer', style: { width: '100%', height: '100%', objectFit: fit, display: 'block', margin: 0 } })
  })
}

/** The open picture, over the whole page. Click it to look closer and move the pointer to look around; Escape or a click beside it closes. */
function Viewer() {
  const src = useValue($viewer)
  const [close, setClose] = useState(false)
  const [at, setAt] = useState({ x: 50, y: 50 })

  useEffect(() => {
    viewerHosts += 1

    return () => {
      viewerHosts -= 1
      $viewer.set(null)
    }
  }, [])

  useEffect(() => {
    setClose(false)

    if (!src) {
      return undefined
    }

    const onKey = event => event.key === 'Escape' && $viewer.set(null)

    window.addEventListener('keydown', onKey)

    return () => window.removeEventListener('keydown', onKey)
  }, [src])

  if (!src) {
    return null
  }

  const point = event => {
    const box = event.currentTarget.getBoundingClientRect()

    setAt({ x: ((event.clientX - box.left) / box.width) * 100, y: ((event.clientY - box.top) / box.height) * 100 })
  }

  return jsx('div', {
    className: 'monid-viewer',
    onClick: () => $viewer.set(null),
    style: { position: 'absolute', inset: 0, zIndex: 50, display: 'grid', placeItems: 'center', padding: 28, overflow: 'hidden', background: 'rgb(8 9 16 / 0.88)', cursor: 'zoom-out' },
    children: jsx('img', {
      src,
      alt: '',
      referrerPolicy: 'no-referrer',
      onMouseMove: close ? undefined : point,
      onClick: event => {
        event.stopPropagation()
        point(event)
        setClose(!close)
      },
      style: {
        maxWidth: '100%',
        maxHeight: '100%',
        minHeight: 0,
        margin: 0,
        borderRadius: 10,
        boxShadow: '0 30px 90px rgb(0 0 0 / 0.6)',
        cursor: close ? 'zoom-out' : 'zoom-in',
        transformOrigin: `${at.x}% ${at.y}%`,
        transform: close ? 'scale(2.4)' : 'none',
        transition: 'transform 420ms cubic-bezier(0.2, 0.8, 0.2, 1)'
      }
    })
  })
}

function Media({ media, limit, wide = false }) {
  return jsx('div', {
    // One file gets the card's width: a single image or clip is the whole result.
    style: { display: 'grid', gridTemplateColumns: wide || media.length === 1 ? 'minmax(0, 1fr)' : 'repeat(auto-fill, minmax(170px, 1fr))', gap: 10 },
    children: media.slice(0, limit).map((item, index) =>
      item.video
        ? jsx('video', { className: 'monid-media', src: item.url, controls: true, preload: 'metadata', style: { width: '100%', borderRadius: 8, display: 'block' } }, index)
        : jsx(Zoomable, { src: item.url, children: jsx('div', { className: 'monid-media', children: jsx(Thumb, { src: item.url, ratio: 'auto' }) }) }, index)
    )
  })
}

function Posts({ items, limit }) {
  return jsx('div', {
    style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 },
    children: items.slice(0, limit).map((item, index) =>
      jsxs(
        'div',
        {
          onClick: () => openLink(item.url),
          className: 'monid-item',
          style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 5, padding: '9px 11px', borderRadius: 8, border: line, cursor: item.url ? 'pointer' : 'default' },
          children: [
            jsxs('span', {
              style: { ...S.between, fontSize: 12 },
              children: [
                jsxs('span', {
                  style: { ...S.row, gap: 7 },
                  children: [item.author ? jsx(Monogram, { name: item.author, size: 20 }) : null, jsx('span', { dir: 'auto', style: { fontWeight: 600, ...S.clip }, children: item.author || item.title || '' })]
                }),
                jsxs('span', {
                  style: { ...S.row, gap: 8 },
                  children: [jsx(Stars, { rating: item.rating }), jsx('span', { style: { ...S.muted, fontSize: 11, whiteSpace: 'nowrap' }, children: item.date || '' })]
                })
              ]
            }),
            jsx('span', {
              dir: 'auto',
              style: { fontSize: 13, display: '-webkit-box', WebkitLineClamp: 4, WebkitBoxOrient: 'vertical', overflow: 'hidden', overflowWrap: 'anywhere' },
              children: item.text
            }),
            jsx('span', {
              style: { ...S.row, gap: 12, ...S.muted, ...S.num, fontSize: 11 },
              children: [
                ['♥', item.likes],
                ['↻', item.shares],
                ['👁', item.views]
              ]
                .filter(([, value]) => typeof value === 'number')
                .map(([glyph, value]) => jsx('span', { children: `${glyph} ${compact(value)}` }, glyph))
            })
          ]
        },
        index
      )
    )
  })
}

function Cards({ items, limit }) {
  return jsx('div', {
    style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 6 },
    children: items.slice(0, limit).map((item, index) =>
      jsxs(
        'div',
        {
          onClick: () => openLink(item.url),
          className: 'monid-item',
          style: { display: 'grid', gridTemplateColumns: item.image ? '56px minmax(0, 1fr)' : 'minmax(0, 1fr)', gap: 10, padding: '6px 6px', borderRadius: 7, cursor: item.url ? 'pointer' : 'default' },
          children: [
            item.image ? jsx(Thumb, { src: item.image }) : null,
            jsxs('span', {
              style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 2, alignContent: 'start' },
              children: [
                jsx('span', { dir: 'auto', style: { fontWeight: 550, fontSize: 13, ...S.clip }, children: item.title }),
                item.text || item.subtitle
                  ? jsx('span', {
                      dir: 'auto',
                      style: { ...S.muted, fontSize: 12, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' },
                      children: item.text || item.subtitle
                    })
                  : null
              ]
            })
          ]
        },
        index
      )
    )
  })
}

function Table({ columns, rows, limit }) {
  const [sort, setSort] = useState(null)
  const ordered = sort
    ? rows.slice().sort((a, b) => {
        const left = a[sort.index]
        const right = b[sort.index]
        const numeric = left !== '' && right !== '' && !Number.isNaN(Number(left)) && !Number.isNaN(Number(right))
        const order = numeric ? Number(left) - Number(right) : String(left).localeCompare(String(right))

        return sort.down ? -order : order
      })
    : rows
  const cell = { padding: '5px 9px', textAlign: 'left', borderBottom: line, maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }

  return jsx('div', {
    style: { overflowX: 'auto', border: line, borderRadius: 8 },
    children: jsxs('table', {
      style: { width: '100%', borderCollapse: 'collapse', fontSize: 12 },
      children: [
        jsx('thead', {
          children: jsx('tr', {
            children: columns.map((column, index) =>
              jsx(
                'th',
                {
                  onClick: () => setSort(sort && sort.index === index ? (sort.down ? null : { index, down: true }) : { index, down: false }),
                  style: { ...cell, ...S.muted, fontWeight: 600, cursor: 'pointer', userSelect: 'none' },
                  children: `${column}${sort && sort.index === index ? (sort.down ? ' ↓' : ' ↑') : ''}`
                },
                index
              )
            )
          })
        }),
        jsx('tbody', {
          children: ordered.slice(0, limit).map((row, index) => jsx('tr', { children: row.map((value, at) => jsx('td', { dir: 'auto', style: cell, children: value }, at)) }, index))
        })
      ]
    })
  })
}

function Facts({ facts }) {
  return jsx('div', {
    style: { display: 'grid', gridTemplateColumns: 'max-content minmax(0, 1fr)', columnGap: 14, rowGap: 3, ...S.mono },
    children: facts.flatMap(([name, value], index) => [
      jsx('span', { style: S.muted, children: name }, `n${index}`),
      jsx('span', { dir: 'auto', style: { overflowWrap: 'anywhere' }, children: value }, `v${index}`)
    ])
  })
}

const KIND_LABEL = { places: 'place', products: 'product', posts: 'post', cards: 'result', table: 'row', media: 'file' }

/** A finished run's results. `brief` is the short form the quote card shows before "Show all". */
function ResultView({ runId, brief = false, bare = false, plain = false, stage = 0 }) {
  const [state, setState] = useState({ result: null, error: null, loaded: false })
  const [all, setAll] = useState(!brief)
  const [asTable, setAsTable] = useState(false)

  useEffect(() => {
    let live = true
    let timer = null
    const started = Date.now()

    const load = () =>
      rest(`/runs/${runId}/result`)
        .then(data => {
          if (!live) {
            return
          }

          setState({ result: data.result, error: data.error, loaded: true })

          if (data.result && isActive(data.result) && Date.now() - started < 15 * 60000) {
            timer = window.setTimeout(load, 2500)
          }
        })
        .catch(error => live && setState({ result: null, error: { message: error?.message || 'Could not load the results.' }, loaded: true }))

    void load()

    return () => {
      live = false
      window.clearTimeout(timer)
    }
  }, [runId])

  const { result, error, loaded } = state
  const frame = children => (bare ? jsx('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 10 }, children }) : jsx('div', { style: { ...S.card, ...S.pad, maxWidth: 720, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 10 }, children }))

  if (!result) {
    return frame(
      jsxs('div', {
        style: { ...S.row, ...S.muted, fontSize: 12 },
        children: loaded ? [error?.message || 'These results are not available.'] : [jsx(GlyphSpinner, {}), 'Loading the results…']
      })
    )
  }

  const view = result.view
  const count = view?.kind === 'media' ? view.media.length : view?.items?.length ?? 0
  const limit = all ? 40 : stage ? 6 : view?.kind === 'products' || view?.kind === 'media' ? 4 : 5
  const noun = view?.kind === 'posts' && view.items?.some(item => typeof item.rating === 'number') ? 'review' : KIND_LABEL[view?.kind] || 'result'
  const tabular = view && view.kind !== 'table' && view.kind !== 'media' && view.kind !== 'facts' && view.columns?.length > 0

  const header = jsxs('div', {
    style: S.between,
    children: [
      jsxs('span', {
        style: { ...S.row, gap: 8, minWidth: 0 },
        children: [
          bare ? null : jsx(Monogram, { name: result.providerName, size: 22 }),
          jsx('span', {
            style: { fontWeight: 600, fontSize: 13, ...S.clip },
            children: !view ? statusLabel(result.status) : view.kind === 'facts' ? 'Result' : `${view.total || count} ${noun}${(view.total || count) === 1 ? '' : 's'}`
          }),
          bare ? null : jsx('span', { style: { ...S.mono, ...S.muted, fontSize: 11, ...S.clip }, children: result.endpoint })
        ]
      }),
      jsxs('span', {
        style: { ...S.row, gap: 8 },
        children: [
          tabular ? jsx(Button, { size: 'xs', variant: 'ghost', onClick: () => setAsTable(!asTable), children: asTable ? 'Cards' : 'Table' }) : null,
          typeof result.cost?.value === 'number' && !bare
            ? jsx('span', { style: { ...S.muted, ...S.num, fontSize: 11, whiteSpace: 'nowrap' }, children: result.cost.value === 0 ? 'Not charged' : `Charged ${money(result.cost.value)}` })
            : null
        ]
      })
    ]
  })

  let body

  if (!view) {
    body = jsx('div', { style: { ...S.muted, fontSize: 12 }, children: isActive(result) ? 'Still running…' : `This run ended as ${statusLabel(result.status).toLowerCase()}, so there are no results.` })
  } else if (asTable || view.kind === 'table') {
    body = jsx(Table, { columns: view.columns, rows: view.rows, limit })
  } else if (view.kind === 'places') {
    body = jsx(Places, { items: view.items, limit, stage })
  } else if (view.kind === 'products') {
    body = jsx(Products, { items: view.items, limit })
  } else if (view.kind === 'media') {
    body = jsx(Media, { media: view.media, limit, wide: plain })
  } else if (view.kind === 'posts') {
    body = jsx(Posts, { items: view.items, limit })
  } else if (view.kind === 'cards') {
    body = jsx(Cards, { items: view.items, limit })
  } else {
    body = view.facts?.length ? jsx(Facts, { facts: view.facts }) : jsx('div', { style: { ...S.muted, fontSize: 12 }, children: 'The run finished and returned nothing to show.' })
  }

  return frame([
    plain && view?.kind === 'media' ? null : jsx('div', { children: header }, 'head'),
    jsx('div', { style: { minWidth: 0 }, children: body }, 'body'),
    view && count > limit
      ? jsx('div', { children: jsx(Button, { size: 'xs', variant: 'ghost', onClick: () => setAll(true), children: `Show all ${count}` }) }, 'more')
      : view?.truncated && all
        ? jsx('div', { style: { ...S.muted, fontSize: 11 }, children: `Showing the first ${count} of ${view.total}.` }, 'more')
        : null
  ])
}

// ---------------------------------------------------------------------------
// Allowance: "do not ask me under this much, in this chat"
// ---------------------------------------------------------------------------

const ALLOWANCE_CHOICES = [0.01, 0.05, 0.25]

function Meter({ value, max, color = 'var(--ui-accent)', width = 64 }) {
  const share = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0

  return jsx('span', {
    'aria-hidden': true,
    style: { display: 'inline-block', width, height: 5, borderRadius: 999, background: tint(color, 18), overflow: 'hidden', flex: 'none' },
    children: jsx('span', { style: { display: 'block', height: '100%', width: `${share * 100}%`, background: color, borderRadius: 999, transition: 'width 400ms ease' } })
  })
}

/** Under an open quote: let this chat spend a small amount without asking each time. */
function AllowanceRow({ quote, onChange }) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const allowance = quote.allowance

  const set = async limit => {
    setBusy(true)

    try {
      const data = await rest(`/quotes/${quote.id}/allowance`, { method: 'POST', body: { limit } })

      if (data.error) {
        host.notify({ kind: 'warning', message: data.error.message })
      } else {
        onChange(data.allowance)
        void refresh()
      }
    } catch (error) {
      host.notify({ kind: 'error', message: error?.message || 'Could not change the allowance.' })
    }

    setBusy(false)
    setOpen(false)
  }

  if (allowance) {
    return jsxs('div', {
      style: { ...S.row, gap: 8, fontSize: 11, ...S.muted, ...S.num, flexWrap: 'wrap' },
      children: [
        jsx(Meter, { value: allowance.remaining, max: allowance.limit }),
        jsx('span', { children: `${money(allowance.remaining)} of ${money(allowance.limit)} left to spend in this chat without asking` }),
        jsx(Button, { size: 'xs', variant: 'text', disabled: busy, onClick: () => set(0), children: 'Remove' })
      ]
    })
  }

  if (!open) {
    return jsx('div', {
      children: jsx(Button, { size: 'xs', variant: 'text', onClick: () => setOpen(true), children: 'Stop asking for small runs in this chat…' })
    })
  }

  return jsxs('div', {
    style: { ...S.row, gap: 6, fontSize: 11, ...S.muted, flexWrap: 'wrap' },
    children: [
      jsx('span', { children: 'Let this chat spend up to' }),
      ...ALLOWANCE_CHOICES.map(limit => jsx(Button, { size: 'xs', variant: 'chip', disabled: busy, onClick: () => set(limit), children: money(limit) }, limit)),
      jsx('span', { children: 'without asking, for a day.' }),
      jsx(Button, { size: 'xs', variant: 'text', onClick: () => setOpen(false), children: 'Cancel' })
    ]
  })
}

/** Below the composer, only in a chat that has an allowance: what is left of it. */
function ComposerAllowance() {
  useValue($private)

  const overview = useValue($overview)
  const stored = useValue(host.state.focusedStoredSessionId)
  const live = useValue(host.state.focusedSessionId)
  const allowances = overview?.allowances || {}
  const session = allowances[stored] ? stored : allowances[live] ? live : null

  if (!session) {
    return null
  }

  const allowance = allowances[session]
  const low = allowance.remaining < allowance.limit * 0.2

  const clear = async () => {
    try {
      await rest('/allowance/clear', { method: 'POST', body: { session } })
    } catch {
      // The next refresh shows what is true.
    }

    void refresh()
  }

  return jsxs('div', {
    style: { display: 'inline-flex', alignItems: 'center', gap: 8, padding: '3px 4px', fontSize: 11, color: 'var(--ui-text-tertiary)', fontVariantNumeric: 'tabular-nums' },
    children: [
      jsx(Astrid, { size: 11 }),
      jsx(Meter, { value: allowance.remaining, max: allowance.limit, color: low ? 'var(--ui-yellow)' : 'var(--ui-accent)' }),
      jsx('span', { children: `Monid may spend ${money(allowance.remaining)} more here without asking` }),
      jsx(Button, { size: 'xs', variant: 'text', onClick: clear, children: 'Stop' })
    ]
  })
}

/** In the sidebar, on a chat that has spent through Monid. */
function SessionSpend({ sessionId }) {
  useValue($private)

  const overview = useValue($overview)
  const amount = overview?.sessions?.[sessionId]

  if (typeof amount !== 'number' || amount <= 0) {
    return null
  }

  return jsx(Tip, {
    label: `Monid: ${money(amount)} spent in this chat`,
    children: jsx('span', {
      style: { fontSize: '0.625rem', fontVariantNumeric: 'tabular-nums', color: 'var(--ui-text-tertiary)', whiteSpace: 'nowrap', padding: '0 2px' },
      children: money(amount)
    })
  })
}

// ---------------------------------------------------------------------------
// Pinned tools: a filled-in form, kept under a name
// ---------------------------------------------------------------------------

const $pins = atom([])

let storage = null

function savePins(pins) {
  $pins.set(pins)

  try {
    storage?.set?.('pins', pins)
  } catch {
    // Pins still hold for this session.
  }
}

function PinControl({ tool, input }) {
  const pins = useValue($pins)
  const [naming, setNaming] = useState(false)
  const [name, setName] = useState('')

  const save = () => {
    const label = name.trim().slice(0, 60)

    if (!label) {
      return
    }

    savePins([{ id: `${Date.now().toString(36)}`, name: label, provider: tool.provider, providerName: tool.providerName, endpoint: tool.endpoint, input }, ...pins].slice(0, 24))
    setNaming(false)
    setName('')
    host.notify({ kind: 'info', message: `Pinned "${label}" to the Monid page.` })
  }

  if (!naming) {
    return jsx('div', { children: jsx(Button, { size: 'xs', variant: 'text', onClick: () => setNaming(true), children: 'Pin this with its input…' }) })
  }

  return jsxs('div', {
    style: { ...S.row, gap: 6 },
    children: [
      jsx(Input, {
        style: control,
        autoFocus: true,
        value: name,
        placeholder: 'Name it, e.g. Pizza near me',
        onChange: event => setName(event.target.value),
        onKeyDown: event => {
          if (event.key === 'Enter') {
            save()
          }
        }
      }),
      jsx(Button, { size: 'xs', variant: 'secondary', disabled: !name.trim(), onClick: save, children: 'Pin' }),
      jsx(Button, { size: 'xs', variant: 'text', onClick: () => setNaming(false), children: 'Cancel' })
    ]
  })
}

function PinCard({ pin, onOpen }) {
  const summary = Object.values(pin.input || {})
    .flatMap(part => Object.values(part || {}))
    .filter(value => typeof value === 'string' || typeof value === 'number')
    .slice(0, 3)
    .join(' · ')

  return jsxs('div', {
    role: 'button',
    tabIndex: 0,
    onClick: onOpen,
    onKeyDown: event => {
      if (event.key === 'Enter') {
        onOpen()
      }
    },
    style: { ...S.card, maxWidth: 'none', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 6, padding: '12px 14px', cursor: 'pointer' },
    children: [
      jsxs('div', {
        style: S.between,
        children: [
          jsxs('span', {
            style: { ...S.row, gap: 9 },
            children: [jsx(Monogram, { name: pin.providerName || pin.provider, size: 26 }), jsx('span', { dir: 'auto', style: { fontWeight: 600, ...S.clip }, children: pin.name })]
          }),
          jsx(Button, {
            size: 'xs',
            variant: 'text',
            'aria-label': `Unpin ${pin.name}`,
            onClick: event => {
              event.stopPropagation()
              savePins($pins.get().filter(other => other.id !== pin.id))
            },
            children: 'Unpin'
          })
        ]
      }),
      jsx('span', { style: { ...S.mono, ...S.soft, ...S.clip, fontSize: 11 }, children: `${pin.providerName || pin.provider} ${pin.endpoint}` }),
      summary ? jsx('span', { dir: 'auto', style: { ...S.muted, fontSize: 11, ...S.clip }, children: summary }) : null
    ]
  })
}

// ---------------------------------------------------------------------------
// Spend: what the workspace's recent runs cost, by day and by provider
// ---------------------------------------------------------------------------

const $spendSummary = atom(null)

function loadSpend() {
  return rest('/spend')
    .then(data => data.spend && $spendSummary.set(data.spend))
    .catch(() => {})
}

function SpendStrip() {
  const spend = useValue($spendSummary)
  const [hover, setHover] = useState(null)

  useEffect(() => {
    void loadSpend()
  }, [])

  // A chart of spending is nothing but amounts, so with amounts hidden it is left out.
  if (!spend || !spend.runs || $private.get()) {
    return null
  }

  const top = Math.max(...spend.days.map(day => day.amount), 1e-9)
  const most = Math.max(...spend.providers.map(provider => provider.amount), 1e-9)
  const shown = hover != null ? spend.days[hover] : null
  const dayLabel = date => new Date(`${date}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })

  return jsxs('section', {
    style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 10 },
    children: [
      jsx('div', { style: S.eyebrow, children: 'Spend' }),
      jsxs('div', {
        style: { ...S.card, maxWidth: 'none', display: 'flex', flexWrap: 'wrap', gap: 24, padding: '14px 16px', alignItems: 'stretch' },
        children: [
          jsxs('div', {
            style: { flex: '0 0 auto', display: 'grid', gap: 2, alignContent: 'start', minWidth: 120 },
            children: [
              jsx('div', { style: { ...S.big, fontSize: 22 }, children: money(shown ? shown.amount : spend.total) }),
              jsx('div', {
                style: { ...S.muted, fontSize: 11, ...S.num },
                children: shown ? `${dayLabel(shown.date)} · ${shown.runs} run${shown.runs === 1 ? '' : 's'}` : `across your last ${spend.runs} run${spend.runs === 1 ? '' : 's'}`
              })
            ]
          }),
          jsxs('div', {
            style: { flex: '1 1 220px', minWidth: 180, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 4 },
            children: [
              jsx('div', {
                style: { display: 'flex', alignItems: 'flex-end', gap: 3, height: 56 },
                onMouseLeave: () => setHover(null),
                children: spend.days.map((day, index) =>
                  jsx(
                    'div',
                    {
                      onMouseEnter: () => setHover(index),
                      style: { flex: 1, height: '100%', display: 'flex', alignItems: 'flex-end' },
                      children: jsx('div', {
                        style: {
                          width: '100%',
                          height: `${day.amount > 0 ? Math.max(6, (day.amount / top) * 100) : 3}%`,
                          borderRadius: 3,
                          background: day.amount > 0 ? (hover === index ? 'var(--ui-accent)' : tint('var(--ui-accent)', 55)) : tint('var(--ui-text-tertiary)', 22)
                        }
                      })
                    },
                    day.date
                  )
                )
              }),
              jsxs('div', {
                style: { ...S.between, ...S.muted, fontSize: 10 },
                children: [jsx('span', { children: dayLabel(spend.days[0].date) }), jsx('span', { children: 'Today' })]
              })
            ]
          }),
          jsx('div', {
            style: { flex: '1 1 220px', minWidth: 180, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 5, alignContent: 'start' },
            children: spend.providers.slice(0, 5).map(provider =>
              jsxs(
                'div',
                {
                  style: { display: 'grid', gridTemplateColumns: 'minmax(0, 96px) minmax(0, 1fr) auto', gap: 8, alignItems: 'center', fontSize: 11 },
                  children: [
                    jsx('span', { style: { ...S.soft, ...S.clip }, children: provider.name }),
                    jsx('span', {
                      style: { height: 5, borderRadius: 999, background: tint(hueFor(provider.name), 18), overflow: 'hidden' },
                      children: jsx('span', { style: { display: 'block', height: '100%', width: `${Math.max(2, (provider.amount / most) * 100)}%`, background: hueFor(provider.name), borderRadius: 999 } })
                    }),
                    jsx('span', { style: { ...S.num, ...S.muted }, children: money(provider.amount) })
                  ]
                },
                provider.name
              )
            )
          })
        ]
      })
    ]
  })
}

// ---------------------------------------------------------------------------
// Compare: two or three tools for the same job, side by side
// ---------------------------------------------------------------------------

const toolKey = tool => `${tool.provider}${tool.endpoint}`

/** The number to rank a tool's price by: what one call or one result is listed at. */
function listedPrice(tool) {
  const estimate = tool.estimate || {}

  if (typeof estimate.min === 'number' && estimate.min > 0) {
    return estimate.min
  }

  return typeof tool.price?.amount?.value === 'number' ? tool.price.amount.value : null
}

function CompareView({ tools, onBack, onOpen }) {
  const prices = tools.map(listedPrice)
  const sameUnit = new Set(tools.map(tool => (tool.price?.type === 'PER_RESULT' ? 'result' : 'call'))).size === 1
  const cheapest = sameUnit && prices.every(price => price != null) ? prices.indexOf(Math.min(...prices)) : -1
  const times = tools.map(tool => tool.metrics?.runTimeMs?.p50 ?? null)
  const fastest = times.every(time => time != null) ? times.indexOf(Math.min(...times)) : -1
  const tails = tools.map(tool => tool.metrics?.runTimeMs?.p95 ?? null)
  const steadiest = tails.every(time => time != null) ? tails.indexOf(Math.min(...tails)) : -1
  const longest = Math.max(...tails.filter(time => time != null), 1)

  const badge = (text, color) => jsx('span', { style: { fontSize: 10, fontWeight: 650, padding: '1px 7px', borderRadius: 999, color, background: tint(color, 16), whiteSpace: 'nowrap' }, children: text })
  const row = (label, cells) =>
    jsxs(
      'div',
      {
        style: { display: 'grid', gridTemplateColumns: `110px repeat(${tools.length}, minmax(0, 1fr))`, gap: 14, padding: '10px 0', borderTop: line, alignItems: 'start' },
        children: [jsx('span', { style: { ...S.eyebrow, paddingTop: 2 }, children: label }), ...cells]
      },
      label
    )

  return jsxs('div', {
    style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 14 },
    children: [
      jsx('div', { children: jsx(Button, { size: 'xs', variant: 'ghost', onClick: onBack, children: '← Results' }) }),
      jsxs('div', {
        style: { display: 'grid', gridTemplateColumns: `110px repeat(${tools.length}, minmax(0, 1fr))`, gap: 14, alignItems: 'end' },
        children: [
          jsx('span', {}),
          ...tools.map((tool, index) =>
            jsxs(
              'div',
              {
                style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 6 },
                children: [
                  jsxs('span', {
                    style: { ...S.row, gap: 8 },
                    children: [jsx(Monogram, { name: tool.providerName || tool.provider, size: 28 }), jsx('span', { style: { fontWeight: 650, fontSize: 15, ...S.clip }, children: tool.providerName || tool.provider })]
                  }),
                  jsx('span', { style: { ...S.mono, ...S.soft, fontSize: 11, overflowWrap: 'anywhere' }, children: tool.endpoint }),
                  jsxs('span', {
                    style: { ...S.row, gap: 5, flexWrap: 'wrap', minHeight: 18 },
                    children: [
                      index === cheapest ? badge('Lowest listed price', 'var(--ui-green)') : null,
                      index === fastest ? badge('Fastest', 'var(--ui-accent)') : null,
                      index === steadiest && steadiest !== fastest ? badge('Steadiest', 'var(--ui-yellow)') : null
                    ]
                  })
                ]
              },
              toolKey(tool)
            )
          )
        ]
      }),
      jsxs('div', {
        children: [
          row(
            'Price',
            tools.map((tool, index) =>
              jsxs(
                'div',
                {
                  style: { display: 'grid', gap: 2 },
                  children: [
                    jsx('span', { style: { fontSize: 18, fontWeight: 650, ...S.num, color: index === cheapest ? 'var(--ui-green)' : 'var(--ui-text-primary)' }, children: shortPrice(tool) }),
                    jsx('span', { style: { ...S.muted, fontSize: 11 }, children: tool.estimate?.basis || '' })
                  ]
                },
                toolKey(tool)
              )
            )
          ),
          row(
            'Speed',
            tools.map((tool, index) => {
              const p50 = tool.metrics?.runTimeMs?.p50
              const p95 = tool.metrics?.runTimeMs?.p95

              if (typeof p50 !== 'number') {
                return jsx('span', { style: { ...S.muted, fontSize: 12 }, children: 'No timing history' }, toolKey(tool))
              }

              return jsxs(
                'div',
                {
                  style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 5 },
                  children: [
                    jsx('span', { style: { fontSize: 18, fontWeight: 650, ...S.num }, children: seconds(p50) }),
                    jsxs('div', {
                      style: { position: 'relative', height: 5, borderRadius: 999, background: tint('var(--ui-text-tertiary)', 16) },
                      children: [
                        jsx('span', { style: { position: 'absolute', left: 0, top: 0, bottom: 0, width: `${(p95 / longest) * 100}%`, borderRadius: 999, background: tint('var(--ui-accent)', 30) } }),
                        jsx('span', { style: { position: 'absolute', left: 0, top: 0, bottom: 0, width: `${(p50 / longest) * 100}%`, borderRadius: 999, background: index === fastest ? 'var(--ui-accent)' : tint('var(--ui-accent)', 65) } })
                      ]
                    }),
                    jsx('span', { style: { ...S.muted, fontSize: 11, ...S.num }, children: `typical · slow runs take ${seconds(p95)}` })
                  ]
                },
                toolKey(tool)
              )
            })
          ),
          row(
            'Health',
            tools.map(tool =>
              jsxs(
                'span',
                {
                  style: { ...S.row, gap: 6, fontSize: 13 },
                  children: healthOf(tool) ? [jsx(Dot, { color: HEALTH[healthOf(tool)] || 'var(--ui-text-tertiary)' }), healthOf(tool)] : [jsx('span', { style: S.muted, children: 'No data yet' })]
                },
                toolKey(tool)
              )
            )
          ),
          row(
            'What it does',
            tools.map(tool => jsx('span', { style: { ...S.soft, fontSize: 12 }, children: tool.description }, toolKey(tool)))
          ),
          row(
            '',
            tools.map(tool => jsx('div', { children: jsx(Button, { size: 'sm', variant: 'secondary', onClick: () => onOpen(tool), children: 'Use this one' }) }, toolKey(tool)))
          )
        ]
      }),
      sameUnit ? null : jsx('div', { style: { ...S.muted, fontSize: 11 }, children: 'These tools charge in different units (per call and per result), so their prices are not ranked against each other.' })
    ]
  })
}

// ---------------------------------------------------------------------------
// Plan card: several runs, one price, one yes
// ---------------------------------------------------------------------------

const PLAN_ID = /^p_[a-f0-9]{12}$/

function usePlan(id) {
  const [state, setState] = useState({ plan: null, error: null, loaded: false })

  useEffect(() => {
    if (!id) {
      return undefined
    }

    let live = true
    let timer = null
    const started = Date.now()

    const load = async () => {
      try {
        const data = await rest(`/plans/${id}`)

        if (!live) {
          return
        }

        setState({ plan: data.plan, error: data.error, loaded: true })

        const plan = data.plan
        const working = plan && plan.state === 'confirmed' && plan.quotes.some(quote => !quote.run || isActive(quote.run))
        const undecided = plan && plan.state === 'open' && !plan.expired && Date.now() - started < 5 * 60000
        const missing = !plan && Date.now() - started < 8000

        if ((working && Date.now() - started < 25 * 60000) || undecided || missing) {
          timer = window.setTimeout(load, missing ? 1200 : undecided ? 3500 : 2500)
        }
      } catch (error) {
        if (live) {
          setState(current => ({ ...current, error: { code: 'BACKEND', message: error?.message || 'The Monid backend is not reachable.' }, loaded: true }))
        }
      }
    }

    void load()

    return () => {
      live = false
      window.clearTimeout(timer)
    }
  }, [id, state.plan?.state])

  return [state, setState]
}

/** The two or three values that say what a step will do. */
function inputSummary(input) {
  return inputRows(input)
    .filter(([key]) => !/^(language|limit|hl|gl)$/i.test(key))
    .slice(0, 2)
    .map(([, value]) => (value.length > 46 ? `${value.slice(0, 46)}…` : value))
    .join(' · ')
}

function PlanStep({ quote, index, last, now, chain }) {
  const run = quote.run
  const done = run && !isActive(run)
  const color = run ? statusColor(run.status) : 'var(--ui-text-tertiary)'

  return jsxs('div', {
    style: { display: 'grid', gridTemplateColumns: '26px minmax(0, 1fr)', columnGap: 10 },
    children: [
      jsxs('div', {
        style: { display: 'grid', justifyItems: 'center', gridTemplateRows: 'auto 1fr' },
        children: [
          jsx('span', {
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 22,
              height: 22,
              borderRadius: 999,
              fontSize: 11,
              fontWeight: 700,
              ...S.num,
              color: run ? color : 'var(--ui-text-secondary)',
              background: run ? tint(color, 22) : tint('var(--ui-text-tertiary)', 22)
            },
            children: done && run.status === 'COMPLETED' ? '✓' : index + 1
          }),
          chain && !last ? jsx('span', { style: { width: 2, minHeight: 14, marginTop: 4, borderRadius: 2, background: tint('var(--ui-text-tertiary)', 30) } }) : null
        ]
      }),
      jsxs('div', {
        style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 5, paddingBottom: last ? 0 : 12 },
        children: [
          jsxs('div', {
            style: { ...S.between, alignItems: 'baseline' },
            children: [
              jsxs('span', {
                style: { ...S.row, gap: 7, alignItems: 'baseline', minWidth: 0 },
                children: [
                  jsx('span', { style: { alignSelf: 'center', display: 'inline-flex' }, children: jsx(Monogram, { name: quote.providerName || quote.provider, size: 18 }) }),
                  jsx('span', { dir: 'auto', style: { fontWeight: 600, fontSize: 13, ...S.clip }, children: quote.label || quote.providerName }),
                  jsx('span', { style: { ...S.mono, ...S.muted, fontSize: 11, ...S.clip }, children: `${quote.providerName} ${quote.endpoint}` })
                ]
              }),
              jsx('span', {
                style: { ...S.num, fontSize: 12, fontWeight: 600, whiteSpace: 'nowrap', color: done ? 'var(--ui-text-secondary)' : 'var(--ui-text-primary)' },
                children: done && typeof run.cost?.value === 'number' ? (run.cost.value === 0 ? 'Not charged' : money(run.cost.value)) : priceLabel(quote.estimate)
              })
            ]
          }),
          jsx('div', {
            dir: 'auto',
            style: { ...S.muted, fontSize: 11, ...S.clip },
            children: quote.inputPending ? `${inputSummary(quote.input) || 'Input'} · filled in from the step before` : inputSummary(quote.input) || quote.estimate?.basis
          }),
          run && isActive(run) ? jsx(Progress, { run, metrics: quote.metrics, now }) : null,
          done && run.status !== 'COMPLETED' ? jsx('div', { style: { fontSize: 11, color }, children: statusLabel(run.status) }) : null
        ]
      })
    ]
  })
}

function PlanCard({ id, sessionId }) {
  useValue($private)

  const [{ plan, error, loaded }, setState] = usePlan(id)
  const [busy, setBusy] = useState(false)
  const running = plan?.state === 'confirmed' && plan.quotes.some(quote => !quote.run || isActive(quote.run))
  const now = useNow(Boolean(running))

  if (!plan) {
    return jsxs('div', {
      style: { ...S.card, ...S.pad, ...S.row, ...S.muted },
      children: loaded
        ? [jsx(Astrid, {}), jsx('span', { children: error?.code === 'BACKEND' ? 'Monid plan: the Monid plugin backend is not enabled in this Hermes.' : 'Monid plan: this plan is no longer available.' })]
        : [jsx(GlyphSpinner, {}), jsx('span', { children: 'Loading the Monid plan…' })]
    })
  }

  const compare = plan.layout === 'compare'
  const total = plan.total || {}
  const label = priceLabel(total)
  const worst = typeof total.max === 'number' ? total.max : typeof total.min === 'number' ? total.min : null
  const balance = typeof plan.balance === 'number' ? plan.balance : null
  const short = balance != null && typeof total.min === 'number' && total.min > balance
  const finished = plan.quotes.filter(quote => quote.run && !isActive(quote.run))
  const withResults = finished.filter(quote => quote.run.status === 'COMPLETED' && quote.run.resultCount !== 0)
  const charged = finished.reduce((sum, quote) => sum + (typeof quote.run.cost?.value === 'number' ? quote.run.cost.value : 0), 0)

  const decide = async state => {
    try {
      await rest(`/plans/${id}/state`, { method: 'POST', body: { state } })
    } catch {
      // The message in the chat is what the agent acts on.
    }

    setState(current => ({ ...current, plan: { ...current.plan, state } }))
  }

  const confirm = async () => {
    setBusy(true)

    const sent = host.composer.submit(sessionId ?? null, `Yes, run the plan${plan.title ? `: ${plan.title}` : ''} (plan ${plan.id}, ${plan.quotes.length} steps, ${label}).`)

    if (!sent) {
      setBusy(false)
      host.notify({ kind: 'warning', message: 'Open that chat to confirm the plan.' })

      return
    }

    watch(5 * 60000)
    await decide('confirmed')
    setBusy(false)
  }

  const cancel = async () => {
    setBusy(true)
    host.composer.submit(sessionId ?? null, `Don't run it (plan ${plan.id}).`)
    await decide('dismissed')
    setBusy(false)
  }

  const footer = (() => {
    if (plan.state === 'dismissed') {
      return jsx('div', { style: { ...S.pad, ...S.divider, ...S.muted }, children: 'Cancelled. Nothing was run.' })
    }

    if (plan.state === 'confirmed') {
      return jsxs('div', {
        style: { ...S.pad, ...S.divider, ...S.between },
        children: [
          jsx(Pill, {
            color: running ? 'var(--ui-accent)' : 'var(--ui-green)',
            children: running ? `Running · ${finished.length} of ${plan.quotes.length} done` : `${finished.length} of ${plan.quotes.length} done`
          }),
          jsx('span', { style: { ...S.soft, ...S.num, fontSize: 12 }, children: finished.length ? `Charged ${money(charged)} so far` : 'Confirmed. Waiting for the first step…' })
        ]
      })
    }

    if (plan.expired) {
      return jsx('div', { style: { ...S.pad, ...S.divider, ...S.muted }, children: 'This plan is more than 30 minutes old. Ask again for current prices.' })
    }

    return jsxs('div', {
      style: { ...S.pad, ...S.divider, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 },
      children: [
        jsxs('div', {
          style: S.row,
          children: [
            jsx(Button, { size: 'sm', disabled: busy || short, onClick: confirm, children: total.exact && typeof total.max === 'number' ? `Run all ${plan.quotes.length} · ${label}` : `Run all ${plan.quotes.length}` }),
            jsx(Button, { size: 'sm', variant: 'ghost', disabled: busy, onClick: cancel, children: 'Cancel' }),
            short ? jsx(Button, { size: 'xs', variant: 'link', onClick: () => os?.openExternal?.(WALLET), children: 'Top up' }) : null
          ]
        }),
        plan.canAllow
          ? jsx(AllowanceRow, {
              quote: { id: plan.quotes[0].id, allowance: plan.allowance },
              onChange: allowance => setState(current => ({ ...current, plan: { ...current.plan, allowance } }))
            })
          : null
      ]
    })
  })()

  return jsxs('div', {
    style: { ...S.card, maxWidth: compare && withResults.length ? 760 : 560 },
    children: [
      jsxs('div', {
        style: { ...S.pad, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12, opacity: plan.state === 'dismissed' || plan.expired ? 0.55 : 1 },
        children: [
          jsxs('div', {
            style: S.between,
            children: [
              jsxs('span', { style: { ...S.row, gap: 6, ...S.eyebrow }, children: [jsx(Astrid, { size: 12 }), compare ? 'Monid plan · side by side' : `Monid plan · ${plan.quotes.length} steps`] }),
              jsx('span', { style: { ...S.muted, fontSize: 11 }, children: 'One yes covers every step' })
            ]
          }),
          plan.title ? jsx('div', { dir: 'auto', style: { fontWeight: 600, fontSize: 15 }, children: plan.title }) : null,
          jsx('div', {
            style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)' },
            children: plan.quotes.map((quote, index) => jsx(PlanStep, { quote, index, last: index === plan.quotes.length - 1, now, chain: !compare }, quote.id))
          }),
          jsxs('div', {
            style: { ...S.between, alignItems: 'flex-end', borderTop: line, paddingTop: 10 },
            children: [
              jsxs('div', {
                style: { display: 'grid', gap: 3 },
                children: [
                  jsx('div', { style: S.big, children: label }),
                  jsx('div', {
                    style: { ...S.soft, fontSize: 12 },
                    children: total.exact ? `for all ${plan.quotes.length} steps` : total.max == null ? 'at least one step is billed on what it uses' : `for all ${plan.quotes.length} steps, at most`
                  })
                ]
              }),
              balance != null
                ? jsx('div', {
                    style: { fontSize: 12, ...S.num, textAlign: 'right', color: short ? 'var(--ui-yellow)' : 'var(--ui-text-tertiary)' },
                    children: short ? `Balance ${money(balance)} does not cover it` : worst != null ? `Balance ${money(balance)} → ${money(Math.max(0, balance - worst))}` : `Balance ${money(balance)}`
                  })
                : null
            ]
          })
        ]
      }),
      footer,
      withResults.length
        ? jsx('div', {
            style: {
              ...S.pad,
              ...S.divider,
              display: 'grid',
              gap: 14,
              gridTemplateColumns: compare ? `repeat(${Math.min(withResults.length, 3)}, minmax(0, 1fr))` : 'minmax(0, 1fr)'
            },
            children: withResults.map(quote =>
              jsxs(
                'div',
                {
                  style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8, alignContent: 'start' },
                  children: [
                    jsxs('div', {
                      style: S.between,
                      children: [
                        jsxs('span', {
                          style: { ...S.row, gap: 7 },
                          children: [jsx(Monogram, { name: quote.providerName, size: 18 }), jsx('span', { dir: 'auto', style: { fontWeight: 600, fontSize: 13, ...S.clip }, children: quote.label || quote.providerName })]
                        }),
                        jsx('span', { style: { ...S.muted, ...S.num, fontSize: 11, whiteSpace: 'nowrap' }, children: typeof quote.run.cost?.value === 'number' ? money(quote.run.cost.value) : '' })
                      ]
                    }),
                    jsx(ResultView, { runId: quote.run.runId, brief: true, bare: true, plain: compare })
                  ]
                },
                quote.id
              )
            )
          })
        : null
    ]
  })
}

// ---------------------------------------------------------------------------
// Studio: one prompt, several models, side by side
// ---------------------------------------------------------------------------

const $studio = atom({ kind: 'image', prompt: '', picked: [], options: {}, loading: false, error: null })

async function loadStudio(kind) {
  const state = $studio.get()

  if (state.options[kind] || state.loading) {
    return
  }

  $studio.set({ ...state, loading: true, error: null })

  try {
    const data = await rest(`/studio/options?kind=${kind}`)

    $studio.set({ ...$studio.get(), loading: false, error: data.error, options: { ...$studio.get().options, [kind]: data.options ?? [] } })
  } catch (error) {
    $studio.set({ ...$studio.get(), loading: false, error: { message: error?.message || 'Could not load the models.' } })
  }
}

function StudioOption({ option, picked, disabled, onToggle }) {
  const estimate = option.estimate || {}
  const usage = estimate.max == null && estimate.min == null

  return jsxs('button', {
    type: 'button',
    disabled,
    onClick: onToggle,
    style: {
      ...S.card,
      maxWidth: 'none',
      display: 'grid',
      gridTemplateColumns: 'minmax(0, 1fr)',
      gap: 6,
      padding: '11px 13px',
      textAlign: 'left',
      cursor: disabled ? 'default' : 'pointer',
      font: 'inherit',
      fontSize: 13,
      opacity: disabled ? 0.45 : 1,
      borderColor: picked ? 'var(--ui-accent)' : 'var(--ui-stroke-secondary)',
      background: picked ? tint('var(--ui-accent)', 10) : 'var(--ui-widget-surface-background, transparent)'
    },
    children: [
      jsxs('div', {
        style: S.between,
        children: [
          jsxs('span', {
            style: { ...S.row, gap: 8 },
            children: [jsx(Monogram, { name: option.providerName, size: 22 }), jsx('span', { style: { fontWeight: 600, ...S.clip }, children: option.label })]
          }),
          jsx('span', { style: { fontSize: 11, color: picked ? 'var(--ui-accent)' : 'var(--ui-text-tertiary)' }, children: picked ? '✓ Picked' : '' })
        ]
      }),
      jsx('div', { style: { ...S.muted, fontSize: 11, ...S.clip }, children: option.providerName }),
      $private.get() ? null : jsxs('div', {
        style: { ...S.between, ...S.num, fontSize: 12 },
        children: [
          jsx('span', { style: { fontWeight: 600 }, children: usage ? 'Billed on use' : priceLabel(estimate) }),
          jsx('span', { style: { ...S.muted, fontSize: 11 }, children: option.metrics?.runTimeMs ? `typical ${seconds(option.metrics.runTimeMs.p50)}` : '' })
        ]
      })
    ]
  })
}

function Studio() {
  useValue($private)

  const studio = useValue($studio)
  const overview = useValue($overview)
  const [sending, setSending] = useState(false)
  const options = studio.options[studio.kind]

  useEffect(() => {
    void loadStudio(studio.kind)
  }, [studio.kind])

  const set = patch => $studio.set({ ...$studio.get(), ...patch })
  const picked = (options || []).filter(option => studio.picked.includes(option.id))
  const known = picked.filter(option => typeof option.estimate?.max === 'number')
  const total = known.reduce((sum, option) => sum + option.estimate.max, 0)
  const open = picked.length - known.length
  const ready = studio.prompt.trim().length > 0 && picked.length >= 2

  const toggle = option =>
    set({ picked: studio.picked.includes(option.id) ? studio.picked.filter(id => id !== option.id) : [...studio.picked, option.id].slice(0, 4) })

  const send = async () => {
    setSending(true)

    const prompt = studio.prompt.trim()
    const steps = picked.map(option => ({
      label: option.label,
      provider: option.provider,
      endpoint: option.endpoint,
      input: { body: { ...option.fixed, [option.promptKey]: prompt } }
    }))

    await draftInChat(
      `Use Monid to run this as one compare plan: call monid_plan with layout "compare", title ${JSON.stringify(prompt.slice(0, 60))} and these steps: ${JSON.stringify(steps)}. Quote it first.`
    )
    setSending(false)
  }

  return jsxs('div', {
    style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 18 },
    children: [
      jsxs('div', {
        style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 },
        children: [
          jsx('div', { style: S.eyebrow, children: 'Prompt' }),
          jsx(Textarea, {
            style: { ...control, minHeight: 84, fontSize: 14, lineHeight: 1.45, padding: '10px 12px' },
            rows: 3,
            value: studio.prompt,
            placeholder: studio.kind === 'image' ? 'Describe the image. The same prompt goes to every model you pick.' : 'Describe the clip. The same prompt goes to every model you pick.',
            onChange: event => set({ prompt: event.target.value })
          })
        ]
      }),
      jsxs('div', {
        style: { ...S.between, flexWrap: 'wrap' },
        children: [
          jsxs('div', {
            style: S.row,
            children: [
              jsx('span', { style: S.eyebrow, children: 'Models' }),
              ...['image', 'video'].map(kind =>
                jsx(Button, { size: 'xs', variant: studio.kind === kind ? 'secondary' : 'ghost', onClick: () => set({ kind, picked: [] }), children: kind === 'image' ? 'Image' : 'Video' }, kind)
              )
            ]
          }),
          jsx('span', { style: { ...S.muted, fontSize: 11 }, children: 'Pick two to four to see them side by side.' })
        ]
      }),
      studio.error
        ? jsx('div', { style: { fontSize: 12, color: 'var(--ui-yellow)' }, children: studio.error.message })
        : !options
          ? jsxs('div', { style: { ...S.row, ...S.muted, fontSize: 12 }, children: [jsx(GlyphSpinner, {}), 'Reading the models and their prices from Monid…'] })
          : options.length === 0
            ? jsx('div', { style: { ...S.muted, fontSize: 12 }, children: 'Monid returned no models the studio can drive with a prompt alone.' })
            : jsx('div', {
                style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(210px, 1fr))', gap: 10 },
                children: options.map(option =>
                  jsx(StudioOption, { option, picked: studio.picked.includes(option.id), disabled: !studio.picked.includes(option.id) && studio.picked.length >= 4, onToggle: () => toggle(option) }, option.id)
                )
              }),
      jsxs('div', {
        style: { ...S.card, maxWidth: 'none', ...S.pad, ...S.between, flexWrap: 'wrap', gap: 14 },
        children: [
          jsxs('div', {
            style: { display: 'grid', gap: 3 },
            children: [
              jsx('div', { style: S.big, children: picked.length ? (known.length ? `${open ? 'at least ' : ''}${money(total)}` : 'Billed on use') : '$0' }),
              jsx('div', {
                style: { ...S.soft, fontSize: 12 },
                children: picked.length
                  ? `${picked.length} model${picked.length === 1 ? '' : 's'}${open ? `, ${open} billed on what ${open === 1 ? 'it uses' : 'they use'}` : ''}`
                  : 'Nothing picked yet'
              }),
              typeof overview?.wallet?.balance === 'number' ? jsx('div', { style: { ...S.muted, fontSize: 11, ...S.num }, children: `Balance ${money(overview.wallet.balance)}` }) : null
            ]
          }),
          jsxs('div', {
            style: { display: 'grid', gap: 6, justifyItems: 'end' },
            children: [
              jsx(Button, { size: 'sm', disabled: !ready || sending, onClick: send, children: 'Send to chat' }),
              jsx('span', {
                style: { fontSize: 11, color: 'var(--ui-text-tertiary)' },
                children: ready ? 'Opens a new chat. Nothing runs until you confirm the plan there.' : 'Write a prompt and pick at least two models.'
              })
            ]
          })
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
const CATALOG_START = { query: '', results: null, error: null, loading: false, open: null, compare: [], comparing: false, result: null, tab: 'find' }
const $catalog = atom(CATALOG_START)

/** Show one run's results on the page, from anywhere. */
function openResult(runId) {
  $catalog.set({ ...$catalog.get(), result: runId })
  host.navigate(PAGE)
}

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
    $catalog.set({ ...$catalog.get(), query, results: null, error: null, loading: false, compare: [], comparing: false })

    return
  }

  $catalog.set({ ...$catalog.get(), query, loading: true, error: null, compare: [], comparing: false })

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
    input = jsx(Input, { style: control, type: 'number', value: value ?? '', placeholder, onChange: event => onChange(event.target.value) })
  } else if (type === 'array' && (spec.items?.type ?? 'string') === 'string') {
    input = jsx(Input, { style: control, value: value ?? '', placeholder: placeholder || 'One value, or several separated by commas', onChange: event => onChange(event.target.value) })
  } else if (type === 'string') {
    input = jsx(Input, { style: control, value: value ?? '', placeholder, onChange: event => onChange(event.target.value) })
  } else {
    input = jsx(Textarea, { style: control, rows: 2, value: value ?? '', placeholder: placeholder || 'JSON', onChange: event => onChange(event.target.value) })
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
    rest('/inspect', { method: 'POST', body: { provider: pick.provider, endpoint: pick.endpoint, input: pick.input || {} } })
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
  const health = healthOf(tool)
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
                  jsx('div', { style: S.big, children: estimate || tool.estimate ? priceLabel(estimate || tool.estimate) : '…' }),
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
                  }),
                  Object.keys(built.input).length && !built.bad.length ? jsx(PinControl, { tool, input: built.input }) : null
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

function ToolCard({ tool, onOpen, picked, onToggle, canPick }) {
  const health = healthOf(tool)

  return jsxs('div', {
    role: 'button',
    tabIndex: 0,
    onClick: onOpen,
    onKeyDown: event => {
      if (event.key === 'Enter') {
        onOpen()
      }
    },
    style: {
      ...S.card,
      borderColor: picked ? 'var(--ui-accent)' : 'var(--ui-stroke-secondary)',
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
      $private.get() ? null : jsxs('div', {
        style: { ...S.between, ...S.num, fontSize: 12, paddingTop: 2 },
        children: [
          jsx('span', { style: { fontWeight: 600 }, children: shortPrice(tool) }),
          jsx('span', { style: { ...S.muted, fontSize: 11 }, children: tool.metrics?.runTimeMs ? `typical ${seconds(tool.metrics.runTimeMs.p50)}` : '' })
        ]
      }),
      jsx('div', {
        children: jsx(Button, {
          size: 'xs',
          variant: picked ? 'secondary' : 'text',
          disabled: !picked && !canPick,
          onClick: event => {
            event.stopPropagation()
            onToggle()
          },
          children: picked ? '✓ Comparing' : 'Compare'
        })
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
          jsx('span', { children: $private.get() ? `${tool.runs} run${tool.runs === 1 ? '' : 's'}` : `${tool.runs} run${tool.runs === 1 ? '' : 's'} · ${money(tool.spent)} spent` }),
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
  const pins = useValue($pins)

  useEffect(() => {
    void loadRecent()
  }, [])

  return jsxs('div', {
    style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 22 },
    children: [
      pins.length
        ? jsxs('section', {
            style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 10 },
            children: [
              jsx('div', { style: S.eyebrow, children: 'Pinned' }),
              jsx('div', {
                style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))', gap: 12 },
                children: pins.map(pin =>
                  jsx(PinCard, { pin, onOpen: () => onOpen({ provider: pin.provider, providerName: pin.providerName, endpoint: pin.endpoint, input: pin.input }) }, pin.id)
                )
              })
            ]
          })
        : null,
      jsx(SpendStrip, {}),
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

// ---------------------------------------------------------------------------
// Flow: one sentence, a few tools, and the work happening where you can watch it.
// Hermes plans it in a chat of its own, kept out of the chat list. Nothing paid
// starts until the Run button here is pressed; that click is the yes.
// ---------------------------------------------------------------------------

const FLOW_START = { ask: '', sid: null, planId: null, phase: 'idle', note: '', brief: '', error: null, fresh: 0, notice: '', priorId: null }
const FLOW_IDEAS = [
  'Find the best ramen in Kyoto, read what people say about it, and make the invite for Saturday night',
  'The best specialty coffee shops in Lisbon, what people say about the top one, a poster for a Sunday coffee crawl and a short teaser clip',
  'Three takes on a poster for a Saturday coffee cart'
]
const $flow = atom(FLOW_START)
let flowSeq = 0
let flowLive = false // true while this page is listening to its own run

const flowPatch = patch => $flow.set({ ...$flow.get(), ...patch })

// Saved flows: the steps of a plan, kept so it can be laid out and run again, or handed to someone else.
// A saved flow holds tools, labels and inputs. It never holds a key, a price or a result.
const $flows = atom([])
const FLOW_SHARE = 'monid-flow:1:'
const FLOW_MAX_STEPS = 8

/** Only what a flow needs, whatever came in: a shared flow is somebody else's text. */
function cleanFlow(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.steps)) {
    return null
  }

  const word = (value, max) => String(value ?? '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, max)
  const steps = raw.steps
    .slice(0, FLOW_MAX_STEPS)
    .map(step => ({
      label: word(step?.label, 80),
      provider: word(step?.provider, 80),
      endpoint: word(step?.endpoint, 200),
      input: step?.input && typeof step.input === 'object' && !Array.isArray(step.input) ? step.input : {},
      input_pending: Boolean(step?.input_pending)
    }))
    .filter(step => /^[\w.-]+$/.test(step.provider) && step.endpoint.startsWith('/') && JSON.stringify(step.input).length <= 4000)

  if (!steps.length) {
    return null
  }

  return { id: word(raw.id, 40) || `f_${Date.now().toString(36)}`, title: word(raw.title, 120) || 'A saved flow', ask: word(raw.ask, 400), steps }
}

const flowOf = (plan, ask) =>
  cleanFlow({
    title: plan.title || ask,
    ask,
    steps: plan.quotes.map(quote => ({ label: quote.label, provider: quote.provider, endpoint: quote.endpoint, input: quote.input, input_pending: quote.inputPending }))
  })

const flowKey = saved => JSON.stringify([saved.title, saved.steps.map(step => [step.provider, step.endpoint, step.input])])

function flowsStore(list) {
  $flows.set(list)

  try {
    storage?.set?.('flows', list)
  } catch {
    // Kept for this session at least.
  }
}

const flowKeep = saved => flowsStore([saved, ...$flows.get().filter(other => flowKey(other) !== flowKey(saved))].slice(0, 30))
const flowForget = id => flowsStore($flows.get().filter(saved => saved.id !== id))

/** A flow as one line of text to send to someone. */
function flowShareText(saved) {
  const { title, ask, steps } = saved
  const bytes = new TextEncoder().encode(JSON.stringify({ title, ask, steps }))

  return FLOW_SHARE + btoa(String.fromCharCode(...bytes))
}

/** A shared line back into a flow, or null when it is not one. */
function flowFromShare(text) {
  const at = String(text || '').indexOf(FLOW_SHARE)

  if (at < 0) {
    return null
  }

  try {
    const packed = String(text).slice(at + FLOW_SHARE.length).trim().split(/\s/)[0]
    const bytes = Uint8Array.from(atob(packed), char => char.charCodeAt(0))

    return cleanFlow({ ...JSON.parse(new TextDecoder().decode(bytes)), id: '' })
  } catch {
    return null
  }
}

async function flowCopy(saved) {
  try {
    await navigator.clipboard.writeText(flowShareText(saved))
    host.notify({ kind: 'success', message: 'Copied. Whoever pastes it into their Flow page gets the same steps, can change what it is about, and sees their own prices.' })
  } catch {
    host.notify({ kind: 'warning', message: 'The clipboard is not available here.' })
  }
}

function flowSave() {
  const { ask, sid, planId, phase, brief, priorId } = $flow.get()

  try {
    // A flow caught mid-run cannot be picked up again after a restart: keep what it had finished.
    storage?.set?.('flow', { ask, sid, planId, brief, priorId, phase: phase === 'planning' ? 'idle' : phase === 'running' ? 'done' : phase })
  } catch {
    // Storage is a convenience here.
  }
}

/** A short word for what the agent is doing, for the line under the board. */
function flowActivity(payload) {
  const name = String(payload?.name ?? payload?.tool_name ?? '')
  const text = JSON.stringify(payload?.args ?? '').slice(0, 400)

  if (name === 'monid_plan') {
    return 'Laying out the steps…'
  }

  if (/monid\s+(discover|inspect)/.test(text)) {
    return /inspect/.test(text) ? 'Reading a tool’s inputs and price…' : 'Looking for the right tools…'
  }

  if (/monid\s+run/.test(text)) {
    return 'Running a step…'
  }

  return name ? 'Working…' : ''
}

/** A chat for the flow's agent, kept out of the chat list. */
async function flowSession(title) {
  let created

  try {
    created = await host.request('session.create', { hidden: true, title })
  } catch {
    created = await host.request('session.create', { title })
    await host.request('session.set_hidden', { hidden: true, session_id: created?.session_id }).catch(() => undefined)
  }

  if (!created?.session_id) {
    throw new Error('Hermes did not start a chat for this flow.')
  }

  return created.session_id
}

/** One turn of the flow's agent. Resolves with its answer. An approval prompt is never answered yes from here. */
function flowTurn(sid, text, { maxMs, onActivity }) {
  return new Promise((resolve, reject) => {
    const stops = []
    let done = false
    let streamed = ''
    let timer = null
    const finish = (error, value) => {
      if (done) {
        return
      }

      done = true
      stops.forEach(stop => stop?.())
      window.clearTimeout(timer)

      if (error) {
        reject(error)
      } else {
        resolve(value)
      }
    }
    const mine = event => event?.session_id === sid

    stops.push(
      host.onEvent('tool.start', event => {
        if (mine(event)) {
          streamed = ''
          onActivity?.(flowActivity(event.payload))
        }
      })
    )
    stops.push(
      host.onEvent('message.delta', event => {
        if (mine(event) && typeof event.payload?.text === 'string') {
          streamed += event.payload.text
        }
      })
    )
    stops.push(
      host.onEvent('message.complete', event => {
        if (!mine(event)) {
          return
        }

        const payload = event.payload || {}
        const reply = String(payload.text ?? payload.content ?? '').trim() || streamed.trim()
        const status = String(payload.outcome ?? payload.status ?? 'completed')

        if (!reply && /interrupt|cancel|fail|error/i.test(status)) {
          finish(new Error(`Hermes stopped before answering (${status}).`))
        } else {
          finish(null, reply)
        }
      })
    )
    stops.push(
      host.onEvent('error', event => {
        if (mine(event)) {
          finish(new Error(String(event.payload?.message ?? 'Hermes reported an error.')))
        }
      })
    )

    const deadline = Date.now() + maxMs
    const watch = async () => {
      if (done) {
        return
      }

      if (Date.now() > deadline) {
        void host.request('session.interrupt', { session_id: sid }).catch(() => undefined)
        finish(new Error('Hermes took too long and was stopped.'))

        return
      }

      try {
        const pending = await host.request('approval.pending', { session_id: sid })

        if (Array.isArray(pending?.approvals) && pending.approvals.length) {
          await host.request('approval.respond', { all: true, choice: 'deny', session_id: sid })
          onActivity?.('A step asked for an approval and was not allowed from here.')
        }
      } catch {
        // An older Hermes has no approval list; the deadline still applies.
      }

      timer = window.setTimeout(() => void watch(), 2500)
    }

    timer = window.setTimeout(() => void watch(), 2500)
    host.request('prompt.submit', { session_id: sid, text }).catch(error => finish(error instanceof Error ? error : new Error(String(error))))
  })
}

/** Plan a sentence, or lay a saved flow out again: as it was, or with `ask` as its new subject. */
async function flowPlan(ask, saved = null) {
  const was = saved ? (saved.ask || saved.title).trim() : ''
  const text = (ask || was).trim()
  const changed = Boolean(saved) && text !== was

  if (!text) {
    return
  }

  const seq = ++flowSeq
  let planId = null
  const stop = host.onEvent(`plugin.${ID}.quote.created`, event => {
    const id = String(event?.payload?.id ?? event?.id ?? '')

    if (id.startsWith('p_')) {
      planId = id
    }
  })

  $flow.set({ ...FLOW_START, ask: text, phase: 'planning', note: 'Starting…' })

  try {
    const sid = await flowSession(`Monid flow: ${text.slice(0, 48)}`)
    const reply = await flowTurn(
      sid,
      changed
        ? [
            'Lay out this saved Monid flow for a new request, and stop before anything paid runs.',
            `New request: ${JSON.stringify(text)}`,
            `It was saved for: ${JSON.stringify(was)}`,
            'Keep the same tools in the same order: the same provider and endpoint for every step, and the same input_pending.',
            'Change only the inputs and the labels so they fit the new request. Use monid inspect if you need to check an input. Do not look for other tools.',
            'Call monid_plan once with layout "steps", a short title for the new request, and these steps adapted:',
            JSON.stringify(saved.steps),
            'Answer with the plan directive alone.'
          ].join('\n')
        : saved
        ? [
            'Lay out this saved Monid flow again, changing nothing, and stop before anything paid runs.',
            `Call monid_plan once with layout "steps", the title ${JSON.stringify(saved.title)} and exactly these steps:`,
            JSON.stringify(saved.steps),
            'Do not look for other tools. Answer with the plan directive alone.'
          ].join('\n')
        : [
        `Plan this with Monid, and stop before anything paid runs: "${text}"`,
        'Pick 2 to 5 Monid tools with monid discover and monid inspect, which are free. Inspect every tool you pick and give each step every input it requires.',
        'Then call monid_plan once: layout "steps", a short title, and for every step a label of a few words saying what it gets or makes.',
        'If the request asks for something to be made (a picture, a poster, a clip), make that a step, and let it use what an earlier step found when that helps.',
        'If it asks for several things to be made (a poster and a short video, say), make each one its own step, side by side. Never add a made thing that was not asked for.',
        'Set input_pending on a step whose input needs an earlier step’s result, and put that step right after the one it needs.',
        'Leave input_pending off every other step: those run side by side. Chain only where a step really needs what another one found.',
        'Answer with the plan directive alone.'
      ].join('\n'),
      { maxMs: 4 * 60000, onActivity: note => seq === flowSeq && note && flowPatch({ note }) }
    )

    if (seq !== flowSeq) {
      return
    }

    planId = planId || (reply.match(/\bp_[0-9a-f]{6,}\b/i) || [])[0] || null

    if (!planId) {
      throw new Error(reply.split('\n').find(line => line.trim())?.slice(0, 200) || 'Hermes did not come back with a plan.')
    }

    flowPatch({ sid, planId, phase: 'ready', note: '', fresh: Date.now() })
  } catch (error) {
    if (seq === flowSeq) {
      flowPatch({ phase: 'failed', note: '', error: error?.message || 'The plan could not be made.' })
    }
  } finally {
    stop?.()
    flowSave()
  }
}

async function flowRun(plan, retry = 0) {
  const { sid } = $flow.get()
  const seq = flowSeq

  if (!sid) {
    flowPatch({ phase: 'failed', error: 'This flow’s chat is gone. Start it again.' })

    return
  }

  // A step can fail on its input before anything is charged. Hermes then plans what is left again.
  let replanned = null
  const stop = host.onEvent(`plugin.${ID}.quote.created`, event => {
    const id = String(event?.payload?.id ?? event?.id ?? '')

    if (id.startsWith('p_') && id !== plan.id) {
      replanned = id
    }
  })

  flowPatch({ phase: 'running', note: 'Starting the first step…', brief: '', error: null, notice: '' })
  flowLive = true

  try {
    await rest(`/plans/${plan.id}/state`, { method: 'POST', body: { state: 'confirmed' } })

    const reply = await flowTurn(
      sid,
      [
        `Yes, run the plan${plan.title ? `: ${plan.title}` : ''} (plan ${plan.id}, ${plan.quotes.length} steps).`,
        'Run every step with its exact run_command. Start every step that waits on nothing at the same time, as separate tool calls in one turn; do not wait for one to finish before starting the next. Then run the steps that use their results.',
        'If a step is refused or fails on its input, do not run a changed command: call monid_plan again with only the steps that have not finished, corrected, using the same tools; answer with the new plan directive alone, and stop.',
        'When they are all done, answer with a brief only: what was found or made, in 3 to 5 short lines of plain text.',
        'No table, no prices, no run ids, no file paths, no directive. Do not mention the plan, the flow, the steps or yourself.'
      ].join('\n'),
      { maxMs: 20 * 60000, onActivity: note => seq === flowSeq && note && flowPatch({ note }) }
    )

    if (seq !== flowSeq) {
      return
    }

    replanned = replanned || (reply.match(/\bp_[0-9a-f]{6,}\b/gi) || []).find(id => id !== plan.id) || null

    if (replanned) {
      const next = (await rest(`/plans/${replanned}`).catch(() => null))?.plan
      const before = (await rest(`/plans/${plan.id}`).catch(() => null))?.plan || plan
      const tools = new Set(before.quotes.map(quote => `${quote.provider} ${quote.endpoint}`))
      const sameTools = Boolean(next) && next.quotes.every(quote => tools.has(`${quote.provider} ${quote.endpoint}`))
      const cap = before.total?.max
      const within = Boolean(next) && typeof cap === 'number' && typeof next.total?.max === 'number' && next.total.max <= cap + 1e-9
      const priorId = $flow.get().priorId || plan.id

      // The yes already given was for these tools at this price. A corrected input for the same
      // tools, costing no more, is the same request; anything else is asked again.
      if (sameTools && within && retry < 2) {
        flowPatch({ planId: replanned, priorId, phase: 'running', note: 'Correcting a step and carrying on…', brief: '' })

        return await flowRun(next, retry + 1)
      }

      flowPatch({ planId: replanned, priorId, phase: 'ready', note: '', brief: '', fresh: Date.now(), notice: 'Hermes changed the plan, so it needs your yes again. Press Run to go.' })

      return
    }

    const after = await rest(`/plans/${plan.id}`).catch(() => null)
    const quotes = after?.plan?.quotes || []
    const ran = quotes.filter(quote => quote.run && !isActive(quote.run)).length

    if (quotes.length && ran < quotes.length) {
      flowPatch({ phase: 'stalled', note: '', brief: '', error: flowBriefLines(reply)[0] || 'Hermes stopped before every step had run.' })
    } else {
      flowPatch({ phase: 'done', note: '', brief: reply })
      $spread.set(true)
    }
  } catch (error) {
    if (seq === flowSeq) {
      flowPatch({ phase: 'failed', note: '', error: error?.message || 'The run did not finish.' })
    }
  } finally {
    flowLive = false
    stop?.()
    flowSave()
  }
}

/** The last thing the flow's chat said, for a board that was not listening when it was said. */
async function flowLastWords(sid) {
  try {
    const history = await host.request('session.history', { session_id: sid })
    const messages = Array.isArray(history?.messages) ? history.messages : Array.isArray(history) ? history : []
    const last = [...messages].reverse().find(message => /assistant|agent/i.test(String(message?.role ?? message?.type ?? '')))
    const content = last?.content ?? last?.text ?? ''

    return typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => part?.text ?? '').join('\n') : ''
  } catch {
    return ''
  }
}

function flowReset() {
  flowSeq += 1
  $spot.set([])
  $spread.set(false)
  $flow.set(FLOW_START)
  flowSave()
}

// The board's own colours. The blue is Monid's; on a dark ground it is lifted so wires stay readable.
const flowInk = dark => (dark ? 'rgb(132 148 255)' : MONID_INK.light)
const flowGround = dark => (dark ? 'color-mix(in srgb, rgb(0 22 215) 26%, rgb(8 9 16))' : 'color-mix(in srgb, rgb(0 22 215) 7%, rgb(255 255 255))')
const flowRule = dark => (dark ? 'color-mix(in srgb, rgb(132 148 255) 16%, transparent)' : 'color-mix(in srgb, rgb(0 22 215) 10%, transparent)')

// What a step brings back, guessed from its tool and label, so a tile has its colour before it runs.
const FLOW_KINDS = [
  ['Video', 'var(--ui-red)', /video|clip|kling|veo|sora|animate/i],
  ['Pictures', 'var(--ui-purple, var(--ui-accent))', /image|picture|poster|photo|art\b|logo|illustration|render|draw/i],
  ['Voices', 'var(--ui-orange, var(--ui-yellow))', /review|post|tweet|comment|thread|social|reddit|linkedin|tiktok|instagram|mention/i],
  ['Places', 'var(--ui-green)', /map|place|local|restaurant|hotel|nearby|venue/i],
  ['Prices', 'var(--ui-yellow)', /price|product|shop|flight|fare|stock|crypto|quote|deal/i],
  ['News', 'var(--ui-cyan, var(--ui-accent))', /news|article|headline|search|serp|web/i]
]

function flowKind(quote) {
  const text = `${quote.label || ''} ${quote.endpoint || ''}`
  const found = FLOW_KINDS.find(([, , test]) => test.test(text))

  return found ? { name: found[0], color: found[1] } : { name: 'Data', color: 'var(--ui-blue, var(--ui-accent))' }
}

const FLOW = { tileW: 300, tileH: 204, gap: 46, chainGap: 136, askW: 216, pad: 28, bus: 26, rowY: 52, beat: 520 }

/** The stage takes what the window can spare, so the stage and the row of steps are on screen together. */
function useStageHeight() {
  const fit = () => Math.max(290, Math.min(480, (typeof window === 'undefined' ? 800 : window.innerHeight) - 545))
  const [height, setHeight] = useState(fit)

  useEffect(() => {
    const onResize = () => setHeight(fit())

    window.addEventListener('resize', onResize)

    return () => window.removeEventListener('resize', onResize)
  }, [])

  return height
}

/**
 * Where everything sits: one row, in the order the steps run. A step that needs nothing from
 * another hangs off the bus above the row; a step that uses the one before it is joined to it
 * directly; every step that nobody else uses drops to the bus below, which runs to the brief.
 */
function flowLayout(quotes) {
  const feeds = quotes.map((quote, index) => (index > 0 && quote.inputPending ? index - 1 : -1))
  const ask = { x: FLOW.pad, y: FLOW.rowY, w: FLOW.askW, h: FLOW.tileH }
  let x = ask.x + ask.w
  const boxes = quotes.map((_, index) => {
    x += feeds[index] >= 0 ? FLOW.chainGap : index === 0 ? 64 : FLOW.gap

    const box = { x, y: FLOW.rowY, w: FLOW.tileW, h: FLOW.tileH }

    x += FLOW.tileW

    return box
  })
  const brief = { x: x + 64, y: FLOW.rowY, w: FLOW.tileW, h: FLOW.tileH }
  const leaves = quotes.map((_, index) => index).filter(index => !feeds.includes(index))

  return { ask, boxes, brief, feeds, leaves, height: FLOW.rowY + FLOW.tileH + FLOW.bus + 26, width: brief.x + brief.w + FLOW.pad }
}

const flowStatus = (quote, plan) => (quote.run ? (isActive(quote.run) ? 'running' : quote.run.status === 'COMPLETED' ? 'done' : 'failed') : plan.state === 'confirmed' ? 'waiting' : 'queued')

/** The three kinds of wire: over the top from the ask, straight across from the step before, under and along to the brief. */
function flowWirePath(kind, from, to) {
  const r = 12

  if (kind === 'chain') {
    const y = from.y + from.h / 2

    return `M ${from.x + from.w} ${y} H ${to.x}`
  }

  const x1 = from.x + from.w / 2
  const x2 = to.x + to.w / 2

  if (kind === 'ask') {
    const top = FLOW.bus

    return `M ${x1} ${from.y} V ${top + r} Q ${x1} ${top} ${x1 + r} ${top} H ${x2 - r} Q ${x2} ${top} ${x2} ${top + r} V ${to.y}`
  }

  const base = from.y + from.h
  const low = base + FLOW.bus

  return `M ${x1} ${base} V ${low - r} Q ${x1} ${low} ${x1 + r} ${low} H ${x2 - r} Q ${x2} ${low} ${x2} ${low - r} V ${to.y + to.h}`
}

function FlowWire({ kind, from, to, status, ink, idle, delay }) {
  const d = flowWirePath(kind, from, to)
  const live = status === 'running'
  const lit = status === 'done' || live

  return jsxs('g', {
    className: 'monid-wire-in',
    style: { animationDelay: `${delay}ms` },
    children: [
      jsx('path', {
        d,
        fill: 'none',
        stroke: lit ? ink : idle,
        strokeWidth: lit ? 2.5 : 1.5,
        strokeDasharray: status === 'done' ? undefined : '5 7',
        strokeLinecap: 'round',
        className: live ? 'monid-wire-live' : undefined,
        style: { opacity: status === 'failed' ? 0.4 : 1, transition: 'stroke 400ms ease' }
      }),
      live ? jsx('circle', { r: 6, fill: ink, children: jsx('animateMotion', { dur: kind === 'chain' ? '0.9s' : '1.5s', repeatCount: 'indefinite', path: d }) }) : null
    ]
  })
}

/** How far through its usual time a run is, as a small ring. */
function FlowRing({ elapsed, typical, color, size = 16 }) {
  const r = size / 2 - 2
  const around = 2 * Math.PI * r
  const part = typical && elapsed != null ? Math.min(elapsed / typical, 0.96) : 0.28

  return jsxs('svg', {
    width: size,
    height: size,
    viewBox: `0 0 ${size} ${size}`,
    className: typical ? undefined : 'monid-spin',
    style: { flex: 'none' },
    children: [
      jsx('circle', { cx: size / 2, cy: size / 2, r, fill: 'none', stroke: tint(color, 26), strokeWidth: 2.5 }),
      jsx('circle', {
        cx: size / 2,
        cy: size / 2,
        r,
        fill: 'none',
        stroke: color,
        strokeWidth: 2.5,
        strokeLinecap: 'round',
        strokeDasharray: `${around * part} ${around}`,
        transform: `rotate(-90 ${size / 2} ${size / 2})`,
        style: { transition: 'stroke-dasharray 900ms linear' }
      })
    ]
  })
}

/** What a step is about to bring back, drawn empty: a map with no pins yet, a blank frame, unwritten quotes. */
function FlowWaiting({ kind, big = false }) {
  const bar = (width, height = big ? 14 : 10) => jsx('div', { className: 'monid-sheen', style: { height, width: `${width}%`, borderRadius: 6 } }, width)
  const frame = { height: '100%', minHeight: big ? 180 : 0, borderRadius: big ? 14 : 9, position: 'relative', overflow: 'hidden' }

  if (kind.name === 'Places') {
    return jsx('div', {
      style: {
        ...frame,
        background: tint(kind.color, 9),
        backgroundImage: `linear-gradient(90deg, ${tint(kind.color, 16)} 1px, transparent 1px), linear-gradient(0deg, ${tint(kind.color, 16)} 1px, transparent 1px)`,
        backgroundSize: big ? '44px 44px' : '22px 22px'
      },
      children: [
        [22, 34],
        [58, 22],
        [44, 62],
        [76, 54],
        [30, 74]
      ].map(([left, top], index) =>
        jsx('span', { className: 'monid-ping', style: { position: 'absolute', left: `${left}%`, top: `${top}%`, width: big ? 18 : 10, height: big ? 18 : 10, borderRadius: 99, background: kind.color, animationDelay: `${index * 320}ms` } }, index)
      )
    })
  }

  if (kind.name === 'Pictures' || kind.name === 'Video') {
    return jsx('div', {
      style: { ...frame, display: 'grid', placeItems: 'center' },
      children: jsx('div', {
        className: 'monid-sheen',
        style: { height: '100%', aspectRatio: kind.name === 'Video' ? '16 / 9' : '3 / 4', maxWidth: '100%', borderRadius: big ? 12 : 8, boxShadow: `inset 0 0 0 2px ${tint(kind.color, 40)}` }
      })
    })
  }

  if (kind.name === 'Voices') {
    return jsx('div', {
      style: { display: 'grid', gap: big ? 18 : 10, alignContent: 'start' },
      children: [0, 1, 2].map(row =>
        jsxs(
          'div',
          {
            style: { display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', gap: 10, alignItems: 'start' },
            children: [jsx('div', { className: 'monid-sheen', style: { width: big ? 34 : 20, height: big ? 34 : 20, borderRadius: 99 } }), jsx('div', { style: { display: 'grid', gap: 6 }, children: [bar(90 - row * 14), bar(62 - row * 9)] })]
          },
          row
        )
      )
    })
  }

  return jsx('div', { style: { display: 'grid', gap: big ? 14 : 8, alignContent: 'start' }, children: [88, 64, 76, 52].map(width => bar(width)) })
}

// The top of each finished step's result, for the tiles, the chips on the wires and the last card.
// Kept for as long as the plugin is loaded: a finished run's result does not change.
const $flowTops = atom({})

async function flowTop(runId) {
  if (!runId || $flowTops.get()[runId]) {
    return
  }

  $flowTops.set({ ...$flowTops.get(), [runId]: { loading: true } })

  try {
    const data = await rest(`/runs/${runId}/result`)
    const view = data?.result?.view || {}
    const items = Array.isArray(view.items) ? view.items : []
    const media = Array.isArray(view.media) ? view.media : []
    const first = items[0] || {}

    $flowTops.set({
      ...$flowTops.get(),
      [runId]: {
        kind: view.kind || 'facts',
        count: view.total || items.length || media.length || 0,
        title: first.title || first.author || '',
        text: first.text || first.subtitle || '',
        author: first.author || '',
        rating: typeof first.rating === 'number' ? first.rating : null,
        images: items.map(item => item.image).filter(Boolean).slice(0, 3),
        titles: items.map(item => item.title || item.author).filter(Boolean).slice(0, 4),
        places: view.kind === 'places',
        media: media.slice(0, 5)
      }
    })
  } catch {
    $flowTops.set({ ...$flowTops.get(), [runId]: { kind: 'facts', count: 0, title: '', text: '', images: [], titles: [], media: [], places: false } })
  }
}

/**
 * A flow's steps. When a step's input had to be corrected, Hermes makes a new plan for what is
 * left; the steps the first plan had already finished stay in front of it.
 */
function useFlowPlan(flow) {
  const [{ plan, error, loaded }] = usePlan(flow.planId)
  const [{ plan: prior }] = usePlan(flow.priorId)
  const kept = flow.priorId && prior ? prior.quotes.filter(quote => quote.run && !isActive(quote.run) && quote.run.status === 'COMPLETED') : []

  return { plan, error, loaded, quotes: plan ? [...kept, ...plan.quotes] : [], settled: !flow.priorId || Boolean(prior) }
}

/** A word or two for what a step handed on: the place it found, or how much it made. */
function flowHandoff(top) {
  if (!top || top.loading) {
    return ''
  }

  if (top.kind === 'media') {
    return top.media[0]?.video ? 'the clip' : 'the picture'
  }

  return top.title || (top.count ? `${top.count} results` : '')
}

const flowCover = { width: '100%', height: '100%', objectFit: 'cover', display: 'block', margin: 0 }

/** The top of a result, small: what a tile shows once its step is back. */
function FlowPeek({ top, kind }) {
  if (!top || top.loading) {
    return jsx('div', { style: { ...S.row, ...S.muted, fontSize: 12 }, children: [jsx(GlyphSpinner, {}), 'Bringing it in…'] })
  }

  if (top.kind === 'media' && top.media.length) {
    const item = top.media[0]

    return jsx('div', {
      className: 'monid-media',
      style: { height: '100%', borderRadius: 9, overflow: 'hidden', background: tint(kind.color, 10) },
      children: item.video ? jsx('video', { src: item.url, muted: true, loop: true, autoPlay: true, playsInline: true, style: flowCover }) : jsx('img', { src: item.url, alt: '', referrerPolicy: 'no-referrer', style: { ...flowCover, objectFit: 'contain' } })
    })
  }

  if (top.images.length) {
    return jsxs('div', {
      style: { display: 'grid', gridTemplateRows: 'minmax(0, 1fr) auto', gap: 8, height: '100%' },
      children: [
        jsx('div', {
          style: { display: 'grid', gridTemplateColumns: `repeat(${top.images.length}, minmax(0, 1fr))`, gap: 5, minHeight: 0 },
          children: top.images.map((src, index) => jsx('div', { className: 'monid-item', style: { borderRadius: 8, overflow: 'hidden', minHeight: 0 }, children: jsx('img', { src, alt: '', referrerPolicy: 'no-referrer', style: flowCover }) }, index))
        }),
        jsx('div', { dir: 'auto', style: { fontSize: 12, fontWeight: 600, ...S.clip }, children: top.count > 1 ? `${top.title} and ${top.count - 1} more` : top.title })
      ]
    })
  }

  if (top.text && !top.places) {
    return jsxs('div', {
      className: 'monid-item',
      style: { display: 'grid', gap: 6, alignContent: 'start' },
      children: [
        jsx('div', { dir: 'auto', style: { fontSize: 12.5, lineHeight: 1.4, display: '-webkit-box', WebkitLineClamp: 5, WebkitBoxOrient: 'vertical', overflow: 'hidden' }, children: `“${top.text}”` }),
        top.author ? jsx('div', { dir: 'auto', style: { ...S.muted, fontSize: 11 }, children: top.author }) : null
      ]
    })
  }

  return jsx('div', {
    style: { display: 'grid', gap: 5, alignContent: 'start' },
    children: top.titles.length
      ? top.titles.map((title, index) => jsx('div', { className: 'monid-item', dir: 'auto', style: { fontSize: 12.5, fontWeight: 550, ...S.clip }, children: title }, index))
      : jsx('div', { style: { ...S.muted, fontSize: 12 }, children: top.count ? `${top.count} results. Open it on the stage.` : 'It came back with nothing to show.' })
  })
}

function FlowTile({ quote, index, plan, box, now, ink, delay, top, on, onPick }) {
  const status = flowStatus(quote, plan)
  const kind = flowKind(quote)
  const { elapsed } = quote.run ? runTimes(quote.run, now) : { elapsed: null }
  const typical = quote.metrics?.runTimeMs?.p50 ?? (typeof quote.metrics?.runTimeMs === 'number' ? quote.metrics.runTimeMs : null)
  const state =
    status === 'running'
      ? { text: elapsed != null && !$private.get() ? seconds(elapsed) : 'Working', color: ink }
      : status === 'done'
        ? { text: elapsed != null && !$private.get() ? seconds(elapsed) : 'Done', color: 'var(--ui-green)' }
        : status === 'failed'
          ? { text: statusLabel(quote.run?.status), color: 'var(--ui-red)' }
          : { text: status === 'waiting' ? 'Up next' : 'Ready', color: 'var(--ui-text-tertiary)' }

  return jsxs('button', {
    type: 'button',
    className: 'monid-tile-in',
    onClick: onPick,
    style: {
      position: 'absolute',
      left: box.x,
      top: box.y,
      width: box.w,
      height: box.h,
      animationDelay: `${delay}ms`,
      display: 'grid',
      gridTemplateRows: 'auto minmax(0, 1fr)',
      padding: 0,
      border: 'none',
      font: 'inherit',
      color: 'inherit',
      textAlign: 'left',
      cursor: 'pointer',
      borderRadius: 14,
      background: 'var(--ui-bg-elevated, var(--ui-widget-surface-background))',
      boxShadow: status === 'running' ? `0 0 0 2px ${ink}, 0 10px 30px ${tint(ink, 28)}` : on ? `0 0 0 2px ${kind.color}, 0 8px 22px ${tint(kind.color, 22)}` : `0 0 0 1px ${tint(kind.color, 34)}, 0 6px 18px ${tint('var(--ui-text-primary)', 7)}`,
      overflow: 'hidden',
      transition: 'box-shadow 300ms ease'
    },
    children: [
      jsxs('div', {
        style: { padding: '9px 12px 9px', display: 'grid', gap: 2, borderBottom: line, borderTop: `3px solid ${kind.color}`, background: tint(kind.color, 9) },
        children: [
          jsxs('div', {
            style: S.between,
            children: [
              jsx('span', { dir: 'auto', style: { fontWeight: 620, fontSize: 13.5, ...S.clip }, children: quote.label || quote.providerName || quote.provider }),
              jsxs('span', {
                style: { ...S.row, gap: 6, fontSize: 11, color: state.color, whiteSpace: 'nowrap', ...S.num },
                children: [status === 'running' ? jsx(FlowRing, { elapsed, typical, color: ink }) : jsx(Dot, { color: state.color }), state.text]
              })
            ]
          }),
          jsxs('div', {
            style: { ...S.row, gap: 7, minWidth: 0 },
            children: [
              jsx('span', { style: { color: kind.color, fontWeight: 650, fontSize: 10, letterSpacing: '0.07em', textTransform: 'uppercase', whiteSpace: 'nowrap' }, children: kind.name }),
              jsx('span', { style: { ...S.mono, ...S.muted, fontSize: 10.5, ...S.clip }, children: `${quote.providerName || quote.provider} ${quote.endpoint}` })
            ]
          })
        ]
      }),
      jsx('div', {
        className: status === 'done' ? 'monid-arrive' : undefined,
        style: { padding: 11, minHeight: 0, overflow: 'hidden' },
        children:
          status === 'done'
            ? jsx(FlowPeek, { top, kind })
            : status === 'running'
              ? jsx(FlowWaiting, { kind })
              : status === 'failed'
                ? jsx('div', { style: { fontSize: 12, color: 'var(--ui-red)' }, children: 'This step did not finish.' })
                : jsx('div', { style: { ...S.soft, fontSize: 12, display: '-webkit-box', WebkitLineClamp: 6, WebkitBoxOrient: 'vertical', overflow: 'hidden' }, children: inputSummary(quote.input) || quote.description || 'Waiting for its turn.' })
      })
    ]
  })
}

/** A made picture on the stage: as tall as the stage allows, on a blurred copy of itself. Click to open it. */
function FlowShowcase({ media }) {
  const item = media[0]
  const rest = media.slice(1, 5)

  return jsxs('div', {
    className: 'monid-arrive',
    style: { position: 'relative', height: '100%', minHeight: 0, borderRadius: 14, overflow: 'hidden', display: 'grid', gridTemplateColumns: rest.length ? 'minmax(0, 1fr) auto' : 'minmax(0, 1fr)', gap: 14, padding: 14 },
    children: [
      jsx('img', { src: item.url, alt: '', 'aria-hidden': true, referrerPolicy: 'no-referrer', style: { position: 'absolute', inset: -40, width: 'calc(100% + 80px)', height: 'calc(100% + 80px)', objectFit: 'cover', filter: 'blur(38px) saturate(1.25)', opacity: 0.6, margin: 0 } }),
      item.video
        ? jsx('video', { className: 'monid-media', src: item.url, controls: true, autoPlay: true, muted: true, loop: true, playsInline: true, style: { position: 'relative', height: '100%', maxWidth: '100%', justifySelf: 'center', borderRadius: 10, minHeight: 0 } })
        : jsx(Zoomable, {
            src: item.url,
            style: { height: '100%', minHeight: 0, justifySelf: 'center', display: 'grid' },
            children: jsx('img', { className: 'monid-media', src: item.url, alt: '', referrerPolicy: 'no-referrer', style: { height: '100%', maxWidth: '100%', minHeight: 0, objectFit: 'contain', borderRadius: 10, margin: 0, boxShadow: '0 18px 50px rgb(0 0 0 / 0.35)' } })
          }),
      rest.length
        ? jsx('div', {
            style: { position: 'relative', display: 'grid', gridAutoRows: 'minmax(0, 1fr)', gap: 8, width: 150, minHeight: 0 },
            children: rest.map((other, index) => jsx(Zoomable, { src: other.url, style: { borderRadius: 9, overflow: 'hidden', minHeight: 0 } }, index))
          })
        : null,
      item.video ? null : jsx('div', { style: { position: 'absolute', right: 22, bottom: 20, padding: '3px 10px', borderRadius: 99, fontSize: 11, fontWeight: 600, color: MONID_INK.dark, background: 'rgb(8 9 16 / 0.6)' }, children: 'Click to look closer' })
    ]
  })
}

// A result that has just landed takes the page for a moment before it settles into its tile.
const $spot = atom([])
// The finished flow as one full page, when it is open.
const $spread = atom(false)

const pageHeight = () => (typeof window === 'undefined' ? 800 : window.innerHeight)

function Spotlight() {
  const queue = useValue($spot)
  const tops = useValue($flowTops)
  const dark = useValue($dark)
  const [leaving, setLeaving] = useState(false)
  const [loadedSrc, setLoadedSrc] = useState(null)
  const item = queue[0]
  const top = item ? tops[item.runId] : null
  const still = top && !top.loading && top.kind === 'media' ? top.media.find(other => !other.video)?.url : null
  const ready = Boolean(top && !top.loading) && (!still || loadedSrc === still)

  // A picture is shown once its file is in, so it never opens on an empty frame.
  useEffect(() => {
    if (!still) {
      return undefined
    }

    const image = new Image()
    const done = () => setLoadedSrc(still)

    image.onload = done
    image.onerror = done
    image.src = still

    return () => {
      image.onload = null
      image.onerror = null
    }
  }, [still])

  // A result that never becomes ready must not hold up the ones behind it.
  useEffect(() => {
    if (!item || ready) {
      return undefined
    }

    const skip = window.setTimeout(() => $spot.set($spot.get().filter(other => other.runId !== item.runId)), 9000)

    return () => window.clearTimeout(skip)
  }, [item?.runId, ready])

  useEffect(() => {
    if (!item || !ready) {
      return undefined
    }

    setLeaving(false)

    const out = window.setTimeout(() => setLeaving(true), 2700)
    const next = window.setTimeout(() => $spot.set($spot.get().slice(1)), 3150)

    return () => {
      window.clearTimeout(out)
      window.clearTimeout(next)
    }
  }, [item?.runId, ready])

  // Nothing is drawn until the result is ready to be seen.
  if (!item || !ready) {
    return null
  }

  const media = ready && top.kind === 'media' && top.media.length ? top.media[0] : null

  return jsx('div', {
    onClick: () => $spot.set($spot.get().slice(1)),
    style: { position: 'absolute', inset: 0, zIndex: 40, padding: 26, display: 'grid', background: dark ? 'rgb(8 9 16 / 0.72)' : 'rgb(238 240 251 / 0.82)', backdropFilter: 'blur(6px)' },
    children: jsxs(
      'div',
      {
        className: leaving ? 'monid-spot-out' : 'monid-spot-in',
        style: {
          position: 'relative',
          minHeight: 0,
          padding: 22,
          display: 'grid',
          gridTemplateRows: 'auto minmax(0, 1fr)',
          gap: 16,
          borderRadius: 20,
          overflow: 'hidden',
          background: 'var(--ui-bg-elevated, var(--ui-widget-surface-background))',
          boxShadow: `0 0 0 2px ${tint(item.color, 60)}, 0 30px 90px ${tint(item.color, 30)}`
        },
        children: [
          jsxs(
            'div',
            {
              style: { ...S.row, gap: 12, position: 'relative' },
              children: [
                jsx('span', { style: { color: item.color, fontWeight: 650, fontSize: 12, letterSpacing: '0.07em', textTransform: 'uppercase' }, children: item.kind }),
                jsx('span', { dir: 'auto', style: { fontSize: 24, fontWeight: 680, letterSpacing: '-0.02em', ...S.clip }, children: item.label })
              ]
            },
            'head'
          ),
          !ready
            ? jsx('div', { style: { ...S.row, ...S.muted }, children: [jsx(GlyphSpinner, {}), 'Bringing it in…'] }, 'wait')
            : media
              ? jsxs(
                  'div',
                  {
                    style: { position: 'relative', minHeight: 0, display: 'grid', placeItems: 'center', borderRadius: 14, overflow: 'hidden' },
                    children: [
                      jsx('img', { src: media.video ? top.media.find(other => !other.video)?.url || '' : media.url, alt: '', 'aria-hidden': true, referrerPolicy: 'no-referrer', style: { position: 'absolute', inset: -40, width: 'calc(100% + 80px)', height: 'calc(100% + 80px)', objectFit: 'cover', filter: 'blur(40px) saturate(1.25)', opacity: 0.6, margin: 0 } }),
                      media.video
                        ? jsx('video', { className: 'monid-media', src: media.url, autoPlay: true, muted: true, loop: true, playsInline: true, style: { position: 'relative', maxHeight: '100%', maxWidth: '100%', borderRadius: 12, minHeight: 0 } })
                        : jsx('img', { className: 'monid-media', src: media.url, alt: '', referrerPolicy: 'no-referrer', style: { position: 'relative', maxHeight: '100%', maxWidth: '100%', minHeight: 0, objectFit: 'contain', borderRadius: 12, margin: 0, boxShadow: '0 20px 60px rgb(0 0 0 / 0.35)' } })
                    ]
                  },
                  'media'
                )
              : jsx('div', { className: 'monid-arrive', style: { minHeight: 0, overflow: 'hidden' }, children: jsx(ResultView, { runId: item.runId, brief: true, bare: true, plain: true, stage: Math.max(340, pageHeight() - 190) }) }, 'result')
        ]
      },
      item.runId
    )
  })
}

/** The finished flow as one page: what was made, large, beside what was found and said. */
function FlowSpread() {
  const open = useValue($spread)
  const flow = useValue($flow)
  const queue = useValue($spot)

  useEffect(() => {
    if (!open) {
      return undefined
    }

    const onKey = event => event.key === 'Escape' && $spread.set(false)

    window.addEventListener('keydown', onKey)

    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  return open && flow.planId && flow.brief && !queue.length ? jsx(FlowSpreadPage, { flow }, flow.planId) : null
}

function FlowSpreadPage({ flow }) {
  const { plan, quotes, settled } = useFlowPlan(flow)
  const tops = useValue($flowTops)
  const dark = useValue($dark)
  const ink = flowInk(dark)
  const ran = quotes.filter(quote => quote.run && !isActive(quote.run) && quote.run.status === 'COMPLETED')
  const found = quotes.map(quote => ({ quote, top: tops[quote.run?.runId], kind: flowKind(quote) })).filter(cell => cell.top && !cell.top.loading)
  const made = found.filter(cell => cell.top.kind === 'media' && cell.top.media.length)
  const places = found.find(cell => cell.top.images.length && cell.top.kind !== 'media')
  const said = found.find(cell => cell.top.text && !cell.top.places)
  const hero = made[0]?.top.media[0]
  const extras = made.flatMap(cell => cell.top.media).filter(item => item !== hero).slice(0, 2)

  useEffect(() => {
    ran.forEach(quote => void flowTop(quote.run.runId))
  }, [ran.length])

  // With every kind of piece present, each takes a little less room so the page still fits.
  const full = Boolean(places && said && extras.length)

  // Wait for every piece, so the page opens once, whole.
  if (!plan || !settled || ran.some(quote => !tops[quote.run.runId] || tops[quote.run.runId].loading)) {
    return null
  }

  return jsx('div', {
    onClick: () => $spread.set(false),
    style: { position: 'absolute', inset: 0, zIndex: 30, padding: 26, display: 'grid', background: dark ? 'rgb(8 9 16 / 0.8)' : 'rgb(238 240 251 / 0.9)', backdropFilter: 'blur(8px)' },
    children: jsxs('div', {
      className: 'monid-spot-in monid-arrive',
      onClick: event => event.stopPropagation(),
      style: {
        position: 'relative',
        minHeight: 0,
        display: 'grid',
        gridTemplateColumns: hero ? 'minmax(0, 0.95fr) minmax(0, 1.25fr)' : 'minmax(0, 1fr)',
        borderRadius: 22,
        overflow: 'hidden',
        background: 'var(--ui-bg-elevated, var(--ui-widget-surface-background))',
        boxShadow: `0 0 0 2.5px ${ink}, 0 34px 100px ${tint(ink, 34)}`
      },
      children: [
        hero
          ? jsxs(
              'div',
              {
                style: { position: 'relative', minHeight: 0, display: 'grid', placeItems: 'center', padding: 26, overflow: 'hidden' },
                children: [
                  jsx('img', { src: (made[0].top.media.find(item => !item.video) || hero).url, alt: '', 'aria-hidden': true, referrerPolicy: 'no-referrer', style: { position: 'absolute', inset: -50, width: 'calc(100% + 100px)', height: 'calc(100% + 100px)', objectFit: 'cover', filter: 'blur(44px) saturate(1.3)', opacity: 0.7, margin: 0 } }),
                  hero.video
                    ? jsx('video', { className: 'monid-media', src: hero.url, autoPlay: true, muted: true, loop: true, playsInline: true, controls: true, style: { position: 'relative', maxHeight: '100%', maxWidth: '100%', minHeight: 0, borderRadius: 12 } })
                    : jsx(Zoomable, {
                        src: hero.url,
                        style: { minHeight: 0, height: '100%', display: 'grid', placeItems: 'center' },
                        children: jsx('img', { className: 'monid-media', src: hero.url, alt: '', referrerPolicy: 'no-referrer', style: { maxHeight: '100%', maxWidth: '100%', minHeight: 0, objectFit: 'contain', borderRadius: 12, margin: 0, boxShadow: '0 24px 70px rgb(0 0 0 / 0.4)' } })
                      })
                ]
              },
              'hero'
            )
          : null,
        jsxs(
          'div',
          {
            style: { minHeight: 0, overflow: 'hidden', padding: '26px 34px', display: 'grid', alignContent: 'center', gap: full ? 13 : 18 },
            children: [
              jsxs('div', { className: 'monid-item', style: { ...S.between }, children: [jsx(Lockup, { height: 18 }), jsx(Button, { size: 'xs', variant: 'ghost', onClick: () => $spread.set(false), children: 'Close' })] }),
              jsx('div', { className: 'monid-item', dir: 'auto', style: { fontSize: full ? 32 : 40, fontWeight: 700, letterSpacing: '-0.035em', lineHeight: 1.05 }, children: plan?.title || flow.ask }),
              jsx('div', {
                className: 'monid-item',
                style: { display: 'grid', gap: 7 },
                children: flowBriefLines(flow.brief)
                  .slice(0, full ? 2 : 3)
                  .map((part, index) => jsx('div', { dir: 'auto', style: { fontSize: full ? 14 : 15, lineHeight: 1.45, color: 'var(--ui-text-secondary)', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }, children: part }, index))
              }),
              places
                ? jsxs('div', {
                    className: 'monid-item',
                    style: { display: 'grid', gap: 8 },
                    children: [
                      jsx('div', { style: { ...S.eyebrow, color: places.kind.color }, children: places.quote.label || 'Found' }),
                      jsx('div', {
                        style: { display: 'grid', gridTemplateColumns: `repeat(${places.top.images.length}, minmax(0, 1fr))`, gap: 8, height: full ? 112 : 132 },
                        children: places.top.images.map((src, index) =>
                          jsxs(
                            'div',
                            {
                              style: { position: 'relative', borderRadius: 11, overflow: 'hidden', minHeight: 0 },
                              children: [
                                jsx(Zoomable, { src, style: { height: '100%' } }),
                                places.top.titles[index]
                                  ? jsx('div', { dir: 'auto', style: { position: 'absolute', left: 0, right: 0, bottom: 0, padding: '20px 9px 7px', fontSize: 12, fontWeight: 620, color: MONID_INK.dark, background: 'linear-gradient(0deg, rgb(0 0 0 / 0.75), transparent)', pointerEvents: 'none', ...S.clip }, children: places.top.titles[index] })
                                  : null
                              ]
                            },
                            index
                          )
                        )
                      })
                    ]
                  })
                : null,
              said
                ? jsxs('div', {
                    className: 'monid-item',
                    style: { padding: '14px 16px', borderRadius: 12, background: tint(said.kind.color, 10), display: 'grid', gap: 6 },
                    children: [
                      jsx('div', { dir: 'auto', style: { fontSize: 15, lineHeight: 1.45, display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' }, children: `“${said.top.text}”` }),
                      said.top.author ? jsx('div', { dir: 'auto', style: { ...S.muted, fontSize: 12 }, children: said.top.author }) : null
                    ]
                  })
                : null,
              extras.length
                ? jsx('div', {
                    className: 'monid-item',
                    style: { display: 'grid', gridTemplateColumns: `repeat(${extras.length}, minmax(0, 1fr))`, gridTemplateRows: 'minmax(0, 1fr)', gap: 8, height: full ? 160 : 190, overflow: 'hidden' },
                    children: extras.map((item, index) =>
                      item.video
                        ? jsx('video', { src: item.url, autoPlay: true, muted: true, loop: true, playsInline: true, style: { width: '100%', height: '100%', minHeight: 0, objectFit: 'cover', borderRadius: 11, display: 'block' } }, index)
                        : jsx(Zoomable, { src: item.url, style: { borderRadius: 11, overflow: 'hidden', minHeight: 0 } }, index)
                    )
                  })
                : null
            ]
          },
          'side'
        )
      ]
    })
  })
}

const flowBriefLines = brief =>
  String(brief || '')
    .replace(/::monid-[a-z]+\{[^}]*\}/g, '')
    .split(/\n+/)
    .map(part => part.replace(/\*\*|`|^[-*#>\s]+/g, '').trim())
    .filter(part => part && !/^MEDIA:|^\/|^[A-Za-z]:\\/.test(part))
    .slice(0, 6)

/** The last card: the brief beside the best of what each step brought back. */
function FlowFinale({ flow, plan, tops, ink }) {
  const cells = plan.quotes
    .map(quote => ({ quote, top: tops[quote.run?.runId], kind: flowKind(quote) }))
    .filter(cell => cell.top && !cell.top.loading && (cell.top.media.length || cell.top.images.length || cell.top.text || cell.top.title))
    .slice(0, 4)

  return jsxs('div', {
    className: 'monid-arrive',
    style: { display: 'grid', gridTemplateColumns: cells.length ? 'minmax(0, 1fr) minmax(0, 1.25fr)' : 'minmax(0, 1fr)', gap: 26, height: '100%', minHeight: 0 },
    children: [
      jsxs('div', {
        style: { display: 'grid', alignContent: 'center', gap: 12, minWidth: 0 },
        children: [
          jsxs('div', { className: 'monid-item', style: { ...S.row, gap: 7, ...S.eyebrow, color: ink }, children: [jsx(Astrid, { size: 12 }), 'The short version'] }),
          jsx('div', { className: 'monid-item', dir: 'auto', style: { fontSize: 26, fontWeight: 680, letterSpacing: '-0.025em', lineHeight: 1.12 }, children: plan.title || flow.ask }),
          ...flowBriefLines(flow.brief).map((part, index) => jsx('div', { className: 'monid-item', dir: 'auto', style: { fontSize: 14, lineHeight: 1.45, color: 'var(--ui-text-secondary)' }, children: part }, index))
        ]
      }),
      cells.length
        ? jsx('div', {
            style: { display: 'grid', gridTemplateColumns: cells.length > 1 ? 'repeat(2, minmax(0, 1fr))' : 'minmax(0, 1fr)', gridAutoRows: 'minmax(0, 1fr)', gap: 10, minHeight: 0 },
            children: cells.map(({ quote, top, kind }, index) => {
              const picture = top.media[0] && !top.media[0].video ? top.media[0].url : top.images[0]
              const clip = top.media[0]?.video ? top.media[0].url : null

              return jsxs(
                'div',
                {
                  className: 'monid-item',
                  style: { position: 'relative', borderRadius: 13, overflow: 'hidden', minHeight: 0, background: tint(kind.color, 10), boxShadow: `inset 0 0 0 1px ${tint(kind.color, 30)}`, gridRow: cells.length === 3 && index === 0 ? 'span 2' : undefined },
                  children: [
                    clip
                      ? jsx('video', { src: clip, muted: true, loop: true, autoPlay: true, playsInline: true, style: flowCover })
                      : picture
                        ? jsx(Zoomable, { src: picture, fit: top.kind === 'media' ? 'contain' : 'cover', style: { height: '100%' } })
                        : jsx('div', {
                            dir: 'auto',
                            style: { padding: '30px 14px 14px', fontSize: 14, lineHeight: 1.5, fontWeight: top.places ? 600 : 400, whiteSpace: 'pre-line', display: '-webkit-box', WebkitLineClamp: 6, WebkitBoxOrient: 'vertical', overflow: 'hidden' },
                            children: top.places ? top.titles.join('\n') : top.text ? `“${top.text}”` : top.titles.join(' · ')
                          }),
                    jsxs('div', {
                      style: { position: 'absolute', left: 8, top: 8, ...S.row, gap: 6, padding: '2px 8px', borderRadius: 99, fontSize: 10, fontWeight: 650, letterSpacing: '0.06em', textTransform: 'uppercase', color: kind.color, background: 'var(--ui-bg-elevated, var(--ui-widget-surface-background))' },
                      children: [kind.name]
                    }),
                    picture && top.kind !== 'media' && top.title
                      ? jsxs('div', {
                          dir: 'auto',
                          style: { position: 'absolute', left: 0, right: 0, bottom: 0, padding: '22px 12px 9px', fontSize: 13, fontWeight: 620, color: MONID_INK.dark, background: 'linear-gradient(0deg, rgb(0 0 0 / 0.72), transparent)' },
                          children: [top.title, top.rating != null ? `  ★ ${top.rating}` : '']
                        })
                      : null
                  ]
                },
                quote.id
              )
            })
          })
        : null
    ]
  })
}

function FlowBoard({ flow }) {
  const { plan, error, loaded, quotes } = useFlowPlan(flow)
  const saved = useValue($flows)
  const tops = useValue($flowTops)
  const dark = useValue($dark)
  const ink = flowInk(dark)
  const idle = flowRule(dark).replace(/1[06]%/, '46%')
  const scroller = useRef(null)
  const stageH = useStageHeight()
  const working = flow.phase === 'running'
  const now = useNow(working)
  const layout = flowLayout(quotes)
  const [pick, setPick] = useState(null)
  // A plan that has just been made is laid out piece by piece; one opened later is simply there.
  const [building, setBuilding] = useState(() => Boolean(flow.fresh) && Date.now() - flow.fresh < 4000)
  const running = quotes.map((quote, index) => (quote.run && isActive(quote.run) ? index : -1)).filter(index => index >= 0)
  const landed = quotes
    .map((quote, index) => ({ index, at: quote.run && !isActive(quote.run) && quote.run.status === 'COMPLETED' && quote.run.resultCount !== 0 ? Date.parse(quote.run.completedAt || '') || 1 : 0 }))
    .filter(entry => entry.at)
    .sort((a, b) => a.at - b.at)
  const finished = quotes.filter(quote => quote.run && !isActive(quote.run)).length
  const target = flow.phase === 'done' ? quotes.length : running.length ? running[0] : working ? Math.min(finished, quotes.length - 1) : -1
  const delayOf = index => (building ? 350 + index * FLOW.beat : index * 50)

  useEffect(() => {
    quotes.forEach(quote => quote.run && !isActive(quote.run) && quote.run.status === 'COMPLETED' && void flowTop(quote.run.runId))
  }, [finished, quotes.length])

  // A result that lands while you watch takes the page for a moment. One that was already there does not.
  const shownRuns = useRef(null)

  useEffect(() => {
    const ids = landed.map(entry => quotes[entry.index].run.runId)

    if (shownRuns.current == null) {
      shownRuns.current = new Set(plan ? ids : [])

      if (!plan) {
        shownRuns.current = null
      }

      return
    }

    const fresh = ids.filter(id => !shownRuns.current.has(id))

    fresh.forEach(id => shownRuns.current.add(id))

    if (fresh.length && flowLive) {
      $spot.set([
        ...$spot.get(),
        ...fresh.map(id => {
          const quote = quotes.find(other => other.run?.runId === id)
          const kind = flowKind(quote)

          return { runId: id, label: quote.label || quote.providerName, kind: kind.name, color: kind.color }
        })
      ])
    }
  }, [landed.length, Boolean(plan)])

  // What the page remembers and what the plan says can drift apart, when the app or the plugin
  // restarts in the middle of a run. The plan is the truth.
  useEffect(() => {
    if (!plan || flowLive) {
      return
    }

    const confirmed = plan.state === 'confirmed'
    const allIn = quotes.length > 0 && finished === quotes.length

    if (flow.phase === 'done' && !allIn) {
      flowPatch({ phase: 'stalled', brief: '', error: flow.error || 'It stopped before every step had run.' })
    } else if (confirmed && !allIn && (flow.phase === 'ready' || flow.phase === 'stalled') && quotes.some(quote => quote.run && isActive(quote.run))) {
      flowPatch({ phase: 'running', note: 'Picking the run back up…', error: null })
    } else if (confirmed && allIn && flow.phase !== 'done') {
      flowPatch({ phase: 'done', note: '', error: null })
      void flowLastWords(flow.sid).then(words => words && $flow.get().planId === plan.id && !$flow.get().brief && (flowPatch({ brief: words }), flowSave()))
    } else if (confirmed && !allIn && flow.phase === 'ready') {
      flowPatch({ phase: 'stalled', error: 'It stopped before every step had run.' })
    }
  }, [Boolean(plan), plan?.state, flow.phase, finished, quotes.length, running.length])

  // A new run starts with the stage on the work, not on whatever was picked before.
  useEffect(() => setPick(null), [flow.phase])

  // While it is being laid out, the view walks the row; then it comes back to the start.
  useEffect(() => {
    const node = scroller.current

    if (!building || !node || !quotes.length) {
      return undefined
    }

    const timers = layout.boxes.map((box, index) => window.setTimeout(() => node.scrollTo({ left: Math.max(0, box.x - (node.clientWidth - box.w) / 2), behavior: 'smooth' }), delayOf(index)))

    timers.push(
      window.setTimeout(() => {
        node.scrollTo({ left: 0, behavior: 'smooth' })
        setBuilding(false)
      }, delayOf(quotes.length) + 700)
    )

    return () => timers.forEach(timer => window.clearTimeout(timer))
  }, [building, quotes.length])

  // Follow the work: keep the step that is running, and at the end the brief, in view.
  useEffect(() => {
    const node = scroller.current

    if (!node || target < 0 || building) {
      return
    }

    const box = target >= quotes.length ? layout.brief : layout.boxes[target]

    if (box) {
      node.scrollTo({ left: Math.max(0, box.x - (node.clientWidth - box.w) / 2), behavior: 'smooth' })
    }
  }, [target, quotes.length])

  if (!plan) {
    return jsx('div', {
      style: { ...S.row, ...S.muted, fontSize: 12 },
      children: loaded ? [error?.message || 'That flow is no longer available.', jsx(Button, { size: 'xs', variant: 'ghost', onClick: flowReset, children: 'Start another' })] : [jsx(GlyphSpinner, {}), 'Opening the flow…']
    })
  }

  const snapshot = flowOf({ ...plan, quotes }, flow.ask)
  const isSaved = !snapshot || saved.some(other => flowKey(other) === flowKey(snapshot))
  const total = plan.total || {}
  const label = total.exact ? money(total.max) : total.max == null ? `${money(total.min)} and up` : `${money(total.min)} – ${money(total.max)}`
  const open = plan.state === 'open' && !plan.expired
  const briefStatus = flow.phase === 'done' ? 'done' : working && finished === quotes.length ? 'running' : 'queued'
  // The stage shows a step you picked; else the end when it is all in; else the newest result; else the step at work.
  const shown = pick != null ? pick : flow.phase === 'done' ? 'end' : landed.length ? landed[landed.length - 1].index : running.length ? running[0] : null
  const staged = typeof shown === 'number' ? quotes[shown] : null
  const stagedKind = staged ? flowKind(staged) : null
  const stagedStatus = staged ? flowStatus(staged, plan) : null
  const stageTimes = staged?.run ? runTimes(staged.run, now) : { elapsed: null }

  const stage = jsxs('div', {
    style: {
      height: stageH,
      padding: '16px 20px 18px',
      display: 'grid',
      gridTemplateRows: staged ? 'auto minmax(0, 1fr)' : 'minmax(0, 1fr)',
      gap: 14,
      borderRadius: 18,
      background: 'var(--ui-bg-elevated, var(--ui-widget-surface-background))',
      boxShadow: shown === 'end' ? `0 0 0 2.5px ${ink}, 0 18px 50px ${tint(ink, 30)}` : staged ? `0 0 0 1.5px ${tint(stagedKind.color, 55)}, 0 14px 40px ${tint(stagedKind.color, 16)}` : `0 0 0 1px ${tint(ink, 30)}`,
      overflow: 'hidden',
      transition: 'box-shadow 500ms ease'
    },
    children: staged
      ? [
          jsxs(
            'div',
            {
              style: S.between,
              children: [
                jsxs('span', {
                  style: { ...S.row, gap: 10, minWidth: 0 },
                  children: [
                    jsx('span', { style: { color: stagedKind.color, fontWeight: 650, fontSize: 11, letterSpacing: '0.07em', textTransform: 'uppercase', whiteSpace: 'nowrap' }, children: stagedKind.name }),
                    jsx('span', { dir: 'auto', style: { fontSize: 18, fontWeight: 650, letterSpacing: '-0.015em', ...S.clip }, children: staged.label || staged.providerName })
                  ]
                }),
                jsxs('span', {
                  style: { ...S.row, gap: 8, ...S.muted, fontSize: 12, ...S.num, whiteSpace: 'nowrap' },
                  children: [
                    stagedStatus === 'running' ? jsx(FlowRing, { elapsed: stageTimes.elapsed, typical: staged.metrics?.runTimeMs?.p50 ?? null, color: ink, size: 18 }) : null,
                    stagedStatus === 'running' && stageTimes.elapsed != null && !$private.get() ? seconds(stageTimes.elapsed) : null,
                    `Step ${shown + 1} of ${quotes.length}`,
                    flow.phase === 'done' ? jsx(Button, { size: 'xs', variant: 'ghost', onClick: () => setPick('end'), children: 'Back to the short version' }) : null
                  ]
                })
              ]
            },
            'head'
          ),
          stagedStatus === 'done' && tops[staged.run.runId]?.kind === 'media' && tops[staged.run.runId].media.length
            ? jsx(FlowShowcase, { media: tops[staged.run.runId].media }, staged.run.runId)
            : stagedStatus === 'done' && staged.run.resultCount !== 0
            ? jsx(
                'div',
                {
                  className: 'monid-arrive monid-stage',
                  style: { minHeight: 0, overflow: 'hidden', WebkitMaskImage: 'linear-gradient(180deg, black 90%, transparent 100%)', maskImage: 'linear-gradient(180deg, black 90%, transparent 100%)' },
                  children: jsx(ResultView, { runId: staged.run.runId, brief: true, bare: true, plain: true, stage: stageH })
                },
                staged.run.runId
              )
            : stagedStatus === 'running'
              ? jsx('div', { style: { minHeight: 0 }, children: jsx(FlowWaiting, { kind: stagedKind, big: true }) }, 'wait')
              : jsx('div', { style: { ...S.soft, fontSize: 14, alignSelf: 'center' }, children: stagedStatus === 'failed' ? 'This step did not finish.' : stagedStatus === 'done' ? 'It ran, and came back empty.' : inputSummary(staged.input) || 'Waiting for its turn.' }, 'idle')
        ]
      : shown === 'end'
        ? jsx(FlowFinale, { flow, plan, tops, ink })
        : jsxs('div', {
            style: { display: 'grid', alignContent: 'center', justifyItems: 'start', gap: 14, maxWidth: 760 },
            children: [
              jsxs('div', { style: { ...S.row, gap: 7, ...S.eyebrow, color: ink }, children: [jsx(Astrid, { size: 12 }), working ? 'Starting' : 'Ready when you are'] }),
              jsx('div', { dir: 'auto', style: { fontSize: 30, fontWeight: 680, letterSpacing: '-0.03em', lineHeight: 1.1 }, children: plan.title || flow.ask }),
              jsx('div', {
                style: { ...S.row, flexWrap: 'wrap', gap: 6 },
                children: quotes.map((quote, index) => {
                  const kind = flowKind(quote)

                  return jsxs(
                    'span',
                    {
                      className: 'monid-tile-in',
                      style: { ...S.row, gap: 6, padding: '4px 10px', borderRadius: 99, fontSize: 12, fontWeight: 550, background: tint(kind.color, 12), animationDelay: `${delayOf(index)}ms` },
                      children: [jsx(Dot, { color: kind.color }), quote.label || kind.name]
                    },
                    quote.id
                  )
                })
              }),
              open && flow.phase === 'ready' ? jsx(Button, { onClick: () => void flowRun(plan), children: `Run all ${quotes.length}` }) : null
            ]
          })
  })

  return jsxs('div', {
    style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 14 },
    children: [
      jsxs('div', {
        style: { ...S.between, flexWrap: 'wrap', gap: 12 },
        children: [
          jsxs('div', {
            style: { display: 'grid', gap: 2, minWidth: 0 },
            children: [
              jsx('div', { dir: 'auto', style: { fontSize: 17, fontWeight: 640, letterSpacing: '-0.01em' }, children: plan.title || flow.ask }),
              jsx('div', {
                style: { ...S.soft, fontSize: 12, ...S.num },
                children:
                  flow.phase === 'failed'
                    ? flow.error
                    : flow.phase === 'stalled'
                      ? `Stopped with ${finished} of ${quotes.length} run. ${flow.error || ''}`
                      : flow.notice && flow.phase === 'ready'
                        ? flow.notice
                    : working
                      ? `${finished} of ${quotes.length} done${flow.note ? ` · ${flow.note}` : ''}`
                      : flow.phase === 'done'
                        ? `All ${quotes.length} steps ran.`
                        : plan.expired
                          ? 'These prices are more than 30 minutes old. Plan it again.'
                          : $private.get()
                            ? `${quotes.length} steps · nothing has run yet`
                            : `${quotes.length} steps · ${label} for all of them · nothing has run yet`
              })
            ]
          }),
          jsxs('div', {
            style: S.row,
            children: [
              open && flow.phase === 'ready' ? jsx(Button, { size: 'sm', onClick: () => void flowRun(plan), children: `Run all ${quotes.length}` }) : null,
              working ? jsx(GlyphSpinner, {}) : null,
              flow.phase === 'done' && flow.brief ? jsx(Button, { size: 'sm', onClick: () => $spread.set(true), children: 'Open the spread' }) : null,
              flow.phase === 'stalled' || flow.phase === 'failed' ? jsx(Button, { size: 'sm', onClick: () => void flowPlan(flow.ask), children: 'Plan it again' }) : null,
              jsx(Button, { size: 'sm', variant: 'ghost', disabled: isSaved, onClick: () => flowKeep(snapshot), children: isSaved ? 'Saved' : 'Save' }),
              jsx(Button, { size: 'sm', variant: 'ghost', onClick: () => void flowCopy(snapshot), children: 'Share' }),
              jsx(Button, { size: 'sm', variant: 'ghost', onClick: flowReset, children: working ? 'Leave it' : 'New flow' })
            ]
          })
        ]
      }),
      stage,
      jsx('div', {
        ref: scroller,
        style: {
          overflowX: 'auto',
          overflowY: 'hidden',
          borderRadius: 18,
          backgroundColor: flowGround(dark),
          backgroundImage: `linear-gradient(90deg, ${flowRule(dark)} 1px, transparent 1px), linear-gradient(0deg, ${flowRule(dark)} 1px, transparent 1px)`,
          backgroundSize: '46px 46px',
          boxShadow: `inset 0 0 0 1px ${flowRule(dark)}`
        },
        children: jsxs('div', {
          style: { position: 'relative', width: layout.width, height: layout.height },
          children: [
            jsxs(
              'svg',
              {
                width: layout.width,
                height: layout.height,
                style: { position: 'absolute', left: 0, top: 0, pointerEvents: 'none' },
                children: [
                  ...quotes.map((quote, index) =>
                    jsx(
                      FlowWire,
                      {
                        kind: layout.feeds[index] >= 0 ? 'chain' : 'ask',
                        from: layout.feeds[index] >= 0 ? layout.boxes[layout.feeds[index]] : layout.ask,
                        to: layout.boxes[index],
                        status: flowStatus(quote, plan),
                        ink,
                        idle,
                        delay: Math.max(0, delayOf(index) - 180)
                      },
                      quote.id
                    )
                  ),
                  ...layout.leaves.map(index => jsx(FlowWire, { kind: 'brief', from: layout.boxes[index], to: layout.brief, status: briefStatus, ink, idle, delay: delayOf(quotes.length) }, `brief-${index}`))
                ]
              },
              'wires'
            ),
            jsxs(
              'div',
              {
                style: {
                  position: 'absolute',
                  left: layout.ask.x,
                  top: layout.ask.y,
                  width: layout.ask.w,
                  height: layout.ask.h,
                  padding: 15,
                  display: 'grid',
                  alignContent: 'space-between',
                  borderRadius: 14,
                  color: MONID_INK.dark,
                  background: MONID_INK.light,
                  boxShadow: `0 12px 34px ${tint(MONID_INK.light, 34)}`
                },
                children: [
                  jsxs('div', {
                    style: { ...S.row, gap: 7, fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', fontWeight: 600 },
                    children: [jsx('svg', { width: 13, height: 13, viewBox: '0 0 120 120', 'aria-hidden': true, children: jsx('path', { d: ASTRID_PATH, fill: MONID_INK.dark }) }), jsx('span', { style: { opacity: 0.75 }, children: 'You asked' })]
                  }),
                  jsx('div', { dir: 'auto', style: { fontSize: 15, fontWeight: 600, lineHeight: 1.3, display: '-webkit-box', WebkitLineClamp: 7, WebkitBoxOrient: 'vertical', overflow: 'hidden' }, children: flow.ask })
                ]
              },
              'ask'
            ),
            ...quotes.map((quote, index) =>
              jsx(FlowTile, { quote, index, plan, box: layout.boxes[index], now, ink, delay: delayOf(index), top: tops[quote.run?.runId], on: shown === index, onPick: () => setPick(index) }, quote.id)
            ),
            // What one step hands to the next, riding the wire between them.
            ...quotes.map((quote, index) => {
              const feed = layout.feeds[index]
              const word = feed >= 0 ? flowHandoff(tops[quotes[feed].run?.runId]) : ''

              if (!word) {
                return null
              }

              const from = layout.boxes[feed]

              return jsx(
                'div',
                {
                  className: 'monid-chip',
                  dir: 'auto',
                  style: {
                    position: 'absolute',
                    left: from.x + from.w + 6,
                    top: from.y + from.h / 2 - 34,
                    width: FLOW.chainGap - 12,
                    padding: '3px 8px',
                    borderRadius: 99,
                    fontSize: 11,
                    fontWeight: 600,
                    textAlign: 'center',
                    color: MONID_INK.dark,
                    background: ink,
                    ...S.clip
                  },
                  children: word
                },
                `chip-${quote.id}`
              )
            }),
            jsxs(
              'button',
              {
                type: 'button',
                className: 'monid-tile-in',
                onClick: () => {
                  if (flow.phase === 'done') {
                    setPick('end')
                    $spread.set(true)
                  }
                },
                style: {
                  position: 'absolute',
                  left: layout.brief.x,
                  top: layout.brief.y,
                  width: layout.brief.w,
                  height: layout.brief.h,
                  animationDelay: `${delayOf(quotes.length)}ms`,
                  padding: 14,
                  border: 'none',
                  font: 'inherit',
                  color: 'inherit',
                  textAlign: 'left',
                  cursor: flow.phase === 'done' ? 'pointer' : 'default',
                  display: 'grid',
                  gridTemplateRows: 'auto minmax(0, 1fr)',
                  gap: 9,
                  borderRadius: 14,
                  background: 'var(--ui-bg-elevated, var(--ui-widget-surface-background))',
                  boxShadow: flow.phase === 'done' ? `0 0 0 2.5px ${ink}, 0 14px 40px ${tint(ink, 30)}` : `0 0 0 1px ${tint(ink, 40)}`,
                  opacity: flow.brief ? 1 : 0.72,
                  transition: 'opacity 400ms ease, box-shadow 400ms ease'
                },
                children: [
                  jsxs('div', { style: { ...S.row, gap: 7, ...S.eyebrow, color: ink }, children: [jsx(Astrid, { size: 12 }), 'The short version'] }),
                  flow.brief
                    ? jsx('div', {
                        className: 'monid-arrive',
                        style: { overflow: 'hidden', display: 'grid', alignContent: 'start', gap: 6 },
                        children: flowBriefLines(flow.brief).map((part, index) => jsx('div', { className: 'monid-item', dir: 'auto', style: { fontSize: 12, lineHeight: 1.4 }, children: part }, index))
                      })
                    : jsx('div', { style: { ...S.muted, fontSize: 12 }, children: working ? 'Hermes writes this when the last step lands.' : 'A few lines on what all of it found.' })
                ]
              },
              'brief'
            )
          ]
        })
      })
    ]
  })
}

function FlowView() {
  const flow = useValue($flow)
  const saved = useValue($flows)
  const [text, setText] = useState('')
  const [pasted, setPasted] = useState(null)
  const [again, setAgain] = useState(null) // { id, text }: a saved flow being laid out, with its subject open to change

  useValue($private)

  if (flow.planId) {
    return jsx(FlowBoard, { flow }, flow.planId)
  }

  const planning = flow.phase === 'planning'

  return jsxs('div', {
    style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 14, maxWidth: 760 },
    children: [
      jsx(Textarea, {
        'aria-label': 'What you want to find out or make',
        placeholder: 'Say what you want to find out or make. Hermes picks the tools and lays them out.',
        value: planning ? flow.ask : text,
        disabled: planning,
        rows: 3,
        style: control,
        onChange: event => setText(event.target.value),
        onKeyDown: event => {
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            void flowPlan(text)
          }
        }
      }),
      jsxs('div', {
        style: { ...S.row, flexWrap: 'wrap' },
        children: [
          jsx(Button, { size: 'sm', disabled: planning || !text.trim(), onClick: () => void flowPlan(text), children: planning ? 'Planning…' : 'Lay it out' }),
          planning
            ? jsxs('span', { style: { ...S.row, ...S.soft, fontSize: 12 }, children: [jsx(GlyphSpinner, {}), flow.note || 'Working…', jsx(Button, { size: 'xs', variant: 'ghost', onClick: flowReset, children: 'Stop' })] })
            : jsx('span', { style: { ...S.muted, fontSize: 12 }, children: 'Planning is free. Nothing runs until you press Run.' })
        ]
      }),
      flow.phase === 'failed' ? jsx('div', { style: { fontSize: 12, color: 'var(--ui-yellow)' }, children: flow.error }) : null,
      planning || !saved.length
        ? null
        : jsxs('div', {
            style: { display: 'grid', gap: 8 },
            children: [
              jsx('div', { style: S.eyebrow, children: 'Saved flows' }),
              jsx('div', {
                style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(250px, 1fr))', gap: 10, alignItems: 'start' },
                children: saved.map(item =>
                  jsxs(
                    'div',
                    {
                      style: { ...S.card, maxWidth: 'none', padding: 12, display: 'grid', gap: 8, alignContent: 'space-between' },
                      children: [
                        jsxs('div', {
                          style: { display: 'grid', gap: 3 },
                          children: [
                            jsx('div', { dir: 'auto', style: { fontWeight: 600, fontSize: 13, ...S.clip }, children: item.title }),
                            jsx('div', { style: { ...S.muted, fontSize: 11, ...S.clip }, children: `${item.steps.length} steps · ${[...new Set(item.steps.map(step => step.provider))].join(', ')}` })
                          ]
                        }),
                        again?.id === item.id
                          ? jsxs('div', {
                              style: { display: 'grid', gap: 6 },
                              children: [
                                jsx('div', { style: { ...S.muted, fontSize: 11 }, children: 'Same tools. Change what it is about, or leave it.' }),
                                jsx(Textarea, {
                                  'aria-label': 'What this flow should be about',
                                  value: again.text,
                                  rows: 2,
                                  style: { ...control, fontSize: 12 },
                                  onChange: event => setAgain({ id: item.id, text: event.target.value })
                                }),
                                jsxs('div', {
                                  style: { ...S.row, gap: 4 },
                                  children: [
                                    jsx(Button, {
                                      size: 'xs',
                                      disabled: !again.text.trim(),
                                      onClick: () => {
                                        setAgain(null)
                                        void flowPlan(again.text, item)
                                      },
                                      children: 'Lay it out'
                                    }),
                                    jsx(Button, { size: 'xs', variant: 'ghost', onClick: () => setAgain(null), children: 'Cancel' })
                                  ]
                                })
                              ]
                            })
                          : jsxs('div', {
                              style: { ...S.row, gap: 4 },
                              children: [
                                jsx(Button, { size: 'xs', onClick: () => setAgain({ id: item.id, text: item.ask || item.title }), children: 'Use it' }),
                                jsx(Button, { size: 'xs', variant: 'ghost', onClick: () => void flowCopy(item), children: 'Share' }),
                                jsx(Button, { size: 'xs', variant: 'ghost', onClick: () => flowForget(item.id), children: 'Remove' })
                              ]
                            })
                      ]
                    },
                    item.id
                  )
                )
              })
            ]
          }),
      planning
        ? null
        : pasted == null
          ? jsx('div', { children: jsx(Button, { size: 'xs', variant: 'text', onClick: () => setPasted(''), children: 'Paste a flow someone shared' }) })
          : jsxs('div', {
              style: { display: 'grid', gap: 6 },
              children: [
                jsx(Input, {
                  'aria-label': 'A shared flow',
                  placeholder: 'Paste the line that starts with monid-flow:',
                  value: pasted,
                  style: control,
                  onChange: event => {
                    const value = event.target.value
                    const found = flowFromShare(value)

                    if (found) {
                      flowKeep(found)
                      setPasted(null)
                      host.notify({ kind: 'success', message: `Added “${found.title}” to your saved flows. Nothing runs until you lay it out and press Run.` })
                    } else {
                      setPasted(value)
                    }
                  }
                }),
                pasted.trim() ? jsx('div', { style: { ...S.muted, fontSize: 11 }, children: 'That is not a shared flow.' }) : null
              ]
            }),
      planning
        ? null
        : jsxs('div', {
            style: { display: 'grid', gap: 6 },
            children: [
              jsx('div', { style: S.eyebrow, children: 'Try one' }),
              ...FLOW_IDEAS.map(idea =>
                jsx(
                  'button',
                  {
                    type: 'button',
                    onClick: () => setText(idea),
                    style: { textAlign: 'left', border: 'none', background: 'transparent', padding: '3px 0', cursor: 'pointer', font: 'inherit', fontSize: 13, color: 'var(--ui-text-secondary)' },
                    children: idea
                  },
                  idea
                )
              )
            ]
          })
    ]
  })
}

function CatalogPage() {
  useValue($private)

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

  const open = pick => $catalog.set({ ...$catalog.get(), open: pick, comparing: false })
  const results = catalog.results
  const compare = catalog.compare || []
  const compared = (results || []).filter(tool => compare.includes(toolKey(tool)))
  const toggle = tool => {
    const key = toolKey(tool)
    const next = compare.includes(key) ? compare.filter(other => other !== key) : [...compare, key].slice(0, 3)

    $catalog.set({ ...$catalog.get(), compare: next })
  }
  const setup = overview?.error && !overview.wallet ? overview.error : null
  // Anything but the start view: a search typed, running, answered or failed.
  const searching = Boolean(text.trim()) || results != null || Boolean(catalog.error)
  const home = () => {
    setText('')
    void search('')
  }

  return jsxs('div', {
    style: { position: 'relative', height: '100%', overflow: 'hidden', color: 'var(--ui-text-primary)' },
    children: [
      jsx(Viewer, {}, 'viewer'),
      jsx(Spotlight, {}, 'spot'),
      jsx(FlowSpread, {}, 'spread'),
      jsx('div', {
    style: { height: '100%', overflow: 'auto' },
    children: jsxs('div', {
      style: { maxWidth: catalog.tab === 'flow' ? 1480 : 1080, margin: '0 auto', padding: catalog.tab === 'flow' ? '18px 28px 28px' : '28px 28px 56px', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: catalog.tab === 'flow' ? 14 : 20 },
      children: [
        jsxs('header', {
          style: { ...S.between, alignItems: 'flex-end', flexWrap: 'wrap' },
          children: [
            jsxs('div', {
              style: { display: 'grid', gap: 4 },
              children: [
                jsx('div', { style: { padding: '2px 0 12px' }, children: jsx(Lockup, { height: 20 }) }),
                jsxs('div', {
                  style: { ...S.row, gap: 4 },
                  children: [
                    ['find', 'Find a tool'],
                    ['studio', 'Studio'],
                    ['flow', 'Flow']
                  ].map(([tab, label]) =>
                    jsx(
                      'button',
                      {
                        type: 'button',
                        onClick: () => {
                          $catalog.set({ ...$catalog.get(), tab, open: null, result: null, comparing: false })

                          try {
                            storage?.set?.('tab', tab)
                          } catch {
                            // Remembering the tab is a convenience.
                          }
                        },
                        style: {
                          border: 'none',
                          background: 'transparent',
                          padding: '0 10px 0 0',
                          cursor: 'pointer',
                          font: 'inherit',
                          fontSize: 22,
                          fontWeight: 650,
                          letterSpacing: '-0.02em',
                          color: (catalog.tab || 'find') === tab ? 'var(--ui-text-primary)' : 'var(--ui-text-tertiary)'
                        },
                        children: label
                      },
                      tab
                    )
                  )
                }),
                jsx('div', {
                  style: { ...S.muted, fontSize: 12 },
                  children:
                    catalog.tab === 'studio'
                      ? 'One prompt, several models, side by side. You confirm one price for all of them.'
                      : catalog.tab === 'flow'
                        ? 'Say it once. Hermes picks the tools, and you watch each one come back.'
                        : 'Searching and looking at a tool is free. A run is paid, and always asks first.'
                })
              ]
            }),
            typeof overview?.wallet?.balance === 'number'
              ? jsxs('div', {
                  style: { textAlign: 'right', ...S.num },
                  children: [
                    $private.get() ? null : jsx('div', { style: S.eyebrow, children: 'Balance' }),
                    $private.get() ? null : jsx('div', { style: { fontSize: 18, fontWeight: 650 }, children: money(overview.wallet.balance) }),
                    jsx(Button, {
                      size: 'xs',
                      variant: 'text',
                      onClick: () => {
                        $private.set(!$private.get())

                        try {
                          storage?.set?.('hideAmounts', $private.get())
                        } catch {
                          // Remembering it is a convenience.
                        }
                      },
                      children: $private.get() ? 'Show amounts' : 'Hide amounts'
                    })
                  ]
                })
              : null
          ]
        }),
        setup
          ? jsx('div', { style: { ...S.card, maxWidth: 'none' }, children: jsx(Setup, { error: setup }) })
          : catalog.result
            ? jsxs('div', {
                style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12 },
                children: [
                  jsx('div', { children: jsx(Button, { size: 'xs', variant: 'ghost', onClick: () => $catalog.set({ ...$catalog.get(), result: null }), children: '← Back' }) }),
                  jsx(ResultView, { runId: catalog.result }, catalog.result)
                ]
              })
            : catalog.open
            ? jsx(ToolDetail, { pick: catalog.open, onBack: () => open(null) })
            : catalog.tab === 'studio'
            ? jsx(Studio, {})
            : catalog.tab === 'flow'
            ? jsx(FlowView, {})
            : catalog.comparing && compared.length >= 2
            ? jsx(CompareView, {
                tools: compared,
                onBack: () => $catalog.set({ ...$catalog.get(), comparing: false }),
                onOpen: tool => open({ provider: tool.provider, providerName: tool.providerName, endpoint: tool.endpoint })
              })
            : jsxs('div', {
                style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 16 },
                children: [
                  searching ? jsx('div', { children: jsx(Button, { size: 'xs', variant: 'ghost', onClick: home, children: '← Back' }) }) : null,
                  jsx(SearchField, {
                    variant: 'box',
                    'aria-label': 'Search Monid tools',
                    placeholder: 'What do you need? Try "twitter posts" or "image generation"',
                    value: text,
                    loading: catalog.loading,
                    onChange: setText,
                    onClear: home,
                    onKeyDown: event => {
                      if (event.key === 'Enter') {
                        void search(text)
                      } else if (event.key === 'Escape' && searching) {
                        home()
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
                        : [
                            compare.length
                              ? jsxs(
                                  'div',
                                  {
                                    style: { ...S.row, gap: 10, fontSize: 12, ...S.soft },
                                    children: [
                                      jsx(Button, {
                                        size: 'sm',
                                        disabled: compared.length < 2,
                                        onClick: () => $catalog.set({ ...$catalog.get(), comparing: true }),
                                        children: `Compare ${compared.length}`
                                      }),
                                      jsx('span', { children: compared.length < 2 ? 'Pick one more to compare.' : 'Up to three at a time.' }),
                                      jsx(Button, { size: 'xs', variant: 'text', onClick: () => $catalog.set({ ...$catalog.get(), compare: [] }), children: 'Clear' })
                                    ]
                                  },
                                  'bar'
                                )
                              : null,
                            jsx(
                              'div',
                              {
                                style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: 12, opacity: catalog.loading ? 0.6 : 1 },
                                children: results.map(tool =>
                                  jsx(
                                    ToolCard,
                                    {
                                      tool,
                                      picked: compare.includes(toolKey(tool)),
                                      canPick: compare.length < 3,
                                      onToggle: () => toggle(tool),
                                      onOpen: () => open({ provider: tool.provider, providerName: tool.providerName, endpoint: tool.endpoint })
                                    },
                                    toolKey(tool)
                                  )
                                )
                              },
                              'grid'
                            )
                          ]
                ]
              })
      ]
    })
  }, 'body')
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
    storage = ctx.storage ?? null

    try {
      const saved = storage?.get?.('pins', [])

      $pins.set(Array.isArray(saved) ? saved.filter(pin => pin && pin.id && pin.provider && pin.endpoint) : [])
    } catch {
      $pins.set([])
      $studio.set({ kind: 'image', prompt: '', picked: [], options: {}, loading: false, error: null })
    }
    try {
      $private.set(Boolean(storage?.get?.('hideAmounts', false)))

      const kept = storage?.get?.('flow', null)
      const flows = storage?.get?.('flows', [])

      $flows.set((Array.isArray(flows) ? flows : []).map(cleanFlow).filter(Boolean))

      $flow.set(kept && kept.planId ? { ...FLOW_START, ...kept, note: '', error: null } : FLOW_START)

      // Come back to the tab that was open; the first time, to a flow if one is waiting.
      const tab = storage?.get?.('tab', null)

      $catalog.set({ ...CATALOG_START, tab: ['find', 'studio', 'flow'].includes(tab) ? tab : kept && kept.planId ? 'flow' : 'find' })
    } catch {
      $flow.set(FLOW_START)
    }

    lastLoad = 0
    watchUntil = 0
    seenStatus = new Map()

    // The marks on the page and cards follow the theme: white on dark, Monid Blue on light.
    const navStyle = typeof document !== 'undefined' ? document.createElement('style') : null
    const paintBrand = () => $dark.set(readDark())

    if (navStyle) {
      navStyle.textContent = navIconCss() + flowCss()
      navStyle.setAttribute('data-plugin', ID)
      document.head.appendChild(navStyle)
    }

    paintBrand()
    ctx.setInterval(paintBrand, 2000)

    ctx.onDispose(() => {
      navStyle?.remove()
      flowSeq += 1
      $flow.set(FLOW_START)
      $flows.set([])
      $flowTops.set({})
      rest = null
      os = null
      pet = null
      $overview.set(null)
      $spend.set(null)
      $catalog.set(CATALOG_START)
      $pins.set([])
      $spendSummary.set(null)
      storage = null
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
        id: 'plan',
        area: TRANSCRIPT_DIRECTIVE_AREA,
        data: {
          name: 'monid-plan',
          render: ({ attrs, sessionId }) => {
            const id = String((attrs && attrs.id) || '')

            return PLAN_ID.test(id) ? jsx('div', { style: { margin: '6px 0' }, children: jsx(PlanCard, { id, sessionId }) }) : null
          }
        }
      },
      {
        id: 'result',
        area: TRANSCRIPT_DIRECTIVE_AREA,
        data: {
          name: 'monid-result',
          render: ({ attrs }) => {
            const run = String((attrs && attrs.run) || '')

            return RUN_ID.test(run) ? jsx('div', { style: { margin: '6px 0' }, children: jsx(ResultView, { runId: run }) }) : null
          }
        }
      },
      {
        id: 'allowance',
        area: COMPOSER_AREAS.underside,
        render: () => jsx(ComposerAllowance, {})
      },
      {
        id: 'session-spend',
        area: SESSION_ROW_AREAS.trailing,
        data: { render: ({ sessionId }) => jsx(SessionSpend, { sessionId }) }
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
        data: { path: PAGE, label: 'Monid', codicon: NAV_ICON }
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
