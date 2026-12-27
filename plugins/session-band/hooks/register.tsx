import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderElement, SessionUsage } from 'claude-code'
import type { CacheCountdown, CreditsReading, PromptCache, RateLimit } from '../types'

const LABEL_WIDTH = 9
const LIMIT_BAR_CELLS = 10
const CONTEXT_BAR_CELLS = 20
const TOP_CATEGORIES = 3
const SECOND_MS = 1000
const MINUTE_MS = 60 * SECOND_MS
const TTL_MS: Record<string, number> = { '5m': 5 * MINUTE_MS, '1h': 60 * MINUTE_MS }
// Claude Code 2.1.288, whose types CI checks against, does not report promptCache.
type Usage = SessionUsage & { promptCache?: PromptCache }
const STEP_REFRESH_MS = 5 * SECOND_MS
// The endpoint behind Claude Code's /usage "Usage credits"; undocumented, so every field is checked.
const CREDITS_URL = 'https://api.anthropic.com/api/oauth/usage'
const CREDITS_REFRESH_MS = 5 * MINUTE_MS
// A session that starts with an expired login fails its first ask; /login would otherwise wait out the full interval.
const CREDITS_RETRY_MS = 30 * SECOND_MS
// The wait doubles with each failure in a row, so a lasting 429 or outage is not asked every 30 seconds.
const creditsWait = (prev: CreditsReading) =>
  prev.requestId !== null
    ? CREDITS_ABANDON_MS
    : prev.failures === 0
      ? CREDITS_REFRESH_MS
      : Math.min(CREDITS_RETRY_MS * 2 ** (prev.failures - 1), CREDITS_REFRESH_MS)
// $.http.fetch has no timeout and cannot be cancelled, so a request open this long is given up:
// its late answer is dropped and the next refresh asks again.
const CREDITS_ABANDON_MS = 30 * MINUTE_MS
// Past this the figure is not a percentage the bar can draw.
const CREDITS_MAX_PERCENT = 10_000

const FULL = String.fromCharCode(0x2588)
const EMPTY = String.fromCharCode(0x2591)
const SWATCH = String.fromCharCode(0x25a0)

const LIMIT_NAMES: Record<string, string> = { five_hour: '5h', seven_day: '7d', spend_limit: 'Spend', usage_credits: 'Credits' }

const cache = atom({ plugin: 'session-band', key: 'cache' } as const, null)
const snapshot = atom({ plugin: 'session-band', key: 'snapshot' } as const, null)
const credits = atom({ plugin: 'session-band', key: 'credits' } as const, null)

const tokens = (n: number) => {
  if (n >= 1_000_000) {
    return `${Number((n / 1_000_000).toFixed(1))}M`
  }
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n)
}

