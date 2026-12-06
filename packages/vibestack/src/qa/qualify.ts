import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeWhole } from "../run.ts";
import { fileDigestIfExists } from "../util.ts";
import type { QaEvidenceBundle } from "./evidence.ts";
import type { QaStory } from "./stories.ts";

export const QA_QUALIFICATIONS_FILE = ".cache/qa/qualifications.json";
export const MIN_PROOF_QUOTE_LENGTH = 12;

export type QualificationMethod = "pre-work" | "control" | "empty-world" | "unqualified";

export interface QaQualificationRecord {
  readonly storyId: string;
  readonly by: QualificationMethod;
  readonly testFingerprint: string;
  readonly recordedAt: string;
  readonly exitCode?: number;
  readonly control?: string;
  readonly emptied?: number;
  readonly reason?: string;
  readonly snippet?: string;
}

export interface QaQualificationStore {
  readonly version: 1;
  readonly stories: Record<string, QaQualificationRecord>;
}

export interface QualifyStoryOptions {
  readonly control?: string;
  readonly unqualified?: string;
  readonly runCheck: (cwd: string) => { readonly exitCode: number; readonly output: string };
  readonly timeoutMs?: number;
}

export interface ProofVerificationResult {
  readonly ok: boolean;
  readonly matchedLine?: string;
  readonly evidenceHash?: string;
  readonly error?: string;
}

function qualificationsPath(root: string): string {
  return path.join(path.resolve(root), QA_QUALIFICATIONS_FILE);
}

/** Compute a digest covering a story's test files and QA files so qualification invalidates if tests change. */
export function storyTestFingerprint(root: string, story: QaStory): string {
  const resolved = path.resolve(root);
  const hash = createHash("sha256").update(story.id);
  const files = [...new Set([...story.testFiles, ...story.qaFiles])].sort();
  for (const rel of files) {
    hash.update(`\0${rel}=${fileDigestIfExists(path.join(resolved, rel))}`);
  }
  return hash.digest("hex");
}

export function readQualifications(root: string): QaQualificationStore {
  const file = qualificationsPath(root);
  if (!fs.existsSync(file)) return { version: 1, stories: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (
      !parsed
      || typeof parsed !== "object"
      || (parsed as { version?: unknown }).version !== 1
      || typeof (parsed as { stories?: unknown }).stories !== "object"
      || (parsed as { stories?: unknown }).stories === null
    ) {
      return { version: 1, stories: {} };
    }
    return parsed as QaQualificationStore;
  } catch {
    return { version: 1, stories: {} };
  }
}

export function writeQualification(root: string, record: QaQualificationRecord): QaQualificationRecord {
  const store = readQualifications(root);
  const next: QaQualificationStore = {
    version: 1,
    stories: {
      ...store.stories,
      [record.storyId]: record,
    },
  };
  writeWhole(qualificationsPath(root), `${JSON.stringify(next, null, 2)}\n`);
  return record;
}

export function getActiveQualification(root: string, story: QaStory): QaQualificationRecord | undefined {
  const store = readQualifications(root);
  const record = store.stories[story.id];
  if (!record) return undefined;
  const expectedFp = storyTestFingerprint(root, story);
  return record.testFingerprint === expectedFp ? record : undefined;
}

