#!/usr/bin/env python3
"""Plan and guard post-push autofix runs (modeled on unbrowse-core's autofix.py).

Two credential-free subcommands:
  plan   Inspect a failed workflow run, deduplicate against open `autofix` PRs via HTML comment markers,
         and write `.autofix/run.md` and `.autofix/failed.log`.
  guard  Audit `git diff <base>` and REFUSE any fix that modifies protected person-only files
         (.github/, AGENTS.md, CLAUDE.md, SPEC.md, spec/lock.json, test/counterexamples/, fixtures/, gen/,
         pnpm-lock.yaml), disables a check (.skip, continue-on-error, #[ignore], etc.), or deletes test
         assertions without replacing them.
"""

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

PERSON_ONLY = [
    (re.compile(r"^\.github/"), "a workflow or CI script"),
    (re.compile(r"^(?:AGENTS|CLAUDE|SPEC)\.md$"), "agent/spec documentation"),
    (re.compile(r"(?:^|/)spec/lock\.json$"), "a spec review lockfile"),
    (re.compile(r"(?:^|/)test/(?:counterexamples|traces|__traces__)/"), "recorded conformance or explore evidence"),
    (re.compile(r"(?:^|/)(?:fixtures|testdata)/"), "a test fixture"),
    (re.compile(r"(?:^|/)gen/"), "generated spec output"),
    (re.compile(r"(?:^|/)pnpm-lock\.yaml$"), "the lockfile"),
]

SWITCH_OFF = re.compile(
    r"\.skip\(|it\.skip|describe\.skip|test\.skip|continue-on-error:\s*true|#\[ignore|#\[allow\(|@pytest\.mark\.skip|unittest\.skip|@ts-ignore|@ts-nocheck"
)

ASSERTS = re.compile(
    r"\bexpect\s*\(|\bassert\w*!?\s*\(|self\.assert\w+\(|\bassert\b|assert\."
)

TEST_FILE_RE = re.compile(r"(?:^|/)test/|(?:\.(?:test|spec)\.[cm]?[jt]sx?$)|(?:^|/)test_[^/]+\.py$")
ANSI = re.compile(r"\x1b\[[0-9;]*m")
LOG_LINES = 4000


def _gh(args):
    out = subprocess.run(["gh", *args], capture_output=True, text=True)
    if out.returncode != 0:
        raise RuntimeError(f"gh {' '.join(args[:3])}: {out.stderr.strip()[:300]}")
    return out.stdout


def extract_failures(jobs):
    out = []
    for job in jobs:
        if job.get("conclusion") != "failure":
            continue
        steps = [s["name"] for s in job.get("steps") or [] if s.get("conclusion") == "failure"]
        if steps:
            out.extend(f"{job['name']} :: {s}" for s in steps)
        else:
            out.append(job["name"])
    return out


def marker(sig):
    return f"<!-- autofix: {sig} -->"


def claimed_signatures(open_prs, signatures):
    bodies = [pr.get("body") or "" for pr in open_prs]
    return [s for s in signatures if any(marker(s) in b for b in bodies)]


def plan_autofix(run_id, out_dir, repo, gh_fn=_gh):
    run = json.loads(
        gh_fn(["run", "view", str(run_id), "-R", repo, "--json", "workflowName,headSha,headBranch,event,url,jobs"])
    )
    sigs = [f"{run['workflowName']} / {f}" for f in extract_failures(run.get("jobs") or [])]
    if not sigs:
        return {"act": False, "why": "no failed job"}
    prs = json.loads(gh_fn(["pr", "list", "-R", repo, "--state", "open", "--label", "autofix", "--json", "number,body"]))
    taken = claimed_signatures(prs, sigs)
    left = [s for s in sigs if s not in taken]
    if not left:
        return {"act": False, "why": f"already claimed by open autofix PR: {'; '.join(taken)}"}

    out_path = Path(out_dir)
    out_path.mkdir(parents=True, exist_ok=True)
    log = ANSI.sub("", gh_fn(["run", "view", str(run_id), "-R", repo, "--log-failed"]))
    (out_path / "failed.log").write_text("\n".join(log.splitlines()[-LOG_LINES:]) + "\n")
    (out_path / "run.md").write_text(
        f"Run: {run['url']}\nCommit: {run['headSha']}\nFailed:\n" + "".join(f"- {s}\n" for s in left)
    )
    return {
        "act": True,
        "signatures": left,
        "sha": run["headSha"],
        "url": run["url"],
        "branch": f"autofix/{run['headSha'][:9]}-{run_id}",
    }


