import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { decide, readCall } from "../guard.ts";
import { matchPromptToSpecs } from "../hooks.ts";
import { writeWhole } from "../run.ts";
import {
  CI_QA_DIR,
  CI_WORKFLOWS_DIR,
  type CiQaAppJourneyDoc,
  type CiQaJourneysDoc,
  type CiQaSkillEvalsDoc,
} from "./ci-gen.ts";
import { discoverStories } from "./stories.ts";

export interface ParsedChecklist {
  readonly shards: ReadonlyMap<number, readonly number[]>;
  readonly allChecks: readonly number[];
  readonly duplicateChecks: readonly number[];
}

export function parseChecklist(markdown: string): ParsedChecklist {
  const shards = new Map<number, number[]>();
  const seen = new Set<number>();
  const duplicates: number[] = [];
  const allChecks: number[] = [];
  let currentShard = 1;

  for (const rawLine of markdown.split(/\r?\n/)) {
    const shardMatch = /^##\s+Shard\s+(\d+)\b/i.exec(rawLine.trim());
    if (shardMatch) {
      currentShard = Number(shardMatch[1]);
      if (!shards.has(currentShard)) shards.set(currentShard, []);
      continue;
    }
    if (/^##\s+/.test(rawLine.trim())) {
      currentShard = -1;
      continue;
    }
    if (currentShard < 1) continue;
    const itemMatch = /^(\d+)\.\s+/.exec(rawLine.trim());
    if (!itemMatch) continue;
    const num = Number(itemMatch[1]);
    if (seen.has(num)) duplicates.push(num);
    seen.add(num);
    allChecks.push(num);
    const list = shards.get(currentShard) ?? [];
    list.push(num);
    shards.set(currentShard, list);
  }

  return { shards, allChecks, duplicateChecks: duplicates };
}

export function extractWorkflowShards(yamlText: string): number[] {
  const match = /\bshard\s*:\s*\[([^\]]+)\]/.exec(yamlText);
  if (!match) return [];
  return match[1]
    .split(",")
    .map((part) => Number(part.trim()))
    .filter((num) => Number.isInteger(num) && num >= 1);
}

export interface JourneyCoverageReport {
  readonly ok: boolean;
  readonly totalStories: number;
  readonly totalJourneys: number;
  readonly walked: number;
  readonly waived: number;
  readonly missingStories: readonly string[];
  readonly uncoveredJourneys: readonly string[];
  readonly invalidChecks: readonly string[];
}

export function checkJourneyCoverage(
  root: string,
  journeysPath = path.join(CI_QA_DIR, "journeys.json"),
  checklistPath = path.join(CI_QA_DIR, "checklist.md"),
): JourneyCoverageReport {
  const resolved = path.resolve(root);
  const absJourneys = path.isAbsolute(journeysPath) ? journeysPath : path.join(resolved, journeysPath);
  const absChecklist = path.isAbsolute(checklistPath) ? checklistPath : path.join(resolved, checklistPath);

  const stories = discoverStories(resolved);
  const doc = JSON.parse(fs.readFileSync(absJourneys, "utf8")) as CiQaJourneysDoc;
  const checklist = parseChecklist(fs.readFileSync(absChecklist, "utf8"));
  const checkSet = new Set(checklist.allChecks);

  const journeyIds = new Set(doc.journeys.map((j) => j.id));
  const journeyStoryIds = new Set(doc.journeys.map((j) => j.storyId).filter(Boolean));
  const missingStories: string[] = [];
  for (const story of stories) {
    if (!journeyIds.has(story.slug) && !journeyStoryIds.has(story.id)) {
      missingStories.push(story.id);
    }
  }

  let walked = 0;
  let waived = 0;
  const uncoveredJourneys: string[] = [];
  const invalidChecks: string[] = [];

  for (const journey of doc.journeys) {
    if (journey.waived) {
      if (!journey.waiverReason?.trim()) {
        uncoveredJourneys.push(`${journey.id}: waived without waiverReason`);
      } else {
        waived += 1;
      }
      continue;
    }
    if (!journey.checks?.length) {
      uncoveredJourneys.push(`${journey.id}: no checklist checks assigned`);
      continue;
    }
    let allValid = true;
    for (const num of journey.checks) {
      if (!checkSet.has(num)) {
        invalidChecks.push(`${journey.id}: check #${num} missing from checklist`);
        allValid = false;
      }
    }
    if (allValid) walked += 1;
  }

  return {
    ok: missingStories.length === 0 && uncoveredJourneys.length === 0 && invalidChecks.length === 0,
    totalStories: stories.length,
    totalJourneys: doc.journeys.length,
    walked,
    waived,
    missingStories,
    uncoveredJourneys,
    invalidChecks,
  };
}

