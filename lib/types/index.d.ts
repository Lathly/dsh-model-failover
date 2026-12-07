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
import type { Context } from '@deepseek-ai/cordis';
export declare const name = "model-failover";
/** This plugin declares no services: the Agent and its Session arrive with each event payload. */
export declare const inject: readonly string[];
/** One rung of the failover ladder: a route to move a seat onto, in priority order. */
export interface FailoverRoute {
    /** Registered provider route id, for example `bailian-tpp`. */
    provider: string;
    /** Provider-owned model id, for example `qwen3.8-flash`. */
    model: string;
    /** Adapter-owned reasoning effort; omit to follow that provider's default. */
    reasoningEffort?: string;
}
/**
 * Plugin config, read from the row the deployment mounts this plugin on.
 * `failover` is the ladder walked when a provider's own retry policy is done.
 * Omit it, or leave it empty, and the plugin has no opinion on any failure: the
 * same behavior as not mounting it.
 */
export interface Config {
    /** Routes to move onto, in priority order. The provider whose request just failed is never one of them. */
    failover?: readonly FailoverRoute[];
    /** Failure codes that may trigger a hop. Defaults to the harness's retryable set. */
    codes?: readonly string[];
    /** How long a provider that failed stays off the ladder. Defaults to 300000 ms. */
    cooldownMs?: number;
    /** Queue the notice that wakes the driver after a hop. Defaults to true. */
    redrive?: boolean;
}
/** Codes that move a seat by default: the harness's own retryable set. */
export declare const DEFAULT_CODES: readonly string[];
/** Default hold-off for a provider that just failed, in milliseconds. */
export declare const DEFAULT_COOLDOWN_MS = 300000;
/** Validate the row config so a malformed ladder fails loud at load. */
export declare function validateConfig(value: unknown): Config;
/** Standard-schema validator the composition applies to the row config at load. */
export declare const Config: {
    readonly '~standard': {
        readonly version: 1;
        readonly validate: (value: unknown) => Config;
    };
};
declare module '@deepseek-ai/dsh-session/types' {
    interface SessionEventMap {
        /** Durable record of one route hop: the provider whose request failed and the route the Agent moved to. */
        'lathly/model-failover': ModelFailoverEventData;
    }
}
/** Payload of the `lathly/model-failover` record. */
export interface ModelFailoverEventData {
    /** Turn the failed request belonged to. */
    turn: number;
    /** Step the failed request belonged to. */
    step: number;
    /** Provider route whose request failed and which the Agent left. */
    from: string;
    /** Route recorded for the Agent's next step. */
    to: {
        provider: string;
        model: string;
        reasoningEffort?: string;
    };
    /** Failure code that triggered the hop. */
    code: string;
    /** Whether a driver wake is owed at the next idle boundary. */
    redriven: boolean;
}
/** Non-serializable hooks that keep timing deterministic in tests. */
export interface FailoverInternals {
    /** Clock in epoch milliseconds used for provider hold-off. Defaults to `Date.now`. */
    now?: () => number;
}
/**
 * Move a seat onto the next ladder route when its provider's retry policy declines
 * an attempt, and wake it at the idle boundary so the interrupted work continues there.
 * @param ctx - plugin context that owns the listeners, the hold-off map and the owed wakes.
 * @param config - the row config, validated; its `failover` ladder drives the hops.
 * @param internals - non-serializable clock hook for tests.
 */
export declare function apply(ctx: Context, config?: Config, internals?: FailoverInternals): void;
//# sourceMappingURL=index.d.ts.map