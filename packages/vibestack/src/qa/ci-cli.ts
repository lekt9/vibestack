import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { CI_QA_DIR, scaffoldCiQa, syncCiQa } from "./ci-gen.ts";
import {
  auditCiWorkflows,
  checkJourneyCoverage,
  checkPassedOnPr,
  computeCiScope,
  computeSkillCacheKey,
  evaluateAutofixGuard,
  mergeShardResults,
  runAppJourney,
  runShardExecution,
  runSkillEvals,
  verifyShardPlan,
  type PrCheckRecord,
} from "./ci-gate.ts";

export interface CiQaCliIo {
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
}

export const CI_QA_USAGE = `usage: vibestack ci qa <command> [options] [<dir>]

Build, sync, and enforce an unbrowse-core-style CI QA system derived from spec/**/*.md.

  init [--shards <n>] [--base-branch <b1,b2>] [--agent <claude|codex>] [--force] [--json] [<dir>]
      Generate .github/workflows/{pr-check,pr-agent-checks,qa,staging-autofix}.yml
      and .github/qa/{journeys.json,checklist.md,app-journey.json,skill-evals.json,agentic-scenarios.json}.

  sync [--shards <n>] [--check] [--json] [<dir>]
      Regenerate .github/qa/* and shard matrices from spec/**/*.md (preserving waivers and custom journeys).
      Use --check in CI to fail on spec-to-CI-QA drift.

  coverage [--journeys <path>] [--checklist <path>] [--json] [<dir>]
      Verify 100% of spec/**/*.md stories are covered in journeys.json and mapped in checklist.md (or explicitly waived).

  audit-workflows [--dir <workflows-dir>] [--json] [<dir>]
      Audit CI QA workflows for trust boundaries, read-only unprivileged PR checks, SHA-256 verification, and inline injection safety.

  merge-shards --checklist <path> (--plan <workflow.yml>... | --results <dir> [--out <report.md>]) [--json]
      Validate shard-matrix completeness (--plan) or merge shard result JSONs with zero omissions/duplicates (--results).

  run-shard --shard <k> --shards <n> [--checklist <path>] [--out <file.json>] [--json] [<dir>]
      Execute checks assigned to shard k and write structured shard result JSON.

  scope [--base <ref>] [--head <ref>] [--files <a,b,c>] [--incomplete] [--json] [<dir>]
      Classify changes as docs-only fast skip vs. code/spec/workflow QA required.

  passed-on-pr --tree <sha> --prs <file-or-json> [--json]
      Decide whether a push can safely skip redundant QA because the exact git tree passed on its merged same-repo PR.

  autofix-guard --branch <name> [--open-prs <n>] [--max-prs <n>] [--failure-class <deterministic|environmental>] [--circuit-open] [--files <a,b>] [--diff-file <path>] [--json]
      Verify autofix loop prevention, branch allowlist, open-PR cap, environmental skip, and protected-file/check-loosening diff guard.

  run-journey [--file <path>] [--out <dir>] [--json] [<dir>]
      Run model-free deterministic journey steps and record structured receipts.

  skill-evals [--file <path>] [--key] [--json] [<dir>]
      Compute content-addressed skill trigger cache key (--key) or run prompt-match/hook/skill trigger checks.`;

interface ParsedCiArgs {
  readonly json: boolean;
  readonly check: boolean;
  readonly force: boolean;
  readonly key: boolean;
  readonly incomplete: boolean;
  readonly circuitOpen: boolean;
  readonly help: boolean;
  readonly values: ReadonlyMap<string, readonly string[]>;
  readonly positionals: readonly string[];
}

const VALUE_FLAGS = new Set([
  "--shards", "--shard", "--base-branch", "--agent", "--journeys", "--checklist",
  "--dir", "--plan", "--results", "--out", "--base", "--head", "--files",
  "--tree", "--prs", "--branch", "--open-prs", "--max-prs", "--failure-class",
  "--diff-file", "--file", "--allowed-branches",
]);