function copyForScratch(root: string): { readonly dir: string; readonly cleanup: () => void } {
  const resolved = path.resolve(root);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vibestack-qualify-"));
  const dest = path.join(tmp, path.basename(resolved));
  const skipNames = new Set([".git", ".cache", ".spec-cache", ".turbo", ".contract-runs", "dist"]);
  fs.cpSync(resolved, dest, {
    recursive: true,
    dereference: false,
    filter: (src) => {
      if (src === resolved) return true;
      const rel = path.relative(resolved, src);
      const first = rel.split(path.sep)[0];
      if (first === "node_modules") return false;
      return !skipNames.has(path.basename(src));
    },
  });
  const nm = path.join(resolved, "node_modules");
  if (fs.existsSync(nm)) {
    fs.symlinkSync(nm, path.join(dest, "node_modules"), "dir");
  }
  return {
    dir: dest,
    cleanup: () => {
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

/**
 * Qualify a story's check by proving it can fail (seen-red gate, modeled on Contract Graph `gates.py`):
 * 1. `pre-work`: the check fails right now;
 * 2. `control`: `--control <shell>` breaks a throwaway scratch copy and the check fails there;
 * 3. `empty-world`: emptying declared `srcFiles` in a throwaway scratch copy makes the check fail;
 * 4. `unqualified`: explicit `--unqualified <reason>` waiver recorded durably.
 */
export function qualifyStory(
  root: string,
  story: QaStory,
  options: QualifyStoryOptions,
): QaQualificationRecord {
  const resolved = path.resolve(root);
  const testFp = storyTestFingerprint(resolved, story);
  const recordedAt = new Date().toISOString();

  if (options.unqualified !== undefined) {
    const reason = options.unqualified.trim();
    if (!reason) {
      throw new Error('Give a non-empty reason with --unqualified "<why no control can make this check fail>"');
    }
    return writeQualification(resolved, {
      storyId: story.id,
      by: "unqualified",
      testFingerprint: testFp,
      recordedAt,
      reason,
    });
  }

  const initial = options.runCheck(resolved);
  if (initial.exitCode !== 0) {
    return writeQualification(resolved, {
      storyId: story.id,
      by: "pre-work",
      testFingerprint: testFp,
      recordedAt,
      exitCode: initial.exitCode,
      snippet: initial.output.trim().slice(-400),
    });
  }

  const tried: string[] = ["pre-work (passes now)"];

  if (options.control?.trim()) {
    const scratch = copyForScratch(resolved);
    try {
      const broke = spawnSync(options.control, {
        cwd: scratch.dir,
        shell: true,
        encoding: "utf8",
        timeout: options.timeoutMs ?? 60_000,
      });
      if ((broke.status ?? 1) !== 0) {
        const msg = `${broke.stderr ?? ""}\n${broke.stdout ?? ""}`.trim().slice(-300);
        throw new Error(`--control exited ${broke.status ?? 1} in scratch copy: ${msg}`);
      }
      const afterControl = options.runCheck(scratch.dir);
      if (afterControl.exitCode !== 0) {
        return writeQualification(resolved, {
          storyId: story.id,
          by: "control",
          testFingerprint: testFp,
          recordedAt,
          control: options.control,
          exitCode: afterControl.exitCode,
          snippet: afterControl.output.trim().slice(-400),
        });
      }
      tried.push("control (check still passed after --control)");
    } finally {
      scratch.cleanup();
    }
  } else if (story.srcFiles.length > 0) {
    const scratch = copyForScratch(resolved);
    try {
      let emptied = 0;
      for (const rel of story.srcFiles) {
        const target = path.join(scratch.dir, rel);
        if (fs.existsSync(target) && fs.lstatSync(target).isFile()) {
          fs.writeFileSync(target, "");
          emptied += 1;
        }
      }
      if (emptied > 0) {
        const afterEmpty = options.runCheck(scratch.dir);
        if (afterEmpty.exitCode !== 0) {
          return writeQualification(resolved, {
            storyId: story.id,
            by: "empty-world",
            testFingerprint: testFp,
            recordedAt,
            emptied,
            exitCode: afterEmpty.exitCode,
            snippet: afterEmpty.output.trim().slice(-400),
          });
        }
        tried.push(`empty-world (check still passed with ${emptied} source file(s) emptied)`);
      } else {
        tried.push("empty-world (no citing source files present)");
      }
    } finally {
      scratch.cleanup();
    }
  }

  throw new Error(
    `${story.id} has not been seen to fail (tried: ${tried.join("; ")}). `
    + "Declare before implementing so it fails now, supply --control '<cmd that breaks what it guards>', "
    + "cite source files so empty-world can test it, or record --unqualified '<reason>'.",
  );
}

/**
 * Verify that `--proof` quotes at least one whole line (>= 12 chars) verbatim from a real local evidence file,
 * and when the file is a `QaEvidenceBundle` JSON, verify the bundle recorded zero browser/HTTP errors.
 */
export function verifyQuotedProof(
  root: string,
  evidencePath: string | undefined,
  proofText: string | undefined,
  minLength = MIN_PROOF_QUOTE_LENGTH,
): ProofVerificationResult {
  if (!evidencePath?.trim()) {
    return { ok: false, error: "Proof verification requires --evidence <path-to-log-or-bundle>" };
  }
  if (!proofText?.trim()) {
    return { ok: false, error: "Proof verification requires --proof '<verbatim line from evidence>'" };
  }
  const abs = path.isAbsolute(evidencePath)
    ? path.resolve(evidencePath)
    : path.resolve(root, evidencePath);
  const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (!stat) {
    return { ok: false, error: `Evidence file not found: ${abs}` };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { ok: false, error: `Evidence path must be a regular local file: ${abs}` };
  }
  const raw = fs.readFileSync(abs, "utf8");
  const evidenceHash = createHash("sha256").update(raw).digest("hex");

  // If JSON evidence bundle, reject bundles that actually contain errors or fail status.
  if (abs.endsWith(".json")) {
    try {
      const parsed = JSON.parse(raw) as Partial<QaEvidenceBundle>;
      if (parsed && typeof parsed === "object" && "storyId" in parsed && "status" in parsed) {
        if (parsed.status !== "pass") {
          return { ok: false, error: `Evidence bundle status is "${String(parsed.status)}", not "pass"` };
        }
        const errCount =
          (parsed.consoleErrors?.length ?? 0)
          + (parsed.pageErrors?.length ?? 0)
          + (parsed.failedRequests?.length ?? 0);
        if (errCount > 0) {
          return { ok: false, error: `Evidence bundle contains ${errCount} console/page/HTTP error(s)` };
        }
      }
    } catch {
      return { ok: false, error: `Evidence JSON could not be parsed: ${abs}` };
    }
  }

  const candidateLines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length >= minLength);

  const matchedLine = candidateLines.find((line) => proofText.includes(line));
  if (!matchedLine) {
    return {
      ok: false,
      error: `--proof must quote at least one whole line (${minLength}+ chars) verbatim from ${abs}`,
    };
  }
  return { ok: true, matchedLine, evidenceHash };
}

/** Helper to check whether `root` is inside a Git checkout (used by qualification & repair). */
export function gitTopLevel(root: string): string | undefined {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}
