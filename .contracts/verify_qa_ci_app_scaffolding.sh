#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ -d "$HOME/.nvm/versions/node/v26.13.1/bin" ]; then
  export PATH="$HOME/.nvm/versions/node/v26.13.1/bin:$PATH"
fi
cd "$ROOT"

pnpm --filter vibestack build
pnpm --filter create-vibestack build
pnpm --filter create-vibestack typecheck
pnpm --filter create-vibestack test
node packages/vibestack/dist/spec.js ci qa sync --check --json template
node packages/vibestack/dist/spec.js ci qa coverage --json template
node packages/vibestack/dist/spec.js ci qa audit-workflows --json template
node packages/vibestack/dist/spec.js ci qa merge-shards --plan template/.github/workflows/qa.yml --plan template/.github/workflows/pr-agent-checks.yml --checklist template/.github/qa/checklist.md --json
test -f packages/vibestack/assets/skills/ci-qa/SKILL.md
pnpm lint:js packages/create-vibestack
echo "PASS: qa-ci-app-scaffolding verified (template + create-vibestack + init + bundled ci-qa skill)"
