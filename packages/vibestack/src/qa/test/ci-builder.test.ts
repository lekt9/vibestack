import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupTempProjects, createQaTempProject } from "./fixture-helper.ts";
import { runCiQaCommand } from "../ci-cli.ts";
import { scaffoldCiQa, syncCiQa } from "../ci-gen.ts";
import {
  auditCiWorkflows,
  checkJourneyCoverage,
  checkPassedOnPr,
  computeCiScope,
  evaluateAutofixGuard,
  mergeShardResults,
  runAppJourney,
  runShardExecution,
  runSkillEvals,
  verifyShardPlan,
} from "../ci-gate.ts";

const tempDirs: string[] = [];

afterEach(() => cleanupTempProjects(tempDirs));

describe("vibestack ci qa builder and runtime gates", () => {
  it("scaffolds workflows + .github/qa from spec stories, audits security, detects spec drift, and preserves waivers on sync", () => {
    const root = createQaTempProject(tempDirs, "vibestack-ci-builder-", {
      "package.json": JSON.stringify({ name: "demo-app", type: "module", scripts: { build: "echo built", check: "echo checked" } }),
      "pnpm-workspace.yaml": "packages:\n  - '.'\n",
      "spec/checkout.md": [
        "# Checkout",
        "",
        "## Story: Guest checkout",
        "Visitors complete guest checkout cleanly.",
        "### Order balance holds",
        "```quint",
        "type Order = { total: int }",
        "pure val initial: Order = { total: 0 }",
        "```",
        "",
        "## Story: Refund receipt",
        "Requires: checkout--guest-checkout",
        "Refunds emit a receipt.",
        "### Refund holds",
        "```quint",
        "pure def keep(o: Order): Order = o",
        "```",
      ].join("\n"),
      ".agents/skills/ci-qa/SKILL.md": "---\nname: ci-qa\ndescription: CI QA\n---\n",
    }, true);

    const first = scaffoldCiQa(root, { shards: 2 });
    expect(first.ok).toBe(true);
    expect(first.shards).toBe(2);
    expect(first.written).toContain(".github/workflows/pr-check.yml");
    expect(first.written).toContain(".github/workflows/pr-agent-checks.yml");
    expect(first.written).toContain(".github/workflows/qa.yml");
    expect(first.written).toContain(".github/workflows/staging-autofix.yml");
    expect(first.written).toContain(".github/qa/journeys.json");
    expect(first.written).toContain(".github/qa/checklist.md");

    // Idempotent second call
    const second = scaffoldCiQa(root, { ifMissingOnly: true });
    expect(second.written).toEqual([]);

    // Workflow security audit, coverage, shard plan, and sync --check all pass
    const audit = auditCiWorkflows(root);
    expect(audit.ok).toBe(true);
    expect(audit.auditedFiles).toHaveLength(4);

    const cov = checkJourneyCoverage(root);
    expect(cov.ok).toBe(true);
    expect(cov.totalStories).toBe(2);
    expect(cov.walked).toBe(4);
    expect(cov.waived).toBe(0);

    const plan = verifyShardPlan(
      path.join(root, ".github/qa/checklist.md"),
      [
        path.join(root, ".github/workflows/qa.yml"),
        path.join(root, ".github/workflows/pr-agent-checks.yml"),
      ],
    );
    expect(plan.ok).toBe(true);
    expect(plan.shards).toBe(2);
    expect(plan.checks).toBe(4);

    expect(syncCiQa(root, { checkOnly: true }).ok).toBe(true);

    // Run both shards and merge strictly
    const shardDir = path.join(root, ".cache/qa/shards");
    runShardExecution(root, 1, 2, path.join(root, ".github/qa/checklist.md"), path.join(shardDir, "shard-1.json"));
    runShardExecution(root, 2, 2, path.join(root, ".github/qa/checklist.md"), path.join(shardDir, "shard-2.json"));
    const merged = mergeShardResults(path.join(root, ".github/qa/checklist.md"), shardDir, path.join(root, ".cache/qa/report.md"));
    expect(merged.ok).toBe(true);
    expect(merged.passedCount).toBe(4);

    // Missing shard fails merge strictly
    fs.unlinkSync(path.join(shardDir, "shard-2.json"));
    const incomplete = mergeShardResults(path.join(root, ".github/qa/checklist.md"), shardDir);
    expect(incomplete.ok).toBe(false);
    expect(incomplete.missingChecks.length).toBeGreaterThan(0);

    // Skill trigger evals + deterministic cache key
    const skills = runSkillEvals(root);
    expect(skills.ok).toBe(true);
    expect(skills.key).toMatch(/^passed-skill-triggers-[a-f0-9]{64}$/);

    // Waive one journey, add a brand new story -> sync --check catches drift, sync fixes it while preserving waiver
    const jPath = path.join(root, ".github/qa/journeys.json");
    const jDoc = JSON.parse(fs.readFileSync(jPath, "utf8")) as { journeys: Array<Record<string, unknown>> };
    const refund = jDoc.journeys.find((j) => j.id === "checkout--refund-receipt")!;
    refund.waived = true;
    refund.waiverReason = "covered by payment emulator";
    fs.writeFileSync(jPath, `${JSON.stringify(jDoc, null, 2)}\n`);

    fs.appendFileSync(
      path.join(root, "spec/checkout.md"),
      "\n## Story: Invoice export\nExports invoice PDF.\n### Invoice holds\n```quint\npure def invOk(o: Order): Order = o\n```\n",
    );
    const drift = syncCiQa(root, { checkOnly: true });
    expect(drift.ok).toBe(false);
    expect(drift.drifted).toContain(".github/qa/journeys.json");
    expect(checkJourneyCoverage(root).ok).toBe(false);

    const synced = syncCiQa(root);
    expect(synced.ok).toBe(true);
    const covAfter = checkJourneyCoverage(root);
    expect(covAfter.ok).toBe(true);
    expect(covAfter.waived).toBe(1);
    expect(covAfter.totalStories).toBe(3);
  });

  it("rejects insecure workflow regressions, classifies CI scope, evaluates PR reuse and autofix guards, and runs CLI journey", () => {
    const root = createQaTempProject(tempDirs, "vibestack-ci-rust-", {
      "Cargo.toml": '[package]\nname = "rust-demo"\nversion = "0.1.0"\n',
      "spec/ledger.md": "# Ledger\n\n## Story: Post entry\n### Holds\n```quint\ntype L = { n: int }\npure val initial: L = { n: 0 }\n```\n",
    }, true);

    const outLines: string[] = [];
    const code = runCiQaCommand(root, ["init", "--shards", "2", "--json"], {
      stdout: (text) => outLines.push(text),
    });
    expect(code).toBe(0);
    const initJson = JSON.parse(outLines.join("")) as { ok: boolean; shards: number };
    expect(initJson.ok).toBe(true);
    expect(initJson.shards).toBe(2);

    // Non-JS project runs `vibestack` directly (not pnpm exec)
    const prCheck = fs.readFileSync(path.join(root, ".github/workflows/pr-check.yml"), "utf8");
    expect(prCheck).not.toContain("pnpm exec vibestack");
    expect(prCheck).toContain("vibestack ci qa audit-workflows --json");

    // Tamper with pr-check.yml to add secrets + inline interpolation -> audit must catch both
    fs.writeFileSync(
      path.join(root, ".github/workflows/pr-check.yml"),
      `${prCheck}\n      - run: echo \${{ github.event.pull_request.title }} \${{ secrets.API_KEY }}\n`,
    );
    const badAudit = auditCiWorkflows(root);
    expect(badAudit.ok).toBe(false);
    expect(badAudit.violations.some((v) => v.includes("secrets.*"))).toBe(true);
    expect(badAudit.violations.some((v) => v.includes("github.event"))).toBe(true);

    // Scope classification
    expect(computeCiScope(["README.md", "docs/guide.md"]).runQa).toBe(false);
    expect(computeCiScope(["spec/ledger.md"]).runQa).toBe(true);
    expect(computeCiScope(["README.md"], true).runQa).toBe(true);

    // PR-to-push reuse
    expect(checkPassedOnPr("abc123", [{ number: 42, treeSha: "abc123", sameRepo: true, prCheckPassed: true, prAgentChecksPassed: true }]).skip).toBe(true);
    expect(checkPassedOnPr("abc123", [{ number: 42, treeSha: "abc123", sameRepo: false, prCheckPassed: true, prAgentChecksPassed: true }]).skip).toBe(false);

    // Autofix guard
    expect(evaluateAutofixGuard({ branch: "staging", openAutofixPrs: 0 }).allowed).toBe(true);
    expect(evaluateAutofixGuard({ branch: "autofix/qa-1", openAutofixPrs: 0 }).allowed).toBe(false);
    expect(evaluateAutofixGuard({ branch: "staging", openAutofixPrs: 0, failureClass: "environmental" }).allowed).toBe(false);
    expect(evaluateAutofixGuard({ branch: "staging", openAutofixPrs: 0, circuitOpen: true }).allowed).toBe(false);
    expect(evaluateAutofixGuard({ branch: "staging", openAutofixPrs: 0, changedFiles: [".github/workflows/qa.yml"] }).allowed).toBe(false);
    expect(evaluateAutofixGuard({ branch: "staging", openAutofixPrs: 0, diffText: "+  it.skip('broken', () => {})\n" }).allowed).toBe(false);

    // Restore clean workflow and run app journey using local spec.ts CLI override
    scaffoldCiQa(root, { force: true, shards: 2 });
    const specCli = path.resolve(import.meta.dirname, "../../spec.ts");
    const journey = runAppJourney(
      root,
      path.join(root, ".github/qa/app-journey.json"),
      path.join(root, ".cache/qa/journey"),
      [process.execPath, specCli],
    );
    expect(journey.ok).toBe(true);
    expect(journey.passedSteps).toBe(journey.totalSteps);
  });
});
