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
import type { Context, Volatile } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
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
 * The row config as a deployment writes it: `failover` is the ladder walked when
 * a provider's own retry policy is done. Omit it, or leave it empty, and the plugin
 * has no opinion on any failure: the same behavior as not mounting it.
 */
export interface RawConfig {
    /** Routes to move onto, in priority order. The provider whose request just failed is never one of them. */
    failover?: readonly FailoverRoute[];
    /** Failure codes that may trigger a hop. Defaults to the harness's retryable set. */
    codes?: readonly string[];
    /** How long a provider that failed stays off the ladder. Defaults to 300000 ms. */
    cooldownMs?: number;
    /** Queue the notice that wakes the driver after a hop. Defaults to true. */
    redrive?: boolean;
}
/**
 * Plugin config as the composition hands it to this plugin: stable references, one
 * per field, read with `get()` whenever a failure arrives.
 */
export interface Config {
    /** Routes to move onto, in priority order. The provider whose request just failed is never one of them. */
    failover: Volatile<readonly FailoverRoute[]>;
    /** Failure codes that may trigger a hop. */
    codes: Volatile<readonly string[]>;
    /** How long a provider that failed stays off the ladder, in milliseconds. */
    cooldownMs: Volatile<number>;
    /** Whether a hop queues the notice that wakes the driver. */
    redrive: Volatile<boolean>;
}
/** Codes that move a seat by default: the harness's own retryable set. */
export declare const DEFAULT_CODES: readonly string[];
/** Default hold-off for a provider that just failed, in milliseconds. */
export declare const DEFAULT_COOLDOWN_MS = 300000;
/** File under the DSH home where a mounted instance reports the config it holds. */
export declare const STATE_FILENAME = "model-failover.json";
/** How many hops the state file keeps in `history`, newest first. */
export declare const HISTORY_LIMIT = 20;
/** One hop, as the instance's own ledger and its state file hold it. */
export interface FailoverHop {
    /** ISO time of the hop. */
    at: string;
    /** Session whose Agent moved. */
    session: string;
    /** Provider route whose request failed and which the Agent left. */
    from: string;
    /** Route recorded for the Agent's next step, as `provider/model`. */
    to: string;
    /** Failure code that triggered the hop. */
    code: string;
    /** `turn:step` the failed request belonged to. */
    step: string;
    /** Whether a driver wake was owed at the next idle boundary. */
    redriven: boolean;
}
/** Non-serializable hooks that keep timing and the state file deterministic in tests. */
export interface FailoverInternals {
    /** Clock in epoch milliseconds used for provider hold-off and state timestamps. Defaults to `Date.now`. */
    now?: () => number;
    /** Where the instance reports the config it holds. Defaults to `model-failover.json` under `DSH_HOME` or `~/.dsh`. */
    stateFile?: string;
}
/** Standard-schema validator the composition applies to the row config at load. */
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    failover: z<NoInfer<({
        provider?: string | null;
        model?: string | null;
        reasoningEffort?: string | null;
    } & import("@deepseek-ai/cosmokit").Dict)[]>, NoInfer<Schemastery.ObjectT<NoInfer<{
        provider: z<string, string, "defined">;
        model: z<string, string, "defined">;
        reasoningEffort: z<string, string, "plain">;
    }>>[]>, "volatile-defined">;
    codes: z<NoInfer<string[]>, NoInfer<string[]>, "volatile-defined">;
    cooldownMs: z<number, number, "volatile-defined">;
    redrive: z<boolean, boolean, "volatile-defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    failover: z<NoInfer<({
        provider?: string | null;
        model?: string | null;
        reasoningEffort?: string | null;
    } & import("@deepseek-ai/cosmokit").Dict)[]>, NoInfer<Schemastery.ObjectT<NoInfer<{
        provider: z<string, string, "defined">;
        model: z<string, string, "defined">;
        reasoningEffort: z<string, string, "plain">;
    }>>[]>, "volatile-defined">;
    codes: z<NoInfer<string[]>, NoInfer<string[]>, "volatile-defined">;
    cooldownMs: z<number, number, "volatile-defined">;
    redrive: z<boolean, boolean, "volatile-defined">;
}>>, "plain">;
/**
 * Move a seat onto the next ladder route when its provider's retry policy declines
 * an attempt, and wake it at the idle boundary so the interrupted work continues there.
 * @param ctx - plugin context that owns the listeners, the hold-off map and the owed wakes.
 * @param config - the row config as resolved references; the ladder is read from them per failure.
 * @param internals - non-serializable clock and state-file hooks for tests.
 */
export declare function apply(ctx: Context, config: Config, internals?: FailoverInternals): void;
//# sourceMappingURL=index.d.ts.map