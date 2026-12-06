import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeWhole } from "../run.ts";
import { fileDigestIfExists } from "../util.ts";
import type { StoryGraphNode } from "./graph.ts";
import { gitTopLevel } from "./qualify.ts";

export const QA_REPAIRS_DIR = ".cache/qa/repairs";
export const QA_VERIFIED_REPAIRS_FILE = ".cache/qa/verified-repairs.json";

export type RepairOutcomeState = "verified" | "rejected" | "review-required" | "failed" | "skipped";
export type RepairMethod = "command" | "recall" | "agent" | "review-only" | "none";

export interface RepairAttempt {
  readonly method: RepairMethod;
  readonly state: RepairOutcomeState;
  readonly reason: string;
  readonly durationMs: number;
}

export interface IsolatedRepairResult {
  readonly jobId: string;
  readonly state: RepairOutcomeState;
  readonly method: RepairMethod;
  readonly reason: string;
  readonly patchPath?: string;
  readonly modelCalls: number;
  readonly pinnedVerifiers: readonly string[];
  readonly tamperedVerifiers: readonly string[];
  readonly history: readonly RepairAttempt[];
}

export interface VerifiedRepairEntry {
  readonly key: string;
  readonly patch: string;
  readonly recordedAt: string;
  readonly storyIds: readonly string[];
}

export interface IsolatedRepairOptions {
  readonly jobId?: string;
  readonly failureSignature: string;
  readonly failureSummary: string;
  readonly recheck: (worktreeDir: string) => { readonly passed: boolean; readonly output: string };
  readonly agentRunner?: (worktreeDir: string, prompt: string) => { readonly exitCode: number; readonly output: string };
  readonly timeoutMs?: number;
}

function runGitRaw(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv, input?: string): string {
  return execFileSync("git", args, {
    cwd,
    env: env ?? process.env,
    input,
    encoding: "utf8",
    stdio: [input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
  });
}

function runGit(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv, input?: string): string {
  return runGitRaw(cwd, args, env, input).trim();
}

function snapshotWorkspace(repoRoot: string, tmpDir: string): { readonly tree: string; readonly commit: string } {
  const baseHead = runGit(repoRoot, ["rev-parse", "HEAD"]);
  const tempIndex = path.join(tmpDir, "snapshot.index");
  const env = { ...process.env, GIT_INDEX_FILE: tempIndex };
  runGit(repoRoot, ["read-tree", baseHead], env);
  runGit(repoRoot, ["add", "-A", "--", ".", ":!.cache", ":!.spec-cache", ":!.contract-runs"], env);
  const tree = runGit(repoRoot, ["write-tree"], env);
  const commit = runGit(
    repoRoot,
    ["commit-tree", tree, "-p", baseHead, "-m", "vibestack-qa-snapshot"],
    {
      ...env,
      GIT_AUTHOR_NAME: "vibestack-qa",
      GIT_AUTHOR_EMAIL: "qa@vibestack.local",
      GIT_COMMITTER_NAME: "vibestack-qa",
      GIT_COMMITTER_EMAIL: "qa@vibestack.local",
    },
  );
  return { tree, commit };
}

function collectPinnedVerifiers(root: string, nodes: readonly StoryGraphNode[]): string[] {
  const resolved = path.resolve(root);
  const patterns = new Set<string>([
    "spec/**/*.md",
    "spec/lock.json",
    "test/counterexamples/**",
    "test/traces/**",
  ]);
  const explicit = new Set<string>();
  for (const node of nodes) {
    explicit.add(node.story.spec);
    for (const f of node.story.testFiles) explicit.add(f);
    for (const f of node.story.qaFiles) explicit.add(f);
    for (const pat of node.meta.verifierInputs) patterns.add(pat);
  }
  for (const pat of patterns) {
    try {
      for (const matched of fs.globSync(pat, { cwd: resolved })) {
        const rel = matched.replaceAll("\\", "/");
        if (rel && !rel.startsWith("..")) {
          const stat = fs.lstatSync(path.join(resolved, rel), { throwIfNoEntry: false });
          if (stat?.isFile()) explicit.add(rel);
        }
      }
    } catch { /* ignore invalid glob */ }
  }
  return [...explicit]
    .filter((rel) => fs.lstatSync(path.join(resolved, rel), { throwIfNoEntry: false })?.isFile())
    .sort();
}

function hashPinnedVerifiers(dir: string, files: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const rel of files) {
    out.set(rel, fileDigestIfExists(path.join(dir, rel)));
  }
  return out;
}

