import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeWhole } from "../run.ts";
import { fileDigestIfExists } from "../util.ts";
import {
  buildStoryGraph,
  selectAffectedClosure,
  type StoryGraph,
  type StoryGraphNode,
} from "./graph.ts";
import { runIsolatedRepair, type IsolatedRepairOptions, type IsolatedRepairResult } from "./repair.ts";
import { discoverStories, type QaStory } from "./stories.ts";

export const QA_EVENTS_DIR = ".cache/qa/events";
export const QA_MONITOR_STATE_FILE = ".cache/qa/monitor-state.json";

export type FailureClass = "environmental" | "deterministic";

export interface FailureDetail {
  readonly storyId: string;
  readonly slug: string;
  readonly failureClass: FailureClass;
  readonly signature: string;
  readonly line: string;
}

export interface SystemicFinding {
  readonly cause: "same-failure" | "environment";
  readonly signature?: string;
  readonly stories: readonly string[];
  readonly line: string;
}

export interface FailureAnalysis {
  readonly failures: Readonly<Record<string, FailureDetail>>;
  readonly systemic: SystemicFinding | null;
  readonly circuitOpen: boolean;
}

export type StoryCheckStatus = "pass" | "fail" | "blocked" | "skipped";

export interface StoryRunCheckResult {
  readonly passed: boolean;
  readonly output: string;
  readonly durationMs?: number;
}

export interface QaEventReceipt {
  readonly version: 1;
  readonly topic: string;
  readonly deliveryId: string;
  readonly recordedAt: string;
  readonly deduplicated: boolean;
  readonly selected: readonly string[];
  readonly statuses: Readonly<Record<string, StoryCheckStatus>>;
  readonly flaked: readonly string[];
  readonly analysis: FailureAnalysis;
  readonly repair?: IsolatedRepairResult;
  readonly notified?: boolean;
  readonly ok: boolean;
}

export interface DispatchEventOptions {
  readonly deliveryId: string;
  readonly seeds?: readonly string[];
  readonly repair?: boolean;
  readonly flakeRetries?: number;
  readonly circuitThreshold?: number;
  readonly checkStory: (node: StoryGraphNode, cwd: string) => StoryRunCheckResult;
  readonly agentRunner?: IsolatedRepairOptions["agentRunner"];
  readonly onNotify?: (failingSlugs: readonly string[], receipt: QaEventReceipt) => void;
}

export interface WatchQaOptions {
  readonly intervalMs?: number;
  readonly settleMs?: number;
  readonly maxCycles?: number;
  readonly repair?: boolean;
  readonly checkStory: (node: StoryGraphNode, cwd: string) => StoryRunCheckResult;
  readonly agentRunner?: IsolatedRepairOptions["agentRunner"];
  readonly onCycle?: (cycle: number, changed: readonly string[], receipt?: QaEventReceipt) => void;
}

const ENVIRONMENTAL_RE = new RegExp(
  [
    "could not resolve host",
    "name or service not known",
    "nodename nor servname",
    "temporary failure in name resolution",
    "no such host",
    "connection (?:refused|reset|timed out)",
    "econnrefused",
    "econnreset",
    "etimedout",
    "enotfound",
    "network is unreachable",
    "operation timed out",
    "timed out after",
    "rate limit",
    "too many requests",
    "http (?:error )?5\\d\\d",
    "\\b50[234]\\b (?:bad gateway|service unavailable|gateway time-?out)",
    "no space left on device",
    "too many open files",
    "authentication (?:failed|required)",
    "401 unauthorized",
    "bad credentials",
    "resource temporarily unavailable",
  ].join("|"),
  "i",
);

const SIGNATURE_NOISE_RE = /0x[0-9a-f]+|[0-9a-f]{7,}|\d+(?:\.\d+)?|\/[^\s:'"]+/gi;

function evidenceLines(output: string): string[] {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^(CHECK|PASS|FAIL|BLOCKED|REUSED)\s+\S+/.test(line))
    .slice(-6);
}

