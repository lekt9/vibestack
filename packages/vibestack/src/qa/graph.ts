import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { QaStory } from "./stories.ts";

export type StoryRepairPolicy =
  | { readonly kind: "agent" }
  | { readonly kind: "recall" }
  | { readonly kind: "review-only" }
  | { readonly kind: "command"; readonly command: readonly string[] };

export type WitnessRole = "source" | "execution" | "behavioral" | "agentic" | "surface";

export const ALL_WITNESS_ROLES: readonly WitnessRole[] = [
  "source",
  "execution",
  "behavioral",
  "agentic",
  "surface",
];

export interface StoryGraphMeta {
  readonly requires: readonly string[];
  readonly usesEvidenceFrom: readonly string[];
  readonly surfaces: readonly WitnessRole[];
  readonly on: readonly string[];
  readonly repair: StoryRepairPolicy;
  readonly verifierInputs: readonly string[];
}

export interface StoryGraphNode {
  readonly story: QaStory;
  readonly meta: StoryGraphMeta;
  readonly prerequisites: readonly string[];
  readonly dependents: readonly string[];
  readonly evidenceSources: readonly string[];
  readonly witnesses: StoryWitnessReport;
}

export interface StoryWitnessReport {
  readonly required: readonly WitnessRole[];
  readonly covered: readonly WitnessRole[];
  readonly missing: readonly WitnessRole[];
  readonly byRole: Readonly<Record<WitnessRole, readonly string[]>>;
  readonly complete: boolean;
}

export interface StoryGraph {
  readonly nodes: ReadonlyMap<string, StoryGraphNode>;
  readonly order: readonly string[];
  readonly bySlug: ReadonlyMap<string, string>;
  readonly byTopic: ReadonlyMap<string, readonly string[]>;
}

interface RawStoryGraphOverride {
  readonly requires?: readonly string[];
  readonly uses_evidence_from?: readonly string[];
  readonly surfaces?: readonly string[];
  readonly on?: readonly string[];
  readonly repair?: string | readonly string[];
  readonly verifier_inputs?: readonly string[];
}

const GRAPH_CONFIG_PATH = ".vibestack/qa-graph.json";
const DEFAULT_META: StoryGraphMeta = {
  requires: [],
  usesEvidenceFrom: [],
  surfaces: ["source"],
  on: [],
  repair: { kind: "agent" },
  verifierInputs: [],
};

