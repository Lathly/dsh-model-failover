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
import { createUserMessage } from '@deepseek-ai/dsh-llm';
export const name = 'model-failover';
/** This plugin declares no services: the Agent and its Session arrive with each event payload. */
export const inject = [];
/** Codes that move a seat by default: the harness's own retryable set. */
export const DEFAULT_CODES = Object.freeze([
    'EMPTY_RESPONSE',
    'INVALID_TOOL_ARGUMENTS',
    'RATE_LIMIT',
    'SERVER',
    'TIMEOUT',
    'TRANSPORT',
]);
/** Default hold-off for a provider that just failed, in milliseconds. */
export const DEFAULT_COOLDOWN_MS = 300_000;
/** Validate the row config so a malformed ladder fails loud at load. */
export function validateConfig(value) {
    if (value === undefined || value === null)
        return {};
    if (typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('model-failover: config must be an object with an optional `failover` ladder');
    }
    const config = value;
    if (config.failover !== undefined) {
        if (!Array.isArray(config.failover)) {
            throw new Error('model-failover: `failover` must be a list of `{ provider, model }` routes');
        }
        config.failover.forEach((entry, index) => {
            const label = `failover entry ${index + 1}`;
            if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
                throw new Error(`model-failover: ${label} must be an object with \`provider\` and \`model\``);
            }
            const route = entry;
            if (typeof route.provider !== 'string' || route.provider === '') {
                throw new Error(`model-failover: ${label} has a missing or non-string \`provider\``);
            }
            if (typeof route.model !== 'string' || route.model === '') {
                throw new Error(`model-failover: ${label} has a missing or non-string \`model\``);
            }
            if (route.reasoningEffort !== undefined && typeof route.reasoningEffort !== 'string') {
                throw new Error(`model-failover: ${label} has a non-string \`reasoningEffort\``);
            }
        });
    }
    if (config.codes !== undefined
        && (!Array.isArray(config.codes) || config.codes.some(code => typeof code !== 'string' || code === ''))) {
        throw new Error('model-failover: `codes` must be a list of non-empty failure code strings');
    }
    if (config.cooldownMs !== undefined
        && (typeof config.cooldownMs !== 'number' || !Number.isFinite(config.cooldownMs) || config.cooldownMs < 0)) {
        throw new Error('model-failover: `cooldownMs` must be a finite non-negative number of milliseconds');
    }
    if (config.redrive !== undefined && typeof config.redrive !== 'boolean') {
        throw new Error('model-failover: `redrive` must be a boolean');
    }
    return value;
}
/** Standard-schema validator the composition applies to the row config at load. */
export const Config = {
    '~standard': {
        version: 1,
        validate: (value) => validateConfig(value),
    },
};
/**
 * Move a seat onto the next ladder route when its provider's retry policy declines
 * an attempt, and wake it at the idle boundary so the interrupted work continues there.
 * @param ctx - plugin context that owns the listeners, the hold-off map and the owed wakes.
 * @param config - the row config, validated; its `failover` ladder drives the hops.
 * @param internals - non-serializable clock hook for tests.
 */
export function apply(ctx, config, internals = {}) {
    const resolved = validateConfig(config);
    const ladder = resolved.failover ?? [];
    const codes = new Set(resolved.codes ?? DEFAULT_CODES);
    const cooldownMs = resolved.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    const redrive = resolved.redrive ?? true;
    const now = internals.now ?? Date.now;
    /** Providers whose requests failed recently, and the instant each may be tried again. */
    const heldOff = new Map();
    /** Agents whose hop has a driver wake still to deliver, keyed by session id. */
    const owedWakes = new Map();
    /** The step whose hop budget is currently counted, and the rungs it has consumed. */
    let stepKey = '';
    let usedThisStep = new Set();
    const disposeErrorListener = ctx.on('agent/request-error', (payload, next) => {
        const { agent, turn, step, provider, failure } = payload;
        if (!codes.has(failure.code))
            return next();
        const currentStep = `${agent.id}:${turn}:${step}`;
        if (currentStep !== stepKey) {
            stepKey = currentStep;
            usedThisStep = new Set();
        }
        const instant = now();
        for (const [heldProvider, until] of heldOff) {
            if (until <= instant)
                heldOff.delete(heldProvider);
        }
        const rung = ladder.find(route => route.provider !== provider
            && !heldOff.has(route.provider)
            && !usedThisStep.has(route.provider));
        if (rung === undefined)
            return next();
        heldOff.set(provider, instant + cooldownMs);
        usedThisStep.add(rung.provider);
        const to = {
            provider: rung.provider,
            model: rung.model,
            // A row's reasoning effort arrives as a plain string. The harness brands these ids at
            // compile time only, so this says "this string is a route id" and changes nothing else.
            ...(rung.reasoningEffort !== undefined ? { reasoningEffort: rung.reasoningEffort } : {}),
        };
        const owed = { from: provider, to, code: failure.code };
        if (redrive)
            owedWakes.set(agent.id, owed);
        agent.model.select(to);
        agent.session.append('lathly/model-failover', { turn, step, from: provider, to, code: failure.code, redriven: redrive });
        // No retry is asked for: the step keeps the selection it was prepared with, so
        // a retry now would re-run the route that just failed. The turn ends with the
        // provider's own error and the recorded route takes effect at the next step.
        return Promise.resolve(undefined);
    });
    const disposeStatusListener = ctx.on('agent/status', (payload) => {
        if (payload.status !== 'idle')
            return;
        const owed = owedWakes.get(payload.agent.id);
        if (owed === undefined)
            return;
        owedWakes.delete(payload.agent.id);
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
            }));
        }
        catch (error) {
            ctx.logger.warn(`model-failover: the wake owed after the hop to ${owed.to.provider}/${owed.to.model} failed: %o`, error);
        }
    });
    const disposeAgentListener = ctx.on('agent/disposed', (payload) => {
        owedWakes.delete(payload.agent.id);
    });
    ctx.effect(() => () => {
        disposeErrorListener();
        disposeStatusListener();
        disposeAgentListener();
        heldOff.clear();
        owedWakes.clear();
    });
}
//# sourceMappingURL=index.js.map