/** Classify raw test output as environmental (infra/network/auth outage) or deterministic code failure. */
export function classifyFailure(output: string): FailureClass {
  return ENVIRONMENTAL_RE.test(evidenceLines(output).join("\n")) ? "environmental" : "deterministic";
}

/** Normalize raw failure output into a stable 12-char SHA-256 signature for grouping systemic failures. */
export function failureSignature(output: string): string {
  const normalized = evidenceLines(output)
    .map((line) => line.toLowerCase().replace(SIGNATURE_NOISE_RE, "#"))
    .join("\n");
  return createHash("sha256").update(normalized).digest("hex").slice(0, 12);
}

/** Group failures by class & normalized signature, tripping the systemic circuit breaker at `threshold`. */
export function analyzeFailures(
  results: ReadonlyMap<string, { readonly slug: string; readonly status: StoryCheckStatus; readonly output: string }>,
  circuitThreshold = 3,
): FailureAnalysis {
  const threshold = Math.max(2, circuitThreshold);
  const failures: Record<string, FailureDetail> = {};
  const bySignature = new Map<string, string[]>();
  const environmental: string[] = [];

  for (const [storyId, entry] of results) {
    if (entry.status !== "fail") continue;
    const lines = evidenceLines(entry.output);
    const cls = classifyFailure(entry.output);
    const sig = failureSignature(entry.output);
    failures[storyId] = {
      storyId,
      slug: entry.slug,
      failureClass: cls,
      signature: sig,
      line: (lines.at(-1) ?? "").slice(0, 200),
    };
    const group = bySignature.get(sig);
    if (group) group.push(storyId);
    else bySignature.set(sig, [storyId]);
    if (cls === "environmental") environmental.push(storyId);
  }

  let largest: string[] = [];
  let largestSig: string | undefined;
  for (const [sig, ids] of bySignature) {
    if (ids.length > largest.length) {
      largest = ids;
      largestSig = sig;
    }
  }

  let systemic: SystemicFinding | null = null;
  if (largest.length >= threshold && largestSig) {
    systemic = {
      cause: "same-failure",
      signature: largestSig,
      stories: [...largest].sort(),
      line: failures[largest[0]].line,
    };
  } else if (environmental.length >= threshold) {
    environmental.sort();
    systemic = {
      cause: "environment",
      stories: environmental,
      line: failures[environmental[0]].line,
    };
  }

  return {
    failures,
    systemic,
    circuitOpen: systemic !== null,
  };
}

function receiptPath(root: string, topic: string, deliveryId: string): string {
  const slug = `${topic}-${deliveryId}`.replace(/[^a-zA-Z0-9._-]+/g, "-");
  return path.join(path.resolve(root), QA_EVENTS_DIR, `${slug}.json`);
}

function readMonitorState(root: string): { lastFailing: string[] } {
  const file = path.join(path.resolve(root), QA_MONITOR_STATE_FILE);
  if (!fs.existsSync(file)) return { lastFailing: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { lastFailing?: unknown };
    return {
      lastFailing: Array.isArray(parsed.lastFailing) ? parsed.lastFailing.map(String).sort() : [],
    };
  } catch {
    return { lastFailing: [] };
  }
}

function writeMonitorState(root: string, failing: readonly string[]): void {
  writeWhole(
    path.join(path.resolve(root), QA_MONITOR_STATE_FILE),
    `${JSON.stringify({ lastFailing: [...failing].sort() }, null, 2)}\n`,
  );
}

/**
 * Execute a deduplicated, dependency-ordered QA event delivery:
 * - Reuses existing receipt if `(topic, deliveryId)` already completed;
 * - Blocks downstream stories when a `requires` prerequisite fails;
 * - Retries deterministic flakes before marking failure;
 * - Classifies failures & opens the systemic circuit breaker at threshold;
 * - Triggers verifier-pinned isolated repair only for deterministic failures with closed circuit.
 */
