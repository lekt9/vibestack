import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildStoryGraph } from "../graph.ts";
import { analyzeFailures, classifyFailure, dispatchQaEvent, failureSignature, watchQa } from "../monitor.ts";
import { runIsolatedRepair } from "../repair.ts";
import { discoverStories } from "../stories.ts";
import { cleanupTempProjects, createQaTempProject } from "./fixture-helper.ts";

const tempDirs: string[] = [];
const makeGitProject = (files: Record<string, string>) => createQaTempProject(tempDirs, "vibestack-repair-mon-", files, true);

afterEach(() => cleanupTempProjects(tempDirs));

describe("failure classification, monitor dispatch, and verifier-pinned isolated repair", () => {
  it("classifies environmental vs deterministic failures and trips circuit breaker at threshold", () => {
    expect(classifyFailure("Error: ECONNREFUSED 127.0.0.1:8080")).toBe("environmental");
    expect(classifyFailure("HTTP error 503 service unavailable")).toBe("environmental");
    expect(classifyFailure("AssertionError: expected 10 to equal 12")).toBe("deterministic");

    const sigA = failureSignature("AssertionError at /tmp/run-1/app.ts:42 id=0xdeadbeef");
    const sigB = failureSignature("AssertionError at /tmp/run-9/app.ts:99 id=0xcafebabe");
    expect(sigA).toBe(sigB);

    const results = new Map([
      ["s1", { slug: "s1", status: "fail" as const, output: "AssertionError: schema missing field id at /a/1.ts:10" }],
      ["s2", { slug: "s2", status: "fail" as const, output: "AssertionError: schema missing field id at /b/2.ts:20" }],
      ["s3", { slug: "s3", status: "fail" as const, output: "AssertionError: schema missing field id at /c/3.ts:30" }],
    ]);
    const analysis = analyzeFailures(results, 3);
    expect(analysis.circuitOpen).toBe(true);
    expect(analysis.systemic?.cause).toBe("same-failure");
    expect(analysis.systemic?.stories).toEqual(["s1", "s2", "s3"]);
  });

  it("blocks downstream dependents on prerequisite failure, retries flakes, and deduplicates event IDs", () => {
    const root = makeGitProject({
      "package.json": JSON.stringify({ name: "mon-fixture", type: "module" }),
      "spec/index.md": [
        "# Pipeline",
        "",
        "## Story: Schema",
        "On: schema.published",
        "### Schema valid",
        "```quint",
        "type S = { ok: bool }",
        "pure val initial: S = { ok: true }",
        "```",
        "",
        "## Story: Client SDK",
        "Requires: index--schema",
        "### Client matches schema",
        "```quint",
        "pure def keep(s: S): S = s",
        "```",
      ].join("\n"),
    });

    const called: string[] = [];
    const notifications: string[][] = [];
    const receipt1 = dispatchQaEvent(root, "schema.published", {
      deliveryId: "del-1",
      flakeRetries: 0,
      checkStory: (node) => {
        called.push(node.story.slug);
        return { passed: false, output: "AssertionError: schema missing id" };
      },
      onNotify: (slugs) => notifications.push([...slugs]),
    });

    expect(called).toEqual(["index--schema"]);
    expect(receipt1.statuses['spec/index.md, "Story: Schema"']).toBe("fail");
    expect(receipt1.statuses['spec/index.md, "Story: Client SDK"']).toBe("blocked");
    expect(notifications).toEqual([["index--schema"]]);

    // Redelivering the same deliveryId reuses the recorded receipt without rerunning checks.
    const receiptDup = dispatchQaEvent(root, "schema.published", {
      deliveryId: "del-1",
      checkStory: () => {
        throw new Error("must not rerun deduplicated delivery");
      },
    });
    expect(receiptDup.deduplicated).toBe(true);
    expect(receiptDup.statuses).toEqual(receipt1.statuses);

    // Flake retry passes on second attempt and records flaked story.
    let attempts = 0;
    const receiptFlake = dispatchQaEvent(root, "schema.published", {
      deliveryId: "del-2",
      flakeRetries: 1,
      checkStory: (node) => {
        if (node.story.slug === "index--schema") {
          attempts += 1;
          return attempts === 1
            ? { passed: false, output: "AssertionError: transient mismatch" }
            : { passed: true, output: "PASS" };
        }
        return { passed: true, output: "PASS" };
      },
    });
    expect(receiptFlake.ok).toBe(true);
    expect(receiptFlake.flaked).toEqual(['spec/index.md, "Story: Schema"']);
  });

  it("verifies clean repair patches in a second clean worktree, recalls with 0 model calls, rejects verifier tampering, and honors review-only", () => {
    const root = makeGitProject({
      "package.json": JSON.stringify({ name: "repair-fixture", type: "module" }),
      "spec/index.md": [
        "# Calc",
        "",
        "## Story: Add price",
        "Repair: recall",
        "### Returns 100",
        "```quint",
        "type S = { n: int }",
        "pure val initial: S = { n: 100 }",
        "```",
        "",
        "## Story: Breaking contract",
        "Repair: review-only",
        "### Never auto-repairs",
        "```quint",
        "pure def keep(s: S): S = s",
        "```",
      ].join("\n"),
      "src/calc.ts": '// spec/index.md, "Story: Add price"\nexport const price = 99;\n',
      "test/calc.test.ts": '// spec/index.md, "Story: Add price"\nexport const expected = 100;\n',
    });

    const stories = discoverStories(root);
    const graph = buildStoryGraph(root, stories);
    const addNode = graph.nodes.get('spec/index.md, "Story: Add price"')!;
    const reviewNode = graph.nodes.get('spec/index.md, "Story: Breaking contract"')!;

    const checkCalc = (dir: string) => {
      const src = fs.readFileSync(path.join(dir, "src/calc.ts"), "utf8");
      const test = fs.readFileSync(path.join(dir, "test/calc.test.ts"), "utf8");
      const expected = /expected = (\d+)/.exec(test)?.[1];
      const actual = /price = (\d+)/.exec(src)?.[1];
      return { passed: Boolean(expected && actual === expected), output: `actual=${actual} expected=${expected}` };
    };

    // 1. Review-only short-circuits without touching code or calling an agent.
    const reviewRes = runIsolatedRepair(root, [reviewNode], {
      failureSignature: "sig-rev",
      failureSummary: "breaking change",
      recheck: checkCalc,
      agentRunner: () => { throw new Error("must not call agent for review-only"); },
    });
    expect(reviewRes.state).toBe("review-required");
    expect(reviewRes.modelCalls).toBe(0);

    // 2. Tampering agent that weakens test/calc.test.ts instead of fixing src/calc.ts is REJECTED!
    const tamperRes = runIsolatedRepair(root, [addNode], {
      jobId: "tamper-job",
      failureSignature: "sig-calc",
      failureSummary: "actual=99 expected=100",
      recheck: checkCalc,
      agentRunner: (wtDir) => {
        fs.writeFileSync(path.join(wtDir, "test/calc.test.ts"), '// spec/index.md, "Story: Add price"\nexport const expected = 99;\n');
        return { exitCode: 0, output: "weakened test" };
      },
    });
    expect(tamperRes.state).toBe("rejected");
    expect(tamperRes.tamperedVerifiers).toContain("test/calc.test.ts");
    expect(tamperRes.reason).toContain("verifier-tampered");

    // 3. Legitimate agent fixes src/calc.ts -> verified in worktree #2, working tree stays untouched!
    const goodRes = runIsolatedRepair(root, [addNode], {
      jobId: "good-job",
      failureSignature: "sig-calc",
      failureSummary: "actual=99 expected=100",
      recheck: checkCalc,
      agentRunner: (wtDir) => {
        fs.writeFileSync(path.join(wtDir, "src/calc.ts"), '// spec/index.md, "Story: Add price"\nexport const price = 100;\n');
        return { exitCode: 0, output: "fixed src/calc.ts" };
      },
    });
    expect(goodRes.state).toBe("verified");
    expect(goodRes.method).toBe("agent");
    expect(goodRes.modelCalls).toBe(1);
    expect(goodRes.patchPath).toBe(".cache/qa/repairs/good-job/candidate.patch");
    // Original checkout stays untouched until the user applies the patch!
    expect(fs.readFileSync(path.join(root, "src/calc.ts"), "utf8")).toContain("price = 99");

    // 4. Recall replays the verified patch on the exact same failing state with ZERO model calls!
    const recallRes = runIsolatedRepair(root, [addNode], {
      jobId: "recall-job",
      failureSignature: "sig-calc",
      failureSummary: "actual=99 expected=100",
      recheck: checkCalc,
      agentRunner: () => { throw new Error("must not call agent on recall hit"); },
    });
    expect(recallRes.state).toBe("verified");
    expect(recallRes.method).toBe("recall");
    expect(recallRes.modelCalls).toBe(0);
  });

  it("watches tracked story files and dispatches files.changed on edit", async () => {
    const root = makeGitProject({
      "package.json": JSON.stringify({ name: "watch-fixture", type: "module" }),
      "spec/index.md": [
        "# Watch",
        "",
        "## Story: Live watcher",
        "### Watcher detects change",
        "```quint",
        "type S = { ok: bool }",
        "pure val initial: S = { ok: true }",
        "```",
      ].join("\n"),
      "src/live.ts": '// spec/index.md, "Story: Live watcher"\nexport const v = 1;\n',
    });

    const receipts = await watchQa(root, {
      intervalMs: 25,
      settleMs: 10,
      maxCycles: 2,
      checkStory: () => ({ passed: true, output: "PASS" }),
      onCycle: (cycle) => {
        if (cycle === 1) {
          fs.writeFileSync(path.join(root, "src/live.ts"), '// spec/index.md, "Story: Live watcher"\nexport const v = 2;\n');
        }
      },
    });
    expect(receipts).toHaveLength(1);
    expect(receipts[0].topic).toBe("files.changed");
    expect(receipts[0].ok).toBe(true);
  });
});
