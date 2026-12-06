import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  evaluateStopGate,
  formatPromptSpecMatches,
  matchPromptToSpecs,
  recordSessionTouch,
} from "../../hooks.ts";
import { linkAgentHooks } from "../../skill-links.ts";
import { cleanupTempProjects, createQaTempProject } from "./fixture-helper.ts";

const tempDirs: string[] = [];
const makeHookProject = (files: Record<string, string>, initGit = false) =>
  createQaTempProject(tempDirs, "vibestack-hooks-", files, initGit);

afterEach(() => cleanupTempProjects(tempDirs));

describe("cross-host prompt-match, post-tool, and scoped stop hooks", () => {
  it("matches prompts to defining spec files and ignores unrelated prompts", () => {
    const root = makeHookProject({
      "package.json": JSON.stringify({ name: "prompt-hook-fixture", type: "module" }),
      "spec/checkout.md": [
        "# Checkout",
        "",
        "## Story: Guest checkout",
        "Visitors can complete a guest checkout order without creating an account.",
        "",
        "### Guest orders validate payment balance",
        "```quint",
        "type Order = { paid: int }",
        "pure val initial: Order = { paid: 0 }",
        "```",
      ].join("\n"),
      "spec/backup.md": [
        "# Tape backup",
        "",
        "## Story: Sunday offsite archive",
        "Sunday archive schedules run at 03:00 on the offsite tape robot.",
        "",
        "### Archive window opens",
        "```quint",
        "type Window = { open: bool }",
        "pure val initial: Window = { open: false }",
        "```",
      ].join("\n"),
    });

    const hit = matchPromptToSpecs(root, "Let a guest complete checkout without an account");
    expect(hit.length).toBeGreaterThanOrEqual(1);
    expect(hit[0].spec).toBe("spec/checkout.md");
    expect(hit[0].title).toBe("Story: Guest checkout");
    const note = formatPromptSpecMatches(hit);
    expect(note).toContain("spec/checkout.md:");
    expect(note).not.toContain("spec/backup.md");

    const miss = matchPromptToSpecs(root, "Change the navbar button color to crimson");
    expect(miss).toEqual([]);
  });

  it("scopes Stop hook to touched files, skips contract.tick outside state, and holds once per unchanged digest", () => {
    const root = makeHookProject({
      "package.json": JSON.stringify({ name: "stop-hook-fixture", type: "module" }),
      "spec/index.md": [
        "# App",
        "",
        "## Story: Local cart",
        "### Cart total holds",
        "```quint",
        "type S = { n: int }",
        "pure val initial: S = { n: 0 }",
        "```",
        "",
        "## Story: Upstream CI status",
        "On: contract.tick",
        "### CI stays green",
        "```quint",
        "pure def noop(s: S): S = s",
        "```",
      ].join("\n"),
      "src/cart.ts": '// spec/index.md, "Story: Local cart"\nexport const cart = 1;\n',
      "src/ci.ts": '// spec/index.md, "Story: Upstream CI status"\nexport const ci = 1;\n',
      "test/cart.test.ts": '// spec/index.md, "Story: Local cart"\nexport const t = 1;\n',
      "test/ci.test.ts": '// spec/index.md, "Story: Upstream CI status"\nexport const t2 = 1;\n',
    });

    // 1. Read-only session (no touched files) always allows stop.
    const clean = evaluateStopGate(root, "sess-empty");
    expect(clean.decision).toBe("allow");

    // 2. Touching only an outside-state (contract.tick) story never holds the session.
    recordSessionTouch(root, "sess-outside", "src/ci.ts");
    const outside = evaluateStopGate(root, "sess-outside", {
      checkStory: () => ({ passed: false, output: "CI red" }),
    });
    expect(outside.decision).toBe("allow");
    expect(outside.skippedOutsideState).toEqual(["index--upstream-ci-status"]);

    // 3. Touching a local story whose check fails holds once, then allows repeat with unchanged failure.
    recordSessionTouch(root, "sess-local", "src/cart.ts");
    const first = evaluateStopGate(root, "sess-local", {
      checkStory: () => ({ passed: false, output: "AssertionError: cart total mismatch" }),
    });
    expect(first.decision).toBe("block");
    expect(first.heldBefore).toBe(false);
    expect(first.failingStories).toEqual(["index--local-cart"]);

    const second = evaluateStopGate(root, "sess-local", {
      checkStory: () => ({ passed: false, output: "AssertionError: cart total mismatch" }),
    });
    expect(second.decision).toBe("allow");
    expect(second.heldBefore).toBe(true);

    // 4. A new edit clears the prior digest so a still-broken check holds again once.
    fs.writeFileSync(path.join(root, "src/cart.ts"), '// spec/index.md, "Story: Local cart"\nexport const cart = 2;\n');
    recordSessionTouch(root, "sess-local", "src/cart.ts");
    const third = evaluateStopGate(root, "sess-local", {
      checkStory: () => ({ passed: false, output: "AssertionError: cart total mismatch" }),
    });
    expect(third.decision).toBe("block");
  });

  it("installs PreToolUse, UserPromptSubmit, PostToolUse, and Stop hooks across Claude, Codex, and Antigravity", () => {
    const root = makeHookProject({
      "package.json": JSON.stringify({ name: "link-hooks-fixture", type: "module" }),
    }, true);

    const changed = linkAgentHooks(root, () => {});
    expect(changed).toContain(".agents/claude-settings.json");
    expect(changed).toContain(".codex/hooks.json");
    expect(changed).toContain(".agents/hooks.json");

    const claude = JSON.parse(fs.readFileSync(path.join(root, ".agents/claude-settings.json"), "utf8"));
    expect(Object.keys(claude.hooks)).toEqual(expect.arrayContaining(["SessionStart", "PreToolUse", "UserPromptSubmit", "PostToolUse", "Stop"]));

    const codex = JSON.parse(fs.readFileSync(path.join(root, ".codex/hooks.json"), "utf8"));
    expect(Object.keys(codex.hooks)).toEqual(expect.arrayContaining(["SessionStart", "PreToolUse", "UserPromptSubmit", "PostToolUse", "Stop"]));

    const agy = JSON.parse(fs.readFileSync(path.join(root, ".agents/hooks.json"), "utf8"));
    expect(Object.keys(agy["vibestack-worktrees"])).toEqual(expect.arrayContaining(["SessionStart", "PreToolUse", "UserPromptSubmit", "PostToolUse", "Stop"]));
  });
});
