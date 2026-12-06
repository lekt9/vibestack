import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { EXCLUDED_ENTRIES } from "./excluded.ts";
import { loadExternalTarget, type ExternalKitResult, type LoadExternalTargetOptions } from "./external.ts";
import { applyAlchemyModule } from "./modules/alchemy.ts";
import { applyCapacitorModule } from "./modules/capacitor.ts";
import { applyCiQaModule } from "./modules/ci-qa.ts";
import { applyDesignSystemModule } from "./modules/design-system.ts";
import { applyWeb3Addons } from "./modules/web3-addons.ts";
import { releaseTarball, type ExampleName, type ProjectMode, type ProjectSource, type ScaffoldPlan } from "./plan.ts";
import { scaffoldEverythingDev } from "./skeletons/everything-dev.ts";
import { scaffoldEvm } from "./skeletons/evm.ts";
import { scaffoldHybrid } from "./skeletons/hybrid.ts";
import { scaffoldNativeUniffi } from "./skeletons/native-uniffi.ts";
import { scaffoldPython } from "./skeletons/python.ts";
import { scaffoldRust } from "./skeletons/rust.ts";
import { scaffoldSolana } from "./skeletons/solana.ts";
import { scaffoldTauri } from "./skeletons/tauri.ts";
import { scaffoldSpecsOnly, scaffoldTypeScript } from "./skeletons/ts.ts";

const execFileAsync = promisify(execFile);

const EVERY_PROJECT_FROM_TEMPLATE = [".github/workflows/check.yml", ".nvmrc"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseJsonText(label: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in ${label}: ${detail}`, { cause: error });
  }
}

export function parseJsonFile(filePath: string): unknown {
  return parseJsonText(filePath, fs.readFileSync(filePath, "utf8"));
}

function parseJsonObjectFile(filePath: string): Record<string, unknown> {
  const parsed = parseJsonFile(filePath);
  if (!isRecord(parsed)) {
    throw new Error(`Invalid JSON in ${filePath}: expected a JSON object.`);
  }
  return parsed;
}

function parseJsonObjectText(label: string, text: string): Record<string, unknown> {
  const parsed = parseJsonText(label, text);
  if (!isRecord(parsed)) {
    throw new Error(`Invalid JSON in ${label}: expected a JSON object.`);
  }
  return parsed;
}

export function isAuthoringRepoPin(spec: string): boolean {
  const trimmed = spec.trim();
  return /^(?:file|link|workspace):/i.test(trimmed) || trimmed.startsWith(".") || trimmed.startsWith("/");
}

function formatYamlScalar(value: string): string {
  if (/[:\s#"'{}[\],&*?|>!%@`]/.test(value)) {
    return JSON.stringify(value);
  }
  return value;
}

function unquoteYamlScalar(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('"')) {
    const match = /^"((?:\\.|[^"\\])*)"(?:\s*#.*)?$/.exec(trimmed);
    if (!match) return undefined;
    try {
      const parsed: unknown = JSON.parse(`"${match[1] ?? ""}"`);
      return typeof parsed === "string" ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  if (trimmed.startsWith("'")) {
    const match = /^'((?:''|[^'])*)'(?:\s*#.*)?$/.exec(trimmed);
    if (!match) return undefined;
    return (match[1] ?? "").replaceAll("''", "'");
  }
  const unquoted = trimmed.replace(/\s+#.*$/, "").trim();
  return unquoted.length > 0 ? unquoted : undefined;
}

