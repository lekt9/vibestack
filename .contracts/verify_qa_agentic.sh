#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ -d "$HOME/.nvm/versions/node/v26.13.1/bin" ]; then
  export PATH="$HOME/.nvm/versions/node/v26.13.1/bin:$PATH"
fi
cd "$ROOT"

# Real headless agent trajectory verification via vibestack qa agentic + live agent test
pnpm --filter vibestack exec vitest run src/qa/test/agentic.test.ts
python3 -I .github/qa/agentic_e2e.py
echo "PASS: qa-agentic-trajectory verified (real agentic trajectory, hooks, grounding, budgets)"