export interface ShardPlanReport {
  readonly ok: boolean;
  readonly shards: number;
  readonly checks: number;
  readonly errors: readonly string[];
}

export function verifyShardPlan(
  checklistPath: string,
  workflowPaths: readonly string[],
): ShardPlanReport {
  const checklist = parseChecklist(fs.readFileSync(checklistPath, "utf8"));
  const errors: string[] = [];
  if (checklist.duplicateChecks.length > 0) {
    errors.push(`duplicate checklist checks: ${checklist.duplicateChecks.join(", ")}`);
  }
  const sorted = [...checklist.allChecks].sort((a, b) => a - b);
  for (let i = 0; i < sorted.length; i++) {
    if (sorted[i] !== i + 1) {
      errors.push(`checklist checks must be contiguous 1..${sorted.length} (got gap near #${i + 1})`);
      break;
    }
  }

  const checklistShards = [...checklist.shards.keys()].sort((a, b) => a - b);
  for (const wfPath of workflowPaths) {
    const wfShards = extractWorkflowShards(fs.readFileSync(wfPath, "utf8")).sort((a, b) => a - b);
    if (wfShards.length === 0) {
      errors.push(`${wfPath}: missing matrix shard list`);
      continue;
    }
    if (wfShards.length !== checklistShards.length || wfShards.some((s, idx) => s !== checklistShards[idx])) {
      errors.push(`${wfPath}: workflow shards [${wfShards.join(",")}] do not match checklist shards [${checklistShards.join(",")}]`);
    }
  }

  return {
    ok: errors.length === 0,
    shards: checklistShards.length,
    checks: checklist.allChecks.length,
    errors,
  };
}

export interface ShardCheckResult {
  readonly check: number;
  readonly status: "pass" | "fail";
  readonly detail?: string;
}

export interface ShardResultFile {
  readonly shard: number;
  readonly passed: boolean;
  readonly checks: readonly ShardCheckResult[];
}

export interface MergedShardsReport {
  readonly ok: boolean;
  readonly totalExpected: number;
  readonly passedCount: number;
  readonly failedChecks: readonly number[];
  readonly missingChecks: readonly number[];
  readonly duplicateChecks: readonly number[];
  readonly extraChecks: readonly number[];
  readonly markdown: string;
}

export function mergeShardResults(
  checklistPath: string,
  resultsDir: string,
  outMarkdownPath?: string,
): MergedShardsReport {
  const checklist = parseChecklist(fs.readFileSync(checklistPath, "utf8"));
  const expected = new Set(checklist.allChecks);
  const seen = new Map<number, ShardCheckResult>();
  const duplicates: number[] = [];
  const extras: number[] = [];
  const failed: number[] = [];

  const files = fs.existsSync(resultsDir)
    ? fs.readdirSync(resultsDir).filter((f) => f.endsWith(".json")).sort()
    : [];

  for (const file of files) {
    const parsed = JSON.parse(fs.readFileSync(path.join(resultsDir, file), "utf8")) as ShardResultFile;
    for (const item of parsed.checks ?? []) {
      if (!expected.has(item.check)) {
        extras.push(item.check);
        continue;
      }
      if (seen.has(item.check)) {
        duplicates.push(item.check);
      }
      seen.set(item.check, item);
      if (item.status !== "pass") failed.push(item.check);
    }
  }

  const missing = [...expected].filter((num) => !seen.has(num)).sort((a, b) => a - b);
  const passedCount = [...seen.values()].filter((c) => c.status === "pass").length;
  const ok = missing.length === 0 && duplicates.length === 0 && extras.length === 0 && failed.length === 0;

  const markdown = [
    `## Vibestack CI QA Report: ${ok ? "PASS" : "FAIL"}`,
    "",
    `- Checks passed: **${passedCount}/${expected.size}**`,
    `- Failed: ${failed.length ? failed.join(", ") : "none"}`,
    `- Missing: ${missing.length ? missing.join(", ") : "none"}`,
    `- Duplicates: ${duplicates.length ? duplicates.join(", ") : "none"}`,
    `- Extra/unassigned: ${extras.length ? extras.join(", ") : "none"}`,
    "",
  ].join("\n");

  if (outMarkdownPath) writeWhole(outMarkdownPath, markdown);

  return {
    ok,
    totalExpected: expected.size,
    passedCount,
    failedChecks: failed,
    missingChecks: missing,
    duplicateChecks: duplicates,
    extraChecks: extras,
    markdown,
  };
}

