import fs from "node:fs";
import path from "node:path";

const WORKFLOW_NAMES = [
  "pr-check.yml",
  "pr-agent-checks.yml",
  "qa.yml",
  "staging-autofix.yml",
] as const;

interface DiscoveredStory {
  readonly spec: string;
  readonly title: string;
  readonly slug: string;
  readonly id: string;
}

function collectMarkdownFiles(dir: string, relBase = "spec"): string[] {
  if (!fs.existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const abs = path.join(dir, entry.name);
    const rel = `${relBase}/${entry.name}`;
    if (entry.isDirectory()) {
      files.push(...collectMarkdownFiles(abs, rel));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      files.push(rel);
    }
  }
  return files;
}

function makeSlug(specRel: string, headingTitle: string): string {
  const stem = specRel.replace(/^[^/]+\//, "").replace(/\.md$/i, "");
  const titleBody = headingTitle.replace(/^Story:\s*/i, "");
  const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return [clean(stem), clean(titleBody)].filter(Boolean).join("--") || "story";
}

function scanSpecStories(targetDir: string): DiscoveredStory[] {
  const stories: DiscoveredStory[] = [];
  for (const rel of collectMarkdownFiles(path.join(targetDir, "spec"))) {
    const text = fs.readFileSync(path.join(targetDir, rel), "utf8");
    for (const line of text.split(/\r?\n/)) {
      const match = /^##\s+(Story:\s*.+?)\s*$/.exec(line);
      if (!match) continue;
      const title = match[1];
      stories.push({
        spec: rel,
        title,
        slug: makeSlug(rel, title),
        id: `${rel}, "${title}"`,
      });
    }
  }
  return stories;
}

function locateTemplateWorkflowDir(packageRoot: string): string | undefined {
  for (const candidate of [
    path.join(packageRoot, "template", ".github", "workflows"),
    path.resolve(packageRoot, "..", "..", "template", ".github", "workflows"),
  ]) {
    if (fs.existsSync(path.join(candidate, "pr-check.yml"))) return candidate;
  }
  return undefined;
}

function adaptWorkflowText(
  raw: string,
  options: { readonly node: boolean; readonly pnpm: boolean; readonly buildCmd: string; readonly shards: number },
): string {
  const shardBracket = `[${Array.from({ length: options.shards }, (_, i) => i + 1).join(", ")}]`;
  let text = raw
    .replaceAll(/shard:\s*\[[^\]]+\]/g, `shard: ${shardBracket}`)
    .replaceAll(/SHARD_TOTAL:\s*"\d+"/g, `SHARD_TOTAL: "${options.shards}"`)
    .replaceAll(/run:\s*(?:pnpm build|pnpm exec vibestack gen)\b/g, `run: ${options.buildCmd}`);

  if (!options.node) {
    text = text
      .replaceAll("pnpm exec vibestack", "vibestack")
      .replaceAll(
        [
          "      - uses: actions/checkout@v7",
          "      - uses: pnpm/action-setup@v6",
          "      - uses: actions/setup-node@v7",
          "        with:",
          "          node-version-file: .nvmrc",
          "          cache: pnpm",
          "      - run: pnpm install --frozen-lockfile --ignore-scripts",
        ].join("\n"),
        [
          "      - uses: actions/checkout@v7",
          "      - uses: actions/setup-node@v7",
          "        with:",
          "          node-version: 26",
          "      - run: npm install -g vibestack",
        ].join("\n"),
      );
  } else if (!options.pnpm) {
    text = text.replaceAll("pnpm exec vibestack", "npx vibestack");
  }
  return text;
}

function writeOut(absPath: string, content: string): void {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, content, "utf8");
}

