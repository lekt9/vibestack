#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ -d "$HOME/.nvm/versions/node/v26.13.1/bin" ]; then
  export PATH="$HOME/.nvm/versions/node/v26.13.1/bin:$PATH"
fi
cd "$ROOT"

pnpm --filter vibestack build
pnpm --filter vibestack typecheck
pnpm --filter vibestack exec vitest run src/qa/test/qa.test.ts src/qa/test/contract-qa.test.ts src/qa/test/hooks.test.ts

HELP="$(node packages/vibestack/src/spec.ts qa --help)"
for sub in qualify graph agentic event watch tick; do
  echo "$HELP" | grep -q "$sub" || { echo "FAIL: vibestack qa --help missing subcommand: $sub"; exit 1; }
done

echo "PASS: qa-engine-cli verified (build, typecheck, QA+hooks vitest, CLI surface)"
