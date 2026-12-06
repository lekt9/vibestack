import { spawnSync } from "node:child_process";
import path from "node:path";
import { runAgenticSuite } from "./agentic.ts";
import {
  buildStoryGraph,
  formatStoryGraph,
  type StoryGraphNode,
} from "./graph.ts";
import { dispatchQaEvent, runQaTick, watchQa } from "./monitor.ts";
import { qualifyStory } from "./qualify.ts";
import { discoverStories, findStories } from "./stories.ts";

export interface ContractSubcommandFlags {
  readonly json: boolean;
  readonly story?: string;
  readonly control?: string;
  readonly unqualified?: string;
  readonly id?: string;
  readonly repair: boolean;
  readonly settleMs?: number;
  readonly maxCycles?: number;
  readonly file?: string;
  readonly positionals: readonly string[];
}

export interface ContractSubcommandIo {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  readonly fail: (message: string) => number;
}

function runStoryTestsSync(node: StoryGraphNode, cwd: string): { readonly passed: boolean; readonly output: string; readonly exitCode: number } {
  if (node.story.testFiles.length === 0) {
    return { passed: false, exitCode: 1, output: `no test files cite ${node.story.id}` };
  }
  const res = spawnSync(
    process.platform === "win32" ? "pnpm.cmd" : "pnpm",
    ["exec", "vitest", "run", ...node.story.testFiles],
    { cwd, encoding: "utf8", timeout: 120_000 },
  );
  const exitCode = res.status ?? 1;
  return {
    passed: exitCode === 0,
    exitCode,
    output: `${res.stdout ?? ""}\n${res.stderr ?? ""}`,
  };
}

export function handleGraphCommand(
  targetRoot: string,
  flags: ContractSubcommandFlags,
  io: ContractSubcommandIo,
): number {
  const stories = discoverStories(targetRoot);
  const graph = buildStoryGraph(targetRoot, stories);
  if (flags.json) {
    const nodes = graph.order.map((id) => {
      const node = graph.nodes.get(id)!;
      return {
        id: node.story.id,
        slug: node.story.slug,
        requires: node.meta.requires,
        usesEvidenceFrom: node.evidenceSources,
        dependents: node.dependents,
        on: node.meta.on,
        repair: node.meta.repair,
        witnesses: node.witnesses,
      };
    });
    io.out(`${JSON.stringify({ ok: true, order: graph.order, nodes }, null, 2)}\n`);
  } else {
    io.out(formatStoryGraph(graph));
  }
  return 0;
}

export function handleQualifyCommand(
  targetRoot: string,
  flags: ContractSubcommandFlags,
  io: ContractSubcommandIo,
): number {
  if (!flags.story?.trim()) {
    return io.fail("qualify requires --story <id-or-query>");
  }
  const stories = discoverStories(targetRoot);
  const matches = findStories(stories, flags.story);
  if (matches.length === 0) return io.fail(`no story matched "${flags.story}"`);
  if (matches.length > 1) {
    return io.fail(`multiple stories matched "${flags.story}": ${matches.map((m) => m.id).join(", ")}`);
  }
  const story = matches[0];
  const graph = buildStoryGraph(targetRoot, stories);
  const node = graph.nodes.get(story.id)!;
  const record = qualifyStory(targetRoot, story, {
    ...(flags.control ? { control: flags.control } : {}),
    ...(flags.unqualified !== undefined ? { unqualified: flags.unqualified } : {}),
    runCheck: (cwd) => {
      const r = runStoryTestsSync(node, cwd);
      return { exitCode: r.exitCode, output: r.output };
    },
  });
  if (flags.json) {
    io.out(`${JSON.stringify({ ok: true, qualification: record }, null, 2)}\n`);
  } else {
    io.out(`qualified [${record.by}] ${record.storyId}\n`);
  }
  return 0;
}

const checkStoryAdapter = (node: StoryGraphNode, cwd: string): { readonly passed: boolean; readonly output: string } => {
  const r = runStoryTestsSync(node, cwd);
  return { passed: r.passed, output: r.output };
};

export function handleEventCommand(
  targetRoot: string,
  flags: ContractSubcommandFlags,
  io: ContractSubcommandIo,
): number {
  const topic = flags.positionals[0]?.trim();
  if (!topic) return io.fail("event requires <topic> --id <delivery-id>");
  const deliveryId = flags.id?.trim();
  if (!deliveryId) return io.fail("event requires --id <delivery-id>");
  const receipt = dispatchQaEvent(targetRoot, topic, {
    deliveryId,
    repair: flags.repair,
    checkStory: checkStoryAdapter,
  });
  if (flags.json) {
    io.out(`${JSON.stringify(receipt, null, 2)}\n`);
  } else {
    io.out(`qa event ${topic} (${deliveryId}): ${receipt.ok ? "pass" : "fail"}${receipt.deduplicated ? " [deduplicated]" : ""}\n`);
  }
  return receipt.ok ? 0 : 1;
}

export function handleTickCommand(
  targetRoot: string,
  flags: ContractSubcommandFlags,
  io: ContractSubcommandIo,
): number {
  const receipt = runQaTick(targetRoot, {
    ...(flags.id ? { deliveryId: flags.id } : {}),
    repair: flags.repair,
    checkStory: checkStoryAdapter,
  });
  if (flags.json) {
    io.out(`${JSON.stringify(receipt, null, 2)}\n`);
  } else {
    io.out(`qa tick (${receipt.deliveryId}): ${receipt.ok ? "pass" : "fail"} (${receipt.selected.length} stories)\n`);
  }
  return receipt.ok ? 0 : 1;
}

export async function handleWatchCommand(
  targetRoot: string,
  flags: ContractSubcommandFlags,
  io: ContractSubcommandIo,
): Promise<number> {
  const receipts = await watchQa(targetRoot, {
    settleMs: flags.settleMs ?? 200,
    maxCycles: flags.maxCycles ?? 1,
    repair: flags.repair,
    checkStory: checkStoryAdapter,
  });
  const ok = receipts.every((r) => r.ok);
  if (flags.json) {
    io.out(`${JSON.stringify({ ok, receipts }, null, 2)}\n`);
  } else {
    io.out(`qa watch: ${receipts.length} delivery receipt(s), ${ok ? "all green" : "failures detected"}\n`);
  }
  return ok ? 0 : 1;
}

export function handleAgenticCommand(
  targetRoot: string,
  flags: ContractSubcommandFlags,
  io: ContractSubcommandIo,
): number {
  const suiteFile = flags.file ?? flags.positionals[0];
  if (!suiteFile?.trim()) {
    return io.fail("agentic requires --file <scenarios.json> (or positional scenario file path)");
  }
  const resolved = path.isAbsolute(suiteFile) ? suiteFile : path.resolve(targetRoot, suiteFile);
  const suite = runAgenticSuite(targetRoot, resolved);
  if (flags.json) {
    io.out(`${JSON.stringify(suite, null, 2)}\n`);
  } else {
    const passed = suite.results.filter((r) => r.passed).length;
    io.out(`qa agentic: ${passed}/${suite.results.length} scenario(s) passed\n`);
    for (const res of suite.results) {
      io.out(`  ${res.passed ? "✓" : "✗"} ${res.id} (turns=${res.trajectory.turns}, cost=$${res.trajectory.costUsd.toFixed(4)}) -> ${res.logPath}\n`);
      for (const failure of res.failures) io.err(`    - ${failure}\n`);
    }
  }
  return suite.ok ? 0 : 1;
}
