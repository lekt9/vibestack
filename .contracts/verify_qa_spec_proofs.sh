#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ -d "$HOME/.nvm/versions/node/v26.13.1/bin" ]; then
  export PATH="$HOME/.nvm/versions/node/v26.13.1/bin:$PATH"
fi
cd "$ROOT"

test -f qa-spec/spec/qaEngine.md || { echo "FAIL: qa-spec/spec/qaEngine.md missing"; exit 1; }
test -f qa-spec/spec/ciQa.md || { echo "FAIL: qa-spec/spec/ciQa.md missing"; exit 1; }

node packages/vibestack/src/spec.ts check qa-spec --frozen
echo "PASS: qa-spec-proofs verified (Quint + Dafny 4.11 + replay + tests + traces + frozen review)"