function parseCiArgs(argv: readonly string[]): ParsedCiArgs {
  const values = new Map<string, string[]>();
  const positionals: string[] = [];
  let json = false;
  let check = false;
  let force = false;
  let key = false;
  let incomplete = false;
  let circuitOpen = false;
  let help = false;

  const pushValue = (flag: string, value: string) => {
    const list = values.get(flag) ?? [];
    list.push(value);
    values.set(flag, list);
  };

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === "--") continue;
    if (raw === "--json") { json = true; continue; }
    if (raw === "--check") { check = true; continue; }
    if (raw === "--force") { force = true; continue; }
    if (raw === "--key") { key = true; continue; }
    if (raw === "--incomplete") { incomplete = true; continue; }
    if (raw === "--circuit-open") { circuitOpen = true; continue; }
    if (raw === "-h" || raw === "--help") { help = true; continue; }

    const eq = raw.indexOf("=");
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    const inline = eq >= 0 ? raw.slice(eq + 1) : undefined;
    if (VALUE_FLAGS.has(flag)) {
      const value = inline ?? argv[++i];
      if (value === undefined) throw new Error(`${flag} requires a value`);
      pushValue(flag, value);
      continue;
    }
    if (raw.startsWith("-")) throw new Error(`unknown option: ${raw}`);
    positionals.push(raw);
  }

  return { json, check, force, key, incomplete, circuitOpen, help, values, positionals };
}

const firstVal = (parsed: ParsedCiArgs, flag: string): string | undefined => parsed.values.get(flag)?.[0];
const allVals = (parsed: ParsedCiArgs, flag: string): readonly string[] => parsed.values.get(flag) ?? [];

function resolveTargetRoot(cwd: string, parsed: ParsedCiArgs): string {
  const dir = parsed.positionals[0];
  return dir ? path.resolve(cwd, dir) : path.resolve(cwd);
}

