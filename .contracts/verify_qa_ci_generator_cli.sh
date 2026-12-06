#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ -d "$HOME/.nvm/versions/node/v26.13.1/bin" ]; then
  export PATH="$HOME/.nvm/versions/node/v26.13.1/bin:$PATH"
fi
cd "$ROOT"

pnpm --filter vibestack build
pnpm --filter vibestack typecheck
pnpm --filter vibestack exec vitest run src/qa/test/ci-builder.test.ts
pnpm --filter vibestack exec vitest run --config vitest.targets.config.ts src/targets/test/doctor-upgrade.test.ts
pnpm lint:js packages/vibestack
pnpm exec jscpd packages/vibestack/src/qa packages/create-vibestack/src
pnpm exec madge --circular packages/vibestack/src/qa packages/vibestack/src/hooks.ts
echo "PASS: qa-ci-generator-cli verified (vibestack ci qa init/sync/gates + unit tests + zero-clone lint)"
