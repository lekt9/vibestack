#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ -d "$HOME/.nvm/versions/node/v26.13.1/bin" ]; then
  export PATH="$HOME/.nvm/versions/node/v26.13.1/bin:$PATH"
fi
cd "$ROOT"

grep -q "alwaysGateRequiresSpecSynced" qa-spec/spec/ciQa.md
grep -q "specSynced" qa-spec/spec/ciQa.md
node packages/vibestack/src/spec.ts check qa-spec --frozen
echo "PASS: qa-ci-spec-sync verified (ciQa specSynced + alwaysGateRequiresSpecSynced proved in Dafny)"