export function dispatchQaEvent(
  root: string,
  topic: string,
  options: DispatchEventOptions,
  storiesOverride?: readonly QaStory[],
): QaEventReceipt {
  const resolved = path.resolve(root);
  const existingFile = receiptPath(resolved, topic, options.deliveryId);
  if (fs.existsSync(existingFile)) {
    const prior = JSON.parse(fs.readFileSync(existingFile, "utf8")) as QaEventReceipt;
    return { ...prior, deduplicated: true };
  }

  const stories = storiesOverride ?? discoverStories(resolved);
  const graph: StoryGraph = buildStoryGraph(resolved, stories);

  const seeds = options.seeds?.length
    ? [...options.seeds]
    : [...(graph.byTopic.get(topic) ?? [])];
  const selected = selectAffectedClosure(graph, seeds);

  const statuses: Record<string, StoryCheckStatus> = {};
  const outcomes = new Map<string, { slug: string; status: StoryCheckStatus; output: string }>();
  const flaked: string[] = [];
  const flakeBudget = Math.max(0, options.flakeRetries ?? 1);

  for (const id of selected) {
    const node = graph.nodes.get(id)!;
    const blockedBy = node.meta.requires.find((req) => statuses[req] === "fail" || statuses[req] === "blocked");
    if (blockedBy) {
      statuses[id] = "blocked";
      outcomes.set(id, { slug: node.story.slug, status: "blocked", output: `blocked by prerequisite ${blockedBy}` });
      continue;
    }

    let attempt = options.checkStory(node, resolved);
    if (!attempt.passed && classifyFailure(attempt.output) === "deterministic" && flakeBudget > 0) {
      for (let retry = 0; retry < flakeBudget; retry++) {
        const rerun = options.checkStory(node, resolved);
        if (rerun.passed) {
          attempt = rerun;
          flaked.push(id);
          break;
        }
        attempt = rerun;
      }
    }
    const status: StoryCheckStatus = attempt.passed ? "pass" : "fail";
    statuses[id] = status;
    outcomes.set(id, { slug: node.story.slug, status, output: attempt.output });
  }

  const analysis = analyzeFailures(outcomes, options.circuitThreshold ?? 3);
  const failingNodes = selected
    .filter((id) => statuses[id] === "fail")
    .map((id) => graph.nodes.get(id)!);
  const deterministicFailingNodes = failingNodes.filter(
    (node) => analysis.failures[node.story.id]?.failureClass === "deterministic",
  );

  let repair: IsolatedRepairResult | undefined;
  if (
    options.repair
    && failingNodes.length > 0
    && deterministicFailingNodes.length === failingNodes.length
    && !analysis.circuitOpen
  ) {
    const combinedSig = createHash("sha256")
      .update(failingNodes.map((n) => `${n.story.id}:${analysis.failures[n.story.id]?.signature ?? ""}`).join("\n"))
      .digest("hex")
      .slice(0, 12);
    const summary = failingNodes
      .map((n) => `${n.story.slug}: ${analysis.failures[n.story.id]?.line ?? "failed"}`)
      .join("\n");
    repair = runIsolatedRepair(resolved, failingNodes, {
      jobId: `${topic}-${options.deliveryId}`.replace(/[^a-zA-Z0-9._-]+/g, "-"),
      failureSignature: combinedSig,
      failureSummary: summary,
      recheck: (wtDir) => {
        const logs: string[] = [];
        for (const node of failingNodes) {
          const res = options.checkStory(node, wtDir);
          logs.push(`${node.story.slug}: ${res.passed ? "PASS" : "FAIL"} ${res.output.trim().slice(-200)}`);
          if (!res.passed) return { passed: false, output: logs.join("\n") };
        }
        return { passed: true, output: logs.join("\n") };
      },
      ...(options.agentRunner ? { agentRunner: options.agentRunner } : {}),
    });
  }

  const failingSlugs = failingNodes.map((n) => n.story.slug).sort();
  const prevState = readMonitorState(resolved);
  const changedFailing = JSON.stringify(prevState.lastFailing) !== JSON.stringify(failingSlugs);
  let notified = false;
  if (changedFailing && options.onNotify) {
    options.onNotify(failingSlugs, {
      version: 1,
      topic,
      deliveryId: options.deliveryId,
      recordedAt: new Date().toISOString(),
      deduplicated: false,
      selected,
      statuses,
      flaked,
      analysis,
      ...(repair ? { repair } : {}),
      ok: failingNodes.length === 0 || repair?.state === "verified",
    });
    notified = true;
  }
  writeMonitorState(resolved, failingSlugs);

  const receipt: QaEventReceipt = {
    version: 1,
    topic,
    deliveryId: options.deliveryId,
    recordedAt: new Date().toISOString(),
    deduplicated: false,
    selected,
    statuses,
    flaked,
    analysis,
    ...(repair ? { repair } : {}),
    notified,
    ok: failingNodes.length === 0 || repair?.state === "verified",
  };
  writeWhole(existingFile, `${JSON.stringify(receipt, null, 2)}\n`);
  return receipt;
}

