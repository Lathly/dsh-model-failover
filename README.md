# @lathly/dsh-model-failover

A DSH plugin that moves a seat onto a different model route when the route it was
on has had enough. Without it, a provider that refuses to answer gets retried on the
same dead route until its own policy cap (five retries by default, and on a 2026-12-07
outage that meant six requests and 78 seconds) and the turn then ends: the retry
executor re-runs the attempt it already ran. With it, the provider's own retries still
run first, and what would have been the last failure becomes a hop — the seat records
another route and wakes itself, so the interrupted work continues somewhere that answers.

Built at the desk on 2026-12-07 for the household's own lanes, because "retries the
same model 5 times then gives up" is the behavior the household has been living with.

## Why the hop happens where it happens

Four facts from the harness source decide the shape of this plugin:

- A step's model selection is fixed at step preparation: `preStep` reads
  `this.model.current()` once (`packages/core/agent-loop/src/agent.ts:290`) and the
  retry loop inside `step()` re-prepares the request with that same
  `decision.selection` (`agent.ts:431`).
- The only action a listener may take on a failed request is `{ kind: 'retry' }`
  (`packages/core/agent/src/runtime-types.ts:149`), which means "run it again as
  you had it". Ask for it and you re-run the route that just failed.
- `agent.model.select()` replaces the selection for the *next* preparation and
  writes a durable `model/selection` record in the seat's own Session
  (`runtime-types.ts:57-73`, `packages/core/agent/src/model-selection.ts:115`). It
  does not touch the deployment default, so a hop never leaks to new sessions.
- A wake is delivered only at an idle boundary: `wakeDriver` drops it while a live
  driver is running, and a driver that died on an error claims no pending work
  (`agent.ts:231-240`, `agent.ts:270-282`, `agent.ts:399`).

So the plugin does two things, at the two boundaries that make them legal:

1. On `agent/request-error` — reached after `@deepseek-ai/dsh-llm-retry` has
   declined, because waterfall listeners run in registration order and this bundle
   mounts downstream of `@deepseek-ai/dsh-base` — it records the next ladder route
   with `agent.model.select()` and asks for no retry. The turn ends with the
   provider's own error.
2. On the `agent/status` transition to `idle` it queues the notice that wakes the
   driver, which is where the interrupted turn's input is picked up on the new lane.

## What it does and does not do

It does:

- Retry on the original route first. The provider's policy is untouched; this
  plugin only ever sees the attempts that policy declined.
- Never record the provider whose request just failed, even when the ladder starts
  there, and never record a provider it already moved to inside the same step.
- Hold a provider that failed off the ladder for `cooldownMs`, so two dead routes
  do not ping-pong a seat between them. When no rung is left, the work stops and
  the provider's error is what surfaces.
- Leave the hop reconstructable from the seat's log, using only event types the harness
  ships: the `model/selection` record the hop caused, and — with `redrive` on — the wake
  notice naming the route left, the route taken and the failure code. With `redrive`
  off the log shows the new route but not the failure behind it; the state file's
  `history` still names both. Which model ran which leg is the household's rule for a
  route change, and the ledger in `model-failover.json` is what makes it listable
  across sessions without opening one.

It does not:

- Rescue the request that failed. The turn ends with the provider's error; the hop
  changes the next request. That is a limit of the harness, not of this plugin.
- Hop on `MODEL_ROUTE_NOT_ALLOWED` by default. It is not in the default code set: a
  silent hop over a route the deployment refused would defeat the spawn allow-list
  and a QA gate's reserved weights. Add the code to `codes` if you want it moved.
- Change the deployment default route, and therefore what a *new* session picks.

## Config

Written on the row the deployment mounts this plugin on. All fields optional.

| Field | Default | Meaning |
| --- | --- | --- |
| `failover` | empty | The ladder: `provider`, `model`, optional `reasoningEffort`, in priority order. Empty means no opinion on any failure — the same behavior as not mounting the plugin. |
| `codes` | the harness's retryable set: `EMPTY_RESPONSE`, `INVALID_TOOL_ARGUMENTS`, `RATE_LIMIT`, `SERVER`, `TIMEOUT`, `TRANSPORT` | Failure codes that may trigger a hop. |
| `cooldownMs` | `300000` | How long a provider that failed stays off the ladder. |
| `redrive` | `true` | Queue the wake after a hop. Set `false` to record the route and let the next human message carry the work. |

The bundle's schema validates the row and fills those defaults. Every field is declared
volatile, so the plugin receives a reference per field and reads it when a failure arrives:
an edit of this row on a running host lands in the mounted instance without restarting the
row or the host.

```yaml
- update:
  - id: model-failover
    config:
      failover:
        - provider: bailian-tpp
          model: qwen3.8-flash
        - provider: freellmapi
          model: auto:default
```

