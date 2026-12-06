# Vibestack Agent QA Checklist

Each shard runs against the single SHA-256-verified build archive from the `build` job.
Every check names the journey ID(s) it covers on a `Journeys:` line so `journey_coverage.py`
verifies 100% coverage mechanically.

## Checks

1. **Doctor & Formal Spec Proof Check**
   Run `vibestack doctor` and `vibestack check qa-spec --frozen` on the built package.
   Verify 0 unproved Dafny obligations and clean frozen lockfile check.
   Journeys: spec-proof-frozen.

2. **Causal Story Graph & Change-Scoped QA**
   Run `vibestack qa graph --json` and `vibestack qa status --json` on a fixture with `Requires:` and `Uses-Evidence-From:` edges.
   Confirm topological ordering, witness layer reporting, and `--strict-unmapped` fallback.
   Journeys: qa-story-cache-graph.

3. **Seen-Red Qualification & Proof-Gated Record**
   Run `vibestack qa qualify` against a control-mutable check and a vacuous check; verify vacuous is refused.
   Run `vibestack qa record --require-proof` with fabricated proof (must fail) and verbatim quoted log line (must pass).
   Journeys: qa-seen-red-proof-gate.

4. **Verifier-Pinned Isolated Auto-Repair & Tamper Rejection**
   Inject a deterministic bug in a scratch git repo and run `vibestack qa event --repair`.
   Verify a tampering candidate modifying a test/spec file is rejected (`verifier-tampered`) while a clean fix emits `candidate.patch` without mutating the working tree.
   Journeys: qa-isolated-repair-pinning.

5. **External Service Emulator Audit & Status**
   Run `vibestack emulate audit --json` and `vibestack emulate status --json` on a project with external calls and verify secret redaction.
   Journeys: emulate-audit-verify.

6. **Prompt-Time Spec Matching Hook**
   Invoke `vibestack hook prompt-match` with a related prompt and an unrelated prompt; confirm the defining spec file and line are injected only for related prompts.
   Journeys: hook-prompt-match.

7. **PreToolUse Agent Guard**
   Invoke `vibestack hook pre-tool` with an attempted write to `gen/index.ts`, `spec/lock.json`, and deletion of `test/app.test.ts`; confirm `deny`/`ask` verdicts.
   Journeys: hook-pre-tool-guard.

8. **Scoped Stop Hook & Outside-State Isolation**
   Exercise `vibestack hook post-tool` + `vibestack hook stop` on a `contract.tick` story (0 blocks) and a failing local story (holds once, releases on unchanged repeat).
   Journeys: hook-scoped-stop.

9. **Agentic Trajectory Harness Execution**
   Run `vibestack qa agentic --file` against a live or fixture scenario asserting tool selection, developer context, grounding, and turn/cost budgets.
   Journeys: qa-agentic-trajectory.

10. **CI Workflow Security & Autofix Guard**
    Run `test_workflow_security.py` and `autofix.py guard` verifying drafts/forks never get credentials and autofix blocks edits to protected files or skipped assertions.
    Journeys: ci-qa-security-boundary.

11. **Skill Frontmatter & Trigger Evals**
    Verify all `.agents/skills/*/SKILL.md` files pass frontmatter checks and `skill_trigger.py --key` computes a stable git-blob hash.
    Journeys: skill-trigger-evals.

12. **Project Scaffold & Studio Spec Load**
    Scaffold a scratch project from `template/` and confirm `vibestack check` and Studio spec parsing succeed cleanly.
    Journeys: scaffold-and-studio.

## Output format

Write `qa-verdict.json` (`{"pass": true|false, "checks": [{"n": 1, "result": "pass"|"fail"|"blocked", "note": "..."}]}`) and `qa-report.md`.
