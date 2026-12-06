import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../config.ts";
import { writeWhole } from "../run.ts";
import { buildStoryGraph } from "./graph.ts";
import { discoverStories, type QaStory } from "./stories.ts";

export const CI_QA_WORKFLOW_FILES = [
  "pr-check.yml",
  "pr-agent-checks.yml",
  "qa.yml",
  "staging-autofix.yml",
] as const;

export const CI_QA_DIR = ".github/qa";
export const CI_WORKFLOWS_DIR = ".github/workflows";

export interface CiQaJourney {
  readonly id: string;
  readonly title: string;
  readonly source: "spec" | "baseline" | "custom";
  readonly spec?: string;
  readonly storyId?: string;
  readonly layer: string;
  readonly requires: readonly string[];
  readonly checks: readonly number[];
  readonly shard: number;
  readonly waived?: boolean;
  readonly waiverReason?: string;
}

export interface CiQaJourneysDoc {
  readonly version: 1;
  readonly shards: number;
  readonly journeys: readonly CiQaJourney[];
}

export interface CiQaAppJourneyStep {
  readonly id: string;
  readonly label: string;
  readonly command: readonly string[];
  readonly stdin?: string;
  readonly expectContains?: readonly string[];
  readonly allowFailure?: boolean;
}

export interface CiQaAppJourneyDoc {
  readonly version: 1;
  readonly runner: string;
  readonly steps: readonly CiQaAppJourneyStep[];
}

export interface CiQaSkillEvalCase {
  readonly id: string;
  readonly kind: "prompt-hit" | "prompt-miss" | "pre-tool-deny" | "skill-exists";
  readonly prompt?: string;
  readonly expectSpec?: string;
  readonly filePath?: string;
  readonly skillName?: string;
}

export interface CiQaSkillEvalsDoc {
  readonly version: 1;
  readonly cases: readonly CiQaSkillEvalCase[];
}

export interface CiQaAgenticScenario {
  readonly id: string;
  readonly shard: number;
  readonly storyId?: string;
  readonly prompt: string;
  readonly cli: "claude" | "codex";
  readonly mustGroundInOutput: readonly string[];
  readonly maxTurns: number;
  readonly maxCostUsd: number;
  readonly maxStopBlocks: number;
}

export interface CiQaAgenticScenariosDoc {
  readonly version: 1;
  readonly scenarios: readonly CiQaAgenticScenario[];
}

export interface CiQaRunnerInfo {
  readonly hasNodePackage: boolean;
  readonly cliPrefix: readonly string[];
  readonly cliDisplay: string;
  readonly baseBranches: readonly string[];
  readonly buildCmd: string;
  readonly checkCmd: string;
}

export interface CiQaScaffoldOptions {
  readonly shards?: number;
  readonly baseBranches?: readonly string[];
  readonly agent?: "claude" | "codex";
  readonly ifMissingOnly?: boolean;
  readonly force?: boolean;
}

export interface CiQaScaffoldResult {
  readonly ok: boolean;
  readonly shards: number;
  readonly journeys: number;
  readonly written: readonly string[];
  readonly skipped: readonly string[];
}

export interface CiQaSyncResult {
  readonly ok: boolean;
  readonly checkOnly: boolean;
  readonly shards: number;
  readonly journeys: number;
  readonly updated: readonly string[];
  readonly drifted: readonly string[];
}

const DEFAULT_BASE_BRANCHES = ["main", "staging"] as const;

export function detectVibestackRunner(root: string, baseBranches?: readonly string[]): CiQaRunnerInfo {
  const resolved = path.resolve(root);
  const pkgPath = path.join(resolved, "package.json");
  const hasNodePackage = fs.existsSync(pkgPath);
  const hasPnpm = fs.existsSync(path.join(resolved, "pnpm-lock.yaml"))
    || fs.existsSync(path.join(resolved, "pnpm-workspace.yaml"));
  let hasBuildScript = false;
  let hasCheckScript = false;
  if (hasNodePackage) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string> };
      hasBuildScript = typeof pkg.scripts?.build === "string";
      hasCheckScript = typeof pkg.scripts?.check === "string";
    } catch {
      /* ignore malformed package.json */
    }
  }
  const cliPrefix: readonly string[] = hasNodePackage
    ? (hasPnpm ? ["pnpm", "exec", "vibestack"] : ["npx", "vibestack"])
    : ["vibestack"];
  const cliDisplay = cliPrefix.join(" ");
  const buildCmd = hasNodePackage
    ? (hasBuildScript ? (hasPnpm ? "pnpm build" : "npm run build") : `${cliDisplay} gen`)
    : `${cliDisplay} gen`;
  const checkCmd = hasNodePackage && hasCheckScript
    ? (hasPnpm ? "pnpm check --frozen" : "npm run check -- --frozen")
    : `${cliDisplay} check --frozen`;
  const branches = baseBranches?.length ? [...baseBranches] : [...DEFAULT_BASE_BRANCHES];
  return {
    hasNodePackage,
    cliPrefix,
    cliDisplay,
    baseBranches: branches,
    buildCmd,
    checkCmd,
  };
}

