/**
 * Route failover for exhausted model requests.
 *
 * `dsh-llm-retry` re-runs a failed request on the route it already used: a step's
 * model selection is fixed at step preparation, and `RequestErrorAction` offers
 * only "retry as-is", so a dead provider is retried until its policy cap and the
 * turn then ends. This plugin listens behind that executor and, on the attempts
 * it declines, records a different route for the Agent and wakes it, so the seat
 * moves onto a healthy lane instead of stopping. Mount it after
 * `@deepseek-ai/dsh-llm-retry` — waterfall listeners run in registration order,
 * and `@deepseek-ai/dsh-base` mounts the retry executor — so this listener is
 * reached exactly for the declined cases.
 *
 * The hop belongs to two boundaries, both of them the harness's own:
 *
 * 1. At `agent/request-error` it records the next route with `agent.model.select()`,
 *    which writes a durable `model/selection` record. The attempt that just failed
 *    cannot be rescued — its step keeps the selection it was prepared with — so the
 *    plugin does not ask for a retry, and the turn ends with the provider's error.
 * 2. At the `agent/status` transition to `idle` it queues the notice that wakes the
 *    driver. A wake requested while the driver is still live is dropped by
 *    `wakeDriver` (a live driver is expected to claim queued work itself), and a
 *    driver that died on an error claims nothing, so the wake has to wait for the
 *    idle boundary. With `redrive` on, the interrupted turn's input is already
 *    recorded in the Session, so the notice on the new lane continues it.
 *
 * A provider that failed is held off the ladder for `cooldownMs`, which is what
 * keeps a seat from ping-ponging between two dead routes.
 * @module @lathly/dsh-model-failover
 */

import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm/types'
import type { Agent, RequestErrorAction } from '@deepseek-ai/dsh-agent'

export const name = 'model-failover'

/** This plugin declares no services: the Agent and its Session arrive with each event payload. */
export const inject: readonly string[] = []

/** One rung of the failover ladder: a route to move a seat onto, in priority order. */
export interface FailoverRoute {
  /** Registered provider route id, for example `bailian-tpp`. */
  provider: string
  /** Provider-owned model id, for example `qwen3.8-flash`. */
  model: string
  /** Adapter-owned reasoning effort; omit to follow that provider's default. */
  reasoningEffort?: string
}

/**
 * Plugin config, read from the row the deployment mounts this plugin on.
 * `failover` is the ladder walked when a provider's own retry policy is done.
 * Omit it, or leave it empty, and the plugin has no opinion on any failure: the
 * same behavior as not mounting it.
 */
export interface Config {
  /** Routes to move onto, in priority order. The provider whose request just failed is never one of them. */
  failover?: readonly FailoverRoute[]
  /** Failure codes that may trigger a hop. Defaults to the harness's retryable set. */
  codes?: readonly string[]
  /** How long a provider that failed stays off the ladder. Defaults to 300000 ms. */
  cooldownMs?: number
  /** Queue the notice that wakes the driver after a hop. Defaults to true. */
  redrive?: boolean
}

/** Codes that move a seat by default: the harness's own retryable set. */
export const DEFAULT_CODES: readonly string[] = Object.freeze([
  'EMPTY_RESPONSE',
  'INVALID_TOOL_ARGUMENTS',
  'RATE_LIMIT',
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
])

/** Default hold-off for a provider that just failed, in milliseconds. */
export const DEFAULT_COOLDOWN_MS = 300_000

/** Validate the row config so a malformed ladder fails loud at load. */
export function validateConfig(value: unknown): Config {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('model-failover: config must be an object with an optional `failover` ladder')
  }
  const config = value as Record<string, unknown>
  if (config.failover !== undefined) {
    if (!Array.isArray(config.failover)) {
      throw new Error('model-failover: `failover` must be a list of `{ provider, model }` routes')
    }
    config.failover.forEach((entry, index) => {
      const label = `failover entry ${index + 1}`
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        throw new Error(`model-failover: ${label} must be an object with \`provider\` and \`model\``)
      }
      const route = entry as Record<string, unknown>
      if (typeof route.provider !== 'string' || route.provider === '') {
        throw new Error(`model-failover: ${label} has a missing or non-string \`provider\``)
      }
      if (typeof route.model !== 'string' || route.model === '') {
        throw new Error(`model-failover: ${label} has a missing or non-string \`model\``)
      }
      if (route.reasoningEffort !== undefined && typeof route.reasoningEffort !== 'string') {
        throw new Error(`model-failover: ${label} has a non-string \`reasoningEffort\``)
      }
    })
  }
  if (config.codes !== undefined
    && (!Array.isArray(config.codes) || config.codes.some(code => typeof code !== 'string' || code === ''))) {
    throw new Error('model-failover: `codes` must be a list of non-empty failure code strings')
  }
  if (config.cooldownMs !== undefined
    && (typeof config.cooldownMs !== 'number' || !Number.isFinite(config.cooldownMs) || config.cooldownMs < 0)) {
    throw new Error('model-failover: `cooldownMs` must be a finite non-negative number of milliseconds')
  }
  if (config.redrive !== undefined && typeof config.redrive !== 'boolean') {
    throw new Error('model-failover: `redrive` must be a boolean')
  }
  return value as Config
}

/** Standard-schema validator the composition applies to the row config at load. */
export const Config: { readonly '~standard': { readonly version: 1; readonly validate: (value: unknown) => Config } } = {
  '~standard': {
    version: 1,
    validate: (value) => validateConfig(value),
  },
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Durable record of one route hop: the provider whose request failed and the route the Agent moved to. */
    'lathly/model-failover': ModelFailoverEventData
  }
}