function findTamperedVerifiers(
  expected: ReadonlyMap<string, string>,
  dir: string,
): string[] {
  const tampered: string[] = [];
  for (const [rel, expectedHash] of expected) {
    const actualHash = fileDigestIfExists(path.join(dir, rel));
    if (actualHash !== expectedHash) tampered.push(rel);
  }
  return tampered;
}

function readVerifiedRepairs(root: string): Record<string, VerifiedRepairEntry> {
  const file = path.join(path.resolve(root), QA_VERIFIED_REPAIRS_FILE);
  if (!fs.existsSync(file)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, VerifiedRepairEntry>) : {};
  } catch {
    return {};
  }
}

function writeVerifiedRepair(root: string, entry: VerifiedRepairEntry): void {
  const store = readVerifiedRepairs(root);
  store[entry.key] = entry;
  writeWhole(path.join(path.resolve(root), QA_VERIFIED_REPAIRS_FILE), `${JSON.stringify(store, null, 2)}\n`);
}

function recallKey(
  baseCommit: string,
  failureSignature: string,
  pinnedHashes: ReadonlyMap<string, string>,
): string {
  const hash = createHash("sha256")
    .update(baseCommit)
    .update("\0")
    .update(failureSignature);
  for (const [file, digest] of [...pinnedHashes.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    hash.update(`\0${file}=${digest}`);
  }
  return hash.digest("hex");
}

function defaultAgentRunner(worktreeDir: string, prompt: string, timeoutMs: number): { exitCode: number; output: string } {
  const agent = (process.env.VIBESTACK_REPAIR_AGENT ?? process.env.CONTRACT_REPAIR_AGENT ?? "codex").toLowerCase();
  const cmd = agent === "claude"
    ? ["claude", "-p", prompt, "--permission-mode", "bypassPermissions", "--max-turns", "25"]
    : ["codex", "exec", "--full-auto", prompt];
  const res = spawnSync(cmd[0], cmd.slice(1), {
    cwd: worktreeDir,
    encoding: "utf8",
    timeout: timeoutMs,
  });
  return {
    exitCode: res.status ?? 1,
    output: `${res.stdout ?? ""}\n${res.stderr ?? ""}`,
  };
}

function linkNodeModulesIfNeeded(repoRoot: string, wtDir: string): void {
  const nm = path.join(repoRoot, "node_modules");
  const target = path.join(wtDir, "node_modules");
  if (fs.existsSync(nm) && !fs.existsSync(target)) {
    fs.symlinkSync(nm, target, "dir");
  }
}

function withDetachedWorktree<T>(repoRoot: string, commit: string, prefix: string, fn: (wtDir: string) => T): T {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const wtDir = path.join(tmp, "wt");
  try {
    runGit(repoRoot, ["worktree", "add", "--detach", wtDir, commit]);
    linkNodeModulesIfNeeded(repoRoot, wtDir);
    return fn(wtDir);
  } finally {
    try {
      runGit(repoRoot, ["worktree", "remove", "--force", wtDir]);
    } catch { /* ignore cleanup failure */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function verifyCandidateInCleanWorktree(
  repoRoot: string,
  baseCommit: string,
  patch: string,
  pinnedHashes: ReadonlyMap<string, string>,
  recheck: IsolatedRepairOptions["recheck"],
): { readonly ok: boolean; readonly tampered: string[]; readonly reason: string } {
  return withDetachedWorktree(repoRoot, baseCommit, "vibestack-verify-", (verifyDir) => {
    if (patch.trim()) {
      const apply = spawnSync("git", ["apply", "--whitespace=nowarn", "-"], {
        cwd: verifyDir,
        input: patch,
        encoding: "utf8",
      });
      if ((apply.status ?? 1) !== 0) {
        return {
          ok: false,
          tampered: [],
          reason: `candidate patch failed clean git apply: ${(apply.stderr ?? "").trim().slice(-200)}`,
        };
      }
    }
    const tampered = findTamperedVerifiers(pinnedHashes, verifyDir);
    if (tampered.length > 0) {
      return {
        ok: false,
        tampered,
        reason: `verifier-tampered: candidate modified pinned verifier file(s): ${tampered.join(", ")}`,
      };
    }
    const result = recheck(verifyDir);
    if (!result.passed) {
      return {
        ok: false,
        tampered: [],
        reason: `fresh clean-worktree recheck failed: ${result.output.trim().slice(-240)}`,
      };
    }
    return { ok: true, tampered: [], reason: "verified in clean worktree with untouched pinned verifiers" };
  });
}

/**
 * Run 3-tier isolated verifier-pinned repair (`command` -> `recall` -> `agent`) without mutating the user's
 * working tree. Respects `review-only` policies and verifies every candidate patch in a second clean worktree
 * against cryptographic SHA-256 pins of specs, tests, and counterexamples before emitting `candidate.patch`.
 */
export function runIsolatedRepair(
  root: string,
  failingNodes: readonly StoryGraphNode[],
  options: IsolatedRepairOptions,
): IsolatedRepairResult {
  const resolved = path.resolve(root);
  const jobId = options.jobId ?? `repair-${randomUUID().slice(0, 8)}`;
  const pinnedVerifiers = collectPinnedVerifiers(resolved, failingNodes);
  const history: RepairAttempt[] = [];

  if (failingNodes.length === 0) {
    return {
      jobId,
      state: "skipped",
      method: "none",
      reason: "no failing stories to repair",
      modelCalls: 0,
      pinnedVerifiers,
      tamperedVerifiers: [],
      history,
    };
  }

  // Review-only short-circuit: never enter repair or emit a patch.
  const reviewOnly = failingNodes.filter((n) => n.meta.repair.kind === "review-only");
  if (reviewOnly.length > 0) {
    const names = reviewOnly.map((n) => n.story.slug).join(", ");
    history.push({ method: "review-only", state: "review-required", reason: `policy=review-only on ${names}`, durationMs: 0 });
    return {
      jobId,
      state: "review-required",
      method: "review-only",
      reason: `manual review required for: ${names}`,
      modelCalls: 0,
      pinnedVerifiers,
      tamperedVerifiers: [],
      history,
    };
  }

  const repoRoot = gitTopLevel(resolved);
  if (!repoRoot) {
    return {
      jobId,
      state: "failed",
      method: "none",
      reason: "isolated repair requires a git repository with at least one commit",
      modelCalls: 0,
      pinnedVerifiers,
      tamperedVerifiers: [],
      history,
    };
  }

  const snapTmp = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-snap-"));
  let baseTree: string;
  let baseCommit: string;
  try {
    const snap = snapshotWorkspace(repoRoot, snapTmp);
    baseTree = snap.tree;
    baseCommit = snap.commit;
  } finally {
    fs.rmSync(snapTmp, { recursive: true, force: true });
  }

  const pinnedHashes = hashPinnedVerifiers(resolved, pinnedVerifiers);
  const rKey = recallKey(baseTree, options.failureSignature, pinnedHashes);
  let modelCalls = 0;
  let lastTampered: string[] = [];

  const saveAndReturn = (method: RepairMethod, patch: string, reason: string): IsolatedRepairResult => {
    const patchPath = path.join(resolved, QA_REPAIRS_DIR, jobId, "candidate.patch");
    writeWhole(patchPath, patch);
    writeVerifiedRepair(resolved, {
      key: rKey,
      patch,
      recordedAt: new Date().toISOString(),
      storyIds: failingNodes.map((n) => n.story.id),
    });
    return {
      jobId,
      state: "verified",
      method,
      reason,
      patchPath: path.relative(resolved, patchPath).replaceAll("\\", "/"),
      modelCalls,
      pinnedVerifiers,
      tamperedVerifiers: [],
      history,
    };
  };

  // Tier 1: Deterministic command repair (if declared on failing nodes).
  const cmdNodes = failingNodes.filter((n) => n.meta.repair.kind === "command");
  if (cmdNodes.length === failingNodes.length && cmdNodes.length > 0) {
    const cmd = (cmdNodes[0].meta.repair as { readonly kind: "command"; readonly command: readonly string[] }).command;
    const t0 = performance.now();
    const patch = withDetachedWorktree(repoRoot, baseCommit, "vibestack-cmd-", (wtDir) => {
      const res = spawnSync(cmd[0], cmd.slice(1), {
        cwd: wtDir,
        encoding: "utf8",
        timeout: options.timeoutMs ?? 120_000,
      });
      if ((res.status ?? 1) !== 0) return undefined;
      return runGitRaw(wtDir, ["diff", "HEAD"]);
    });
    if (patch !== undefined) {
      const verified = verifyCandidateInCleanWorktree(repoRoot, baseCommit, patch, pinnedHashes, options.recheck);
      const durationMs = Math.round(performance.now() - t0);
      if (verified.ok) {
        history.push({ method: "command", state: "verified", reason: verified.reason, durationMs });
        return saveAndReturn("command", patch, verified.reason);
      }
      lastTampered = verified.tampered;
      history.push({ method: "command", state: "rejected", reason: verified.reason, durationMs });
    } else {
      history.push({ method: "command", state: "failed", reason: `repair command exited non-zero: ${cmd.join(" ")}`, durationMs: Math.round(performance.now() - t0) });
    }
  }

  // Tier 2: Zero-token recall repair when every failing node opts into recall (or after command miss).
  const allRecall = failingNodes.every((n) => n.meta.repair.kind === "recall");
  if (allRecall) {
    const cached = readVerifiedRepairs(resolved)[rKey];
    if (cached) {
      const t0 = performance.now();
      const verified = verifyCandidateInCleanWorktree(repoRoot, baseCommit, cached.patch, pinnedHashes, options.recheck);
      const durationMs = Math.round(performance.now() - t0);
      if (verified.ok) {
        history.push({ method: "recall", state: "verified", reason: "replayed verified patch with 0 model calls", durationMs });
        return saveAndReturn("recall", cached.patch, "replayed verified patch with 0 model calls");
      }
      lastTampered = verified.tampered;
      history.push({ method: "recall", state: "rejected", reason: verified.reason, durationMs });
    }
  }

  // Tier 3: Isolated agent repair in detached worktree #1, independently verified in clean worktree #2.
  const t0 = performance.now();
  modelCalls += 1;
  const prompt = [
    "Fix the failing story QA check(s) in this isolated worktree.",
    `Stories: ${failingNodes.map((n) => n.story.id).join(", ")}`,
    `Failure summary:\n${options.failureSummary}`,
    "Hard rules: fix the implementation root cause only. Do NOT modify specs, test files, fixtures, or counterexamples — any edit to pinned verifiers is automatically rejected.",
  ].join("\n\n");

  const agentRun = withDetachedWorktree(repoRoot, baseCommit, "vibestack-agent-", (wtDir) => {
    const runner = options.agentRunner ?? ((dir: string, p: string) => defaultAgentRunner(dir, p, options.timeoutMs ?? 300_000));
    const res = runner(wtDir, prompt);
    const diff = runGitRaw(wtDir, ["diff", "HEAD"]);
    return { res, diff };
  });

  if (agentRun.res.exitCode !== 0 && !agentRun.diff.trim()) {
    const durationMs = Math.round(performance.now() - t0);
    const reason = `agent repair exited ${agentRun.res.exitCode} without producing a patch`;
    history.push({ method: "agent", state: "failed", reason, durationMs });
    return {
      jobId,
      state: "failed",
      method: "agent",
      reason,
      modelCalls,
      pinnedVerifiers,
      tamperedVerifiers: lastTampered,
      history,
    };
  }

  const verified = verifyCandidateInCleanWorktree(repoRoot, baseCommit, agentRun.diff, pinnedHashes, options.recheck);
  const durationMs = Math.round(performance.now() - t0);
  if (verified.ok) {
    history.push({ method: "agent", state: "verified", reason: verified.reason, durationMs });
    return saveAndReturn("agent", agentRun.diff, verified.reason);
  }
  history.push({ method: "agent", state: "rejected", reason: verified.reason, durationMs });
  return {
    jobId,
    state: "rejected",
    method: "agent",
    reason: verified.reason,
    modelCalls,
    pinnedVerifiers,
    tamperedVerifiers: verified.tampered,
    history,
  };
}
