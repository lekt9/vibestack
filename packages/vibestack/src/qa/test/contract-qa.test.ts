import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runQaCommand } from "../cli.ts";
import { planQa } from "../cache.ts";
import {
  buildStoryGraph,
  composeEvidenceFingerprint,
  formatStoryGraph,
  selectAffectedClosure,
} from "../graph.ts";
import { qualifyStory, verifyQuotedProof } from "../qualify.ts";
import { discoverStories } from "../stories.ts";
import { cleanupTempProjects, createQaTempProject } from "./fixture-helper.ts";

const tempDirs: string[] = [];
const makeFixture = (files: Record<string, string>) => createQaTempProject(tempDirs, "vibestack-contract-qa-", files);

afterEach(() => cleanupTempProjects(tempDirs));

describe("contract-grade QA graph, witnesses, qualification, and proof gating", () => {
  it("builds causal dependency DAG, detects cycles, propagates evidence hashes, and checks multi-layer witnesses", () => {
    const root = makeFixture({
      "package.json": JSON.stringify({ name: "dag-fixture", type: "module" }),
      "spec/index.md": [
        "# App",
        "",
        "## Story: Auth session",
        "Surfaces: source, execution",
        "On: auth.updated",
        "",
        "### Session is created",
        "```quint",
        "type S = { ok: bool }",
        "pure val initial: S = { ok: true }",
        "```",
        "",
        "## Story: Checkout flow",
        "Requires: index--auth-session",
        "Uses-Evidence-From: index--auth-session",
        "Surfaces: source, behavioral, surface",
        "Repair: review-only",
        "",
        "### Checkout succeeds",
        "```quint",
        "pure def keep(s: S): S = s",
        "```",
      ].join("\n"),
      "test/auth.test.ts": '// spec/index.md, "Story: Auth session"\nexport const a = 1;\n',
      "test/qa/auth.qa.test.ts": '// spec/index.md, "Story: Auth session"\nexport const b = 1;\n',
      "test/checkout.test.ts": '// spec/index.md, "Story: Checkout flow"\nexport const c = 1;\n',
    });

    const stories = discoverStories(root);
    const graph = buildStoryGraph(root, stories);
    expect(graph.order).toEqual([
      'spec/index.md, "Story: Auth session"',
      'spec/index.md, "Story: Checkout flow"',
    ]);

    const authNode = graph.nodes.get(graph.order[0])!;
    const checkoutNode = graph.nodes.get(graph.order[1])!;
    expect(authNode.witnesses.complete).toBe(true);
    expect(checkoutNode.witnesses.complete).toBe(false);
    expect(checkoutNode.witnesses.missing).toEqual(["behavioral", "surface"]);
    expect(checkoutNode.meta.repair).toEqual({ kind: "review-only" });

    const closure = selectAffectedClosure(graph, [authNode.story.id]);
    expect(closure).toEqual(graph.order);

    const fp1 = composeEvidenceFingerprint("base", checkoutNode.evidenceSources, new Map([[authNode.story.id, "hash-1"]]));
    const fp2 = composeEvidenceFingerprint("base", checkoutNode.evidenceSources, new Map([[authNode.story.id, "hash-2"]]));
    expect(fp1).not.toBe(fp2);
    expect(formatStoryGraph(graph)).toContain("index--checkout-flow <- index--auth-session");
  });

  it("rejects dependency cycles cleanly", () => {
    const root = makeFixture({
      "package.json": JSON.stringify({ name: "cycle-fixture", type: "module" }),
      "spec/index.md": [
        "# Cycle",
        "",
        "## Story: Alpha",
        "Requires: index--beta",
        "### Rule A",
        "```quint",
        "type S = { n: int }",
        "pure val initial: S = { n: 0 }",
        "```",
        "",
        "## Story: Beta",
        "Requires: index--alpha",
        "### Rule B",
        "```quint",
        "pure def inc(s: S): S = { n: s.n + 1 }",
        "```",
      ].join("\n"),
    });
    const stories = discoverStories(root);
    expect(() => buildStoryGraph(root, stories)).toThrow(/cycle/i);
  });

  it("enforces seen-red qualification via pre-work, control mutation, empty-world, and rejects vacuous checks", () => {
    const root = makeFixture({
      "package.json": JSON.stringify({ name: "qualify-fixture", type: "module" }),
      "spec/index.md": [
        "# Qualify",
        "",
        "## Story: Compute total",
        "### Total works",
        "```quint",
        "type S = { n: int }",
        "pure val initial: S = { n: 0 }",
        "```",
      ].join("\n"),
      "src/total.ts": '// spec/index.md, "Story: Compute total"\nexport const total = () => 42;\n',
      "test/total.test.ts": '// spec/index.md, "Story: Compute total"\nexport const ok = true;\n',
    });

    const story = discoverStories(root)[0];

    // 1. Pre-work failure qualifies immediately.
    const pre = qualifyStory(root, story, {
      runCheck: () => ({ exitCode: 1, output: "AssertionError: expected 42" }),
    });
    expect(pre.by).toBe("pre-work");

    // 2. Control mutation qualifies in throwaway scratch copy without touching original src/total.ts.
    const viaControl = qualifyStory(root, story, {
      control: "printf '' > src/total.ts",
      runCheck: (cwd) => {
        const body = fs.readFileSync(path.join(cwd, "src/total.ts"), "utf8");
        return body.includes("42")
          ? { exitCode: 0, output: "PASS total=42" }
          : { exitCode: 1, output: "FAIL missing 42" };
      },
    });
    expect(viaControl.by).toBe("control");
    expect(fs.readFileSync(path.join(root, "src/total.ts"), "utf8")).toContain("42");

    // 3. Empty-world automatically empties srcFiles in scratch copy.
    const viaEmpty = qualifyStory(root, story, {
      runCheck: (cwd) => {
        const body = fs.readFileSync(path.join(cwd, "src/total.ts"), "utf8");
        return body.length > 0 ? { exitCode: 0, output: "ok" } : { exitCode: 1, output: "empty src" };
      },
    });
    expect(viaEmpty.by).toBe("empty-world");
    expect(viaEmpty.emptied).toBe(1);

    // 4. Vacuous check that always exits 0 is rejected.
    expect(() =>
      qualifyStory(root, story, {
        runCheck: () => ({ exitCode: 0, output: "always green" }),
      })).toThrow(/has not been seen to fail/i);
  });

  it("requires verbatim quoted evidence for proof-gated qa record and rejects error-bearing bundles", async () => {
    const root = makeFixture({
      "package.json": JSON.stringify({ name: "proof-fixture", type: "module" }),
      "spec/index.md": [
        "# Proof",
        "",
        "## Story: Render invoice",
        "### Invoice renders",
        "```quint",
        "type S = { ok: bool }",
        "pure val initial: S = { ok: true }",
        "```",
      ].join("\n"),
      "logs/invoice.log": "START run\nINVOICE_RENDER_OK total=125.00 currency=USD\nDONE\n",
      "logs/bad-bundle.json": JSON.stringify({
        storyId: 'spec/index.md, "Story: Render invoice"',
        status: "pass",
        timestamp: "2026-12-06T00:00:00Z",
        consoleErrors: [{ text: "TypeError: undefined is not a function" }],
        pageErrors: [],
        failedRequests: [],
        overflowFindings: [],
      }),
    });

    expect(verifyQuotedProof(root, "logs/invoice.log", "looks good").ok).toBe(false);
    expect(verifyQuotedProof(root, "logs/bad-bundle.json", '"status": "pass"').ok).toBe(false);

    const good = verifyQuotedProof(
      root,
      "logs/invoice.log",
      "Verified: INVOICE_RENDER_OK total=125.00 currency=USD",
    );
    expect(good.ok).toBe(true);
    expect(good.matchedLine).toBe("INVOICE_RENDER_OK total=125.00 currency=USD");

    let stdout = "";
    const capture = { stdout: (t: string) => { stdout += t; }, stderr: () => {} };

    // --require-proof fails without --proof/--evidence
    const missingCode = await runQaCommand(
      ["record", "--story", "Render invoice", "--status", "pass", "--require-proof", "--json"],
      root,
      capture,
    );
    expect(missingCode).toBe(1);

    // Succeeds when quoting verbatim line from logs/invoice.log
    stdout = "";
    const okCode = await runQaCommand(
      [
        "record",
        "--story",
        "Render invoice",
        "--status",
        "pass",
        "--require-proof",
        "--evidence",
        "logs/invoice.log",
        "--proof",
        "Observed INVOICE_RENDER_OK total=125.00 currency=USD",
        "--json",
      ],
      root,
      capture,
    );
    expect(okCode).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(parsed.receipt.proofVerified).toBe(true);
    expect(parsed.receipt.proofLine).toBe("INVOICE_RENDER_OK total=125.00 currency=USD");

    // qa graph --json works end to end
    stdout = "";
    const graphCode = await runQaCommand(["graph", "--json"], root, capture);
    expect(graphCode).toBe(0);
    expect(JSON.parse(stdout).order).toEqual(['spec/index.md, "Story: Render invoice"']);

    // strictUnmapped accepts option cleanly
    const plan = planQa(root, { all: true, strictUnmapped: true });
    expect(plan.stories).toHaveLength(1);
  });
});
