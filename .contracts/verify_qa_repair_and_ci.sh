#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ -d "$HOME/.nvm/versions/node/v26.13.1/bin" ]; then
  export PATH="$HOME/.nvm/versions/node/v26.13.1/bin:$PATH"
fi
cd "$ROOT"

# 1. Verify all 4 unbrowse-core-style CI QA workflows exist
for wf in pr-check.yml pr-agent-checks.yml qa.yml staging-autofix.yml; do
  test -f ".github/workflows/$wf" || { echo "FAIL: missing .github/workflows/$wf"; exit 1; }
done

# 2. Run all CI QA checker & workflow security self-tests
python3 -m unittest discover -s .github/qa -p 'test_*.py' -v
python3 -m unittest discover -s .github/scripts/test -p 'test_*.py' -v

# 3. Run real journey coverage check and shard plan check
python3 -I .github/qa/journey_coverage.py check
python3 -I .github/qa/merge_shards.py --checklist .github/qa/checklist.md --plan .github/workflows/qa.yml
python3 -I .github/qa/merge_shards.py --checklist .github/qa/checklist.md --plan .github/workflows/pr-agent-checks.yml

# 4. Run real isolated verifier-pinned repair + monitor E2E test
pnpm --filter vibestack exec vitest run src/qa/test/repair-monitor.test.ts

# 5. Static quality gates on touched workspace
pnpm lint:js packages/vibestack
echo "PASS: qa-repair-and-ci verified (CI QA workflows, security+checker self-tests, isolated repair, lint)"