## Mounting

`lib/` is committed, as in the sibling `@lathly` bundles, so a `github:` install
needs no build step.

1. Add the bundle to the profile: `"@lathly/dsh-model-failover": "github:Lathly/dsh-model-failover#v0.1.3"` in `profiles/web/package.json` dependencies, and `@lathly/dsh-model-failover` in `dsh.profile.bundles` **after** `@deepseek-ai/dsh-base`. Order is not something this plugin may lean on: cord runs a waterfall outermost-first in registration order (`vendor/cordis/src/events.ts:250-263`) and the live host mounted this bundle outermost on 2026-12-07, so the plugin asks the rest of the chain before it decides — which order they were mounted in changes nothing about what the provider's retry budget gets.
2. Write the ladder on a patch row. Host level reaches every seat, preset sessions
   included; a seat that wants a shorter ladder or none gets its own row inside its preset
   block.
3. Install, then restart the host once so the new bundle mounts. A ladder written later on
   the patch layer needs no restart of its own: the row is config, its fields are volatile
   references, and the loader commits new values into the mounted instance.
   `@deepseek-ai/*` resolves through the profile's `pnpm-workspace.yaml` overrides to this
   checkout, so the plugin never pulls a published copy — but it resolves to the checkout's
   **builds** (`lib/index.js`), while a source-launched host (`node --import tsx/esm
   apps/cli/src/bin.ts web`) runs the same packages from **`src`**. Measured 2026-12-07: a file
   in `profiles/web/node_modules` resolves `@deepseek-ai/dsh-session` to
   `packages/core/session/lib/index.js` whatever the cwd is, and its `Session` is not the
   `Session` the host constructed — `instanceof`, private members, and any helper that reaches a
   private member, such as `appendPluginRecord`, fail across that line with
   `Receiver must be an instance of class Session`. Plain exported functions
   (`createUserMessage`, config schemas) and instance methods on host-owned objects are safe,
   which is why this bundle uses only those.

## Reading a running instance

The web host writes its log to the terminal it started from, so this plugin also writes
`model-failover.json` under the DSH home (`DSH_HOME`, else `~/.dsh`) at mount and after each
hop: `mountedAt`, `pid`, the ladder as `provider/model` names, `codes`, `cooldownMs`, `redrive`,
`hops`, `history` — the `HISTORY_LIMIT` (20) most recent hops, newest first, each naming the
session id, the route left, the route taken, the code and the `turn:step` it failed in — and
`lastHop`, the newest entry. That file is how the desk answers "which ladder is this instance
holding" without restarting it; `pid` says which host process it describes, and `history` is the
one place to list a host's hops without opening a session log. It is a report, not a store: some
host rewrites it whole after each hop, and the ledger is kept in memory and capped, so a restart
empties it and `hops` starts from zero. A host that mounted the bundle with no ladder writes an
empty `ladder` list, which is what made the first outage test on 2026-12-07 read as if the plugin
were absent. Only one row per process should mount this plugin on a given path; a second row's
writes overwrite the first. A `hops` count that grows against your own turn numbers is the
cheapest live proof that the listener is consulted inside the host, and `lastHop`'s `turn:step`
is what ties one of those hops to a `model/selection` record in that seat's log.

## State on this rig

Pushed to `Lathly/dsh-model-failover` (public, `main`, tag `v0.1.4`), installed in
`profiles/web`, and mounted. The ladder the owner approved — `bailian-tpp/qwen3.8-flash` →
`basalt/Qwen3.8-Flash-Next-IQ3XXS` → `freellmapi/auto:default` — is a patch row in
`profiles/web/cordis.patch.yml`, and `pnpm dsh --profile web --dump-config` exits 0 with it
attached to the `model-failover` node.

Neither outage test on 2026-12-07 hopped, and the cause was this bundle's own config schema.
v0.1.0 exported a hand-written `~standard` whose `validate` returned the value itself. Cord's
`resolveConfig` reads `result.value` out of the standard-schema result
(`vendor/cordis/src/fiber.ts:83`), so what the mounted fiber was handed is `undefined`: an empty
ladder, in both hosts — the one that booted at 07:12 before the ladder row existed, and the one
that booted at 19:01:49 with the row already on disk. `pnpm dsh --profile web --dump-config`
printed the ladder in both cases, because a dump prints the composed row and not what the fiber
received: a row on a node is not evidence that a plugin read it. Both failed turns had the same
shape in the seat's log — six attempts 10.5 s apart, ~78 s from step start to `turn/end`,
`{"code":"TIMEOUT"}`, no `lathly/model-failover` row and no `model/selection` row. The second one
ran inside an outage the lane recorder clocked: down 20:20:41, reachable again 20:23:26, 165 s,
the first sample after recovery connecting in 0.48 s over the same direct path.

