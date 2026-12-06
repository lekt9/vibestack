import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { redactStringSecrets } from "../redact.ts";
import { writeWhole } from "../run.ts";

export const QA_AGENTIC_DIR = ".cache/qa/agentic";

export type AgentCliKind = "claude" | "codex" | "custom";

export interface AgenticScenario {
  readonly id: string;
  readonly prompt: string;
  readonly storyId?: string;
  readonly cli?: AgentCliKind;
  readonly command?: readonly string[];
  readonly cwd?: string;
  readonly model?: string;
  readonly maxTurns?: number;
  readonly maxCostUsd?: number;
  readonly timeoutMs?: number;
  readonly mustCallTools?: readonly string[];
  readonly forbidTools?: readonly string[];
  readonly mustOpenSkills?: readonly string[];
  readonly forbidSkills?: readonly string[];
  readonly mustContainDeveloperContext?: readonly string[];
  readonly forbidDeveloperContext?: readonly string[];
  readonly mustGroundInOutput?: readonly string[];
  readonly maxStopBlocks?: number;
  readonly minStopBlocks?: number;
}

export interface ParsedTrajectory {
  readonly toolsCalled: readonly string[];
  readonly skillsOpened: readonly string[];
  readonly developerMessages: readonly string[];
  readonly stopBlockReasons: readonly string[];
  readonly finalAnswer: string;
  readonly turns: number;
  readonly costUsd: number;
}

