---
name: ci-qa
description: "Build, sync, audit, and run a Vibestack app's unbrowse-core-style CI QA system (`vibestack ci qa`) and Contract-grade story QA (`vibestack qa qualify|graph|event|tick|watch|agentic`)."
---

# CI QA & Contract-Grade Story Verification

Vibestack generates and enforces an `unbrowse-core`-style CI QA system directly
from `spec/**/*.md` so stories, QA checklists, workflow shards, security
boundaries, and autofix guards cannot drift.

## Scaffold & Sync Commands

- Initialize workflows and `.github/qa/` registries from `spec/**/*.md`:
  `pnpm exec vibestack ci qa init [--shards N] [--base-branch main,staging] [--agent codex|claude]`
- Re-sync after adding or changing `## Story:` entries (preserves `waived` / `waiverReason` and `source: "custom"` journeys):
  `pnpm exec vibestack ci qa sync`
- Fail CI if `spec/**/*.md` drifted from `.github/qa/` or workflow shard matrices:
  `pnpm exec vibestack ci qa sync --check --json`

## Mechanical CI Gates

- **100% story-to-journey coverage**: `pnpm exec vibestack ci qa coverage --json`
- **Workflow security & trust boundaries**: `pnpm exec vibestack ci qa audit-workflows --json`
  - `pr-check.yml` stays read-only with zero secrets.
  - `pr-agent-checks.yml` enforces same-repo + non-draft checks before model credentials.
  - `qa.yml` never triggers on `pull_request` and verifies build tarballs with `sha256sum`.
  - `staging-autofix.yml` triggers only on `workflow_run` / `workflow_dispatch` and runs `autofix-guard`.
  - No inline `${{ github.event.* }}` interpolation in `run:` blocks.
- **Shard plan & strict merge (zero omissions/duplicates)**:
  - Plan check: `pnpm exec vibestack ci qa merge-shards --checklist .github/qa/checklist.md --plan .github/workflows/qa.yml --plan .github/workflows/pr-agent-checks.yml --json`
  - Result merge: `pnpm exec vibestack ci qa merge-shards --checklist .github/qa/checklist.md --results .cache/qa/shards --out .cache/qa/report.md --json`
- **Docs-only scope skip**: `pnpm exec vibestack ci qa scope --base <sha> --head <sha> --json`
- **PR-to-push tree reuse**: `pnpm exec vibestack ci qa passed-on-pr --tree <tree-sha> --prs <file.json> --json`
- **Autofix guard**: `pnpm exec vibestack ci qa autofix-guard --branch <ref> --open-prs <n> [--diff-file <path>] --json`
- **Model-free app journey**: `pnpm exec vibestack ci qa run-journey --file .github/qa/app-journey.json --json`
- **Skill & prompt-match trigger evals**: `pnpm exec vibestack ci qa skill-evals --file .github/qa/skill-evals.json --json` (or `--key` for cache key)

## Contract-Grade Story QA & Hooks

- **Seen-red qualification**: `pnpm exec vibestack qa qualify --story <slug> [--control "<mutation>"]`
- **Verbatim proof-gated record**: `pnpm exec vibestack qa record --story <slug> --status pass --evidence <log> --proof "<verbatim line>" --require-proof`
- **Causal dependency DAG**: `pnpm exec vibestack qa graph --json`
- **Event / tick / watch with isolated verifier-pinned repair**: `pnpm exec vibestack qa event <topic> --id <delivery-id> [--repair]`, `qa tick`, `qa watch`
- **Headless agent trajectory E2E**: `pnpm exec vibestack qa agentic --file .github/qa/agentic-scenarios.json --json`
- **Cross-host hooks (Claude Code, Codex, Antigravity)**: `vibestack hook pre-tool|prompt-match|post-tool|stop`