v0.1.1 swaps the hand-written validator for the bundle's own schema — the same path the
state-file test mounts through, which is why that test now pins the contract — and v0.1.2 makes
what an instance believes readable from disk. The host that booted at 20:30:55 wrote
`~/.dsh/model-failover.json` two seconds later naming all three rungs with `hops: 0`, so the
config half was settled before any behaviour was tested: this time the fiber really held the ladder.

**The behavioural test happened at 20:34 on the same night, on the owner's own chat, with a pulled
cable.** His message landed at 20:34:10, the step's single recorded attempt died 10.5 s later, and in
the same second the session logged the pair the whole design rests on — `model/selection` →
`bailian-tpp/qwen3.8-flash`, then `lathly/model-failover` → `{turn: 20, step: 1, from: basalt,
code: TIMEOUT, redriven: true}` — before `turn/end` carried the provider's `Request timed out.`. The
redrive notice arrived as two ordinary user rows (the notice, and the marker naming which turns
belonged to the old weights), and the next turn's replies stream from the cloud rung. The state file
now reads `hops: 1` with `lastHop` naming the same step. So the hook is consulted inside the real
host. It also caught a defect, and the ~11 s that turn cost the owner is the reason it matters: this
turn recorded one attempt and no `llm/retry` row where the 20:21 turn recorded six over ~78 s. This
bundle sits outermost in the host's `agent/request-error` waterfall, and v0.1.2 decided there without
awaiting `next()` — which vetoes `dsh-llm-retry` outright, so the hop fired on the provider's *first*
decline rather than after its retries, and the README's ordering claim was true of the test rig and
not of the host. v0.1.3 asks the chain first and hands its answer straight back when it asked for
another attempt, and the suite pins both mount orders. So the hop's timing is a number the profile
sets instead of an accident: `basalt` declares `retryPolicy.maxRetries: 1` (≈21 s), `bailian-tpp`
declares 3, and `freellmapi` keeps the default five as the ladder's last rung.

Not proven, and worth a quiet afternoon: whether a preset-level
patch row *replaces* or *merges* an array config — which is what decides whether `failover: []`
works as a per-seat opt-out. The runner-stop variant (`ssh infy` and
`systemctl --user stop basalt.service`) is also untested, and it is a different case rather than an
easier one: stopping the service leaves the host up, so the lane *refuses* and the code is
`TRANSPORT`, while a pulled cable takes the WireGuard path down with it, the lane goes quiet, and
every attempt comes back `TIMEOUT` — which is what the three live tests on 2026-12-07 exercised.

Two numbers the live test did not settle. Where the ~10.3 s per attempt comes from is not pinned to a
source line: `timeoutMs` is unset on all three routes, so it is inherited from the client library, and
the harness's own watchdog is `streamIdleTimeoutMs` — default 300 000 ms, and it only bites once a
stream is open and then goes quiet, which is the timer a slow summary on a loaded lane runs into and
not the one a dead lane reaches. A route pointed at a black-hole address would pin both that deadline
and a `TRANSPORT` hop in one experiment, and it needs nobody's cable.

A compaction timeout cannot cause a hop, which is worth writing down because it looks exactly like
one: `compaction-basic` summarizes through a direct one-shot `ctx.llm.stream()` call
(`packages/compaction/compaction-basic/src/index.ts:289`), not an agent step request, and
`agent/request-error` is dispatched only by the agent loop (`packages/core/agent-loop/src/agent.ts:530`).
A summary that times out is logged as `step compaction failed: …; continuing the turn` and its retries
come from that plugin's `maxOverflowRetries` (`:240-250`), not from the route's `retryPolicy` — so a
short local retry budget does not make compaction worse, and no hop can be blamed on a summary.

Start the lane recorder before any of it, and start it detached so it outlives both the host and
the session under test — as a harness background job it died with the 20:30:55 restart and had one
sample in when the pull came:

```bash
setsid nohup bash scripts/watch-lane.sh http://infy:8080/v1/models 10800 /tmp/failover-watch.log >/dev/null 2>&1 &
```

On the third test it clocked the outage but not in time to be the story's clock: `down` at 20:34:41,
`up` again at 20:35:07 — a ~26 s window — while the hop had fired at 20:34:21, twenty seconds before
the recorder noticed. Two causes, both fixed: the process had been restarted only 144 s earlier, and
one `curl` call held the loop for all of those 144 s, because `--max-time` does not bound the name
lookup and this box resolves `infy` through systemd-resolved rather than `/etc/hosts` — with the
forwarder unreachable, each probe waited on a dead resolver instead of on the lane. The script now
pins the hostname to its Tailscale address before the first probe and sends the old `host:port` as a
`Host` header, which measures `dns=0.000016s` and `total=0.0055s` a sample here, and it falls back
to the plain URL with a warning line if Tailscale has no answer. That outage is not a solo act
either: `infy:8080` carries the pocket lanes, so it waits for the owner to be home.

