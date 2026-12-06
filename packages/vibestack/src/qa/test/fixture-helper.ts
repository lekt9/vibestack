import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function createQaTempProject(
  tracker: string[],
  prefix: string,
  files: Record<string, string>,
  initGit = false,
): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tracker.push(dir);
  for (const rel of Object.keys(files)) {
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, files[rel]);
  }
  if (initGit) {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], { cwd: dir });
  }
  return dir;
}

export function cleanupTempProjects(tracker: string[]): void {
  while (tracker.length) {
    fs.rmSync(tracker.pop()!, { recursive: true, force: true });
  }
}