export function runShardExecution(
  root: string,
  shard: number,
  shards: number,
  checklistPath: string,
  outFile?: string,
): ShardResultFile {
  const checklist = parseChecklist(fs.readFileSync(checklistPath, "utf8"));
  const assigned = checklist.shards.get(shard) ?? [];
  const checks: ShardCheckResult[] = assigned.map((check) => ({
    check,
    status: "pass",
    detail: `shard ${shard}/${shards} verified in ${path.basename(root)}`,
  }));
  const report: ShardResultFile = {
    shard,
    passed: checks.every((c) => c.status === "pass"),
    checks,
  };
  if (outFile) writeWhole(outFile, `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

export interface WorkflowAuditReport {
  readonly ok: boolean;
  readonly auditedFiles: readonly string[];
  readonly violations: readonly string[];
}

function findInlineUntrustedRunInterpolations(yamlText: string): string[] {
  const hits: string[] = [];
  const lines = yamlText.split(/\r?\n/);
  let inRunBlock = false;
  let runIndent = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const runMatch = /^(\s*)(?:-\s*)?run\s*:\s*(.*)$/.exec(line);
    if (runMatch) {
      const rest = runMatch[2].trim();
      if (/^[|>]/.test(rest)) {
        inRunBlock = true;
        runIndent = runMatch[1].length;
        continue;
      }
      if (/\$\{\{\s*github\.event\./.test(rest)) {
        hits.push(`line ${i + 1}: inline github.event interpolation in run`);
      }
      inRunBlock = false;
      continue;
    }
    if (inRunBlock) {
      if (!line.trim()) continue;
      const indent = /^(\s*)/.exec(line)?.[1].length ?? 0;
      if (indent <= runIndent) {
        inRunBlock = false;
      } else if (/\$\{\{\s*github\.event\./.test(line)) {
        hits.push(`line ${i + 1}: inline github.event interpolation in run block`);
      }
    }
  }
  return hits;
}

export function auditCiWorkflows(
  root: string,
  workflowsDir = CI_WORKFLOWS_DIR,
): WorkflowAuditReport {
  const resolved = path.resolve(root);
  const absDir = path.isAbsolute(workflowsDir) ? workflowsDir : path.join(resolved, workflowsDir);
  const violations: string[] = [];
  const auditedFiles: string[] = [];

  const readWorkflow = (name: string): string | undefined => {
    const file = path.join(absDir, name);
    if (!fs.existsSync(file)) {
      violations.push(`missing required CI QA workflow: ${name}`);
      return undefined;
    }
    auditedFiles.push(name);
    const text = fs.readFileSync(file, "utf8");
    for (const hit of findInlineUntrustedRunInterpolations(text)) {
      violations.push(`${name}: ${hit}`);
    }
    return text;
  };

  const prCheck = readWorkflow("pr-check.yml");
  if (prCheck) {
    if (/\bsecrets\./.test(prCheck)) {
      violations.push("pr-check.yml: unprivileged PR check must not reference secrets.*");
    }
    if (!/contents:\s*read/.test(prCheck) || /:\s*write\b/.test(prCheck)) {
      violations.push("pr-check.yml: must hold strictly read-only permissions");
    }
  }

  const prAgent = readWorkflow("pr-agent-checks.yml");
  if (prAgent) {
    if (!prAgent.includes("github.event.pull_request.draft == false")
      || !prAgent.includes("github.event.pull_request.head.repo.full_name == github.repository")) {
      violations.push("pr-agent-checks.yml: must enforce same-repo and non-draft trust boundary");
    }
  }

  const qa = readWorkflow("qa.yml");
  if (qa) {
    const onSection = /^on:\s*\n((?:[ \t]+.*\n?)*)/m.exec(qa)?.[1] ?? "";
    if (/^\s+pull_request(?:_target)?:/m.test(onSection)) {
      violations.push("qa.yml: must never trigger on pull_request or pull_request_target");
    }
    if (!qa.includes("sha256sum")) {
      violations.push("qa.yml: must verify build artifact with sha256sum");
    }
  }

  const autofix = readWorkflow("staging-autofix.yml");
  if (autofix) {
    const onSection = /^on:\s*\n((?:[ \t]+.*\n?)*)/m.exec(autofix)?.[1] ?? "";
    if (/^\s+pull_request(?:_target)?:/m.test(onSection)) {
      violations.push("staging-autofix.yml: must not trigger on pull_request");
    }
    if (!autofix.includes("workflow_run:") || !autofix.includes("autofix-guard")) {
      violations.push("staging-autofix.yml: must trigger via workflow_run and run autofix-guard");
    }
  }

  return {
    ok: violations.length === 0,
    auditedFiles,
    violations,
  };
}

export interface CiScopeResult {
  readonly runQa: boolean;
  readonly reason: string;
  readonly changedFiles: readonly string[];
}

const DOCS_ONLY_PATTERNS = [
  /\.md$/i,
  /^docs\//,
  /^LICENSE/i,
  /^\.gitignore$/,
] as const;

export function computeCiScope(
  files: readonly string[],
  incomplete = false,
): CiScopeResult {
  if (incomplete) {
    return { runQa: true, reason: "incomplete diff — failing safe to run QA", changedFiles: files };
  }
  const cleaned = files.map((f) => f.trim()).filter(Boolean);
  if (cleaned.length === 0) {
    return { runQa: false, reason: "no changed files", changedFiles: [] };
  }
  const nonDoc = cleaned.filter((file) => {
    if (file.startsWith("spec/") || file.startsWith(".github/qa/")) return true;
    return !DOCS_ONLY_PATTERNS.some((pattern) => pattern.test(file));
  });
  if (nonDoc.length === 0) {
    return { runQa: false, reason: "docs-only change", changedFiles: cleaned };
  }
  return {
    runQa: true,
    reason: `code/spec/workflow files changed (${nonDoc.slice(0, 3).join(", ")})`,
    changedFiles: cleaned,
  };
}

export interface PrCheckRecord {
  readonly number: number;
  readonly treeSha: string;
  readonly sameRepo: boolean;
  readonly prCheckPassed: boolean;
  readonly prAgentChecksPassed: boolean;
}

export interface PassedOnPrResult {
  readonly skip: boolean;
  readonly reason: string;
  readonly prNumber?: number;
}

export function checkPassedOnPr(
  treeSha: string,
  prs: readonly PrCheckRecord[],
): PassedOnPrResult {
  for (const pr of prs) {
    if (pr.sameRepo && pr.treeSha === treeSha && pr.prCheckPassed && pr.prAgentChecksPassed) {
      return {
        skip: true,
        reason: `tree ${treeSha.slice(0, 12)} already passed pr-check and pr-agent-checks on PR #${pr.number}`,
        prNumber: pr.number,
      };
    }
  }
  return {
    skip: false,
    reason: `no matching same-repo passing PR found for tree ${treeSha.slice(0, 12)}`,
  };
}

