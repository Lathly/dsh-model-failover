import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { createUserMessage, LlmAdapter, LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, NormalRetryPolicyConfig, ResolvedRetryPolicy, RetryPolicyConfig, StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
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

async function harness(
  entries: ScriptEntry[],
  policies: Readonly<Record<string, RetryPolicyConfig | undefined>>,
  failoverConfig: failover.Config = {},
) {
  const adapter = new ScriptedAdapter(entries)
  adapter.configureRetryPolicies(policies)
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  // The retry executor first: it is the listener this plugin must sit behind.
  await ctx.plugin(Object.assign(async (inner: Context) => {
    await retry.apply(inner, {})
  }, { inject: retry.inject }))
  await ctx.plugin(Object.assign(function modelFailover (inner: Context) {
    failover.apply(inner, failoverConfig)
  }, { inject: failover.inject }))
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock', 'other'], adapter)
  return { ctx, adapter }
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
    const failovers = agent.session.snapshotEvents().filter(event => event.type === 'lathly/model-failover')
    expect(failovers).toHaveLength(1)
    expect(failovers[0]?.data).toMatchObject({
      from: 'mock',
      to: { provider: 'other', model: 'other' },
      code: 'TRANSPORT',
      redriven: true,
    })
    expect(agent.session.snapshotEvents().filter(event => event.type === 'model/selection').map(event => event.data))
      .toEqual([{ provider: 'other', model: 'other' }])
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
    expect(agent.session.snapshotEvents().filter(event => event.type === 'lathly/model-failover')).toHaveLength(1)
  })

  it('takes no opinion on a code outside the configured set', async () => {
    const { ctx, adapter } = await harness([
      new LlmError('credential rejected', 'AUTH'),
    ], { mock: normalPolicy(0), other: normalPolicy(0) }, {
      failover: [{ provider: 'other', model: 'other' }],
    })
    context = ctx

    const agent = await ctx.agentLoop.create(brandString<SessionId>('failover-auth'), { provider: 'mock', model: 'mock' })
    agent.followup(userText('go'))
    await agent.whenIdle()

    expect(adapter.requests.map(request => request.provider)).toEqual(['mock'])
    expect(agent.session.snapshotEvents().some(event => event.type === 'lathly/model-failover')).toBe(false)
    expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(false)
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
})