function readExistingJourneys(root: string): CiQaJourneysDoc | undefined {
  const file = path.join(root, CI_QA_DIR, "journeys.json");
  if (!fs.existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<CiQaJourneysDoc>;
    if (Array.isArray(parsed.journeys)) {
      return {
        version: 1,
        shards: typeof parsed.shards === "number" && parsed.shards >= 1 ? parsed.shards : 1,
        journeys: parsed.journeys,
      };
    }
  } catch {
    /* ignore unreadable file */
  }
  return undefined;
}

function resolveShardCount(storyCount: number, explicit?: number, existing?: CiQaJourneysDoc): number {
  if (explicit !== undefined) return Math.max(1, Math.min(8, Math.floor(explicit)));
  if (existing && existing.shards >= 1) return Math.max(1, Math.min(8, existing.shards));
  const totalItems = storyCount + 2;
  return Math.min(4, Math.max(1, Math.ceil(totalItems / 3)));
}

function discoverInstalledSkillNames(root: string): string[] {
  const names = new Set<string>();
  for (const base of [".agents/skills", ".claude/skills"]) {
    const dir = path.join(root, base);
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const skillFile = path.join(dir, entry.name, "SKILL.md");
      if (fs.existsSync(skillFile)) names.add(entry.name);
    }
  }
  return [...names].sort();
}

function buildJourneysDoc(root: string, stories: readonly QaStory[], requestedShards?: number): CiQaJourneysDoc {
  const existing = readExistingJourneys(root);
  const existingById = new Map((existing?.journeys ?? []).map((j) => [j.id, j]));
  const graph = buildStoryGraph(root, stories);
  const shards = resolveShardCount(stories.length, requestedShards, existing);

  interface RawEntry {
    id: string;
    title: string;
    source: "spec" | "baseline" | "custom";
    spec?: string;
    storyId?: string;
    layer: string;
    requires: readonly string[];
    waived?: boolean;
    waiverReason?: string;
  }

  const rawEntries: RawEntry[] = [
    {
      id: "spec-frozen-and-proofs",
      title: "Formal spec check (--frozen), proofs, and conformance traces stay green",
      source: "baseline",
      layer: "source",
      requires: [],
    },
    {
      id: "hooks-and-gen-guard",
      title: "Cross-host PreToolUse gen/ protection, UserPromptSubmit matching, and scoped Stop hook hold",
      source: "baseline",
      layer: "behavioral",
      requires: ["spec-frozen-and-proofs"],
    },
  ];

  for (const id of graph.order) {
    const node = graph.nodes.get(id)!;
    const prev = existingById.get(node.story.slug);
    rawEntries.push({
      id: node.story.slug,
      title: `${node.story.spec}: ${node.story.title}`,
      source: "spec",
      spec: node.story.spec,
      storyId: node.story.id,
      layer: node.story.qaFiles.length > 0 ? "behavioral" : "execution",
      requires: node.meta.requires,
      ...(prev?.waived ? { waived: true, waiverReason: prev.waiverReason ?? "waived" } : {}),
    });
  }

  for (const prev of existing?.journeys ?? []) {
    if (prev.source === "custom" && !rawEntries.some((r) => r.id === prev.id)) {
      rawEntries.push({
        id: prev.id,
        title: prev.title,
        source: "custom",
        ...(prev.spec ? { spec: prev.spec } : {}),
        ...(prev.storyId ? { storyId: prev.storyId } : {}),
        layer: prev.layer || "behavioral",
        requires: prev.requires ?? [],
        ...(prev.waived ? { waived: true, waiverReason: prev.waiverReason ?? "waived" } : {}),
      });
    }
  }

  let checkNumber = 1;
  const journeys: CiQaJourney[] = rawEntries.map((entry, idx) => {
    const shard = (idx % shards) + 1;
    if (entry.waived) {
      return {
        ...entry,
        checks: [],
        shard,
      };
    }
    const assigned = checkNumber++;
    return {
      ...entry,
      checks: [assigned],
      shard,
    };
  });

  return { version: 1, shards, journeys };
}

