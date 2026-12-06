import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { preToolCommand } from "./guard.ts";
import { heading } from "./parse.ts";
import { buildStoryGraph, type StoryGraphNode } from "./qa/graph.ts";
import { failureSignature } from "./qa/monitor.ts";
import { discoverStories, type QaStory } from "./qa/stories.ts";
import { writeWhole } from "./run.ts";
import { fileDigestIfExists } from "./util.ts";

export const QA_SESSIONS_DIR = ".cache/qa/sessions";

export interface PromptSpecMatch {
  readonly storyId: string;
  readonly slug: string;
  readonly spec: string;
  readonly line: number;
  readonly title: string;
  readonly score: number;
  readonly matchedTerms: readonly string[];
}

export interface SessionHookState {
  readonly sessionId: string;
  readonly touchedFiles: string[];
  readonly lastBlockedDigest?: string;
  readonly updatedAt: string;
}

export interface StopGateDecision {
  readonly decision: "allow" | "block";
  readonly reason?: string;
  readonly touchedFiles: readonly string[];
  readonly checkedStories: readonly string[];
  readonly skippedOutsideState: readonly string[];
  readonly failingStories: readonly string[];
  readonly failureDigest?: string;
  readonly heldBefore?: boolean;
}

export interface EvaluateStopOptions {
  readonly checkStory?: (node: StoryGraphNode, cwd: string) => { readonly passed: boolean; readonly output: string };
}

const STOP_WORDS = new Set([
  "the", "and", "for", "that", "with", "this", "from", "into", "when", "then", "than",
  "have", "will", "would", "should", "could", "about", "there", "their", "where", "which",
  "what", "your", "want", "need", "make", "only", "also", "just", "some", "more", "very",
  "story", "stories", "rule", "rules", "user", "please", "reply", "word", "tools", "file", "code",
  "update", "change", "modify", "flow", "check",
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, " ")
    .split(/\s+/)
    .filter((tok) => tok.length >= 3 && !STOP_WORDS.has(tok));
}

function storyCorpusText(story: QaStory): string {
  const ruleText = story.rules.map((r) => `${heading(r)} ${r.prose}`).join(" ");
  return `${story.spec} ${story.slug.replaceAll("-", " ")} ${story.title} ${story.prose} ${ruleText}`;
}

/**
 * Match a user prompt against every `spec/**\/*.md` story and its rules using IDF-weighted lexical overlap.
 * Surfaces the defining spec file and line number before an agent edits code.
 */
export function matchPromptToSpecs(
  root: string,
  prompt: string,
  options: { readonly limit?: number; readonly minScore?: number; readonly stories?: readonly QaStory[] } = {},
): PromptSpecMatch[] {
  const resolved = path.resolve(root);
  const stories = options.stories ?? discoverStories(resolved);
  if (stories.length === 0) return [];

  const queryTerms = [...new Set(tokenize(prompt))];
  if (queryTerms.length === 0) return [];

  const docTokenSets = stories.map((story) => new Set(tokenize(storyCorpusText(story))));
  const df = new Map<string, number>();
  for (const tokens of docTokenSets) {
    for (const tok of tokens) {
      df.set(tok, (df.get(tok) ?? 0) + 1);
    }
  }
  const docCount = stories.length;
  const minScore = options.minScore ?? 0.25;
  const limit = options.limit ?? 3;
  const matches: PromptSpecMatch[] = [];

  for (let i = 0; i < stories.length; i++) {
    const story = stories[i];
    const tokens = docTokenSets[i];
    const matchedTerms: string[] = [];
    let matchedWeight = 0;
    let totalQueryWeight = 0;

    for (const term of queryTerms) {
      const idf = Math.log(1 + (docCount + 1) / ((df.get(term) ?? 0) + 1));
      totalQueryWeight += idf;
      if (tokens.has(term)) {
        matchedTerms.push(term);
        matchedWeight += idf;
      }
    }

    if (matchedTerms.length === 0 || totalQueryWeight === 0) continue;
    const score = Number((matchedWeight / totalQueryWeight).toFixed(4));
    if (score >= minScore) {
      matches.push({
        storyId: story.id,
        slug: story.slug,
        spec: story.spec,
        line: story.line,
        title: story.title,
        score,
        matchedTerms,
      });
    }
  }

  return matches
    .sort((a, b) => b.score - a.score || a.spec.localeCompare(b.spec) || a.line - b.line)
    .slice(0, limit);
}