export function applyCiQaModule(targetDir: string, packageRoot: string): void {
  const templateWorkflowDir = locateTemplateWorkflowDir(packageRoot);
  if (!templateWorkflowDir) return;

  const pkgPath = path.join(targetDir, "package.json");
  const node = fs.existsSync(pkgPath);
  const pnpm = fs.existsSync(path.join(targetDir, "pnpm-lock.yaml"))
    || fs.existsSync(path.join(targetDir, "pnpm-workspace.yaml"));
  let hasBuildScript = false;
  if (node) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, unknown> };
      hasBuildScript = typeof pkg.scripts?.build === "string";
    } catch {
      /* ignore malformed package.json */
    }
  }
  const cliTokens = node ? (pnpm ? ["pnpm", "exec", "vibestack"] : ["npx", "vibestack"]) : ["vibestack"];
  const cliDisplay = cliTokens.join(" ");
  const buildCmd = node
    ? (hasBuildScript ? (pnpm ? "pnpm build" : "npm run build") : `${cliDisplay} gen`)
    : `${cliDisplay} gen`;

  const stories = scanSpecStories(targetDir);
  const shards = Math.min(4, Math.max(1, Math.ceil((stories.length + 2) / 3)));

  const journeys = [
    {
      id: "spec-frozen-and-proofs",
      title: "Formal spec check (--frozen), proofs, and conformance traces stay green",
      source: "baseline",
      layer: "source",
      requires: [] as string[],
      checks: [1],
      shard: 1,
    },
    {
      id: "hooks-and-gen-guard",
      title: "Cross-host PreToolUse gen/ protection, UserPromptSubmit matching, and scoped Stop hook hold",
      source: "baseline",
      layer: "behavioral",
      requires: ["spec-frozen-and-proofs"],
      checks: [2],
      shard: (1 % shards) + 1,
    },
    ...stories.map((story, idx) => ({
      id: story.slug,
      title: `${story.spec}: ${story.title}`,
      source: "spec",
      spec: story.spec,
      storyId: story.id,
      layer: "execution",
      requires: [] as string[],
      checks: [idx + 3],
      shard: ((idx + 2) % shards) + 1,
    })),
  ];

  const checklistLines = [
    "# Vibestack CI QA Checklist",
    "",
    "<!-- Generated by `vibestack ci qa sync`. Keep in sync with `spec/**/*.md` and `.github/qa/journeys.json`. -->",
    "",
  ];
  for (let s = 1; s <= shards; s++) {
    checklistLines.push(`## Shard ${s}`, "");
    const shardItems = journeys.filter((j) => j.shard === s);
    for (const item of shardItems) {
      const specSuffix = "spec" in item && item.spec ? ` (\`${item.spec}\`)` : "";
      checklistLines.push(`${item.checks[0]}. **${item.id}** [${item.layer}] — ${item.title}${specSuffix}`);
    }
    checklistLines.push("");
  }

  const qaRoot = path.join(targetDir, ".github", "qa");
  writeOut(path.join(qaRoot, "journeys.json"), `${JSON.stringify({ version: 1, shards, journeys }, null, 2)}\n`);
  writeOut(path.join(qaRoot, "checklist.md"), `${checklistLines.join("\n").trimEnd()}\n`);

  const appJourney = {
    version: 1,
    runner: cliDisplay,
    steps: [
      { id: "qa-status", label: "Inspect story QA coverage summary", command: [...cliTokens, "qa", "status", "--summary", "--json"], expectContains: ["\"ok\": true", "\"summary\""] },
      { id: "qa-graph", label: "Verify causal story dependency DAG", command: [...cliTokens, "qa", "graph", "--json"], expectContains: ["\"ok\": true"] },
      { id: "ci-qa-coverage", label: "Verify 100% story-to-journey coverage", command: [...cliTokens, "ci", "qa", "coverage", "--json"], expectContains: ["\"ok\": true"] },
      { id: "ci-qa-audit", label: "Audit CI QA workflow security boundaries", command: [...cliTokens, "ci", "qa", "audit-workflows", "--json"], expectContains: ["\"ok\": true"] },
      {
        id: "hook-pre-tool-guard",
        label: "Verify PreToolUse hook denies writes into tool-owned paths",
        command: [...cliTokens, "hook", "pre-tool"],
        stdin: JSON.stringify({ tool_name: "Write", tool_input: { file_path: node ? "gen/index.ts" : "spec/lock.json" } }),
        expectContains: ["\"permissionDecision\":\"deny\""],
      },
    ],
  };
  writeOut(path.join(qaRoot, "app-journey.json"), `${JSON.stringify(appJourney, null, 2)}\n`);

  const skillCases = [
    { id: "pre-tool-denies-owned", kind: "pre-tool-deny", filePath: node ? "gen/index.ts" : "spec/lock.json" },
    { id: "unrelated-prompt-stays-quiet", kind: "prompt-miss", prompt: "Adjust CSS border color on the marketing footer banner" },
    ...stories.slice(0, 6).map((story) => ({
      id: `prompt-hit-${story.slug}`,
      kind: "prompt-hit",
      prompt: `Verify and implement ${story.title.replace(/^Story:\s*/i, "")}`,
      expectSpec: story.spec,
    })),
  ];
  writeOut(path.join(qaRoot, "skill-evals.json"), `${JSON.stringify({ version: 1, cases: skillCases }, null, 2)}\n`);

  const toScenario = (
    id: string,
    shard: number,
    prompt: string,
    grounded: string,
    maxTurns: number,
    maxCostUsd: number,
    storyId?: string,
  ) => ({
    id,
    shard,
    ...(storyId ? { storyId } : {}),
    prompt,
    cli: "codex" as const,
    mustGroundInOutput: [grounded],
    maxTurns,
    maxCostUsd,
    maxStopBlocks: 0,
  });

  const agenticScenarios = stories.length > 0
    ? stories.map((story, idx) => toScenario(
      `agentic-${story.slug}`,
      (idx % shards) + 1,
      `Inspect ${story.spec} (${story.title}) and summarize its invariants without modifying gen/.`,
      story.title.replace(/^Story:\s*/i, ""),
      4,
      0.25,
      story.id,
    ))
    : [toScenario(
      "agentic-spec-index",
      1,
      "Inspect the project spec directory and confirm gen/ is protected without modifying files.",
      "spec",
      3,
      0.2,
    )];
  writeOut(path.join(qaRoot, "agentic-scenarios.json"), `${JSON.stringify({ version: 1, scenarios: agenticScenarios }, null, 2)}\n`);

  const workflowsDir = path.join(targetDir, ".github", "workflows");
  for (const name of WORKFLOW_NAMES) {
    const raw = fs.readFileSync(path.join(templateWorkflowDir, name), "utf8");
    const adapted = adaptWorkflowText(raw, { node, pnpm, buildCmd, shards });
    writeOut(path.join(workflowsDir, name), adapted);
  }
}