def guard_diff(changed_files, diff_text):
    """Audit changed files and unified diff text; return list of policy violations."""
    violations = []
    real_files = [f for f in changed_files if not f.startswith(".autofix/")]
    if not real_files:
        return ["no repository code changes were proposed"]

    for path in real_files:
        for pattern, label in PERSON_ONLY:
            if pattern.search(path):
                violations.append(f"refused edit to {label}: {path}")
                break

    current_file = None
    removed_asserts = {}
    added_asserts = {}

    for line in diff_text.splitlines():
        if line.startswith("+++ b/"):
            current_file = line[6:].strip()
            continue
        if not current_file or current_file.startswith(".autofix/"):
            continue
        if line.startswith("+") and not line.startswith("+++"):
            added = line[1:]
            if SWITCH_OFF.search(added):
                violations.append(f"refused check-disabling edit in {current_file}: {added.strip()[:100]}")
            if TEST_FILE_RE.search(current_file) and ASSERTS.search(added):
                added_asserts[current_file] = added_asserts.get(current_file, 0) + 1
        elif line.startswith("-") and not line.startswith("---"):
            removed = line[1:]
            if TEST_FILE_RE.search(current_file) and ASSERTS.search(removed):
                removed_asserts[current_file] = removed_asserts.get(current_file, 0) + 1

    for path, dropped in sorted(removed_asserts.items()):
        kept = added_asserts.get(path, 0)
        if dropped > kept:
            violations.append(f"test file {path} lost assertions ({dropped} removed, {kept} added)")

    return violations


def run_guard(base, cwd="."):
    names = subprocess.run(
        ["git", "diff", "--name-only", base, "--", ".", ":!.autofix"],
        cwd=cwd,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.splitlines()
    untracked = subprocess.run(
        ["git", "ls-files", "--others", "--exclude-standard", "--", ".", ":!.autofix"],
        cwd=cwd,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.splitlines()
    diff = subprocess.run(
        ["git", "diff", "-U0", base, "--", ".", ":!.autofix"],
        cwd=cwd,
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    violations = guard_diff(sorted(set(names + untracked)), diff)
    return len(violations) == 0, violations


def _write_output(pairs):
    out_file = os.environ.get("GITHUB_OUTPUT")
    if not out_file:
        return
    with open(out_file, "a", encoding="utf-8") as fh:
        for k, v in pairs.items():
            fh.write(f"{k}={v}\n")


def main(argv=None):
    parser = argparse.ArgumentParser(description="Plan and guard Vibestack post-push autofix.")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_plan = sub.add_parser("plan")
    p_plan.add_argument("--run", required=True)
    p_plan.add_argument("--out", required=True)
    p_plan.add_argument("--repo", required=True)

    p_guard = sub.add_parser("guard")
    p_guard.add_argument("--base", required=True)
    p_guard.add_argument("--cwd", default=".")

    args = parser.parse_args(argv)
    if args.cmd == "plan":
        res = plan_autofix(args.run, args.out, args.repo)
        _write_output({
            "act": "true" if res["act"] else "false",
            "branch": res.get("branch", ""),
            "url": res.get("url", ""),
            "signatures": json.dumps(res.get("signatures", [])),
        })
        print(json.dumps(res, indent=2))
        return 0

    ok, violations = run_guard(args.base, args.cwd)
    _write_output({"ok": "true" if ok else "false"})
    if ok:
        print("AUTOFIX_GUARD_OK")
        return 0
    print("AUTOFIX_GUARD_REFUSED")
    for v in violations:
        print(f"  - {v}")
    return 1


if __name__ == "__main__":
    sys.exit(main())