export function readCatalogVibestackVersion(yamlText: string): string | undefined {
  let inCatalog = false;
  for (const line of yamlText.split(/\r?\n/)) {
    if (!inCatalog) {
      if (/^catalog\s*:\s*(?:#.*)?$/.test(line)) {
        inCatalog = true;
      }
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (/^\S/.test(line)) break;
    const match = /^\s+(?:vibestack|"vibestack"|'vibestack')\s*:\s*(.+)$/.exec(line);
    if (match?.[1] !== undefined) {
      return unquoteYamlScalar(match[1]);
    }
  }
  return undefined;
}

function updateWorkspaceCatalogVibestack(
  yamlText: string,
  vibestackVersion: string,
  useCatalog: boolean,
): string {
  const lines = yamlText.split(/\r?\n/);
  const hasTrailingNewline = /\r?\n$/.test(yamlText);
  const eol = yamlText.includes("\r\n") ? "\r\n" : "\n";
  if (hasTrailingNewline && lines[lines.length - 1] === "") {
    lines.pop();
  }
  let inCatalog = false;
  const out: string[] = [];
  for (const line of lines) {
    if (!inCatalog) {
      if (/^catalog\s*:\s*(?:#.*)?$/.test(line)) {
        inCatalog = true;
      }
      out.push(line);
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      out.push(line);
      continue;
    }
    if (/^\S/.test(line)) {
      inCatalog = false;
      out.push(line);
      continue;
    }
    const match = /^(\s+(?:vibestack|"vibestack"|'vibestack')\s*:\s*)(.+)$/.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      if (!useCatalog) {
        continue;
      }
      if (unquoteYamlScalar(match[2]) === vibestackVersion) {
        out.push(line);
      } else {
        out.push(`${match[1]}${formatYamlScalar(vibestackVersion)}`);
      }
      continue;
    }
    out.push(line);
  }
  return out.join(eol) + (hasTrailingNewline ? eol : "");
}

function extractTargetVibestackPin(
  targetLabel: string,
  pkgJson: Record<string, unknown> | undefined,
  workspaceYaml: string | undefined,
): string | undefined {
  if (!pkgJson) return undefined;
  const rawSpecs: string[] = [];
  for (const field of ["dependencies", "devDependencies"] as const) {
    const group = pkgJson[field];
    if (isRecord(group) && typeof group.vibestack === "string") {
      rawSpecs.push(group.vibestack.trim());
    }
  }
  if (rawSpecs.length === 0) return undefined;

  let resolved: string | undefined;
  for (const spec of rawSpecs) {
    let effective = spec;
    if (effective === "catalog:") {
      if (workspaceYaml === undefined) continue;
      const catalogSpec = readCatalogVibestackVersion(workspaceYaml);
      if (catalogSpec === undefined) continue;
      effective = catalogSpec;
    }
    if (isAuthoringRepoPin(effective)) {
      throw new Error(
        `Target "${targetLabel}" pins vibestack to an authoring-repo-only specifier (${JSON.stringify(effective)}). Pin a released vibestack version in the target or override it with --vibestack-version.`,
      );
    }
    if (resolved === undefined && effective.length > 0) {
      resolved = effective;
    }
  }
  return resolved;
}

export function resolveTargetVibestackVersion(
  targetLabel: string,
  explicitVibestackVersion: string | undefined,
  defaultVersion: string,
  pkgJson: Record<string, unknown> | undefined,
  workspaceYaml: string | undefined,
): string {
  if (explicitVibestackVersion !== undefined) {
    return explicitVibestackVersion;
  }
  const targetPin = extractTargetVibestackPin(targetLabel, pkgJson, workspaceYaml);
  return targetPin ?? releaseTarball("vibestack", defaultVersion);
}

export async function copyDirectory(
  srcDir: string,
  destDir: string,
  options: { readonly skipLockfile: boolean },
): Promise<void> {
  const files: { readonly srcPath: string; readonly destPath: string }[] = [];
  const collect = (fromDir: string, toDir: string): void => {
    fs.mkdirSync(toDir, { recursive: true });
    for (const entry of fs.readdirSync(fromDir, { withFileTypes: true })) {
      if (EXCLUDED_ENTRIES.has(entry.name)) continue;
      if (options.skipLockfile && entry.name === "pnpm-lock.yaml") continue;
      const srcPath = path.join(fromDir, entry.name);
      const destName = entry.name === "_gitignore" ? ".gitignore" : entry.name;
      const destPath = path.join(toDir, destName);
      if (entry.isDirectory()) {
        collect(srcPath, destPath);
      } else if (entry.isFile()) {
        files.push({ srcPath, destPath });
      }
    }
  };
  collect(srcDir, destDir);

  const concurrency = 16;
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (nextIndex < files.length) {
      const item = files[nextIndex++];
      if (!item) break;
      await fs.promises.copyFile(item.srcPath, item.destPath, fs.constants.COPYFILE_FICLONE);
      const { mode } = await fs.promises.stat(item.srcPath);
      if ((mode & 0o111) !== 0) {
        await fs.promises.chmod(item.destPath, mode);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, files.length) }, () => worker()));
}

function resolveTemplateDir(packageRoot: string): string {
  const candidates = [
    path.join(packageRoot, "template"),
    path.resolve(packageRoot, "..", "..", "template"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "package.json"))) {
      return candidate;
    }
  }
  throw new Error("Bundled template directory could not be found.");
}