/** Format matched stories for injection into an agent's UserPromptSubmit context. */
export function formatPromptSpecMatches(matches: readonly PromptSpecMatch[]): string {
  if (matches.length === 0) return "";
  const lines = ["Standing Vibestack stories/rules that may apply to this prompt:"];
  for (const match of matches) {
    lines.push(`- ${match.spec}:${match.line} — ${match.title} (slug: ${match.slug}, score: ${match.score})`);
  }
  lines.push("Read the defining spec file(s) before editing so existing rules and guarantees stay intact.");
  return lines.join("\n");
}

function sessionStatePath(root: string, sessionId: string): string {
  const safe = sessionId.replace(/[^a-zA-Z0-9._-]+/g, "_") || "default";
  return path.join(path.resolve(root), QA_SESSIONS_DIR, `${safe}.json`);
}

export function readSessionState(root: string, sessionId: string): SessionHookState {
  const file = sessionStatePath(root, sessionId);
  if (!fs.existsSync(file)) {
    return { sessionId, touchedFiles: [], updatedAt: new Date().toISOString() };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<SessionHookState>;
    return {
      sessionId,
      touchedFiles: Array.isArray(parsed.touchedFiles) ? parsed.touchedFiles.map(String) : [],
      ...(typeof parsed.lastBlockedDigest === "string" ? { lastBlockedDigest: parsed.lastBlockedDigest } : {}),
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    return { sessionId, touchedFiles: [], updatedAt: new Date().toISOString() };
  }
}

function writeSessionState(root: string, state: SessionHookState): void {
  writeWhole(sessionStatePath(root, state.sessionId), `${JSON.stringify(state, null, 2)}\n`);
}

/** Record a file touched by an agent session (`PostToolUse`) so the Stop hook stays scoped to session edits. */
export function recordSessionTouch(root: string, sessionId: string, rawFilePath: string): SessionHookState {
  const resolvedRoot = path.resolve(root);
  const abs = path.isAbsolute(rawFilePath) ? path.resolve(rawFilePath) : path.resolve(resolvedRoot, rawFilePath);
  const rel = path.relative(resolvedRoot, abs).replaceAll("\\", "/");
  const current = readSessionState(resolvedRoot, sessionId);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return current;
  const touchedSet = new Set(current.touchedFiles);
  touchedSet.add(rel);
  const next: SessionHookState = {
    sessionId,
    touchedFiles: [...touchedSet].sort(),
    // A new edit clears the prior block digest so fresh breakage can hold once again.
    updatedAt: new Date().toISOString(),
  };
  writeSessionState(resolvedRoot, next);
  return next;
}

function defaultCheckStory(node: StoryGraphNode, cwd: string): { readonly passed: boolean; readonly output: string } {
  if (node.story.testFiles.length === 0) return { passed: true, output: "" };
  const res = spawnSync(
    process.platform === "win32" ? "pnpm.cmd" : "pnpm",
    ["exec", "vitest", "run", ...node.story.testFiles],
    { cwd, encoding: "utf8", timeout: 120_000 },
  );
  return {
    passed: (res.status ?? 1) === 0,
    output: `${res.stdout ?? ""}\n${res.stderr ?? ""}`,
  };
}

/**
 * Evaluate the scoped Stop hook for an agent session:
 * - Only checks stories whose tracked files intersect files this session edited;
 * - Never holds on outside-state (`on: ["contract.tick"]`) stories;
 * - Holds at most once per unchanged `(touchedFilesDigest, failingStories, failureSignatures)` digest.
 */
export function evaluateStopGate(
  root: string,
  sessionId: string,
  options: EvaluateStopOptions = {},
): StopGateDecision {
  const resolvedRoot = path.resolve(root);
  const state = readSessionState(resolvedRoot, sessionId);
  if (state.touchedFiles.length === 0) {
    return {
      decision: "allow",
      touchedFiles: [],
      checkedStories: [],
      skippedOutsideState: [],
      failingStories: [],
    };
  }

  const touchedSet = new Set(state.touchedFiles);
  const stories = discoverStories(resolvedRoot);
  const graph = buildStoryGraph(resolvedRoot, stories);

  const candidateNodes = graph.order
    .map((id) => graph.nodes.get(id)!)
    .filter((node) => {
      const owned = [node.story.spec, ...node.story.srcFiles, ...node.story.testFiles, ...node.story.qaFiles];
      return owned.some((file) => touchedSet.has(file));
    });

  const skippedOutsideState: string[] = [];
  const toCheck: StoryGraphNode[] = [];
  for (const node of candidateNodes) {
    if (node.meta.on.includes("contract.tick")) {
      skippedOutsideState.push(node.story.slug);
    } else {
      toCheck.push(node);
    }
  }

  const checkFn = options.checkStory ?? defaultCheckStory;
  const failing: Array<{ slug: string; spec: string; sig: string }> = [];
  const checkedStories: string[] = [];

  for (const node of toCheck) {
    checkedStories.push(node.story.slug);
    const res = checkFn(node, resolvedRoot);
    if (!res.passed) {
      failing.push({
        slug: node.story.slug,
        spec: `${node.story.spec}:${node.story.line}`,
        sig: failureSignature(res.output),
      });
    }
  }

  if (failing.length === 0) {
    return {
      decision: "allow",
      touchedFiles: state.touchedFiles,
      checkedStories,
      skippedOutsideState,
      failingStories: [],
    };
  }

  const digestHash = createHash("sha256");
  for (const rel of state.touchedFiles) {
    digestHash.update(`file:${rel}=${fileDigestIfExists(path.join(resolvedRoot, rel))}\0`);
  }
  for (const item of failing) {
    digestHash.update(`fail:${item.slug}=${item.sig}\0`);
  }
  const failureDigest = digestHash.digest("hex").slice(0, 16);

  if (state.lastBlockedDigest === failureDigest) {
    return {
      decision: "allow",
      touchedFiles: state.touchedFiles,
      checkedStories,
      skippedOutsideState,
      failingStories: failing.map((f) => f.slug),
      failureDigest,
      heldBefore: true,
    };
  }

  writeSessionState(resolvedRoot, {
    ...state,
    lastBlockedDigest: failureDigest,
    updatedAt: new Date().toISOString(),
  });

  const list = failing.map((f) => `${f.slug} (${f.spec})`).join(", ");
  return {
    decision: "block",
    reason: `Touched Vibestack story check(s) failed: ${list}. Run \`pnpm exec vibestack qa run --changed\` and fix the failure before stopping.`,
    touchedFiles: state.touchedFiles,
    checkedStories,
    skippedOutsideState,
    failingStories: failing.map((f) => f.slug),
    failureDigest,
    heldBefore: false,
  };
}

function readStdinJson(): Record<string, unknown> {
  try {
    const raw = fs.readFileSync(0, "utf8").trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** CLI entrypoint for `vibestack hook <pre-tool|prompt-match|post-tool|stop>`. */
export function runHookCommand(cwd: string, args: readonly string[]): number {
  const sub = args[0];
  if (sub === "pre-tool") {
    return preToolCommand(cwd);
  }
  const payload = readStdinJson();
  const project = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : cwd;
  const sessionId = String(payload.session_id ?? payload.sessionId ?? process.env.CLAUDE_SESSION_ID ?? "default");

  if (sub === "prompt-match") {
    const prompt = String(payload.prompt ?? payload.user_prompt ?? args.slice(1).join(" ") ?? "");
    const matches = matchPromptToSpecs(project, prompt);
    const context = formatPromptSpecMatches(matches);
    if (context) {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "UserPromptSubmit",
          additionalContext: context,
        },
      }));
    }
    return 0;
  }

  if (sub === "post-tool") {
    const toolInput = (typeof payload.tool_input === "object" && payload.tool_input !== null
      ? payload.tool_input
      : {}) as Record<string, unknown>;
    const filePath = typeof toolInput.file_path === "string"
      ? toolInput.file_path
      : typeof toolInput.path === "string"
        ? toolInput.path
        : typeof payload.file_path === "string"
          ? payload.file_path
          : undefined;
    if (filePath) {
      recordSessionTouch(project, sessionId, filePath);
    }
    return 0;
  }

  if (sub === "stop") {
    const gate = evaluateStopGate(project, sessionId);
    if (gate.decision === "block" && gate.reason) {
      process.stdout.write(JSON.stringify({
        decision: "block",
        reason: gate.reason,
      }));
    }
    return 0;
  }

  process.stderr.write("usage: vibestack hook <pre-tool|prompt-match|post-tool|stop>\n");
  return 1;
}
