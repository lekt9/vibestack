import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  evaluateTrajectory,
  parseTrajectoryJsonl,
  runAgenticScenario,
} from "../agentic.ts";
import { runQaCommand } from "../cli.ts";

const tempDirs: string[] = [];

function makeDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-agentic-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("agentic trajectory parser, evaluator, and CLI suite runner", () => {
  it("parses Claude Code stream-json and Codex rollout transcripts and evaluates assertions", () => {
    const claudeJsonl = [
      JSON.stringify({
        type: "developer_context",
        text: "Standing Vibestack stories/rules: spec/checkout.md:4 — Story: Guest checkout",
      }),
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", name: "Skill", input: { skill: "vibestack:prove" } },
            { type: "tool_use", name: "Read", input: { file_path: "spec/checkout.md" } },
          ],
        },
      }),
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: "Verified checkout balance invariant: BALANCE_OK_42" }] },
      }),
      JSON.stringify({
        type: "result",
        num_turns: 2,
        total_cost_usd: 0.04,
        result: "Verified checkout balance invariant: BALANCE_OK_42",
      }),
    ].join("\n");

    const parsed = parseTrajectoryJsonl(claudeJsonl);
    expect(parsed.toolsCalled).toEqual(["Skill", "Read"]);
    expect(parsed.skillsOpened).toEqual(["prove"]);
    expect(parsed.turns).toBe(2);
    expect(parsed.costUsd).toBe(0.04);

    const passFailures = evaluateTrajectory(
      {
        id: "checkout-agentic",
        prompt: "verify checkout",
        mustCallTools: ["Read"],
        forbidTools: ["Bash"],
        mustOpenSkills: ["prove"],
        mustContainDeveloperContext: ["spec/checkout.md"],
        mustGroundInOutput: ["BALANCE_OK_42"],
        maxTurns: 4,
        maxCostUsd: 0.25,
        maxStopBlocks: 0,
      },
      parsed,
    );
    expect(passFailures).toEqual([]);

    const failReasons = evaluateTrajectory(
      {
        id: "strict-check",
        prompt: "verify checkout",
        forbidTools: ["Read"],
        mustGroundInOutput: ["MISSING_TOKEN"],
        maxCostUsd: 0.01,
      },
      parsed,
    );
    expect(failReasons).toHaveLength(3);

    const codexJsonl = [
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "developer", content: [{ text: "spec/index.md:10" }] },
      }),
      JSON.stringify({
        type: "response_item",
        payload: { type: "function_call", name: "shell_command" },
      }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "pong grounded" },
      }),
    ].join("\n");
    const codexParsed = parseTrajectoryJsonl(codexJsonl);
    expect(codexParsed.developerMessages).toEqual(["spec/index.md:10"]);
    expect(codexParsed.toolsCalled).toEqual(["shell_command"]);
    expect(codexParsed.finalAnswer).toBe("pong grounded");
  });

  it("runs a real spawned agentic scenario via vibestack qa agentic and writes verifiable trajectory artifacts", async () => {
    const dir = makeDir();
    const fakeAgent = path.join(dir, "fake-agent.mjs");
    fs.writeFileSync(
      fakeAgent,
      [
        'console.log(JSON.stringify({ type: "developer_context", text: "spec/order.md:12" }));',
        'console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: {} }] } }));',
        'console.log(JSON.stringify({ type: "result", num_turns: 1, total_cost_usd: 0.012, result: "ORDER_GROUNDED_99" }));',
      ].join("\n"),
      "utf8",
    );

    const direct = runAgenticScenario(dir, {
      id: "order-read-check",
      prompt: "read spec/order.md",
      command: [process.execPath, fakeAgent],
      mustCallTools: ["Read"],
      mustContainDeveloperContext: ["spec/order.md:12"],
      mustGroundInOutput: ["ORDER_GROUNDED_99"],
      maxTurns: 3,
      maxCostUsd: 0.1,
    });
    expect(direct.passed).toBe(true);
    expect(fs.existsSync(path.join(dir, direct.logPath))).toBe(true);
    expect(fs.readFileSync(path.join(dir, direct.logPath), "utf8")).toContain("AGENTIC_PASS scenario=order-read-check");

    const suiteFile = path.join(dir, "scenarios.json");
    fs.writeFileSync(
      suiteFile,
      JSON.stringify({
        scenarios: [
          {
            id: "cli-scenario",
            prompt: "check order",
            command: [process.execPath, fakeAgent],
            mustCallTools: ["Read"],
            mustGroundInOutput: ["ORDER_GROUNDED_99"],
          },
        ],
      }),
      "utf8",
    );

    let stdout = "";
    const code = await runQaCommand(["agentic", "--file", suiteFile, "--json"], dir, {
      stdout: (t) => { stdout += t; },
      stderr: () => {},
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.results[0].id).toBe("cli-scenario");
  });
});