async function detectTarFlavor(): Promise<"bsd" | "gnu" | "other"> {
  try {
    const { stdout, stderr } = await execFileAsync("tar", ["--version"], { encoding: "utf8" });
    const text = `${stdout}\n${stderr}`;
    if (/bsdtar/i.test(text)) return "bsd";
    if (/GNU tar/i.test(text)) return "gnu";
  } catch {
    return "other";
  }
  return "other";
}

async function extractExampleStream(
  body: ReadableStream<Uint8Array>,
  name: ExampleName,
  targetDir: string,
  flavor: "bsd" | "gnu",
): Promise<void> {
  const args = flavor === "bsd"
    ? ["-xzf", "-", "--strip-components=3", "-C", targetDir, `--include=*/examples/${name}/*`]
    : ["-xzf", "-", "--strip-components=3", "-C", targetDir, "--wildcards", `*/examples/${name}/*`];
  const child = spawn("tar", args, { stdio: ["pipe", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
  const exitPromise = new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
  const streamPromise = pipeline(
    Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]),
    child.stdin,
  ).catch(() => {});
  const [status] = await Promise.all([exitPromise, streamPromise]);
  if (status !== 0) {
    throw new Error(`Failed to extract example "${name}": ${stderr.trim()}`);
  }
  if (fs.readdirSync(targetDir).length === 0) {
    throw new Error(`Example "${name}" was not found in the downloaded archive.`);
  }
}

async function downloadExampleFromGitHub(name: ExampleName, version: string, targetDir: string): Promise<void> {
  const urls = [
    `https://github.com/lalalune/vibestack/archive/refs/tags/v${version}.tar.gz`,
    "https://github.com/lalalune/vibestack/archive/refs/heads/main.tar.gz",
  ];
  const flavorPromise = detectTarFlavor();
  let response: Response | undefined;
  for (const url of urls) {
    const attempt = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(60_000) });
    if (attempt.ok) {
      response = attempt;
      break;
    }
    await attempt.body?.cancel().catch(() => {});
  }
  if (!response) {
    throw new Error(`Failed to download example "${name}" from GitHub.`);
  }
  const flavor = await flavorPromise;
  if (flavor !== "other" && response.body) {
    await extractExampleStream(response.body, name, targetDir, flavor);
    fs.rmSync(path.join(targetDir, "pnpm-lock.yaml"), { force: true });
    return;
  }

  const archiveBytes = Buffer.from(await response.arrayBuffer());
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "create-vibestack-"));
  const tarballPath = path.join(tmpDir, "vibestack.tar.gz");
  try {
    fs.writeFileSync(tarballPath, archiveBytes);
    const listed = spawnSync("tar", ["-tzf", tarballPath], { encoding: "utf8" });
    if (listed.status !== 0) {
      throw new Error(`Failed to read downloaded archive: ${listed.stderr.trim()}`);
    }
    const firstEntry = listed.stdout.split("\n").find((line) => line.includes(`/examples/${name}/`));
    if (!firstEntry) {
      throw new Error(`Example "${name}" was not found in the downloaded archive.`);
    }
    const archiveRoot = firstEntry.split("/", 1)[0];
    if (!archiveRoot) {
      throw new Error(`Unexpected archive layout for example "${name}".`);
    }
    const member = `${archiveRoot}/examples/${name}`;
    const extracted = spawnSync("tar", ["-xzf", tarballPath, "--strip-components=3", "-C", targetDir, member], {
      encoding: "utf8",
    });
    if (extracted.status !== 0) {
      throw new Error(`Failed to extract example "${name}": ${extracted.stderr.trim()}`);
    }
    fs.rmSync(path.join(targetDir, "pnpm-lock.yaml"), { force: true });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function populateFromTemplateOrExample(
  source: ProjectSource,
  packageRoot: string,
  pkgVersion: string,
  targetDir: string,
): Promise<void> {
  const templateDir = resolveTemplateDir(packageRoot);
  if (source.kind === "template") {
    await copyDirectory(templateDir, targetDir, { skipLockfile: false });
    return;
  }
  const localExampleDir = path.resolve(packageRoot, "..", "..", "examples", source.name);
  if (fs.existsSync(path.join(localExampleDir, "package.json"))) {
    await copyDirectory(localExampleDir, targetDir, { skipLockfile: true });
  } else {
    await downloadExampleFromGitHub(source.name, pkgVersion, targetDir);
  }
  for (const file of EVERY_PROJECT_FROM_TEMPLATE) {
    fs.mkdirSync(path.dirname(path.join(targetDir, file)), { recursive: true });
    fs.copyFileSync(path.join(templateDir, file), path.join(targetDir, file));
  }
}

function isCatalogAllowedVersion(spec: string): boolean {
  return !/^(?:file:|link:|workspace:|https?:|git\+|git:|github:)/i.test(spec);
}

function requireProjectPackagePath(relative: string, field: string): string {
  const normalized = relative.replaceAll("\\", "/");
  if (normalized.includes("\0") || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized) || normalized.split("/").includes("..")) {
    throw new Error(`${field} must stay within the project directory: ${JSON.stringify(relative)}`);
  }
  return relative;
}