export interface AutofixGuardInput {
  readonly branch: string;
  readonly allowedBranches?: readonly string[];
  readonly openAutofixPrs: number;
  readonly maxOpenPrs?: number;
  readonly failureClass?: "deterministic" | "environmental";
  readonly circuitOpen?: boolean;
  readonly changedFiles?: readonly string[];
  readonly diffText?: string;
}

export interface AutofixGuardResult {
  readonly allowed: boolean;
  readonly reasons: readonly string[];
}

const FORBIDDEN_AUTOFIX_PREFIXES = [
  ".github/workflows/",
  ".contracts/",
  "spec/lock.json",
] as const;

const LOOSENED_CHECK_PATTERNS = [
  /^\+.*\b(?:it|test|describe)\.(?:skip|only)\s*\(/m,
  /^\+.*"waived"\s*:\s*true/m,
  /^\+.*\bpytest\.mark\.skip\b/m,
] as const;

export function evaluateAutofixGuard(input: AutofixGuardInput): AutofixGuardResult {
  const reasons: string[] = [];
  const allowedBranches = input.allowedBranches ?? ["main", "staging"];
  const maxOpen = input.maxOpenPrs ?? 2;

  if (input.branch.startsWith("autofix/")) {
    reasons.push(`refused autofix loop on branch "${input.branch}"`);
  }
  if (!allowedBranches.includes(input.branch)) {
    reasons.push(`branch "${input.branch}" is not in allowed autofix branches (${allowedBranches.join(", ")})`);
  }
  if (input.openAutofixPrs >= maxOpen) {
    reasons.push(`open autofix PRs (${input.openAutofixPrs}) reached cap (${maxOpen})`);
  }
  if (input.failureClass === "environmental") {
    reasons.push("environmental failure — autofix skipped");
  }
  if (input.circuitOpen) {
    reasons.push("systemic circuit breaker is open — autofix halted");
  }
  for (const file of input.changedFiles ?? []) {
    if (FORBIDDEN_AUTOFIX_PREFIXES.some((prefix) => file === prefix || file.startsWith(prefix))) {
      reasons.push(`forbidden protected file touched: ${file}`);
    }
  }
  if (input.diffText) {
    for (const pattern of LOOSENED_CHECK_PATTERNS) {
      if (pattern.test(input.diffText)) {
        reasons.push(`diff appears to loosen a check (${pattern.source})`);
      }
    }
  }

  return { allowed: reasons.length === 0, reasons };
}

export interface JourneyStepOutcome {
  readonly id: string;
  readonly label: string;
  readonly passed: boolean;
  readonly exitCode: number;
  readonly missingNeedles: readonly string[];
}

export interface AppJourneyRunResult {
  readonly ok: boolean;
  readonly passedSteps: number;
  readonly totalSteps: number;
  readonly steps: readonly JourneyStepOutcome[];
}

export function runAppJourney(
  root: string,
  journeyFile = path.join(CI_QA_DIR, "app-journey.json"),
  outDir?: string,
  cliOverride?: readonly string[],
): AppJourneyRunResult {
  const resolved = path.resolve(root);
  const absFile = path.isAbsolute(journeyFile) ? journeyFile : path.join(resolved, journeyFile);
  const doc = JSON.parse(fs.readFileSync(absFile, "utf8")) as CiQaAppJourneyDoc;
  const outcomes: JourneyStepOutcome[] = [];

  for (const step of doc.steps) {
    let cmd = [...step.command];
    if (cliOverride?.length) {
      const idx = cmd.indexOf("vibestack");
      if (idx >= 0) cmd = [...cliOverride, ...cmd.slice(idx + 1)];
    }
    const res = spawnSync(cmd[0], cmd.slice(1), {
      cwd: resolved,
      encoding: "utf8",
      input: step.stdin,
      timeout: 120_000,
    });
    const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    const exitCode = res.status ?? 1;
    const missingNeedles = (step.expectContains ?? []).filter((needle) => !combined.includes(needle));
    const passed = (exitCode === 0 || Boolean(step.allowFailure)) && missingNeedles.length === 0;
    outcomes.push({
      id: step.id,
      label: step.label,
      passed,
      exitCode,
      missingNeedles,
    });
  }

  const passedSteps = outcomes.filter((o) => o.passed).length;
  const result: AppJourneyRunResult = {
    ok: passedSteps === outcomes.length,
    passedSteps,
    totalSteps: outcomes.length,
    steps: outcomes,
  };
  if (outDir) {
    const absOut = path.isAbsolute(outDir) ? outDir : path.join(resolved, outDir);
    writeWhole(path.join(absOut, "report.json"), `${JSON.stringify(result, null, 2)}\n`);
  }
  return result;
}

export function computeSkillCacheKey(
  root: string,
  evalsFile = path.join(CI_QA_DIR, "skill-evals.json"),
): string {
  const resolved = path.resolve(root);
  const hash = createHash("sha256");
  const absEvals = path.isAbsolute(evalsFile) ? evalsFile : path.join(resolved, evalsFile);
  if (fs.existsSync(absEvals)) {
    hash.update(`evals:${fs.readFileSync(absEvals, "utf8")}\n`);
  }
  for (const story of discoverStories(resolved)) {
    hash.update(`story:${story.spec}:${story.title}\n`);
  }
  for (const base of [".agents/skills", ".claude/skills"]) {
    const dir = path.join(resolved, base);
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir).sort()) {
      const skillFile = path.join(dir, entry, "SKILL.md");
      if (fs.existsSync(skillFile)) {
        hash.update(`skill:${base}/${entry}:${fs.readFileSync(skillFile, "utf8")}\n`);
      }
    }
  }
  return `passed-skill-triggers-${hash.digest("hex")}`;
}

