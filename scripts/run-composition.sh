#!/usr/bin/env bash
# Run this bundle's composition test and its typecheck inside the harness checkout.
#
# The checkout is the only place where the harness packages resolve as source
# (`tsconfig.base.json` maps `@deepseek-ai/*` to each package's `src`), so this
# script mirrors `src/` and `tests/` into a temporary package directory there,
# runs the suite and the typecheck against it, and removes the mirror again.
# The mirror keeps this repo's layout, so the mirrored files are byte-identical
# to the ones committed here.
#
# Override the checkout path with DSH_CHECKOUT=/path/to/deepseek-harness.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
checkout="${DSH_CHECKOUT:-$(cd "$repo/../deepseek-harness" && pwd)}"
mirror="$checkout/packages/llm/dsh-model-failover"

if [[ "$mirror" != "$checkout/packages/llm/dsh-model-failover" ]]; then
  echo "unexpected mirror path: $mirror" >&2
  exit 1
fi
if [[ -e "$mirror" ]]; then
  echo "mirror path already exists, refusing to touch it: $mirror" >&2
  exit 1
fi
cleanup() { rm -rf "$mirror"; }
trap cleanup EXIT

mkdir -p "$mirror/src" "$mirror/tests"
cp "$repo/src/index.ts" "$mirror/src/index.ts"
cp "$repo/tests/composition.spec.ts" "$mirror/tests/composition.spec.ts"

cat > "$mirror/package.json" <<'MIRROR_JSON'
{
  "name": "@lathly/dsh-model-failover",
  "private": true,
  "type": "module"
}
MIRROR_JSON

cat > "$mirror/tsconfig.json" <<'MIRROR_TSCONFIG'
{
  "extends": "../../../tsconfig.base.json",
  "compilerOptions": {
    "rootDir": ".",
    "outDir": "build"
  },
  "include": [
    "src",
    "tests"
  ],
  "references": [
    { "path": "../../../vendor/cordis" },
    { "path": "../../../vendor/schemastery" },
    { "path": "../../core/agent" },
    { "path": "../../core/agent-loop" },
    { "path": "../../core/session" },
    { "path": "../../core/system-prompt" },
    { "path": "../../core/tool-registry-native" },
    { "path": "../../core/tools" },
    { "path": "../../llm/llm" },
    { "path": "../../llm/llm-retry" },
    { "path": "../../session/session-projection" },
    { "path": "../../util/brand" }
  ]
}
MIRROR_TSCONFIG

cd "$checkout"
pnpm exec vitest run packages/llm/dsh-model-failover/tests/composition.spec.ts
# Build mode, like the checkout's own package projects: the `@deepseek-ai/*` path
# mappings point at source, and with these references TypeScript uses each
# referenced project's declaration output instead of compiling the host graph here.
pnpm exec tsc -b packages/llm/dsh-model-failover/tsconfig.json

echo "composition test and typecheck passed against $checkout"