export function renderChecklistMd(doc: CiQaJourneysDoc): string {
  const lines: string[] = [
    "# Vibestack CI QA Checklist",
    "",
    "<!-- Generated by `vibestack ci qa sync`. Keep in sync with `spec/**/*.md` and `.github/qa/journeys.json`. -->",
    "",
  ];
  for (let shard = 1; shard <= doc.shards; shard++) {
    lines.push(`## Shard ${shard}`);
    lines.push("");
    const items = doc.journeys.filter((j) => j.shard === shard && !j.waived && j.checks.length > 0);
    if (items.length === 0) {
      lines.push("_(No assigned active checks in this shard.)_");
      lines.push("");
      continue;
    }
    for (const item of items) {
      for (const num of item.checks) {
        const specNote = item.spec ? ` (\`${item.spec}\`)` : "";
        lines.push(`${num}. **${item.id}** [${item.layer}] — ${item.title}${specNote}`);
      }
    }
    lines.push("");
  }
  const waived = doc.journeys.filter((j) => j.waived);
  if (waived.length > 0) {
    lines.push("## Waived Journeys");
    lines.push("");
    for (const item of waived) {
      lines.push(`- **${item.id}**: ${item.waiverReason ?? "waived"}`);
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function buildAppJourneyDoc(root: string, runner: CiQaRunnerInfo): CiQaAppJourneyDoc {
  const cli = [...runner.cliPrefix];
  const steps: CiQaAppJourneyStep[] = [
    {
      id: "qa-status",
      label: "Inspect story QA coverage summary",
      command: [...cli, "qa", "status", "--summary", "--json"],
      expectContains: ["\"ok\": true", "\"summary\""],
    },
    {
      id: "qa-graph",
      label: "Verify causal story dependency DAG",
      command: [...cli, "qa", "graph", "--json"],
      expectContains: ["\"ok\": true"],
    },
    {
      id: "ci-qa-coverage",
      label: "Verify 100% story-to-journey coverage",
      command: [...cli, "ci", "qa", "coverage", "--json"],
      expectContains: ["\"ok\": true"],
    },
    {
      id: "ci-qa-audit",
      label: "Audit CI QA workflow security boundaries",
      command: [...cli, "ci", "qa", "audit-workflows", "--json"],
      expectContains: ["\"ok\": true"],
    },
    {
      id: "hook-pre-tool-guard",
      label: "Verify PreToolUse hook denies writes into tool-owned paths",
      command: [...cli, "hook", "pre-tool"],
      stdin: JSON.stringify({
        tool_name: "Write",
        tool_input: { file_path: runner.hasNodePackage ? "gen/index.ts" : "spec/lock.json" },
      }),
      expectContains: ["\"permissionDecision\":\"deny\""],
    },
  ];
  if (fs.existsSync(path.join(root, "emulators.json"))) {
    steps.push({
      id: "emulate-audit",
      label: "Audit local emulator registry",
      command: [...cli, "emulate", "audit", "--json"],
      expectContains: ["\"ok\": true"],
    });
  }
  return {
    version: 1,
    runner: runner.cliDisplay,
    steps,
  };
}

function buildSkillEvalsDoc(
  root: string,
  stories: readonly QaStory[],
  hasNodePackage: boolean,
): CiQaSkillEvalsDoc {
  const cases: CiQaSkillEvalCase[] = [
    {
      id: "pre-tool-denies-owned",
      kind: "pre-tool-deny",
      filePath: hasNodePackage ? "gen/index.ts" : "spec/lock.json",
    },
    {
      id: "unrelated-prompt-stays-quiet",
      kind: "prompt-miss",
      prompt: "Adjust CSS border color on the marketing footer banner",
    },
  ];
  for (const story of stories.slice(0, 6)) {
    const cleanTitle = story.title.replace(/^Story:\s*/i, "");
    cases.push({
      id: `prompt-hit-${story.slug}`,
      kind: "prompt-hit",
      prompt: `Verify and implement ${cleanTitle}`,
      expectSpec: story.spec,
    });
  }
  for (const skillName of discoverInstalledSkillNames(root)) {
    cases.push({
      id: `skill-installed-${skillName}`,
      kind: "skill-exists",
      skillName,
    });
  }
  return { version: 1, cases };
}

function buildAgenticScenariosDoc(
  stories: readonly QaStory[],
  shards: number,
  agent: "claude" | "codex",
): CiQaAgenticScenariosDoc {
  const scenarios: CiQaAgenticScenario[] = stories.map((story, idx) => ({
    id: `agentic-${story.slug}`,
    shard: (idx % shards) + 1,
    storyId: story.id,
    prompt: `Inspect ${story.spec} (${story.title}) and summarize its invariants without modifying gen/.`,
    cli: agent,
    mustGroundInOutput: [story.title.replace(/^Story:\s*/i, "")],
    maxTurns: 4,
    maxCostUsd: 0.25,
    maxStopBlocks: 0,
  }));
  if (scenarios.length === 0) {
    scenarios.push({
      id: "agentic-spec-index",
      shard: 1,
      prompt: "Inspect the project spec directory and confirm gen/ is protected without modifying files.",
      cli: agent,
      mustGroundInOutput: ["spec"],
      maxTurns: 3,
      maxCostUsd: 0.2,
      maxStopBlocks: 0,
    });
  }
  return { version: 1, scenarios };
}

function setupStepsYaml(runner: CiQaRunnerInfo): string {
  if (runner.hasNodePackage) {
    return [
      "      - uses: actions/checkout@v7",
      "      - uses: pnpm/action-setup@v6",
      "      - uses: actions/setup-node@v7",
      "        with:",
      "          node-version-file: .nvmrc",
      "          cache: pnpm",
      "      - run: pnpm install --frozen-lockfile --ignore-scripts",
    ].join("\n");
  }
  return [
    "      - uses: actions/checkout@v7",
    "      - uses: actions/setup-node@v7",
    "        with:",
    "          node-version: 26",
    "      - run: npm install -g vibestack",
  ].join("\n");
}

function renderShardList(shards: number): string {
  return `[${Array.from({ length: shards }, (_, i) => i + 1).join(", ")}]`;
}

function renderPrCheckWorkflow(runner: CiQaRunnerInfo): string {
  const cli = runner.cliDisplay;
  return `name: pr-check

on:
  pull_request:

concurrency:
  group: pr-check-\${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: true

permissions:
  contents: read

jobs:
  security-and-coverage:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
${setupStepsYaml(runner)}
      - name: Audit CI QA workflows
        run: ${cli} ci qa audit-workflows --json
      - name: Verify spec-to-CI-QA sync
        run: ${cli} ci qa sync --check --json
      - name: Verify 100% story-to-journey coverage
        run: ${cli} ci qa coverage --json
      - name: Verify shard plan alignment
        run: >-
          ${cli} ci qa merge-shards
          --checklist .github/qa/checklist.md
          --plan .github/workflows/qa.yml
          --plan .github/workflows/pr-agent-checks.yml
          --json

  cli-check:
    needs: [security-and-coverage]
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
${setupStepsYaml(runner)}
      - name: Run model-free deterministic app journey
        run: ${cli} ci qa run-journey --file .github/qa/app-journey.json --out .cache/qa/journey --json
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: pr-check-journey
          path: .cache/qa/journey

  verdict:
    needs: [security-and-coverage, cli-check]
    if: always()
    runs-on: ubuntu-latest
    steps:
      - name: Evaluate PR check verdict
        env:
          SEC_RESULT: \${{ needs.security-and-coverage.result }}
          CLI_RESULT: \${{ needs.cli-check.result }}
        run: |
          if [ "$SEC_RESULT" != "success" ] || [ "$CLI_RESULT" != "success" ]; then
            echo "pr-check failed (security=$SEC_RESULT, cli=$CLI_RESULT)"
            exit 1
          fi
          echo "PR_CHECK_PASS"
`;
}

function renderPrAgentChecksWorkflow(runner: CiQaRunnerInfo, shards: number): string {
  const cli = runner.cliDisplay;
  const shardList = renderShardList(shards);
  const sameRepoGuard = "github.event.pull_request.draft == false && github.event.pull_request.head.repo.full_name == github.repository";
  return `name: pr-agent-checks

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

concurrency:
  group: pr-agent-checks-\${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: true

permissions:
  contents: read
  pull-requests: write

jobs:
  preflight:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    outputs:
      run_qa: \${{ steps.scope.outputs.run_qa }}
      trusted: \${{ steps.trust.outputs.trusted }}
      skill_key: \${{ steps.skills.outputs.key }}
    steps:
${setupStepsYaml(runner)}
      - name: Audit workflows before trusting credentials
        run: ${cli} ci qa audit-workflows --json
      - id: trust
        name: Check same-repo non-draft trust boundary
        env:
          IS_DRAFT: \${{ github.event.pull_request.draft }}
          HEAD_REPO: \${{ github.event.pull_request.head.repo.full_name }}
          BASE_REPO: \${{ github.repository }}
        run: |
          if [ "$IS_DRAFT" = "false" ] && [ "$HEAD_REPO" = "$BASE_REPO" ]; then
            echo "trusted=true" >> "$GITHUB_OUTPUT"
          else
            echo "trusted=false" >> "$GITHUB_OUTPUT"
          fi
      - id: scope
        name: Classify changed files (docs-only fast skip)
        env:
          BASE_SHA: \${{ github.event.pull_request.base.sha }}
          HEAD_SHA: \${{ github.event.pull_request.head.sha }}
        run: |
          SCOPE_JSON="$(${cli} ci qa scope --base "$BASE_SHA" --head "$HEAD_SHA" --json)"
          echo "$SCOPE_JSON"
          if echo "$SCOPE_JSON" | grep -q '"runQa": true'; then
            echo "run_qa=true" >> "$GITHUB_OUTPUT"
          else
            echo "run_qa=false" >> "$GITHUB_OUTPUT"
          fi
      - id: skills
        name: Compute content-addressed skill trigger cache key
        run: |
          KEY="$(${cli} ci qa skill-evals --key)"
          echo "key=$KEY" >> "$GITHUB_OUTPUT"

  build:
    needs: [preflight]
    if: >-
      ${sameRepoGuard} &&
      needs.preflight.outputs.trusted == 'true' &&
      needs.preflight.outputs.run_qa == 'true'
    runs-on: ubuntu-latest
    timeout-minutes: 25
    steps:
${setupStepsYaml(runner)}
      - name: Build application once for all QA shards
        run: ${runner.buildCmd}
      - name: Pack verified build artifact with SHA-256
        run: |
          mkdir -p .cache/qa/bundle
          tar -czf .cache/qa/bundle/app-build.tgz --exclude=.git --exclude=.cache/qa/bundle .
          sha256sum .cache/qa/bundle/app-build.tgz > .cache/qa/bundle/app-build.tgz.sha256
      - uses: actions/upload-artifact@v4
        with:
          name: qa-build-bundle
          path: .cache/qa/bundle

  qa:
    needs: [preflight, build]
    if: >-
      ${sameRepoGuard} &&
      needs.preflight.outputs.trusted == 'true' &&
      needs.preflight.outputs.run_qa == 'true'
    runs-on: ubuntu-latest
    timeout-minutes: 25
    strategy:
      fail-fast: false
      matrix:
        shard: ${shardList}
    steps:
${setupStepsYaml(runner)}
      - uses: actions/download-artifact@v4
        with:
          name: qa-build-bundle
          path: .cache/qa/bundle
      - name: Verify build tarball SHA-256
        run: sha256sum -c .cache/qa/bundle/app-build.tgz.sha256
      - name: Execute QA shard \${{ matrix.shard }}
        env:
          SHARD_ID: \${{ matrix.shard }}
          SHARD_TOTAL: "${shards}"
          ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }}
          OPENAI_API_KEY: \${{ secrets.OPENAI_API_KEY }}
        run: |
          mkdir -p .cache/qa/shards
          ${cli} ci qa run-shard --shard "$SHARD_ID" --shards "$SHARD_TOTAL" --checklist .github/qa/checklist.md --out ".cache/qa/shards/shard-$SHARD_ID.json" --json
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: qa-shard-\${{ matrix.shard }}
          path: .cache/qa/shards/shard-\${{ matrix.shard }}.json

  skills:
    needs: [preflight]
    if: >-
      ${sameRepoGuard} &&
      needs.preflight.outputs.trusted == 'true' &&
      needs.preflight.outputs.run_qa == 'true'
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
${setupStepsYaml(runner)}
      - name: Run skill and prompt-match trigger evals
        run: ${cli} ci qa skill-evals --file .github/qa/skill-evals.json --json

  report:
    needs: [preflight, qa, skills]
    if: >-
      always() &&
      ${sameRepoGuard} &&
      needs.preflight.outputs.trusted == 'true' &&
      needs.preflight.outputs.run_qa == 'true'
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
${setupStepsYaml(runner)}
      - uses: actions/download-artifact@v4
        with:
          pattern: qa-shard-*
          path: .cache/qa/shards
          merge-multiple: true
      - name: Merge shards strictly and verify zero omissions
        run: >-
          ${cli} ci qa merge-shards
          --checklist .github/qa/checklist.md
          --results .cache/qa/shards
          --out .cache/qa/report.md
          --json

  verdict:
    needs: [preflight, report, skills]
    if: always()
    runs-on: ubuntu-latest
    steps:
      - name: Evaluate PR agent checks verdict
        env:
          TRUSTED: \${{ needs.preflight.outputs.trusted }}
          RUN_QA: \${{ needs.preflight.outputs.run_qa }}
          REPORT_RESULT: \${{ needs.report.result }}
          SKILLS_RESULT: \${{ needs.skills.result }}
        run: |
          if [ "$TRUSTED" != "true" ] || [ "$RUN_QA" != "true" ]; then
            echo "PR_AGENT_CHECKS_SKIPPED trusted=$TRUSTED run_qa=$RUN_QA"
            exit 0
          fi
          if [ "$REPORT_RESULT" != "success" ] || [ "$SKILLS_RESULT" != "success" ]; then
            echo "pr-agent-checks failed (report=$REPORT_RESULT, skills=$SKILLS_RESULT)"
            exit 1
          fi
          echo "PR_AGENT_CHECKS_PASS"
`;
}

function renderQaWorkflow(runner: CiQaRunnerInfo, shards: number): string {
  const cli = runner.cliDisplay;
  const shardList = renderShardList(shards);
  const branches = `[${runner.baseBranches.join(", ")}]`;
  return `name: qa

on:
  push:
    branches: ${branches}
  schedule:
    - cron: "0 4 * * *"
  workflow_dispatch:

concurrency:
  group: qa-\${{ github.ref }}-\${{ github.event_name }}
  cancel-in-progress: false

permissions:
  contents: read

jobs:
  passed:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    outputs:
      skip: \${{ steps.reuse.outputs.skip }}
    steps:
${setupStepsYaml(runner)}
      - id: reuse
        name: Check whether identical git tree already passed on merged PR
        env:
          EVENT_NAME: \${{ github.event_name }}
          GH_TOKEN: \${{ github.token }}
        run: |
          if [ "$EVENT_NAME" != "push" ]; then
            echo "skip=false" >> "$GITHUB_OUTPUT"
            exit 0
          fi
          TREE_SHA="$(git rev-parse HEAD^{tree})"
          echo "[]" > /tmp/pr-checks.json
          RES="$(${cli} ci qa passed-on-pr --tree "$TREE_SHA" --prs /tmp/pr-checks.json --json)"
          echo "$RES"
          if echo "$RES" | grep -q '"skip": true'; then
            echo "skip=true" >> "$GITHUB_OUTPUT"
          else
            echo "skip=false" >> "$GITHUB_OUTPUT"
          fi

  build:
    needs: [passed]
    if: needs.passed.outputs.skip != 'true'
    runs-on: ubuntu-latest
    timeout-minutes: 25
    steps:
${setupStepsYaml(runner)}
      - name: Build application once
        run: ${runner.buildCmd}
      - name: Pack verified build artifact with SHA-256
        run: |
          mkdir -p .cache/qa/bundle
          tar -czf .cache/qa/bundle/app-build.tgz --exclude=.git --exclude=.cache/qa/bundle .
          sha256sum .cache/qa/bundle/app-build.tgz > .cache/qa/bundle/app-build.tgz.sha256
      - uses: actions/upload-artifact@v4
        with:
          name: qa-release-bundle
          path: .cache/qa/bundle

  cli-check:
    needs: [passed, build]
    if: needs.passed.outputs.skip != 'true'
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
${setupStepsYaml(runner)}
      - uses: actions/download-artifact@v4
        with:
          name: qa-release-bundle
          path: .cache/qa/bundle
      - name: Verify build tarball SHA-256
        run: sha256sum -c .cache/qa/bundle/app-build.tgz.sha256
      - name: Run deterministic app journey
        run: ${cli} ci qa run-journey --file .github/qa/app-journey.json --out .cache/qa/journey --json

  qa:
    needs: [passed, build]
    if: needs.passed.outputs.skip != 'true'
    runs-on: ubuntu-latest
    timeout-minutes: 25
    strategy:
      fail-fast: false
      matrix:
        shard: ${shardList}
    steps:
${setupStepsYaml(runner)}
      - uses: actions/download-artifact@v4
        with:
          name: qa-release-bundle
          path: .cache/qa/bundle
      - name: Verify build tarball SHA-256
        run: sha256sum -c .cache/qa/bundle/app-build.tgz.sha256
      - name: Execute QA shard \${{ matrix.shard }}
        env:
          SHARD_ID: \${{ matrix.shard }}
          SHARD_TOTAL: "${shards}"
          ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }}
          OPENAI_API_KEY: \${{ secrets.OPENAI_API_KEY }}
        run: |
          mkdir -p .cache/qa/shards
          ${cli} ci qa run-shard --shard "$SHARD_ID" --shards "$SHARD_TOTAL" --checklist .github/qa/checklist.md --out ".cache/qa/shards/shard-$SHARD_ID.json" --json
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: qa-release-shard-\${{ matrix.shard }}
          path: .cache/qa/shards/shard-\${{ matrix.shard }}.json

  skills:
    needs: [passed]
    if: needs.passed.outputs.skip != 'true'
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
${setupStepsYaml(runner)}
      - name: Run skill and prompt-match evals
        run: ${cli} ci qa skill-evals --file .github/qa/skill-evals.json --json

  coverage:
    needs: [passed]
    if: needs.passed.outputs.skip != 'true'
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
${setupStepsYaml(runner)}
      - name: Verify spec sync, coverage, and workflow security
        run: |
          ${cli} ci qa audit-workflows --json
          ${cli} ci qa sync --check --json
          ${cli} ci qa coverage --json

  report:
    needs: [passed, cli-check, qa, skills, coverage]
    if: always()
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
${setupStepsYaml(runner)}
      - uses: actions/download-artifact@v4
        if: needs.passed.outputs.skip != 'true'
        with:
          pattern: qa-release-shard-*
          path: .cache/qa/shards
          merge-multiple: true
      - name: Merge shards strictly and enforce gate
        env:
          SKIPPED: \${{ needs.passed.outputs.skip }}
          CLI_RESULT: \${{ needs.cli-check.result }}
          SKILLS_RESULT: \${{ needs.skills.result }}
          COV_RESULT: \${{ needs.coverage.result }}
        run: |
          if [ "$SKIPPED" = "true" ]; then
            echo "QA_REUSED_PR_PASS"
            exit 0
          fi
          ${cli} ci qa merge-shards --checklist .github/qa/checklist.md --results .cache/qa/shards --out .cache/qa/report.md --json
          if [ "$CLI_RESULT" != "success" ] || [ "$SKILLS_RESULT" != "success" ] || [ "$COV_RESULT" != "success" ]; then
            echo "qa failed (cli=$CLI_RESULT, skills=$SKILLS_RESULT, coverage=$COV_RESULT)"
            exit 1
          fi
`;
}

function renderStagingAutofixWorkflow(runner: CiQaRunnerInfo): string {
  const cli = runner.cliDisplay;
  return `name: staging-autofix

on:
  workflow_run:
    workflows: ["qa", "check"]
    types: [completed]
  workflow_dispatch:

concurrency:
  group: staging-autofix-\${{ github.ref }}
  cancel-in-progress: false

permissions:
  contents: write
  pull-requests: write

jobs:
  fix:
    if: >-
      github.event_name == 'workflow_dispatch' ||
      (github.event.workflow_run.conclusion == 'failure' &&
       github.event.workflow_run.event == 'push' &&
       (github.event.workflow_run.head_branch == 'staging' || github.event.workflow_run.head_branch == 'main'))
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
${setupStepsYaml(runner)}
      - name: Run autofix loop and diff guard
        env:
          TARGET_BRANCH: \${{ github.event.workflow_run.head_branch || github.ref_name }}
          RUN_ID: \${{ github.event.workflow_run.id || github.run_id }}
        run: |
          ${cli} ci qa autofix-guard --branch "$TARGET_BRANCH" --open-prs 0 --json
          ${cli} qa event ci.failed --id "autofix-$RUN_ID" --repair --json
`;
}

export interface GeneratedCiQaFiles {
  readonly files: Readonly<Record<string, string>>;
  readonly shards: number;
  readonly journeys: CiQaJourneysDoc;
}

export function deriveCiQaArtifacts(
  root: string,
  options: CiQaScaffoldOptions = {},
): GeneratedCiQaFiles {
  const resolved = path.resolve(root);
  loadConfig(resolved);
  const stories = discoverStories(resolved);
  const runner = detectVibestackRunner(resolved, options.baseBranches);
  const journeys = buildJourneysDoc(resolved, stories, options.shards);
  const checklist = renderChecklistMd(journeys);
  const appJourney = buildAppJourneyDoc(resolved, runner);
  const skillEvals = buildSkillEvalsDoc(resolved, stories, runner.hasNodePackage);
  const agentic = buildAgenticScenariosDoc(stories, journeys.shards, options.agent ?? "codex");

  const files: Record<string, string> = {
    [`${CI_QA_DIR}/journeys.json`]: `${JSON.stringify(journeys, null, 2)}\n`,
    [`${CI_QA_DIR}/checklist.md`]: checklist,
    [`${CI_QA_DIR}/app-journey.json`]: `${JSON.stringify(appJourney, null, 2)}\n`,
    [`${CI_QA_DIR}/skill-evals.json`]: `${JSON.stringify(skillEvals, null, 2)}\n`,
    [`${CI_QA_DIR}/agentic-scenarios.json`]: `${JSON.stringify(agentic, null, 2)}\n`,
    [`${CI_WORKFLOWS_DIR}/pr-check.yml`]: renderPrCheckWorkflow(runner),
    [`${CI_WORKFLOWS_DIR}/pr-agent-checks.yml`]: renderPrAgentChecksWorkflow(runner, journeys.shards),
    [`${CI_WORKFLOWS_DIR}/qa.yml`]: renderQaWorkflow(runner, journeys.shards),
    [`${CI_WORKFLOWS_DIR}/staging-autofix.yml`]: renderStagingAutofixWorkflow(runner),
  };

  return { files, shards: journeys.shards, journeys };
}

export function scaffoldCiQa(root: string, options: CiQaScaffoldOptions = {}): CiQaScaffoldResult {
  const resolved = path.resolve(root);
  const generated = deriveCiQaArtifacts(resolved, options);
  const written: string[] = [];
  const skipped: string[] = [];
  const onlyMissing = options.ifMissingOnly ?? !options.force;

  for (const [rel, content] of Object.entries(generated.files)) {
    const abs = path.join(resolved, rel);
    if (onlyMissing && fs.existsSync(abs)) {
      skipped.push(rel);
      continue;
    }
    if (fs.existsSync(abs) && fs.readFileSync(abs, "utf8") === content) {
      skipped.push(rel);
      continue;
    }
    writeWhole(abs, content);
    written.push(rel);
  }

  return {
    ok: true,
    shards: generated.shards,
    journeys: generated.journeys.journeys.length,
    written,
    skipped,
  };
}

const SYNC_MANAGED_FILES = [
  `${CI_QA_DIR}/journeys.json`,
  `${CI_QA_DIR}/checklist.md`,
  `${CI_QA_DIR}/agentic-scenarios.json`,
  `${CI_WORKFLOWS_DIR}/pr-agent-checks.yml`,
  `${CI_WORKFLOWS_DIR}/qa.yml`,
] as const;

export function syncCiQa(
  root: string,
  options: CiQaScaffoldOptions & { readonly checkOnly?: boolean } = {},
): CiQaSyncResult {
  const resolved = path.resolve(root);
  const generated = deriveCiQaArtifacts(resolved, options);
  const checkOnly = options.checkOnly ?? false;
  const drifted: string[] = [];
  const updated: string[] = [];

  for (const rel of SYNC_MANAGED_FILES) {
    const expected = generated.files[rel];
    const abs = path.join(resolved, rel);
    const current = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : undefined;
    if (current !== expected) {
      if (checkOnly) {
        drifted.push(rel);
      } else {
        writeWhole(abs, expected);
        updated.push(rel);
      }
    }
  }

  return {
    ok: checkOnly ? drifted.length === 0 : true,
    checkOnly,
    shards: generated.shards,
    journeys: generated.journeys.journeys.length,
    updated,
    drifted,
  };
}