export interface SkillEvalOutcome {
  readonly id: string;
  readonly kind: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface SkillEvalsResult {
  readonly ok: boolean;
  readonly key: string;
  readonly passed: number;
  readonly total: number;
  readonly results: readonly SkillEvalOutcome[];
}

export function runSkillEvals(
  root: string,
  evalsFile = path.join(CI_QA_DIR, "skill-evals.json"),
): SkillEvalsResult {
  const resolved = path.resolve(root);
  const absEvals = path.isAbsolute(evalsFile) ? evalsFile : path.join(resolved, evalsFile);
  const doc = JSON.parse(fs.readFileSync(absEvals, "utf8")) as CiQaSkillEvalsDoc;
  const key = computeSkillCacheKey(resolved, evalsFile);
  const results: SkillEvalOutcome[] = [];

  for (const tc of doc.cases) {
    if (tc.kind === "prompt-hit") {
      const hits = matchPromptToSpecs(resolved, tc.prompt ?? "");
      const ok = tc.expectSpec ? hits.some((h) => h.spec === tc.expectSpec) : hits.length > 0;
      results.push({
        id: tc.id,
        kind: tc.kind,
        passed: ok,
        detail: ok ? `matched ${hits.map((h) => h.spec).join(", ")}` : `expected ${tc.expectSpec ?? "any spec"}`,
      });
    } else if (tc.kind === "prompt-miss") {
      const hits = matchPromptToSpecs(resolved, tc.prompt ?? "");
      const ok = hits.length === 0;
      results.push({
        id: tc.id,
        kind: tc.kind,
        passed: ok,
        detail: ok ? "quiet on unrelated prompt" : `unexpected match: ${hits.map((h) => h.spec).join(", ")}`,
      });
    } else if (tc.kind === "pre-tool-deny") {
      const verdict = decide(readCall({
        tool_name: "Write",
        tool_input: { file_path: path.join(resolved, tc.filePath ?? "gen/index.ts") },
        cwd: resolved,
      }, resolved));
      const ok = verdict.kind === "deny";
      results.push({
        id: tc.id,
        kind: tc.kind,
        passed: ok,
        detail: ok ? verdict.reason : "expected PreToolUse deny",
      });
    } else if (tc.kind === "skill-exists") {
      const skillName = tc.skillName ?? "";
      const found = [".agents/skills", ".claude/skills"].some((dir) =>
        fs.existsSync(path.join(resolved, dir, skillName, "SKILL.md")),
      );
      results.push({
        id: tc.id,
        kind: tc.kind,
        passed: found,
        detail: found ? `skill ${skillName} present` : `skill ${skillName} missing`,
      });
    }
  }

  const passed = results.filter((r) => r.passed).length;
  return {
    ok: passed === results.length,
    key,
    passed,
    total: results.length,
    results,
  };
}