function configuredOwnerPackageDirs(config: Record<string, unknown>): string[] {
  if (!isRecord(config.spec) || !isRecord(config.spec.owners)) return [];
  return Object.values(config.spec.owners).flatMap((owner) => {
    const dir = typeof owner === "string" ? owner : isRecord(owner) && typeof owner.dir === "string" ? owner.dir : undefined;
    return dir ? [requireProjectPackagePath(dir, "Spec owner path")] : [];
  });
}

function parseWorkspacePatterns(yamlText: string): string[] {
  const patterns: string[] = [];
  let inPackages = false;
  for (const rawLine of yamlText.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "");
    if (!inPackages) {
      const match = /^packages\s*:(.*)$/.exec(line);
      if (!match) continue;
      inPackages = true;
      const rest = match[1]?.trim() ?? "";
      if (rest.startsWith("[") && rest.endsWith("]")) {
        for (const item of rest.slice(1, -1).split(",")) {
          const clean = item.trim().replace(/^['"]|['"]$/g, "");
          if (clean && !clean.startsWith("!")) patterns.push(clean);
        }
        break;
      }
      continue;
    }
    if (!line.trim()) continue;
    if (/^\S/.test(line)) break;
    const item = /^\s*-\s*(.+)$/.exec(line);
    if (item?.[1]) {
      const clean = item[1].trim().replace(/^['"]|['"]$/g, "");
      if (clean && !clean.startsWith("!")) patterns.push(clean);
    }
  }
  return patterns.map((pattern) => requireProjectPackagePath(pattern, "Workspace package pattern"));
}

export function discoverWorkspacePackageDirs(targetDir: string): string[] {
  const root = fs.realpathSync(targetDir);
  const dirs = new Set<string>();
  const addManifest = (relative: string) => {
    const manifest = path.resolve(root, relative);
    if (!fs.existsSync(manifest)) return;
    const resolved = path.relative(root, fs.realpathSync(manifest));
    requireProjectPackagePath(resolved, "Workspace package");
    const dir = path.dirname(relative);
    if (dir !== ".") dirs.add(dir);
  };
  const workspacePath = path.join(root, "pnpm-workspace.yaml");
  if (fs.existsSync(workspacePath)) {
    const patterns = parseWorkspacePatterns(fs.readFileSync(workspacePath, "utf8"));
    for (const pattern of patterns) {
      const normalized = pattern.replace(/\/+$/, "");
      const matched = fs.globSync(`${normalized}/package.json`, {
        cwd: root,
        exclude: ["**/node_modules/**", "**/dist/**", "**/.git/**"],
      });
      for (const relManifest of matched) addManifest(relManifest);
    }
  }

  const configPath = path.join(root, "vibestack.json");
  if (fs.existsSync(configPath)) {
    for (const dir of configuredOwnerPackageDirs(parseJsonObjectFile(configPath))) {
      addManifest(path.join(dir, "package.json"));
    }
  }

  return [...dirs].sort();
}

function preflightDirectoryTarget(
  sourceDir: string,
  targetName: string,
  explicitVibestackVersion: string | undefined,
  pkgVersion: string,
): string {
  const pkgPath = path.join(sourceDir, "package.json");
  const rootPkg = fs.existsSync(pkgPath) ? parseJsonObjectFile(pkgPath) : undefined;
  for (const relDir of discoverWorkspacePackageDirs(sourceDir)) {
    const memberPkgPath = path.join(sourceDir, relDir, "package.json");
    if (fs.existsSync(memberPkgPath)) {
      parseJsonObjectFile(memberPkgPath);
    }
  }
  const workspacePath = path.join(sourceDir, "pnpm-workspace.yaml");
  const workspaceYaml = fs.existsSync(workspacePath) ? fs.readFileSync(workspacePath, "utf8") : undefined;
  return resolveTargetVibestackVersion(targetName, explicitVibestackVersion, pkgVersion, rootPkg, workspaceYaml);
}

function preflightExternalKit(
  staged: ReadonlyMap<string, Buffer>,
  specifier: string,
  explicitVibestackVersion: string | undefined,
  pkgVersion: string,
): string {
  const pkgBytes = staged.get("package.json");
  const rootPkg = pkgBytes !== undefined ? parseJsonObjectText(`${specifier}:package.json`, pkgBytes.toString("utf8")) : undefined;
  const configBytes = staged.get("vibestack.json");
  if (configBytes !== undefined) {
    configuredOwnerPackageDirs(parseJsonObjectText(`${specifier}:vibestack.json`, configBytes.toString("utf8")));
  }
  const workspaceBytes = staged.get("pnpm-workspace.yaml");
  const workspaceYaml = workspaceBytes?.toString("utf8");
  if (workspaceYaml !== undefined) parseWorkspacePatterns(workspaceYaml);
  return resolveTargetVibestackVersion(specifier, explicitVibestackVersion, pkgVersion, rootPkg, workspaceYaml);
}

function rewriteManifest(
  pkgPath: string,
  vibestackVersion: string,
  replaceCatalog: boolean,
  projectName?: string,
): void {
  if (!fs.existsSync(pkgPath)) return;
  const parsed = parseJsonObjectFile(pkgPath);
  let changed = false;
  if (projectName !== undefined && parsed.name !== projectName) {
    parsed.name = projectName;
    changed = true;
  }
  for (const field of ["dependencies", "devDependencies"] as const) {
    const group = parsed[field];
    if (
      isRecord(group)
      && typeof group.vibestack === "string"
      && (replaceCatalog || group.vibestack !== "catalog:")
      && group.vibestack !== vibestackVersion
    ) {
      group.vibestack = vibestackVersion;
      changed = true;
    }
  }
  if (changed) {
    fs.writeFileSync(pkgPath, `${JSON.stringify(parsed, null, 2)}\n`);
  }
}

export function applyProjectCustomizations(
  targetDir: string,
  projectName: string,
  vibestackVersion: string,
  mode: ProjectMode | undefined,
): void {
  const useCatalog = isCatalogAllowedVersion(vibestackVersion);
  const rootPkgPath = path.join(targetDir, "package.json");
  if (fs.existsSync(rootPkgPath)) {
    rewriteManifest(rootPkgPath, vibestackVersion, !useCatalog, projectName);
  }

  for (const relDir of discoverWorkspacePackageDirs(targetDir)) {
    rewriteManifest(path.join(targetDir, relDir, "package.json"), vibestackVersion, !useCatalog);
  }

  const workspacePath = path.join(targetDir, "pnpm-workspace.yaml");
  if (fs.existsSync(workspacePath)) {
    const current = fs.readFileSync(workspacePath, "utf8");
    const updated = updateWorkspaceCatalogVibestack(current, vibestackVersion, useCatalog);
    if (updated !== current) {
      fs.writeFileSync(workspacePath, updated);
    }
  }

  const readmePath = path.join(targetDir, "README.md");
  if (fs.existsSync(readmePath)) {
    const current = fs.readFileSync(readmePath, "utf8");
    const updated = current.replaceAll("my-vibestack-app", projectName);
    if (updated !== current) {
      fs.writeFileSync(readmePath, updated);
    }
  }

  if (mode !== undefined) {
    const configPath = path.join(targetDir, "vibestack.json");
    if (fs.existsSync(configPath)) {
      const existing = parseJsonObjectFile(configPath);
      fs.writeFileSync(configPath, `${JSON.stringify({ ...existing, mode }, null, 2)}\n`);
    } else {
      fs.writeFileSync(configPath, `${JSON.stringify({ mode }, null, 2)}\n`);
    }
  }
}

export interface ComposeProjectOptions {
  readonly unpacker?: LoadExternalTargetOptions["unpacker"];
}

export interface ComposeResult {
  readonly externalKit?: ExternalKitResult;
  readonly resolvedVibestackVersion: string;
}

export async function composeProject(
  plan: ScaffoldPlan,
  packageRoot: string,
  pkgVersion: string,
  options?: ComposeProjectOptions,
): Promise<ComposeResult> {
  if (plan.source.kind === "example" || plan.usesDefaultOmakase) {
    fs.mkdirSync(plan.targetDir, { recursive: true });
    await populateFromTemplateOrExample(plan.source, packageRoot, pkgVersion, plan.targetDir);
    applyCapacitorModule(plan.targetDir, plan);
    applyAlchemyModule(plan.targetDir, plan);
    applyDesignSystemModule(plan.targetDir, plan);
    applyProjectCustomizations(plan.targetDir, plan.projectName, plan.vibestackVersion, plan.mode);
    applyCiQaModule(plan.targetDir, packageRoot);
    return { resolvedVibestackVersion: plan.vibestackVersion };
  }

  if (plan.target.kind === "directory") {
    const resolvedVersion = preflightDirectoryTarget(
      plan.target.dir,
      plan.target.name,
      plan.explicitVibestackVersion,
      pkgVersion,
    );
    fs.mkdirSync(plan.targetDir, { recursive: true });
    await copyDirectory(plan.target.dir, plan.targetDir, { skipLockfile: true });
    const effectivePlan: ScaffoldPlan = resolvedVersion === plan.vibestackVersion
      ? plan
      : { ...plan, vibestackVersion: resolvedVersion };
    applyCapacitorModule(plan.targetDir, effectivePlan);
    applyAlchemyModule(plan.targetDir, effectivePlan);
    applyDesignSystemModule(plan.targetDir, effectivePlan);
    applyWeb3Addons(plan.targetDir, effectivePlan);
    applyProjectCustomizations(plan.targetDir, plan.projectName, resolvedVersion, plan.mode);
    applyCiQaModule(plan.targetDir, packageRoot);
    return { resolvedVibestackVersion: resolvedVersion };
  }

  if (plan.target.kind === "external") {
    let resolvedVersion = plan.vibestackVersion;
    const externalKit = loadExternalTarget(plan.target.specifier, plan.targetDir, {
      allowExternal: plan.allowExternal,
      projectName: plan.projectName,
      ...(options?.unpacker ? { unpacker: options.unpacker } : {}),
      validateStaged: (staged) => {
        resolvedVersion = preflightExternalKit(
          staged,
          plan.target.kind === "external" ? plan.target.specifier : "",
          plan.explicitVibestackVersion,
          pkgVersion,
        );
      },
    });
    applyProjectCustomizations(plan.targetDir, plan.projectName, resolvedVersion, plan.mode);
    return { externalKit, resolvedVibestackVersion: resolvedVersion };
  }

  fs.mkdirSync(plan.targetDir, { recursive: true });
  const targetName = plan.target.name;
  switch (targetName) {
    case "standard":
      await populateFromTemplateOrExample(plan.source, packageRoot, pkgVersion, plan.targetDir);
      break;
    case "specs-only":
      scaffoldSpecsOnly(plan);
      break;
    case "ts-web":
    case "ts-api":
      scaffoldTypeScript(plan);
      break;
    case "everything-dev":
      scaffoldEverythingDev(plan);
      break;
    case "rust":
      scaffoldRust(plan);
      break;
    case "python":
      scaffoldPython(plan);
      break;
    case "hybrid-rust-ts":
      scaffoldHybrid(plan, "rust");
      break;
    case "hybrid-python-ts":
      scaffoldHybrid(plan, "python");
      break;
    case "evm":
      scaffoldEvm(plan);
      break;
    case "solana":
      scaffoldSolana(plan);
      break;
    case "tauri":
      scaffoldTauri(plan);
      break;
    case "native-uniffi":
      scaffoldNativeUniffi(plan);
      break;
    default: {
      const _exhaustive: never = targetName;
      throw new Error(`Unhandled target: ${String(_exhaustive)}`);
    }
  }

  applyCapacitorModule(plan.targetDir, plan);
  applyAlchemyModule(plan.targetDir, plan);
  applyDesignSystemModule(plan.targetDir, plan);
  applyWeb3Addons(plan.targetDir, plan);
  applyProjectCustomizations(plan.targetDir, plan.projectName, plan.vibestackVersion, plan.mode);
  applyCiQaModule(plan.targetDir, packageRoot);
  return { resolvedVibestackVersion: plan.vibestackVersion };
}