const duration = (ms: number) => {
  const m = Math.max(0, Math.floor(ms / MINUTE_MS))
  if (m < 60) {
    return `${m}m`
  }
  const h = Math.floor(m / 60)
  return h < 24 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`
}

const clock = (ms: number) => {
  const s = Math.ceil(ms / SECOND_MS)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

const bar = (percent: number) => {
  const filled = Math.min(LIMIT_BAR_CELLS, Math.round((percent / 100) * LIMIT_BAR_CELLS))
  return FULL.repeat(filled) + EMPTY.repeat(LIMIT_BAR_CELLS - filled)
}

// Largest-remainder split, so the segments always add up to the filled cells.
const segments = (filled: number, weights: number[]) => {
  const total = weights.reduce((a, b) => a + b, 0)
  if (total === 0) {
    return weights.map(() => 0)
  }
  const exact = weights.map(w => (w / total) * filled)
  const cells = exact.map(Math.floor)
  const order = exact.map((x, i) => ({ i, rest: x - Math.floor(x) })).sort((a, b) => b.rest - a.rest)
  const missing = filled - cells.reduce((a, b) => a + b, 0)
  for (let k = 0; k < missing; k++) {
    cells[order[k]!.i]! += 1
  }
  return cells
}

const severity = (percent: number) => (percent >= 90 ? 'error' : percent >= 75 ? 'warning' : undefined)

const parseCredits = (text: string): number | null => {
  try {
    const extra: unknown = (JSON.parse(text) as { extra_usage?: unknown }).extra_usage
    if (typeof extra !== 'object' || extra === null) {
      return null
    }
    const { is_enabled, utilization, used_credits, monthly_limit } = extra as Record<string, unknown>
    if (is_enabled !== true) {
      return null
    }
    // An allowance with nothing spent yet answers utilization null; the two amounts share a unit.
    const percent =
      typeof utilization === 'number'
        ? utilization
        : typeof used_credits === 'number' && typeof monthly_limit === 'number' && monthly_limit > 0
          ? (used_credits / monthly_limit) * 100
          : NaN
    if (!(percent >= 0 && percent <= CREDITS_MAX_PERCENT)) {
      return null
    }
    return Math.round(percent * 10) / 10
  } catch {
    return null
  }
}

// Credit-billed plans (Enterprise seats, for one) report no rate-limit window on responses;
// their monthly credit spend is only on the usage endpoint.
// failed marks a missing login or a refused request, which is asked again sooner than an answer.
const fetchCredits = async ($: EngineInterface): Promise<{ percentUsed: number | null; failed: boolean }> => {
  let text: string
  try {
    const auth = await $.session.authorize()
    // Bedrock, Vertex and gateways hold no first-party credential, nor does a session whose login
    // expired until /login; authorize is local, so asking again soon costs no request.
    if (auth === null) {
      return { percentUsed: null, failed: true }
    }
    // The endpoint takes only a claude.ai login: an API key would be refused on every poll.
    if (auth.kind !== 'bearer') {
      return { percentUsed: null, failed: false }
    }
    const r = await $.http.fetch(CREDITS_URL, { auth: auth.handle, headers: { 'anthropic-beta': 'oauth-2025-04-20' } })
    if (!r.ok) {
      return { percentUsed: null, failed: true }
    }
    text = r.text
  } catch {
    return { percentUsed: null, failed: true }
  }
  return { percentUsed: parseCredits(text), failed: false }
}

const pollCredits = async ($: EngineInterface) => {
  const now = await $.clock.now()
  const requestId = Math.random().toString(36).slice(2)
  let started = false
  // update writes with ifVersion and retries, so of two refreshes racing here only one starts a request.
  await update($, credits, prev => {
    // refresh runs after every response; the endpoint is asked at most once per interval.
    started = prev === null || now - prev.requestedAt >= creditsWait(prev)
    // pendingSince keeps the first unanswered request's time when a given-up or failed one is asked again.
    return started
      ? { percentUsed: prev?.percentUsed ?? null, requestedAt: now, requestId, pendingSince: prev?.pendingSince ?? now, failures: prev?.failures ?? 0 }
      : prev
  })
  if (!started) {
    return
  }
  // The request runs on a timer of its own so a slow endpoint never holds up the response's hooks.
  $.clock.after(0, async () => {
    const { percentUsed, failed } = await fetchCredits($)
    const answeredAt = await $.clock.now()
    // A late answer to a request given up on, or one after /clear, no longer matches and is dropped.
    // A failure keeps the last figure, so a passing error does not blink the row; the 30-minute
    // pendingSince rule hides it once failures last.
    await update($, credits, prev =>
      prev === null || prev.requestId !== requestId
        ? prev
        : failed
          ? // The wait runs from the failure, so a request that is slow to fail is not asked again at once.
            { ...prev, requestedAt: answeredAt, requestId: null, failures: prev.failures + 1 }
          : { ...prev, percentUsed, requestId: null, pendingSince: null, failures: 0 },
    )
  })
}

const engineCache = ({ expiresAt, ttl }: PromptCache): CacheCountdown | null =>
  expiresAt === undefined ? null : { expiresAt, ttlMs: TTL_MS[ttl]!, estimated: false }

const refresh = async ($: EngineInterface, showCredits: boolean) => {
  // 'full' sends a token-count request per MCP tool and memory file on every turn; 'summary' is local.
  const usage: Usage = await $.session.usage({ breakdown: 'summary' })
  const { tokens, breakdown } = usage.context
  // Auto-compaction can run long before the model's window is full, so the fill is measured against it.
  const limit = breakdown?.autoCompactThreshold ?? usage.context.window
  const used = (breakdown?.categories ?? [])
    .filter(c => c.kind === 'used')
    .sort((a, b) => b.tokens - a.tokens)
  const limits: RateLimit[] = usage.rateLimits.map(l => {
    const resetsAt = l.resetsAt === undefined ? NaN : Date.parse(l.resetsAt)
    return { kind: l.kind, percentUsed: l.percentUsed, resetsAt: Number.isNaN(resetsAt) ? null : resetsAt }
  })
  if (showCredits) {
    await pollCredits($)
  }
  const { promptCache } = usage
  if (promptCache !== undefined) {
    // A row dropped by a compaction or model switch stays dropped until the next request caches again.
    await update($, cache, prev => (prev === null ? null : engineCache(promptCache)))
  }
  await update($, snapshot, () => ({
    startedAt: usage.startedAt,
    percent: tokens === undefined ? null : Math.round((tokens / limit) * 100),
    tokens: tokens ?? null,
    limit,
    top: used.slice(0, TOP_CATEGORIES).map(({ name, tokens, color }) => ({ name, tokens, color })),
    otherTokens: used.slice(TOP_CATEGORIES).reduce((sum, c) => sum + c.tokens, 0),
    limits,
    costUsd: usage.cost?.usd ?? null,
  }))
}

export const register: Register = (on, options) => {
  // Used only where the engine reports no promptCache: before a resumed session's first response, and on older versions.
  const configuredTtlMs = TTL_MS[String(options.cacheTtl)] ?? TTL_MS['5m']!
  const showCost = options.showCost !== false
  const showCredits = options.showCredits === true
  let bootstrapping = false
  let stepRefreshAt = -Infinity
  let stepRefresh: { cancel: () => void } | null = null

  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await refresh($, showCredits)
    $.clock.every(SECOND_MS, () => $.ui.invalidate('ui.render'))
    return result
  })

  on('session.measure', async ($, e, next) => {
    const result = await next(e)
    await refresh($, showCredits)
    return result
  })

  on('classic.SessionStart', async ($, e, next) => {
    if (e.seconds_since_last_response !== undefined) {
      const now = await $.clock.now()
      // The payload times the end of the last response, not the start of its request, so the
      // countdown can run long by that response's generation time until a live one replaces it.
      const idleMs = e.seconds_since_last_response * SECOND_MS
      // The engine judges expiry against the TTL it requested, so a cache alive past 5 minutes is a 1h one.
      const ttlMs = e.prompt_cache_likely_expired === false && idleMs > TTL_MS['5m']! ? TTL_MS['1h']! : configuredTtlMs
      const expiresAt = now - idleMs + ttlMs
      await update($, cache, () => ({
        expiresAt: e.prompt_cache_likely_expired === true ? Math.min(expiresAt, now) : expiresAt,
        ttlMs,
        estimated: true,
      }))
    }
    const result = await next(e)
    // A resumed or forked conversation starts with empty session state and no session.start.
    await refresh($, showCredits)
    return result
  })

  on('turn.step', async function* ($, e, next) {
    // The cache lifetime runs from the start of the request, so generation time counts against it.
    const sentAt = await $.clock.now()
    const result = yield* next(e)
    // Subagents cache their own prefixes; only the main thread's matters for the next prompt.
    if (e.agentId === undefined && result.usage !== null) {
      const { promptCache }: Usage = await $.session.usage()
      const cached = result.usage.cache_read_input_tokens + result.usage.cache_creation_input_tokens > 0
      const reading =
        promptCache !== undefined
          ? engineCache(promptCache)
          : cached
            ? { expiresAt: sentAt + configuredTtlMs, ttlMs: configuredTtlMs, estimated: false }
            : null
      await update($, cache, () => reading)
    }
    // session.measure fires only when a turn ends, so a long turn would keep the fill it started with.
    if (e.agentId === undefined && stepRefresh === null) {
      const now = await $.clock.now()
      // A step inside the interval is put off to its end, not dropped: the step after it may run long.
      // Off the step, so the next request is not held up; a failed read keeps the last snapshot.
      stepRefresh = $.clock.after(Math.max(0, stepRefreshAt + STEP_REFRESH_MS - now), async () => {
        stepRefresh = null
        stepRefreshAt = await $.clock.now()
        await refresh($, showCredits).catch(() => {})
      })
    }
    return result
  })

  // Compaction replaces the cached prefix. classic SessionStart(compact) also fires for a
  // subagent's compaction with no agent fields (anthropics/claude-code#91910); this event has agentId.
  on('session.compact', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined && e.trigger !== 'precompute' && result.skip === undefined) {
      await update($, cache, () => null)
      // The engine has no fill for a compacted window until its next response, which the step
      // refresh then reads at once.
      await update($, snapshot, prev => (prev === null ? null : { ...prev, percent: null, tokens: null, top: [], otherTokens: 0 }))
      stepRefresh?.cancel()
      stepRefresh = null
      stepRefreshAt = -Infinity
    }
    return result
  })

  // Each model keeps its own prompt cache, so the first request after a switch writes a new one.
  on('classic.PostModelSwitch', async ($, e, next) => {
    if (e.agent_id !== undefined) {
      return next(e)
    }
    // A resume switches back to the model that wrote the cache, so the restored countdown still holds.
    if (e.source !== 'resume') {
      await update($, cache, () => null)
    }
    const result = await next(e)
    // The new model may have another context window; session.measure waits for its first response.
    await refresh($, showCredits)
    return result
  })

  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') {
      await update($, cache, () => null)
      await update($, snapshot, () => null)
      await update($, credits, () => null)
    }
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const below = await next(e)
    if (e.props.hasSurvey) {
      return below
    }
    const c = await read($, cache)
    const s = await read($, snapshot)
    // A managed prepend-tier plugin can send classic.SessionStart past this plugin's hook, which
    // leaves a resumed session with no snapshot until its first response.
    if (s === null && !bootstrapping) {
      bootstrapping = true
      // A render hook may not write state; the snapshot write redraws the band.
      $.clock.after(0, async () => {
        try {
          await refresh($, showCredits)
        } catch {
          // The next render asks again.
        } finally {
          bootstrapping = false
        }
      })
    }
    const cr = showCredits ? await read($, credits) : null
    const now = await $.clock.now()
    const { Box, Text } = $.ui.resolve(e)
    // An agent has its own cache and context window; cost and limits cover the whole session.
    const mainInView = e.props.view.agentId === undefined
    const label = (text: string) => (
      <Box width={LABEL_WIDTH} flexShrink={0}>
        <Text dimColor>{text}</Text>
      </Box>
    )
    const rows: RenderElement[] = []

    if (c !== null && mainInView) {
      const left = c.expiresAt - now
      const warnMs = c.ttlMs === TTL_MS['1h'] ? 5 * MINUTE_MS : MINUTE_MS
      rows.push(
        <Box flexDirection="row" key="cache">
          {label('Cache')}
          <Text color={left > warnMs ? undefined : 'warning'}>{left > 0 ? clock(left) : 'expired'}</Text>
          {left > 0 && c.estimated ? <Text dimColor>{'  estimated'}</Text> : null}
        </Box>,
      )
    }

    if (s !== null) {
      rows.push(
        <Box flexDirection="row" key="session">
          {label('Session')}
          <Text>
            {showCost && s.costUsd !== null ? `$${s.costUsd.toFixed(2)}   ` : ''}
            <Text dimColor>{`${duration(now - s.startedAt)} elapsed`}</Text>
          </Text>
        </Box>,
      )

      const live = s.limits.filter(l => l.resetsAt === null || l.resetsAt > now)
      // Once requests have gone unanswered or failed past the give-up time, the figure is hidden rather than shown stale.
      const crHung = cr !== null && cr.pendingSince !== null && now - cr.pendingSince >= CREDITS_ABANDON_MS
      if (cr !== null && cr.percentUsed !== null && !crHung) {
        // The endpoint carries no reset time, and billing cycles differ by organization.
        live.push({ kind: 'usage_credits', percentUsed: cr.percentUsed, resetsAt: null })
      }
      if (live.length > 0) {
        // The desktop app's font draws the empty-cell glyph taller than a row; only truncated text is clipped to it.
        rows.push(
          <Box flexDirection="row" key="limits">
            {label('Limits')}
            <Box flexDirection="row" flexWrap="wrap" columnGap={4}>
              {live.map(l => (
                <Text wrap="truncate-end">
                  {`${LIMIT_NAMES[l.kind] ?? l.kind} `}
                  <Text color={severity(l.percentUsed)} dimColor={severity(l.percentUsed) === undefined}>{bar(l.percentUsed)}</Text>
                  {` ${l.percentUsed}%`}
                  <Text dimColor>{l.resetsAt === null ? '' : `  resets in ${duration(l.resetsAt - now)}`}</Text>
                </Text>
              ))}
            </Box>
          </Box>,
        )
      }
    }

    if (s !== null && mainInView) {
      const filled = s.percent === null ? 0 : Math.min(CONTEXT_BAR_CELLS, Math.round((s.percent / 100) * CONTEXT_BAR_CELLS))
      const cells = segments(filled, [...s.top.map(c => c.tokens), s.otherTokens])
      const unattributed = filled - cells.slice(0, s.top.length).reduce((a, b) => a + b, 0)
      rows.push(
        <Box flexDirection="row" key="context">
          {label('Context')}
          <Text wrap="truncate-end">
            {s.top.map((c, i) => <Text color={c.color}>{FULL.repeat(cells[i] ?? 0)}</Text>)}
            <Text dimColor>{FULL.repeat(unattributed) + EMPTY.repeat(CONTEXT_BAR_CELLS - filled)}</Text>
            {s.percent === null || s.tokens === null ? ' --' : ` ${s.percent}%  ${tokens(s.tokens)} / ${tokens(s.limit)}`}
            {s.top.map(c => (
              <Text>
                {'   '}
                <Text color={c.color}>{SWATCH}</Text>
                <Text dimColor>{` ${c.name} ${tokens(c.tokens)}`}</Text>
              </Text>
            ))}
          </Text>
        </Box>,
      )
    }

    if (rows.length === 0) {
      return below
    }
    // AbovePrompt is one band shared by every plugin; wrapping keeps their rows instead of replacing them.
    return below ? <Box flexDirection="column">{below}{rows}</Box> : <Box flexDirection="column">{rows}</Box>
  })
}