/** Deliver a `contract.tick` event for outside-state checks (e.g. emulator drift, live API probes). */
export function runQaTick(
  root: string,
  options: Omit<DispatchEventOptions, "deliveryId"> & { readonly deliveryId?: string },
  storiesOverride?: readonly QaStory[],
): QaEventReceipt {
  const deliveryId = options.deliveryId ?? `tick-${Date.now()}`;
  return dispatchQaEvent(root, "contract.tick", { ...options, deliveryId }, storiesOverride);
}

/** Snapshot tracked story files for file-change watching. */
export function snapshotTrackedInputs(root: string, stories: readonly QaStory[]): Map<string, string> {
  const resolved = path.resolve(root);
  const digests = new Map<string, string>();
  for (const story of stories) {
    for (const rel of [story.spec, ...story.srcFiles, ...story.testFiles, ...story.qaFiles]) {
      if (!digests.has(rel)) {
        digests.set(rel, fileDigestIfExists(path.join(resolved, rel)));
      }
    }
  }
  return digests;
}

/** Poll story tracked files and dispatch `files.changed` after edits settle (bounded by `maxCycles` when set). */
export async function watchQa(root: string, options: WatchQaOptions): Promise<readonly QaEventReceipt[]> {
  const resolved = path.resolve(root);
  const intervalMs = Math.max(10, options.intervalMs ?? 500);
  const settleMs = Math.max(0, options.settleMs ?? 0);
  const receipts: QaEventReceipt[] = [];
  let stories = discoverStories(resolved);
  let baseline = snapshotTrackedInputs(resolved, stories);
  let cycle = 0;

  while (options.maxCycles === undefined || cycle < options.maxCycles) {
    cycle += 1;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    stories = discoverStories(resolved);
    const current = snapshotTrackedInputs(resolved, stories);
    const changed: string[] = [];
    for (const [file, digest] of current) {
      if (baseline.get(file) !== digest) changed.push(file);
    }
    for (const file of baseline.keys()) {
      if (!current.has(file)) changed.push(file);
    }
    if (changed.length === 0) {
      options.onCycle?.(cycle, []);
      continue;
    }
    if (settleMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, settleMs));
    }
    baseline = snapshotTrackedInputs(resolved, stories);
    const changedSet = new Set(changed);
    const seeds = stories
      .filter((s) => [s.spec, ...s.srcFiles, ...s.testFiles, ...s.qaFiles].some((f) => changedSet.has(f)))
      .map((s) => s.id);
    const deliveryId = `watch-${cycle}-${createHash("sha256").update(changed.sort().join(",")).digest("hex").slice(0, 8)}`;
    const receipt = dispatchQaEvent(resolved, "files.changed", {
      deliveryId,
      seeds,
      repair: options.repair,
      checkStory: options.checkStory,
      agentRunner: options.agentRunner,
    }, stories);
    receipts.push(receipt);
    options.onCycle?.(cycle, changed, receipt);
  }
  return receipts;
}
