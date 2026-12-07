import { afterEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Plugin } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { createUserMessage, LlmAdapter, LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, NormalRetryPolicyConfig, ResolvedRetryPolicy, RetryPolicyConfig, StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { KNOWN_SESSION_EVENT_TYPES, type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import * as retry from '@deepseek-ai/dsh-llm-retry'
import * as failover from '../src/index.ts'

type ScriptEntry = Error | Iterable<StreamChunk>

/** One adapter registered on both routes, so each request's provider is observable. */
class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  private retryPolicies: Readonly<Record<string, ResolvedRetryPolicy | undefined>> = {}

  constructor(private readonly entries: ScriptEntry[]) {
    super()
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const entry = this.entries.shift()
    if (entry === undefined) throw new Error('script exhausted')
    if (entry instanceof Error) throw entry
    yield *entry
  }

  configureRetryPolicies(policies: Readonly<Record<string, RetryPolicyConfig | undefined>>): void {
    this.retryPolicies = Object.fromEntries(Object.entries(policies).map(([provider, policy]) => [
      provider,
      policy === undefined ? undefined : resolveRetryPolicy(policy, `provider "${provider}"`),
    ]))
  }

  override providerRetryPolicy(provider: string): ResolvedRetryPolicy | undefined {
    return this.retryPolicies[provider]
  }
}

function tinyBackoff(): NonNullable<NormalRetryPolicyConfig['backoff']> {
  return { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 }
}

function normalPolicy(maxRetries: number): NormalRetryPolicyConfig {
  return { mode: 'normal', maxRetries, backoff: tinyBackoff() }
}

function textResponse(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function userText(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

let mountIndex = 0

async function harness(
  entries: ScriptEntry[],
  policies: Readonly<Record<string, RetryPolicyConfig | undefined>>,
  failoverConfig: failover.RawConfig = {},
  /** Config references to mount instead of a raw row, as the composition hands them over. */
  resolvedConfig?: failover.Config,
  /** Mount this plugin before the retry executor instead of after it. */
  failoverFirst = false,
) {
  const adapter = new ScriptedAdapter(entries)
  adapter.configureRetryPolicies(policies)
  const stateFile = join(tmpdir(), `dsh-model-failover-${++mountIndex}.json`)
  const mounted: { config?: failover.Config } = {}
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  const retryExecutor = Object.assign(async (inner: Context) => {
    await retry.apply(inner, {})
  }, { inject: retry.inject })
  const callback = function modelFailover (inner: Context, resolved: failover.Config) {
    mounted.config = resolved
    failover.apply(inner, resolved, { stateFile })
  }
  // Without `resolvedConfig` the argument is a row's content: the composition validates it
  // through the plugin's own schema and hands the callback the references that schema's
  // plain output type does not carry, which is what the type below states.
  const plugin = (resolvedConfig === undefined
    ? Object.assign(callback, { inject: failover.inject, Config: failover.Config })
    : Object.assign(callback, { inject: failover.inject })) as Plugin<failover.RawConfig | failover.Config>
  // A waterfall runs outermost-first in registration order, so the mount order decides which of
  // the two listeners owns the decision. Both orders have to land the same way: the provider's
  // retries first, then a hop. The live composition mounted this one first on 2026-12-07.
  if (failoverFirst) {
    await ctx.plugin(plugin, resolvedConfig ?? failoverConfig)
    await ctx.plugin(retryExecutor)
  } else {
    await ctx.plugin(retryExecutor)
    await ctx.plugin(plugin, resolvedConfig ?? failoverConfig)
  }
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock', 'other'], adapter)
  return { ctx, adapter, mounted, stateFile }
}

let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
})

describe('route failover after an exhausted provider policy', () => {
  it('moves the seat to the next rung and continues the interrupted prompt there', async () => {
    const { ctx, adapter } = await harness([
      new LlmError('connection refused', 'TRANSPORT'),
      textResponse('recovered on other'),
    ], { mock: normalPolicy(0), other: normalPolicy(0) }, {
      failover: [{ provider: 'other', model: 'other' }],
    })
    context = ctx

    const agent = await ctx.agentLoop.create(brandString<SessionId>('failover-hop'), { provider: 'mock', model: 'mock' })
    agent.followup(userText('go'))
    await agent.whenIdle()

    expect(adapter.requests.map(request => `${request.provider}/${request.model}`)).toEqual([
      'mock/mock',
      'other/other',
    ])
    expect(agent.session.snapshotEvents().filter(event => event.type === 'model/selection').map(event => event.data))
      .toEqual([{ provider: 'other', model: 'other' }])
    // The hop's trail is made only of types the harness ships: the new route as a
    // `model/selection` record, and the notice that woke the driver naming the route
    // left, the route taken and the code. v0.1.0 to v0.1.3 appended a
    // `lathly/model-failover` event instead — a required event of a type the harness
    // does not ship — and a build without this bundle refused to open the log at it.
    const notices = agent.session.snapshotEvents().filter(event => event.type === 'user/message')
      .map(event => JSON.stringify(event.data))
    expect(notices.some(entry => entry.includes('Model request on mock failed (TRANSPORT)')
      && entry.includes('moved to other/other for its next step'))).toBe(true)
    expect(agent.session.snapshotEvents().filter(event => !KNOWN_SESSION_EVENT_TYPES.has(event.type))).toEqual([])
    // The prompt the dead route interrupted is still in the continued turn.
    const continued = adapter.requests[1]!.messages.map(message => JSON.stringify(message))
    expect(continued.some(entry => entry.includes('"go"'))).toBe(true)
    expect(agent.session.deriveMessages().at(-1)).toMatchObject({
      role: 'assistant',
      content: [{ type: 'text', text: 'recovered on other' }],
      source: { kind: 'model', provider: 'other', model: 'other' },
    })
  })

  it('never records the route whose request just failed, even when the ladder starts there', async () => {
    const { ctx, adapter } = await harness([
      new LlmError('gone', 'SERVER'),
      textResponse('recovered'),
    ], { mock: normalPolicy(0), other: normalPolicy(0) }, {
      failover: [{ provider: 'mock', model: 'mock' }, { provider: 'other', model: 'other' }],
    })
    context = ctx

    const agent = await ctx.agentLoop.create(brandString<SessionId>('failover-skip'), { provider: 'mock', model: 'mock' })
    agent.followup(userText('go'))
    await agent.whenIdle()

    expect(adapter.requests.map(request => request.provider)).toEqual(['mock', 'other'])
  })

  it('holds a provider that failed off the ladder, so two dead routes do not ping-pong', async () => {
    const { ctx, adapter } = await harness([
      new LlmError('connection refused', 'TRANSPORT'),
      new LlmError('still down', 'TRANSPORT'),
    ], { mock: normalPolicy(0), other: normalPolicy(0) }, {
      failover: [{ provider: 'other', model: 'other' }],
      cooldownMs: 60_000,
    })
    context = ctx

    const agent = await ctx.agentLoop.create(brandString<SessionId>('failover-hold'), { provider: 'mock', model: 'mock' })
    agent.followup(userText('go'))
    await agent.whenIdle()

    // The hop lands on `other`, which also fails; `mock` is held off, so there is
    // no rung left and the work stops rather than cycling.
    expect(adapter.requests.map(request => request.provider)).toEqual(['mock', 'other'])
    expect(agent.session.snapshotEvents().filter(event => event.type === 'model/selection')).toHaveLength(1)
  })

  it('takes no opinion on a code outside the configured set', async () => {
    const { ctx, adapter, stateFile } = await harness([
      new LlmError('credential rejected', 'AUTH'),
    ], { mock: normalPolicy(0), other: normalPolicy(0) }, {
      failover: [{ provider: 'other', model: 'other' }],
    })
    context = ctx

    const agent = await ctx.agentLoop.create(brandString<SessionId>('failover-auth'), { provider: 'mock', model: 'mock' })
    agent.followup(userText('go'))
    await agent.whenIdle()

    expect(adapter.requests.map(request => request.provider)).toEqual(['mock'])
    expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(false)
    expect(JSON.parse(readFileSync(stateFile, 'utf8')).history).toEqual([])
  })

  it('leaves the provider policy in charge when the ladder is empty', async () => {
    const { ctx, adapter } = await harness([
      new LlmError('busy', 'RATE_LIMIT'),
      new LlmError('busy', 'RATE_LIMIT'),
    ], { mock: normalPolicy(1), other: normalPolicy(1) }, { failover: [] })
    context = ctx

    const agent = await ctx.agentLoop.create(brandString<SessionId>('failover-none'), { provider: 'mock', model: 'mock' })
    agent.followup(userText('go'))
    await agent.whenIdle()

    // Identical to an unmounted plugin: one retry on the same route, then the turn ends.
    expect(adapter.requests.map(request => request.provider)).toEqual(['mock', 'mock'])
  })

  it('retries the same route first, and only hops once that policy is done', async () => {
    const { ctx, adapter } = await harness([
      new LlmError('busy', 'RATE_LIMIT'),
      new LlmError('busy', 'RATE_LIMIT'),
      textResponse('recovered after the hop'),
    ], { mock: normalPolicy(1), other: normalPolicy(1) }, {
      failover: [{ provider: 'other', model: 'other' }],
    })
    context = ctx

    const agent = await ctx.agentLoop.create(brandString<SessionId>('failover-order'), { provider: 'mock', model: 'mock' })
    agent.followup(userText('go'))
    await agent.whenIdle()

    expect(adapter.requests.map(request => request.provider)).toEqual(['mock', 'mock', 'other'])
    expect(agent.session.deriveMessages().at(-1)).toMatchObject({
      source: { kind: 'model', provider: 'other', model: 'other' },
    })
  })

  it('lets the provider spend its retries even when this plugin mounted ahead of the retry executor', async () => {
    // The host that booted at 20:30:55 mounted this bundle ahead of `dsh-llm-retry`, and the hop
    // then fired on the provider's first decline: one attempt and no `llm/retry` row in the seat's
    // log. Being mounted first is not a licence to veto the provider's own budget.
    const { ctx, adapter } = await harness([
      new LlmError('busy', 'RATE_LIMIT'),
      new LlmError('busy', 'RATE_LIMIT'),
      textResponse('recovered after the hop'),
    ], { mock: normalPolicy(1), other: normalPolicy(1) }, {
      failover: [{ provider: 'other', model: 'other' }],
    }, undefined, true)
    context = ctx

    const agent = await ctx.agentLoop.create(brandString<SessionId>('failover-mounted-first'), { provider: 'mock', model: 'mock' })
    agent.followup(userText('go'))
    await agent.whenIdle()

    expect(adapter.requests.map(request => request.provider)).toEqual(['mock', 'mock', 'other'])
    // The retry row belongs between the two attempts, and the hop after it.
    const trace: string[] = agent.session.snapshotEvents()
      .map(event => event.type as string)
      .filter(type => type === 'llm/retry' || type === 'model/selection')
    expect(trace).toEqual(['llm/retry', 'model/selection'])
  })

  it('reads the ladder at each failure, so one written after this instance mounted takes effect', async () => {
    let ladder: readonly failover.FailoverRoute[] = []
    const { ctx, adapter } = await harness([
      new LlmError('connection refused', 'TRANSPORT'),
      textResponse('recovered on other'),
    ], { mock: normalPolicy(0), other: normalPolicy(0) }, {}, {
      failover: { get: () => ladder },
      codes: { get: () => failover.DEFAULT_CODES },
      cooldownMs: { get: () => 300_000 },
      redrive: { get: () => true },
    })
    context = ctx

    // Written after `apply` ran. The plugin holds the reference rather than the value it
    // resolved at mount, so the next failure sees this rung.
    ladder = [{ provider: 'other', model: 'other' }]

    const agent = await ctx.agentLoop.create(brandString<SessionId>('failover-live-ladder'), { provider: 'mock', model: 'mock' })
    agent.followup(userText('go'))
    await agent.whenIdle()

    expect(adapter.requests.map(request => `${request.provider}/${request.model}`)).toEqual([
      'mock/mock',
      'other/other',
    ])
  })

  it('hands a plugin `undefined` when its validator returns the value instead of `{ value }', async () => {
    // The gate every mounted plugin passes: `runtime.Config` is the plugin's own `Config`
    // metadata (`vendor/cordis/src/registry.ts:326`), and a starting fiber resolves its row
    // through it keeping `result.value` (`vendor/cordis/src/fiber.ts:83`). A validator that
    // returns the value itself has nothing in `value`, so the plugin gets `undefined` — the
    // shape v0.1.0 shipped, which is why two hosts held an empty ladder with a ladder on their node.
    const received: unknown[] = []
    const ctx = new Context()
    await ctx.plugin(Object.assign((_inner: Context, config: unknown) => {
      received.push(config)
    }, {
      Config: {
        '~standard': {
          version: 1 as const,
          vendor: 'value-returning-validator',
          validate: (value: unknown) => (value ?? {}) as never,
        },
      },
    }), { failover: [{ provider: 'other', model: 'other' }] })
    expect(received).toEqual([undefined])
  })

  it('reports the ladder and the hop it holds to its state file', async () => {
    const { ctx, mounted, stateFile } = await harness([
      new LlmError('connection refused', 'TRANSPORT'),
      textResponse('recovered on other'),
    ], { mock: normalPolicy(0), other: normalPolicy(0) }, {
      failover: [{ provider: 'other', model: 'other' }],
      cooldownMs: 12_000,
    })
    context = ctx

    // A row's content mounted through the plugin's own schema. `resolveConfig` keeps
    // `result.value` from the standard-schema validator, so a validator that returns the value
    // itself instead of `{ value }` hands the plugin `undefined`: that is what v0.1.0 did, and it
    // left two host instances holding an empty ladder while `--dump-config` printed the row.
    // References are what a later patch edit writes into without restarting this instance.
    expect(mounted.config!.failover).toHaveProperty('get')
    expect(mounted.config!.failover.get()).toEqual([{ provider: 'other', model: 'other' }])

    const before = JSON.parse(readFileSync(stateFile, 'utf8'))
    expect(before).toMatchObject({
      ladder: ['other/other'],
      cooldownMs: 12_000,
      redrive: true,
      hops: 0,
    })
    expect(before.lastHop).toBeUndefined()
    expect(before.history).toEqual([])

    const agent = await ctx.agentLoop.create(brandString<SessionId>('failover-state'), { provider: 'mock', model: 'mock' })
    agent.followup(userText('go'))
    await agent.whenIdle()

    const after = JSON.parse(readFileSync(stateFile, 'utf8'))
    expect(after).toMatchObject({
      ladder: ['other/other'],
      hops: 1,
      lastHop: { from: 'mock', to: 'other/other', code: 'TRANSPORT', step: '1:1' },
    })
    expect(after.history).toEqual([after.lastHop])
    expect(after.lastHop).toMatchObject({
      session: 'failover-state',
      from: 'mock',
      to: 'other/other',
      code: 'TRANSPORT',
      step: '1:1',
      redriven: true,
    })
    expect(after.codes).toEqual([...failover.DEFAULT_CODES])
  })
})