function splitCsv(raw: string): string[] {
  return raw
    .split(",")
    .map((item) => item.trim().replace(/^["'`]|["'`]$/g, ""))
    .filter(Boolean);
}

function parseRepairPolicy(raw: string | readonly string[] | undefined): StoryRepairPolicy {
  if (!raw) return { kind: "agent" };
  if (Array.isArray(raw)) {
    const argv = raw.map((part) => String(part).trim()).filter(Boolean);
    return argv.length ? { kind: "command", command: argv } : { kind: "agent" };
  }
  const text = String(raw).trim();
  if (!text || text === "agent") return { kind: "agent" };
  if (text === "recall") return { kind: "recall" };
  if (text === "review" || text === "review-only") return { kind: "review-only" };
  if (text.startsWith("command:")) {
    const cmd = text.slice("command:".length).trim().split(/\s+/).filter(Boolean);
    if (cmd.length) return { kind: "command", command: cmd };
  }
  return { kind: "agent" };
}

function normalizeRoles(items: readonly string[]): WitnessRole[] {
  const valid = new Set<WitnessRole>();
  for (const raw of items) {
    const lower = raw.toLowerCase();
    if (lower === "source" || lower === "execution" || lower === "behavioral" || lower === "agentic" || lower === "surface") {
      valid.add(lower);
    }
  }
  return ALL_WITNESS_ROLES.filter((role) => valid.has(role));
}

/** Extract optional inline contract annotations (`Requires:`, `Uses-Evidence-From:`, `Surfaces:`, `On:`, `Repair:`, `Verifier-Inputs:`) from story prose. */
export function parseStoryProseMeta(prose: string): Partial<StoryGraphMeta> {
  const requires: string[] = [];
  const usesEvidenceFrom: string[] = [];
  const surfaces: string[] = [];
  const on: string[] = [];
  const verifierInputs: string[] = [];
  let repair: StoryRepairPolicy | undefined;

  for (const rawLine of prose.split("\n")) {
    const line = rawLine.trim().replace(/^[-*]\s+/, "");
    const match = /^(Requires|Uses-Evidence-From|Surfaces|On|Repair|Verifier-Inputs)\s*:\s*(.+)$/i.exec(line);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const val = match[2].trim();
    if (key === "requires") requires.push(...splitCsv(val));
    else if (key === "uses-evidence-from") usesEvidenceFrom.push(...splitCsv(val));
    else if (key === "surfaces") surfaces.push(...splitCsv(val));
    else if (key === "on") on.push(...splitCsv(val));
    else if (key === "verifier-inputs") verifierInputs.push(...splitCsv(val));
    else if (key === "repair") repair = parseRepairPolicy(val);
  }

  return {
    ...(requires.length ? { requires } : {}),
    ...(usesEvidenceFrom.length ? { usesEvidenceFrom } : {}),
    ...(surfaces.length ? { surfaces: normalizeRoles(surfaces) } : {}),
    ...(on.length ? { on } : {}),
    ...(repair ? { repair } : {}),
    ...(verifierInputs.length ? { verifierInputs } : {}),
  };
}

function loadGraphOverrides(root: string): Record<string, RawStoryGraphOverride> {
  const file = path.join(path.resolve(root), GRAPH_CONFIG_PATH);
  if (!fs.existsSync(file)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const stories = (parsed as { stories?: unknown }).stories;
    if (stories && typeof stories === "object") {
      return stories as Record<string, RawStoryGraphOverride>;
    }
    return parsed as Record<string, RawStoryGraphOverride>;
  } catch {
    return {};
  }
}

function resolveStoryRef(ref: string, stories: readonly QaStory[]): string {
  const trimmed = ref.trim();
  const exactId = stories.find((s) => s.id === trimmed);
  if (exactId) return exactId.id;
  const exactSlug = stories.find((s) => s.slug === trimmed);
  if (exactSlug) return exactSlug.id;
  const exactTitle = stories.find((s) => s.title.toLowerCase() === trimmed.toLowerCase());
  if (exactTitle) return exactTitle.id;
  const withoutPrefix = stories.find(
    (s) => s.title.replace(/^Story:\s*/i, "").toLowerCase() === trimmed.replace(/^Story:\s*/i, "").toLowerCase(),
  );
  if (withoutPrefix) return withoutPrefix.id;
  throw new Error(`Unknown story dependency "${ref}"`);
}

/** Classify a citing test/QA file into its verification witness role. */
export function classifyWitnessFile(file: string): WitnessRole {
  const norm = file.replaceAll("\\", "/").toLowerCase();
  if (/\.browser\.test\.|bombadil\.ts$|\.stories\.|(?:^|\/)(?:e2e|ui)\//.test(norm)) {
    return "surface";
  }
  if (/agentic|trajectory|tool[_-]choice|skill[_-]trigger/.test(norm)) {
    return "agentic";
  }
  if (/(?:^|\/)test\/(?:drivers|traces|counterexamples)\/|behavioral|conformance|repair|monitor|workflow/.test(norm)) {
    return "behavioral";
  }
  if (/(?:^|\/)(?:qa|integration)\/|\.qa(?:\.test)?\.|cli\.test\.|api\.test\.|http|endpoint/.test(norm)) {
    return "execution";
  }
  return "source";
}

/** Evaluate multi-layer witness coverage for one story against its declared surfaces. */
export function evaluateStoryWitnesses(story: QaStory, meta: StoryGraphMeta): StoryWitnessReport {
  const buckets: Record<WitnessRole, string[]> = {
    source: [],
    execution: [],
    behavioral: [],
    agentic: [],
    surface: [],
  };
  const files = [...new Set([...story.testFiles, ...story.qaFiles])].sort();
  for (const file of files) {
    buckets[classifyWitnessFile(file)].push(file);
  }
  const required = meta.surfaces.length ? meta.surfaces : (["source"] as const);
  const covered = ALL_WITNESS_ROLES.filter((role) => buckets[role].length > 0);
  const missing = required.filter((role) => buckets[role].length === 0);
  return {
    required,
    covered,
    missing,
    byRole: buckets,
    complete: missing.length === 0,
  };
}

/** Build and validate the acyclic story dependency, evidence, topic, and witness graph. */
export function buildStoryGraph(root: string, stories: readonly QaStory[]): StoryGraph {
  const overrides = loadGraphOverrides(root);
  const rawMeta = new Map<string, StoryGraphMeta>();
  const bySlug = new Map<string, string>();
  const dependentsMap = new Map<string, string[]>();
  const byTopic = new Map<string, string[]>();

  for (const story of stories) {
    bySlug.set(story.slug, story.id);
    dependentsMap.set(story.id, []);
    const proseMeta = parseStoryProseMeta(story.prose);
    const override = overrides[story.id] ?? overrides[story.slug] ?? overrides[story.title];
    const requiresRaw = [
      ...(proseMeta.requires ?? []),
      ...(override?.requires ?? []),
    ];
    const evidenceRaw = [
      ...(proseMeta.usesEvidenceFrom ?? []),
      ...(override?.uses_evidence_from ?? []),
    ];
    const surfacesRaw = override?.surfaces
      ? normalizeRoles(override.surfaces)
      : (proseMeta.surfaces ?? DEFAULT_META.surfaces);
    const on = [...new Set([...(proseMeta.on ?? []), ...(override?.on ?? [])])].sort();
    const verifierInputs = [...new Set([...(proseMeta.verifierInputs ?? []), ...(override?.verifier_inputs ?? [])])].sort();
    const repair = override?.repair !== undefined
      ? parseRepairPolicy(override.repair)
      : (proseMeta.repair ?? DEFAULT_META.repair);

    const requires = [...new Set(requiresRaw.map((ref) => resolveStoryRef(ref, stories)))].sort();
    const usesEvidenceFrom = [...new Set(evidenceRaw.map((ref) => resolveStoryRef(ref, stories)))].sort();

    if (requires.includes(story.id) || usesEvidenceFrom.includes(story.id)) {
      throw new Error(`Story cannot depend on itself: ${story.id}`);
    }

    rawMeta.set(story.id, {
      requires,
      usesEvidenceFrom,
      surfaces: surfacesRaw.length ? surfacesRaw : ["source"],
      on,
      repair,
      verifierInputs,
    });
  }

  for (const [id, meta] of rawMeta) {
    const allPrereqs = [...new Set([...meta.requires, ...meta.usesEvidenceFrom])];
    for (const prereq of allPrereqs) {
      dependentsMap.get(prereq)?.push(id);
    }
    for (const topic of meta.on) {
      const list = byTopic.get(topic);
      if (list) list.push(id);
      else byTopic.set(topic, [id]);
    }
  }

  // Kahn's topological sort with cycle detection.
  const inDegree = new Map<string, number>();
  for (const story of stories) {
    const meta = rawMeta.get(story.id)!;
    const prereqs = new Set([...meta.requires, ...meta.usesEvidenceFrom]);
    inDegree.set(story.id, prereqs.size);
  }

  const queue = stories
    .map((s) => s.id)
    .filter((id) => (inDegree.get(id) ?? 0) === 0)
    .sort();
  const order: string[] = [];

  while (queue.length > 0) {
    const current = queue.shift()!;
    order.push(current);
    const deps = [...(dependentsMap.get(current) ?? [])].sort();
    for (const dep of deps) {
      const next = (inDegree.get(dep) ?? 1) - 1;
      inDegree.set(dep, next);
      if (next === 0) {
        queue.push(dep);
        queue.sort();
      }
    }
  }

  if (order.length !== stories.length) {
    const stuck = stories.map((s) => s.id).filter((id) => !order.includes(id));
    throw new Error(`Story dependency cycle detected involving: ${stuck.join(", ")}`);
  }

  const nodes = new Map<string, StoryGraphNode>();
  for (const story of stories) {
    const meta = rawMeta.get(story.id)!;
    const prerequisites = [...new Set([...meta.requires, ...meta.usesEvidenceFrom])].sort();
    const dependents = [...new Set(dependentsMap.get(story.id) ?? [])].sort();
    nodes.set(story.id, {
      story,
      meta,
      prerequisites,
      dependents,
      evidenceSources: meta.usesEvidenceFrom,
      witnesses: evaluateStoryWitnesses(story, meta),
    });
  }

  for (const [topic, list] of byTopic) {
    byTopic.set(topic, [...new Set(list)].sort());
  }

  return { nodes, order, bySlug, byTopic };
}

/** Return the prerequisite closure of `targets` in topological order. */
export function selectWithPrerequisites(graph: StoryGraph, targets: Iterable<string>): string[] {
  const needed = new Set<string>();
  const visit = (id: string) => {
    if (needed.has(id)) return;
    const node = graph.nodes.get(id);
    if (!node) return;
    needed.add(id);
    for (const prereq of node.prerequisites) visit(prereq);
  };
  for (const target of targets) visit(target);
  return graph.order.filter((id) => needed.has(id));
}

/** Return downstream affected closure plus prerequisites for seed story IDs in topological order. */
export function selectAffectedClosure(graph: StoryGraph, seeds: Iterable<string>): string[] {
  const downstream = new Set<string>(seeds);
  for (const id of graph.order) {
    const node = graph.nodes.get(id);
    if (!node) continue;
    if (node.prerequisites.some((prereq) => downstream.has(prereq))) {
      downstream.add(id);
    }
  }
  return selectWithPrerequisites(graph, downstream);
}

/** Combine a story's base fingerprint with refreshed upstream evidence digests for `uses_evidence_from`. */
export function composeEvidenceFingerprint(
  baseFingerprint: string,
  evidenceSources: readonly string[],
  upstreamDigests: ReadonlyMap<string, string>,
): string {
  if (evidenceSources.length === 0) return baseFingerprint;
  const hash = createHash("sha256").update(baseFingerprint);
  for (const src of [...evidenceSources].sort()) {
    hash.update(`\0ev:${src}=${upstreamDigests.get(src) ?? "missing"}`);
  }
  return hash.digest("hex");
}

/** Format a human-readable graph listing showing prerequisites, evidence edges, topics, repair policies, and witnesses. */
export function formatStoryGraph(graph: StoryGraph): string {
  if (graph.order.length === 0) return "qa graph: no stories found\n";
  const lines: string[] = [];
  for (const id of graph.order) {
    const node = graph.nodes.get(id)!;
    const req = node.meta.requires.length
      ? node.meta.requires.map((r) => graph.nodes.get(r)?.story.slug ?? r).join(", ")
      : "(none)";
    const extras: string[] = [];
    if (node.evidenceSources.length) {
      extras.push(`evidence: ${node.evidenceSources.map((r) => graph.nodes.get(r)?.story.slug ?? r).join(", ")}`);
    }
    if (node.meta.on.length) {
      extras.push(`on: ${node.meta.on.join(", ")}`);
    }
    if (node.meta.repair.kind !== "agent") {
      extras.push(
        node.meta.repair.kind === "command"
          ? `repair: command(${node.meta.repair.command.join(" ")})`
          : `repair: ${node.meta.repair.kind}`,
      );
    }
    const witnessTag = node.witnesses.complete
      ? `witnesses: ok(${node.witnesses.covered.join(",")})`
      : `witnesses: missing(${node.witnesses.missing.join(",")})`;
    extras.push(witnessTag);
    lines.push(`${node.story.slug} <- ${req} [${extras.join(" | ")}]`);
  }
  return `${lines.join("\n")}\n`;
}
