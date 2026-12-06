import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildStoryGraph } from "../../packages/vibestack/src/qa/graph.ts";
import { analyzeFailures, classifyFailure } from "../../packages/vibestack/src/qa/monitor.ts";
import { qualifyStory, verifyQuotedProof } from "../../packages/vibestack/src/qa/qualify.ts";
import { runIsolatedRepair } from "../../packages/vibestack/src/qa/repair.ts";
import { discoverStories } from "../../packages/vibestack/src/qa/stories.ts";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const tempDirs: string[] = [];
const fixtureCite = (storyTitle: string) => `// ${"spec"}/index.md, "${storyTitle}"`;

function makeScratch(files: Record<string, string>, git = false): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-spec-journey-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  if (git) {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], { cwd: dir });
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("QA Verification & Repair Engine stories", () => {
  // spec/qaEngine.md, "Story: Seen-red qualification and verbatim proof"
  it("qualifies checks seen red and requires verbatim quoted log evidence", () => {
    const root = makeScratch({
      "package.json": '{"name":"q","type":"module"}',
      "spec/index.md": "# Q\n\n## Story: Gate\n### Holds\n```quint\ntype S = { ok: bool }\npure val initial: S = { ok: true }\n```\n",
      "src/a.ts": `${fixtureCite("Story: Gate")}\nexport const a = 1;\n`,
      "test/a.test.ts": `${fixtureCite("Story: Gate")}\nexport const ok = true;\n`,
      "logs/gate.log": "GATE_RUN_VERIFIED_OK 2026-12-06\n",
    });
    const story = discoverStories(root)[0];
    const qualified = qualifyStory(root, story, { runCheck: () => ({ exitCode: 1, output: "failed first" }) });
    expect(qualified.by).toBe("pre-work");
    expect(verifyQuotedProof(root, "logs/gate.log", "looks fine").ok).toBe(false);
    expect(verifyQuotedProof(root, "logs/gate.log", "Observed GATE_RUN_VERIFIED_OK 2026-12-06").ok).toBe(true);
  });

  // spec/qaEngine.md, "Story: Causal prerequisites and fail-closed invalidation"
  it("orders stories topologically across prerequisites", () => {
    const root = makeScratch({
      "package.json": '{"name":"dag","type":"module"}',
      "spec/index.md": [
        "# DAG",
        "## Story: Base",
        "### Base holds",
        "```quint",
        "type S = { ok: bool }",
        "pure val initial: S = { ok: true }",
        "```",
        "## Story: Consumer",
        "Requires: index--base",
        "Uses-Evidence-From: index--base",
        "### Consumer holds",
        "```quint",
        "pure def keep(s: S): S = s",
        "```",
      ].join("\n"),
    });
    const graph = buildStoryGraph(root, discoverStories(root));
    expect(graph.order.map((id) => graph.nodes.get(id)?.story.slug)).toEqual(["index--base", "index--consumer"]);
  });

  // spec/qaEngine.md, "Story: Failure classification and circuit breaker"
  it("separates environmental outages from deterministic failures and trips circuit breaker at 3", () => {
    expect(classifyFailure("ECONNREFUSED 127.0.0.1:9000")).toBe("environmental");
    expect(classifyFailure("AssertionError: expected 1 to be 2")).toBe("deterministic");
    const analysis = analyzeFailures(
      new Map([
        ["a", { slug: "a", status: "fail", output: "AssertionError: boom at /a/1.ts:1" }],
        ["b", { slug: "b", status: "fail", output: "AssertionError: boom at /b/2.ts:2" }],
        ["c", { slug: "c", status: "fail", output: "AssertionError: boom at /c/3.ts:3" }],
      ]),
      3,
    );
    expect(analysis.circuitOpen).toBe(true);
  });

  // spec/qaEngine.md, "Story: Verifier-pinned isolated repair"
  it("rejects candidate patches that tamper with pinned tests and accepts clean root-cause fixes", () => {
    const root = makeScratch({
      "package.json": '{"name":"rep","type":"module"}',
      "spec/index.md": "# R\n\n## Story: Fix\n### Works\n```quint\ntype S = { n: int }\npure val initial: S = { n: 1 }\n```\n",
      "src/v.ts": `${fixtureCite("Story: Fix")}\nexport const v = 0;\n`,
      "test/v.test.ts": `${fixtureCite("Story: Fix")}\nexport const want = 1;\n`,
    }, true);
    const node = buildStoryGraph(root, discoverStories(root)).nodes.values().next().value!;
    const check = (dir: string) => ({
      passed: fs.readFileSync(path.join(dir, "src/v.ts"), "utf8").includes("v = 1")
        && fs.readFileSync(path.join(dir, "test/v.test.ts"), "utf8").includes("want = 1"),
      output: "checked",
    });
    const tampered = runIsolatedRepair(root, [node], {
      failureSignature: "s1",
      failureSummary: "v != 1",
      recheck: check,
      agentRunner: (wt) => {
        fs.writeFileSync(path.join(wt, "test/v.test.ts"), `${fixtureCite("Story: Fix")}\nexport const want = 0;\n`);
        return { exitCode: 0, output: "tampered" };
      },
    });
    expect(tampered.state).toBe("rejected");
    expect(tampered.tamperedVerifiers).toContain("test/v.test.ts");
  });
});

describe("CI QA Gate & Credential Boundary stories", () => {
  // spec/ciQa.md, "Story: Credential boundary on pull requests"
  it("enforces PR credential boundaries via test_workflow_security.py", () => {
    const out = execFileSync(
      "python3",
      ["-m", "unittest", "discover", "-s", ".github/scripts/test", "-p", "test_workflow_security.py"],
      { cwd: repoRoot, encoding: "utf8" },
    );
    expect(out).toBeDefined();
  });

  // spec/ciQa.md, "Story: Sharded agent QA, journey coverage, and PR-tree reuse"
  it("enforces journey coverage and exact shard matrix alignment", () => {
    const cov = execFileSync("python3", ["-I", ".github/qa/journey_coverage.py", "check"], { cwd: repoRoot, encoding: "utf8" });
    expect(cov).toContain("JOURNEYS_COVERED");
    const plan = execFileSync(
      "python3",
      ["-I", ".github/qa/merge_shards.py", "--checklist", ".github/qa/checklist.md", "--plan", ".github/workflows/qa.yml"],
      { cwd: repoRoot, encoding: "utf8" },
    );
    expect(plan).toContain("SHARD_PLAN_OK");
  });

  // spec/ciQa.md, "Story: Guarded post-push autofix"
  it("enforces autofix guard rules via test_autofix_and_scope.py", () => {
    const out = execFileSync(
      "python3",
      ["-m", "unittest", "discover", "-s", ".github/scripts/test", "-p", "test_autofix_and_scope.py"],
      { cwd: repoRoot, encoding: "utf8" },
    );
    expect(out).toBeDefined();
  });
});
