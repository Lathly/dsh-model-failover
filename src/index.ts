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
 *
 * Every config field is declared volatile, so the values are read from their
 * references at each failure: a ladder written on the patch layer of a running
 * host is committed into this instance by the loader's volatile update and takes
 * effect on the next failure, with no restart of the row or the host.
 *
 * The instance writes `model-failover.json` under the DSH home at mount and after
 * each hop, naming the ladder, codes, cooldown and last move it holds. The web host
 * logs to its own terminal, so this file is how the desk reads what a running
 * instance believes without restarting it.
 *
 * The bundle keeps its trail out of the Session log's event vocabulary. The hop is
 * already durable there as the `model/selection` record that `agent.model.select()`
 * writes, plus the redrive notice naming the route left, the route taken and the
 * failure code as an ordinary user message; the instance adds a `history` ledger to
 * its state file, newest first, with the session id of each hop. Writing an event
 * type of its own needs either the harness's `ignorable` marker or
 * `appendPluginRecord`, and v0.1.0-v0.1.3 shipped neither correctly: see the
 * README's state section for the repair and for why `appendPluginRecord` is
 * unreachable from a bundle installed outside the checkout while the host runs
 * from source.
 * @module @lathly/dsh-model-failover
 */

import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm/types'
import type { Agent, RequestErrorAction } from '@deepseek-ai/dsh-agent'
import z from '@deepseek-ai/schemastery'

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
 * The row config as a deployment writes it: `failover` is the ladder walked when
 * a provider's own retry policy is done. Omit it, or leave it empty, and the plugin
 * has no opinion on any failure: the same behavior as not mounting it.
 */
export interface RawConfig {
  /** Routes to move onto, in priority order. The provider whose request just failed is never one of them. */
  failover?: readonly FailoverRoute[]
  /** Failure codes that may trigger a hop. Defaults to the harness's retryable set. */
  codes?: readonly string[]
  /** How long a provider that failed stays off the ladder. Defaults to 300000 ms. */
  cooldownMs?: number
  /** Queue the notice that wakes the driver after a hop. Defaults to true. */
  redrive?: boolean
}

/**
 * Plugin config as the composition hands it to this plugin: stable references, one
 * per field, read with `get()` whenever a failure arrives.
 */