/** Payload of the `lathly/model-failover` record. */
export interface ModelFailoverEventData {
  /** Turn the failed request belonged to. */
  turn: number
  /** Step the failed request belonged to. */
  step: number
  /** Provider route whose request failed and which the Agent left. */
  from: string
  /** Route recorded for the Agent's next step. */
  to: { provider: string; model: string; reasoningEffort?: string }
  /** Failure code that triggered the hop. */
  code: string
  /** Whether a driver wake is owed at the next idle boundary. */
  redriven: boolean
}

/** A route recorded on an Agent, in the form `agent.model.select()` takes. */
interface SelectedRoute {
  provider: string
  model: string
  reasoningEffort?: ReasoningEffortId
}

/** One hop whose driver wake waits for the Agent's idle boundary. */
interface OwedWake {
  from: string
  to: SelectedRoute
  code: string
}

/** Non-serializable hooks that keep timing deterministic in tests. */
export interface FailoverInternals {
  /** Clock in epoch milliseconds used for provider hold-off. Defaults to `Date.now`. */
  now?: () => number
}

/**
 * Move a seat onto the next ladder route when its provider's retry policy declines
 * an attempt, and wake it at the idle boundary so the interrupted work continues there.
 * @param ctx - plugin context that owns the listeners, the hold-off map and the owed wakes.
 * @param config - the row config, validated; its `failover` ladder drives the hops.
 * @param internals - non-serializable clock hook for tests.
 */
export function apply(ctx: Context, config?: Config, internals: FailoverInternals = {}): void {
  const resolved = validateConfig(config)
  const ladder = resolved.failover ?? []
  const codes = new Set(resolved.codes ?? DEFAULT_CODES)
  const cooldownMs = resolved.cooldownMs ?? DEFAULT_COOLDOWN_MS
  const redrive = resolved.redrive ?? true
  const now = internals.now ?? Date.now

  /** Providers whose requests failed recently, and the instant each may be tried again. */
  const heldOff = new Map<string, number>()
  /** Agents whose hop has a driver wake still to deliver, keyed by session id. */
  const owedWakes = new Map<string, OwedWake>()
  /** The step whose hop budget is currently counted, and the rungs it has consumed. */
  let stepKey = ''
  let usedThisStep = new Set<string>()

  const disposeErrorListener = ctx.on('agent/request-error', (
    payload: { agent: Agent; turn: number; step: number; provider: string; failure: { message: string; code: string } },
    next: () => Promise<RequestErrorAction>,
  ): Promise<RequestErrorAction> => {
    const { agent, turn, step, provider, failure } = payload
    if (!codes.has(failure.code)) return next()

    const currentStep = `${agent.id}:${turn}:${step}`
    if (currentStep !== stepKey) {
      stepKey = currentStep
      usedThisStep = new Set()
    }

    const instant = now()
    for (const [heldProvider, until] of heldOff) {
      if (until <= instant) heldOff.delete(heldProvider)
    }

    const rung = ladder.find(route => route.provider !== provider
      && !heldOff.has(route.provider)
      && !usedThisStep.has(route.provider))
    if (rung === undefined) return next()

    heldOff.set(provider, instant + cooldownMs)
    usedThisStep.add(rung.provider)
    const to: SelectedRoute = {
      provider: rung.provider,
      model: rung.model,
      // A row's reasoning effort arrives as a plain string. The harness brands these ids at
      // compile time only, so this says "this string is a route id" and changes nothing else.
      ...(rung.reasoningEffort !== undefined ? { reasoningEffort: rung.reasoningEffort as ReasoningEffortId } : {}),
    }
    const owed: OwedWake = { from: provider, to, code: failure.code }
    if (redrive) owedWakes.set(agent.id, owed)
    agent.model.select(to)
    agent.session.append('lathly/model-failover', { turn, step, from: provider, to, code: failure.code, redriven: redrive })

    // No retry is asked for: the step keeps the selection it was prepared with, so
    // a retry now would re-run the route that just failed. The turn ends with the
    // provider's own error and the recorded route takes effect at the next step.
    return Promise.resolve(undefined)
  })

  const disposeStatusListener = ctx.on('agent/status', (payload: { agent: Agent; status: string }): void => {
    if (payload.status !== 'idle') return
    const owed = owedWakes.get(payload.agent.id)
    if (owed === undefined) return
    owedWakes.delete(payload.agent.id)
    // The driver is idle here, which is the only point where a wake is delivered:
    // `wakeDriver` drops it while a driver is live. A throw is contained because a
    // second error at this boundary would surface instead of the provider's own.
    try {
      payload.agent.followup(createUserMessage({
        content: [{
          type: 'text',
          text: `Model request on ${owed.from} failed (${owed.code}) after that provider's own retries were`
            + ` exhausted. This session moved to ${owed.to.provider}/${owed.to.model} for its next step.`
            + ' Continue the interrupted work on the new route.',
        }],
        source: { kind: 'user' },
      }))
    } catch (error: unknown) {
      ctx.logger.warn(`model-failover: the wake owed after the hop to ${owed.to.provider}/${owed.to.model} failed: %o`, error)
    }
  })

  const disposeAgentListener = ctx.on('agent/disposed', (payload: { agent: Agent }): void => {
    owedWakes.delete(payload.agent.id)
  })

  ctx.effect(() => () => {
    disposeErrorListener()
    disposeStatusListener()
    disposeAgentListener()
    heldOff.clear()
    owedWakes.clear()
  })
}