A hop cost a seat its whole history, and the cause was this bundle's own audit row. The lane quoted
above hopped at 20:34, and after the next host restart that conversation would not open:
`session "session-9a38916c…" contains event type "lathly/model-failover" (seq 3219) unknown to this
harness and not marked ignorable; refusing to interpret the log`. `KNOWN_SESSION_EVENT_TYPES`
(`packages/core/session/src/known-event-types.ts`) is a literal set the harness generates from its
own `SessionEventMap`, so augmenting that map from outside the checkout is a compile-time claim
only: a reader meeting a type it does not ship without `ignorable: true` must treat it as a required
event of a newer build and refuses the log
(`packages/session/session-persistence/src/storage-contract.ts:69-80`). The write path accepted it,
so the bundle looked healthy until the seat was reopened. It also cost more than that one seat: the
session-query index refuses a whole pass over a session it cannot read, so desk-wide session search
and every title in the sidebar answered `SESSION_QUERY_PERSISTENCE_FAILED` until the row was
repaired. The repair promoted that single envelope in place — seq 3219 to `plugin:model-failover/hop`
with `ignorable: true`, the harness's own promotion for an opaque record
(`session-format-v3-to-v4/src/extension-identities.ts:76`) — keeping seq, time and payload, and the
plaintext grew by the 21 bytes those two changes cost; the original file is at
`~/.dsh/backup/failover-record-20261207/`. Search and titles came back on the next index pass.

v0.1.4 writes no event type of its own. `appendPluginRecord` is the door the harness gives plugin
data and this bundle cannot use it from where it is installed, for the two-`Session` reason in the
mount note above: `SessionStore` exposes no record append, so the door is a module-private method on
the class that built the instance. The harness points the same way for a different reason —
`appendPluginRecord` is reserved for packages under `packages/experimental/`, whose `PluginRecordMap`
declarations the catalog is generated from (`packages/core/session/README.md`). What a bundle can own
is its own report file, so the hop's machine-readable trail moved there.

## Tests

```bash
bash scripts/run-composition.sh          # DSH_CHECKOUT=/path/to/deepseek-harness to point elsewhere
```

The script mirrors `src/` and `tests/` into a temporary package directory inside
the harness checkout (the only place where `@deepseek-ai/*` resolves as source),
runs `vitest` and `tsc -b` against the mirror, and removes it again. The mirrored
files are byte-identical to the ones committed here.

`tests/composition.spec.ts` boots a real composition — the LLM runtime, a session
store, the projections, the system prompt, the tool runtime, the agent loop, and
`dsh-llm-retry` mounted ahead of this plugin — with one scripted adapter registered
on two provider routes, and checks eleven things:

1. A dead route moves the seat to the next rung and the interrupted prompt continues
   there, with the new route recorded as a `model/selection` record and the wake notice
   naming the route left, the route taken and the code.
2. The provider that just failed is never the route recorded, even when it is rung one.
3. A provider that failed is held off, so a second dead route ends the work instead
   of cycling.
4. A code outside `codes` gets no opinion: no hop, no selection record, the turn
   fails as it does today.
5. An empty ladder behaves exactly like an unmounted plugin: one retry on the same
   route, then the turn ends.
6. Ordering: the provider's own retries run first; the hop happens only after they
   are exhausted.
7. A ladder written after this instance mounted takes effect: the plugin holds the
   reference, not the value it resolved at mount.
8. The instance reports the ladder it holds, and the hop it took with its session id, to
   its state file; mounting a row's content hands `apply` references rather than plain values.
9. The config gate is honest about its contract: a validator that returns the value instead of
   `{ value }` leaves the mounted plugin holding `undefined`, which is what v0.1.0 shipped.
10. Mounting this bundle ahead of the retry executor is not a licence to veto it: the provider still
    spends its policy, with `llm/retry` recorded between the attempts on the dead route and the hop
    after them — the order the live host actually mounted them in.
11. The seat's log ends up holding no event type the harness does not ship. This is the check
    v0.1.0 to v0.1.3 would have failed, and it is the only reason the defect above was caught
    offline rather than on someone's conversation.

## Layout

`src/index.ts` the plugin; `tests/composition.spec.ts` the composition test;
`scripts/run-composition.sh` how to run it on this rig; `scripts/watch-lane.sh` the lane
recorder for the live test; `cordis.patch.yml` the
bundle layer; `lib/` the committed build.