export interface AgenticScenarioResult {
  readonly id: string;
  readonly passed: boolean;
  readonly exitCode: number;
  readonly trajectory: ParsedTrajectory;
  readonly failures: readonly string[];
  readonly logPath: string;
  readonly summaryPath: string;
  readonly durationMs: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Parse a JSONL transcript emitted by Claude Code (`--output-format stream-json`),
 * Codex (`codex exec --json`), or custom trajectory runners into normalized assertions data.
 */
export function parseTrajectoryJsonl(raw: string): ParsedTrajectory {
  const toolsCalled: string[] = [];
  const skillsOpened: string[] = [];
  const developerMessages: string[] = [];
  const stopBlockReasons: string[] = [];
  const answerChunks: string[] = [];
  let turns = 0;
  let costUsd = 0;

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let event: Record<string, unknown> | undefined;
    try {
      event = asRecord(JSON.parse(line));
    } catch {
      continue;
    }
    if (!event) continue;

    // Claude Code stream-json assistant tool_use & text blocks
    if (event.type === "assistant") {
      turns += 1;
      const msg = asRecord(event.message);
      const content = Array.isArray(msg?.content) ? msg.content : [];
      for (const item of content) {
        const block = asRecord(item);
        if (!block) continue;
        if (block.type === "tool_use" && typeof block.name === "string") {
          toolsCalled.push(block.name);
          if (block.name === "Skill") {
            const input = asRecord(block.input);
            const skillName = String(input?.skill ?? input?.command ?? input?.name ?? "")
              .replace(/^\//, "")
              .split(":")
              .at(-1);
            if (skillName) skillsOpened.push(skillName);
          }
        } else if (block.type === "text" && typeof block.text === "string") {
          answerChunks.push(block.text);
        }
      }
    }

    // Claude Code stream-json result record
    if (event.type === "result") {
      if (typeof event.num_turns === "number") turns = Math.max(turns, event.num_turns);
      if (typeof event.total_cost_usd === "number") costUsd = event.total_cost_usd;
      if (typeof event.result === "string" && event.result.trim()) answerChunks.push(event.result);
    }

    // Claude Code hook_blocking_error attachment (Stop blocks)
    const attachment = asRecord(event.attachment);
    if (attachment?.hookEvent === "Stop" && attachment?.type === "hook_blocking_error") {
      const blocking = asRecord(attachment.blockingError);
      const msg = String(blocking?.blockingError ?? "Stop hook blocked").split("\n")[0];
      stopBlockReasons.push(msg);
    }

    // Explicit hook/stop event records (custom or unified format)
    if (event.type === "stop_block" && typeof event.reason === "string") {
      stopBlockReasons.push(event.reason);
    }

    // Codex rollout developer messages & tool calls
    if (event.type === "response_item") {
      const payload = asRecord(event.payload);
      if (payload?.type === "message" && payload.role === "developer") {
        const parts = Array.isArray(payload.content) ? payload.content : [];
        for (const part of parts) {
          const text = asRecord(part)?.text;
          if (typeof text === "string" && text) developerMessages.push(text);
        }
      } else if (payload?.type === "function_call" && typeof payload.name === "string") {
        toolsCalled.push(payload.name);
      } else if (payload?.type === "message" && payload.role === "assistant") {
        turns += 1;
        const parts = Array.isArray(payload.content) ? payload.content : [];
        for (const part of parts) {
          const text = asRecord(part)?.text;
          if (typeof text === "string" && text) answerChunks.push(text);
        }
      }
    }

    // Codex exec --json item.completed events
    if (event.type === "item.completed") {
      const item = asRecord(event.item);
      if (item?.type === "agent_message" && typeof item.text === "string") {
        turns += 1;
        answerChunks.push(item.text);
      } else if (item?.type === "command_execution") {
        toolsCalled.push("Bash");
      } else if (item?.type === "mcp_tool_call" && typeof item.tool === "string") {
        toolsCalled.push(item.tool);
      }
    }

    // Developer context emitted directly in unified format
    if (event.type === "developer_context" && typeof event.text === "string") {
      developerMessages.push(event.text);
    }
  }

  return {
    toolsCalled,
    skillsOpened,
    developerMessages,
    stopBlockReasons,
    finalAnswer: answerChunks.at(-1) ?? "",
    turns,
    costUsd,
  };
}

/** Mechanically evaluate a parsed agent trajectory against scenario expectations and budget ceilings. */
export function evaluateTrajectory(
  scenario: AgenticScenario,
  trajectory: ParsedTrajectory,
): string[] {
  const failures: string[] = [];
  const calledSet = new Set(trajectory.toolsCalled);
  const skillsSet = new Set(trajectory.skillsOpened);
  const devText = trajectory.developerMessages.join("\n");

  for (const tool of scenario.mustCallTools ?? []) {
    if (!calledSet.has(tool)) failures.push(`missing required tool call: ${tool}`);
  }
  for (const tool of scenario.forbidTools ?? []) {
    if (calledSet.has(tool)) failures.push(`called forbidden tool: ${tool}`);
  }
  for (const skill of scenario.mustOpenSkills ?? []) {
    if (!skillsSet.has(skill)) failures.push(`did not open required skill: ${skill}`);
  }
  for (const skill of scenario.forbidSkills ?? []) {
    if (skillsSet.has(skill)) failures.push(`opened forbidden skill: ${skill}`);
  }
  for (const needle of scenario.mustContainDeveloperContext ?? []) {
    if (!devText.includes(needle)) failures.push(`developer context missing expected text: "${needle}"`);
  }
  for (const needle of scenario.forbidDeveloperContext ?? []) {
    if (devText.includes(needle)) failures.push(`developer context contained forbidden text: "${needle}"`);
  }
  for (const needle of scenario.mustGroundInOutput ?? []) {
    if (!trajectory.finalAnswer.includes(needle)) {
      failures.push(`final answer not grounded in expected output: "${needle}"`);
    }
  }
  if (scenario.maxStopBlocks !== undefined && trajectory.stopBlockReasons.length > scenario.maxStopBlocks) {
    failures.push(`stop blocks ${trajectory.stopBlockReasons.length} exceeded max ${scenario.maxStopBlocks}`);
  }
  if (scenario.minStopBlocks !== undefined && trajectory.stopBlockReasons.length < scenario.minStopBlocks) {
    failures.push(`stop blocks ${trajectory.stopBlockReasons.length} below min ${scenario.minStopBlocks}`);
  }
  if (scenario.maxTurns !== undefined && trajectory.turns > scenario.maxTurns) {
    failures.push(`turns ${trajectory.turns} exceeded budget ${scenario.maxTurns}`);
  }
  if (scenario.maxCostUsd !== undefined && trajectory.costUsd > scenario.maxCostUsd) {
    failures.push(`cost $${trajectory.costUsd.toFixed(4)} exceeded budget $${scenario.maxCostUsd.toFixed(4)}`);
  }

  return failures;
}

function buildAgentCommand(scenario: AgenticScenario): readonly string[] {
  if (scenario.command?.length) return scenario.command;
  const cli = scenario.cli ?? "claude";
  if (cli === "codex") {
    return [
      "codex",
      "exec",
      "--json",
      "--ephemeral",
      "--sandbox",
      "read-only",
      ...(scenario.model ? ["--model", scenario.model] : []),
      scenario.prompt,
    ];
  }
  return [
    "claude",
    "-p",
    scenario.prompt,
    "--output-format",
    "stream-json",
    "--verbose",
    "--no-session-persistence",
    ...(scenario.model ? ["--model", scenario.model] : []),
    ...(scenario.maxTurns !== undefined ? ["--max-turns", String(scenario.maxTurns)] : []),
    ...(scenario.maxCostUsd !== undefined ? ["--max-budget-usd", String(scenario.maxCostUsd)] : []),
  ];
}

/** Run an agentic trajectory scenario, record redacted transcript & verdict, and evaluate mechanically. */
export function runAgenticScenario(
  root: string,
  scenario: AgenticScenario,
): AgenticScenarioResult {
  const resolved = path.resolve(root);
  const started = performance.now();
  const cmd = buildAgentCommand(scenario);
  const runCwd = scenario.cwd ? path.resolve(resolved, scenario.cwd) : resolved;

  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("CLAUDE_CODE_") || key === "CLAUDECODE") delete env[key];
  }

  const proc = spawnSync(cmd[0], cmd.slice(1), {
    cwd: runCwd,
    env,
    encoding: "utf8",
    timeout: scenario.timeoutMs ?? 180_000,
  });

  const exitCode = proc.status ?? 1;
  const rawOutput = redactStringSecrets(`${proc.stdout ?? ""}\n${proc.stderr ?? ""}`);
  const trajectory = parseTrajectoryJsonl(rawOutput);
  const failures = evaluateTrajectory(scenario, trajectory);
  if (exitCode !== 0 && failures.length === 0) {
    failures.push(`agent CLI exited with code ${exitCode}`);
  }
  const passed = exitCode === 0 && failures.length === 0;
  const durationMs = Math.round(performance.now() - started);

  const safeId = scenario.id.replace(/[^a-zA-Z0-9._-]+/g, "-");
  const outDir = path.join(resolved, QA_AGENTIC_DIR, safeId);
  const logPath = path.join(outDir, "trajectory.jsonl");
  const summaryPath = path.join(outDir, "summary.json");
  const verdictLine = `${passed ? "AGENTIC_PASS" : "AGENTIC_FAIL"} scenario=${scenario.id} turns=${trajectory.turns} cost=$${trajectory.costUsd.toFixed(4)} tools=${trajectory.toolsCalled.join(",") || "none"}`;

  writeWhole(logPath, `${rawOutput.trimEnd()}\n${verdictLine}\n`);
  writeWhole(
    summaryPath,
    `${JSON.stringify({
      id: scenario.id,
      ...(scenario.storyId ? { storyId: scenario.storyId } : {}),
      passed,
      exitCode,
      durationMs,
      verdictLine,
      trajectory,
      failures,
    }, null, 2)}\n`,
  );

  return {
    id: scenario.id,
    passed,
    exitCode,
    trajectory,
    failures,
    logPath: path.relative(resolved, logPath).replaceAll("\\", "/"),
    summaryPath: path.relative(resolved, summaryPath).replaceAll("\\", "/"),
    durationMs,
  };
}

/** Load an array of scenarios (or `{ scenarios: [...] }`) from a JSON file and run each sequentially. */
export function runAgenticSuite(root: string, filePath: string): {
  readonly ok: boolean;
  readonly results: readonly AgenticScenarioResult[];
} {
  const abs = path.isAbsolute(filePath) ? filePath : path.resolve(root, filePath);
  const parsed = JSON.parse(fs.readFileSync(abs, "utf8")) as unknown;
  const list = Array.isArray(parsed)
    ? (parsed as AgenticScenario[])
    : ((parsed as { scenarios?: AgenticScenario[] })?.scenarios ?? []);
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(`No agentic scenarios found in ${abs}`);
  }
  const results = list.map((scenario) => runAgenticScenario(root, scenario));
  return {
    ok: results.every((r) => r.passed),
    results,
  };
}