export interface Config {
  /** Routes to move onto, in priority order. The provider whose request just failed is never one of them. */
  failover: Volatile<readonly FailoverRoute[]>
  /** Failure codes that may trigger a hop. */
  codes: Volatile<readonly string[]>
  /** How long a provider that failed stays off the ladder, in milliseconds. */
  cooldownMs: Volatile<number>
  /** Whether a hop queues the notice that wakes the driver. */
  redrive: Volatile<boolean>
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

/** File under the DSH home where a mounted instance reports the config it holds. */
export const STATE_FILENAME = 'model-failover.json'

/** How many hops the state file keeps in `history`, newest first. */
export const HISTORY_LIMIT = 20

/** One hop, as the instance's own ledger and its state file hold it. */
export interface FailoverHop {
  /** ISO time of the hop. */
  at: string
  /** Session whose Agent moved. */
  session: string
  /** Provider route whose request failed and which the Agent left. */
  from: string
  /** Route recorded for the Agent's next step, as `provider/model`. */
  to: string
  /** Failure code that triggered the hop. */
  code: string
  /** `turn:step` the failed request belonged to. */
  step: string
  /** Whether a driver wake was owed at the next idle boundary. */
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

/** What a mounted instance reports about itself. */
interface FailoverState {
  /** ISO time this instance first wrote the file. */
  mountedAt: string
  /** ISO time of this write. */
  at: string
  /** Process id of the host that holds this config. */
  pid: number
  /** The ladder as `provider/model` names, in priority order. */
  ladder: string[]
  /** Failure codes that may trigger a hop. */
  codes: string[]
  /** How long a provider that failed stays off the ladder, in milliseconds. */
  cooldownMs: number
  /** Whether a hop queues the notice that wakes the driver. */
  redrive: boolean
  /** Hops this instance has recorded. */
  hops: number
  /** The most recent hop, absent until the first one. */
  lastHop?: FailoverHop
  /** The {@link HISTORY_LIMIT} most recent hops, newest first. */
  history: FailoverHop[]
}

/** Non-serializable hooks that keep timing and the state file deterministic in tests. */
export interface FailoverInternals {
  /** Clock in epoch milliseconds used for provider hold-off and state timestamps. Defaults to `Date.now`. */
  now?: () => number
  /** Where the instance reports the config it holds. Defaults to `model-failover.json` under `DSH_HOME` or `~/.dsh`. */
  stateFile?: string
}

/** Standard-schema validator the composition applies to the row config at load. */
export const Config = z.object({
  failover: z.array(z.object({
    provider: z.string().min(1).required(),
    model: z.string().min(1).required(),
    reasoningEffort: z.string().min(1),
  })).default([]).volatile(),
  codes: z.array(z.string().min(1).required()).default([...DEFAULT_CODES]).volatile(),
  cooldownMs: z.number().step(1).min(0).default(DEFAULT_COOLDOWN_MS).volatile(),
  redrive: z.boolean().default(true).volatile(),
})

/**
 * Move a seat onto the next ladder route when its provider's retry policy declines
 * an attempt, and wake it at the idle boundary so the interrupted work continues there.
 * @param ctx - plugin context that owns the listeners, the hold-off map and the owed wakes.
 * @param config - the row config as resolved references; the ladder is read from them per failure.
 * @param internals - non-serializable clock and state-file hooks for tests.
 */
export function apply(ctx: Context, config: Config, internals: FailoverInternals = {}): void {
  const now = internals.now ?? Date.now
  const mountedAt = new Date(now()).toISOString()
  const stateFile = internals.stateFile
    ?? join(process.env['DSH_HOME'] ?? join(homedir(), '.dsh'), STATE_FILENAME)

  /** Providers whose requests failed recently, and the instant each may be tried again. */
  const heldOff = new Map<string, number>()
  /** Agents whose hop has a driver wake still to deliver, keyed by session id. */
  const owedWakes = new Map<string, OwedWake>()
  /** The step whose hop budget is currently counted, and the rungs it has consumed. */
  let stepKey = ''
  let usedThisStep = new Set<string>()
  let hops = 0
  /** Hops this instance has recorded, newest first, capped at {@link HISTORY_LIMIT}. */
  const history: FailoverHop[] = []

  /** Report the config this instance is holding, so a running host is readable from disk. */
  const writeState = (hop?: FailoverHop): void => {
    if (hop !== undefined) {
      history.unshift(hop)
      if (history.length > HISTORY_LIMIT) history.length = HISTORY_LIMIT
    }
    const state: FailoverState = {
      mountedAt,
      at: new Date(now()).toISOString(),
      pid: process.pid,
      ladder: config.failover.get().map(route => `${route.provider}/${route.model}`),
      codes: [...config.codes.get()],
      cooldownMs: config.cooldownMs.get(),
      redrive: config.redrive.get(),
      hops,
      history: [...history],
      ...(hop === undefined ? {} : { lastHop: hop }),
    }
    try {
      mkdirSync(dirname(stateFile), { recursive: true })
      const temporary = `${stateFile}.${process.pid}.tmp`
      writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`)
      renameSync(temporary, stateFile)
    } catch (error: unknown) {
      ctx.logger.warn(`model-failover: could not report its config to ${stateFile}: %o`, error)
    }
  }

  writeState()

  const disposeErrorListener = ctx.on('agent/request-error', async (
    payload: { agent: Agent; turn: number; step: number; provider: string; failure: { message: string; code: string } },
    next: () => Promise<RequestErrorAction>,
  ): Promise<RequestErrorAction> => {
    const { agent, turn, step, provider, failure } = payload
    const codes = new Set(config.codes.get())
    // The provider's own retries belong to `dsh-llm-retry`, and cord runs a waterfall
    // outermost-first in registration order — which of the two bundles ends up outermost is a
    // property of the composition, not of this file. So ask the rest of the chain first, and hand
    // its answer straight back when it asked for another attempt: deciding before it does vetoes
    // the provider's budget, which is what the 2026-12-07 20:34 live test caught this plugin doing
    // — one attempt, no `llm/retry` row, and a hop on the provider's very first decline.
    const settled = await next()
    if (!codes.has(failure.code)) return settled
    if (settled?.kind === 'retry') return settled

    const currentStep = `${agent.id}:${turn}:${step}`
    if (currentStep !== stepKey) {
      stepKey = currentStep
      usedThisStep = new Set()
    }

    const instant = now()
    for (const [heldProvider, until] of heldOff) {
      if (until <= instant) heldOff.delete(heldProvider)
    }

    const rung = config.failover.get().find(route => route.provider !== provider
      && !heldOff.has(route.provider)
    && !usedThisStep.has(route.provider))
    if (rung === undefined) return settled

    heldOff.set(provider, instant + config.cooldownMs.get())
    usedThisStep.add(rung.provider)
    const to: SelectedRoute = {
      provider: rung.provider,
      model: rung.model,
      // A row's reasoning effort arrives as a plain string. The harness brands these ids at
      // compile time only, so this says "this string is a route id" and changes nothing else.
      ...(rung.reasoningEffort !== undefined ? { reasoningEffort: rung.reasoningEffort as ReasoningEffortId } : {}),
    }
    const redrive = config.redrive.get()
    if (redrive) owedWakes.set(agent.id, { from: provider, to, code: failure.code })
    agent.model.select(to)
    hops += 1
    writeState({
      at: new Date(instant).toISOString(),
      session: agent.session.id,
      from: provider,
      to: `${to.provider}/${to.model}`,
      code: failure.code,
      step: `${turn}:${step}`,
      redriven: redrive,
    })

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