function readGitChangedFiles(root: string, base: string, head: string): { files: string[]; incomplete: boolean } {
  const res = spawnSync("git", ["diff", "--name-only", `${base}...${head}`], {
    cwd: root,
    encoding: "utf8",
  });
  if (res.status !== 0) {
    return { files: [], incomplete: true };
  }
  const files = (res.stdout ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return { files, incomplete: false };
}

export function runCiQaCommand(
  cwd: string,
  argv: readonly string[],
  io: CiQaCliIo = {},
): number {
  const out = io.stdout ?? ((text: string) => process.stdout.write(text));
  const err = io.stderr ?? ((text: string) => process.stderr.write(text));
  const [sub, ...rest] = argv;

  if (!sub || sub === "-h" || sub === "--help") {
    out(`${CI_QA_USAGE}\n`);
    return 0;
  }

  let parsed: ParsedCiArgs;
  try {
    parsed = parseCiArgs(rest);
  } catch (error) {
    err(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  if (parsed.help) {
    out(`${CI_QA_USAGE}\n`);
    return 0;
  }

  const root = resolveTargetRoot(cwd, parsed);
  const emit = (payload: unknown, text: string, ok: boolean): number => {
    out(parsed.json ? `${JSON.stringify(payload, null, 2)}\n` : `${text}\n`);
    return ok ? 0 : 1;
  };

  if (sub === "init") {
    const shardsRaw = firstVal(parsed, "--shards");
    const shards = shardsRaw ? Number(shardsRaw) : undefined;
    const baseBranches = firstVal(parsed, "--base-branch")?.split(",").map((s) => s.trim()).filter(Boolean);
    const agentRaw = firstVal(parsed, "--agent");
    const agent = agentRaw === "claude" || agentRaw === "codex" ? agentRaw : undefined;
    const res = scaffoldCiQa(root, {
      ...(shards !== undefined ? { shards } : {}),
      ...(baseBranches?.length ? { baseBranches } : {}),
      ...(agent ? { agent } : {}),
      force: parsed.force,
    });
    return emit(res, `CI_QA_INIT shards=${res.shards} journeys=${res.journeys} written=${res.written.length} skipped=${res.skipped.length}`, res.ok);
  }

  if (sub === "sync") {
    const shardsRaw = firstVal(parsed, "--shards");
    const shards = shardsRaw ? Number(shardsRaw) : undefined;
    const res = syncCiQa(root, {
      ...(shards !== undefined ? { shards } : {}),
      checkOnly: parsed.check,
    });
    return emit(
      res,
      res.ok
        ? `CI_QA_SYNC_OK shards=${res.shards} journeys=${res.journeys} updated=${res.updated.length}`
        : `CI_QA_SYNC_DRIFT drifted=${res.drifted.join(",")}`,
      res.ok,
    );
  }

  if (sub === "coverage") {
    const res = checkJourneyCoverage(
      root,
      firstVal(parsed, "--journeys"),
      firstVal(parsed, "--checklist"),
    );
    return emit(
      res,
      res.ok
        ? `JOURNEYS_COVERED stories=${res.totalStories} journeys=${res.totalJourneys} walked=${res.walked} waived=${res.waived}`
        : `JOURNEYS_UNCOVERED missingStories=${res.missingStories.length} uncovered=${res.uncoveredJourneys.length} invalidChecks=${res.invalidChecks.length}`,
      res.ok,
    );
  }

  if (sub === "audit-workflows") {
    const res = auditCiWorkflows(root, firstVal(parsed, "--dir"));
    return emit(
      res,
      res.ok
        ? `WORKFLOW_AUDIT_OK files=${res.auditedFiles.join(",")}`
        : `WORKFLOW_AUDIT_FAIL violations=${res.violations.join("; ")}`,
      res.ok,
    );
  }

  if (sub === "merge-shards") {
    const checklist = firstVal(parsed, "--checklist") ?? path.join(root, CI_QA_DIR, "checklist.md");
    const absChecklist = path.isAbsolute(checklist) ? checklist : path.resolve(cwd, checklist);
    const plans = allVals(parsed, "--plan");
    if (plans.length > 0) {
      const absPlans = plans.map((p) => (path.isAbsolute(p) ? p : path.resolve(cwd, p)));
      const res = verifyShardPlan(absChecklist, absPlans);
      return emit(
        res,
        res.ok
          ? `SHARD_PLAN_OK shards=${res.shards} checks=${res.checks}`
          : `SHARD_PLAN_FAIL ${res.errors.join("; ")}`,
        res.ok,
      );
    }
    const resultsDir = firstVal(parsed, "--results");
    if (!resultsDir) {
      err("merge-shards requires either --plan <workflow.yml> or --results <dir>\n");
      return 2;
    }
    const absResults = path.isAbsolute(resultsDir) ? resultsDir : path.resolve(cwd, resultsDir);
    const outPath = firstVal(parsed, "--out");
    const absOut = outPath ? (path.isAbsolute(outPath) ? outPath : path.resolve(cwd, outPath)) : undefined;
    const res = mergeShardResults(absChecklist, absResults, absOut);
    return emit(
      res,
      res.ok
        ? `SHARDS_MERGED_OK passed=${res.passedCount}/${res.totalExpected}`
        : `SHARDS_MERGED_FAIL failed=${res.failedChecks.length} missing=${res.missingChecks.length} duplicates=${res.duplicateChecks.length} extra=${res.extraChecks.length}`,
      res.ok,
    );
  }

  if (sub === "run-shard") {
    const shard = Number(firstVal(parsed, "--shard") ?? "1");
    const shards = Number(firstVal(parsed, "--shards") ?? "1");
    const checklist = firstVal(parsed, "--checklist") ?? path.join(CI_QA_DIR, "checklist.md");
    const absChecklist = path.isAbsolute(checklist) ? checklist : path.join(root, checklist);
    const outFile = firstVal(parsed, "--out");
    const absOut = outFile ? (path.isAbsolute(outFile) ? outFile : path.join(root, outFile)) : undefined;
    const res = runShardExecution(root, shard, shards, absChecklist, absOut);
    return emit(res, `SHARD_RUN shard=${res.shard} checks=${res.checks.length} passed=${res.passed}`, res.passed);
  }

  if (sub === "scope") {
    const filesFlag = firstVal(parsed, "--files");
    const base = firstVal(parsed, "--base");
    const head = firstVal(parsed, "--head") ?? "HEAD";
    let files: string[] = [];
    let incomplete = parsed.incomplete;
    if (filesFlag !== undefined) {
      files = filesFlag.split(",").map((f) => f.trim()).filter(Boolean);
    } else if (base) {
      const diff = readGitChangedFiles(root, base, head);
      files = diff.files;
      incomplete = incomplete || diff.incomplete;
    }
    const res = computeCiScope(files, incomplete);
    return emit(res, `CI_SCOPE runQa=${res.runQa} reason=${res.reason}`, true);
  }

  if (sub === "passed-on-pr") {
    const tree = firstVal(parsed, "--tree") ?? "";
    const prsArg = firstVal(parsed, "--prs") ?? "[]";
    const prsRaw = fs.existsSync(prsArg) ? fs.readFileSync(prsArg, "utf8") : prsArg;
    const prs = JSON.parse(prsRaw) as PrCheckRecord[];
    const res = checkPassedOnPr(tree, prs);
    return emit(res, `PASSED_ON_PR skip=${res.skip} reason=${res.reason}`, true);
  }

  if (sub === "autofix-guard") {
    const branch = firstVal(parsed, "--branch") ?? "";
    const openAutofixPrs = Number(firstVal(parsed, "--open-prs") ?? "0");
    const maxOpenPrs = firstVal(parsed, "--max-prs") ? Number(firstVal(parsed, "--max-prs")) : undefined;
    const allowedBranches = firstVal(parsed, "--allowed-branches")?.split(",").map((s) => s.trim()).filter(Boolean);
    const failureRaw = firstVal(parsed, "--failure-class");
    const failureClass = failureRaw === "environmental" ? "environmental" : "deterministic";
    const changedFiles = firstVal(parsed, "--files")?.split(",").map((s) => s.trim()).filter(Boolean);
    const diffFile = firstVal(parsed, "--diff-file");
    const diffText = diffFile && fs.existsSync(diffFile) ? fs.readFileSync(diffFile, "utf8") : undefined;
    const res = evaluateAutofixGuard({
      branch,
      openAutofixPrs,
      ...(maxOpenPrs !== undefined ? { maxOpenPrs } : {}),
      ...(allowedBranches?.length ? { allowedBranches } : {}),
      failureClass,
      circuitOpen: parsed.circuitOpen,
      ...(changedFiles ? { changedFiles } : {}),
      ...(diffText ? { diffText } : {}),
    });
    return emit(
      res,
      res.allowed ? `AUTOFIX_ALLOWED branch=${branch}` : `AUTOFIX_BLOCKED ${res.reasons.join("; ")}`,
      res.allowed,
    );
  }

  if (sub === "run-journey") {
    const res = runAppJourney(root, firstVal(parsed, "--file"), firstVal(parsed, "--out"));
    return emit(
      res,
      `CLI_CHECK pass=${res.ok} steps=${res.passedSteps}/${res.totalSteps}`,
      res.ok,
    );
  }

  if (sub === "skill-evals") {
    const evalsFile = firstVal(parsed, "--file");
    if (parsed.key) {
      const cacheKey = computeSkillCacheKey(root, evalsFile);
      return emit({ key: cacheKey }, cacheKey, true);
    }
    const res = runSkillEvals(root, evalsFile);
    return emit(
      res,
      `SKILL_EVALS ok=${res.ok} passed=${res.passed}/${res.total} key=${res.key}`,
      res.ok,
    );
  }

  err(`unknown ci qa subcommand: ${sub}\n${CI_QA_USAGE}\n`);
  return 2;
}
