#!/usr/bin/env python3
"""Check whether a pushed branch tree already passed agent QA on its same-repo pull request.

    passed_on_pr.py --repo <owner/name> --event <event> --ref <ref> --tree <tree-sha>

A hit requires ALL of:
  1. Event is `push` to `refs/heads/main` or `refs/heads/staging` (nightly & dispatch always run fresh);
  2. A non-expired artifact named `qa-pr-tree-<tree>` produced by a completed, successful
     `pull_request` run of `.github/workflows/pr-agent-checks.yml` from the SAME repository (never a fork);
  3. A completed, successful `pull_request` run of `.github/workflows/pr-check.yml` on the same `head_sha`
     from the same repository.

Fails safe (`hit=false`, exit 0) on any unreadable response or missing token so nothing is falsely skipped.
Standard library only.
"""

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.request

AGENT_WORKFLOW = ".github/workflows/pr-agent-checks.yml"
PR_CHECK_WORKFLOW = ".github/workflows/pr-check.yml"
TARGET_REFS = {"refs/heads/main", "refs/heads/staging"}


def _pr_check_passed(repo, run, get):
    sha = run.get("head_sha") or ""
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        return None, "missing valid head_sha"
    listed = get(f"/repos/{repo}/actions/runs?head_sha={sha}&event=pull_request&per_page=100")
    runs = (listed or {}).get("workflow_runs")
    if not isinstance(runs, list):
        return None, "could not read pr-check runs"
    for other in runs:
        if (
            other.get("path") == PR_CHECK_WORKFLOW
            and other.get("status") == "completed"
            and other.get("conclusion") == "success"
            and (other.get("repository") or {}).get("full_name") == repo
            and (other.get("head_repository") or {}).get("full_name") == repo
        ):
            return other, "ok"
    return None, "no successful pr-check.yml run on the same commit"


def find(repo, event, ref, tree, get):
    if event != "push" or ref not in TARGET_REFS:
        return None, f"{event} on {ref} always runs every check"
    if not re.fullmatch(r"[0-9a-f]{40}", tree or ""):
        return None, f"invalid tree sha ({tree!r})"

    artifact_name = f"qa-pr-tree-{tree}"
    listed = get(f"/repos/{repo}/actions/artifacts?name={artifact_name}&per_page=100")
    artifacts = (listed or {}).get("artifacts")
    if not isinstance(artifacts, list):
        return None, "artifacts list could not be read"

    seen = []
    for art in artifacts:
        made_by = art.get("workflow_run") or {}
        run_id = made_by.get("id")
        if art.get("expired") or art.get("name") != artifact_name or not isinstance(run_id, int):
            continue
        if made_by.get("head_repository_id") != made_by.get("repository_id"):
            seen.append(f"run {run_id}: fork repository")
            continue
        run = get(f"/repos/{repo}/actions/runs/{run_id}") or {}
        checks = [
            (run.get("id") == run_id, "run id mismatch"),
            (run.get("path") == AGENT_WORKFLOW, f"workflow {run.get('path')}"),
            (run.get("event") == "pull_request", f"event {run.get('event')}"),
            (run.get("status") == "completed", f"status {run.get('status')}"),
            (run.get("conclusion") == "success", f"conclusion {run.get('conclusion')}"),
            ((run.get("repository") or {}).get("full_name") == repo, "wrong repository"),
            ((run.get("head_repository") or {}).get("full_name") == repo, "fork pull request"),
        ]
        bad = [why for ok, why in checks if not ok]
        if bad:
            seen.append(f"run {run_id}: {bad[0]}")
            continue
        pr_chk, why = _pr_check_passed(repo, run, get)
        if pr_chk is not None:
            return run, f"tree {tree} passed pr-agent-checks ({run_id}) and pr-check ({pr_chk.get('id')})"
        seen.append(f"run {run_id}: {why}")

    if not seen:
        return None, f"no pull request artifact for tree {tree}"
    return None, f"no qualifying PR run for tree {tree} (" + "; ".join(seen[:5]) + ")"


def _github_get(path):
    token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN") or ""
    if not token:
        return None
    req = urllib.request.Request(
        f"https://api.github.com{path}",
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "User-Agent": "vibestack-qa-passed-on-pr",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except (urllib.error.URLError, OSError, ValueError):
        return None


def main(argv=None):
    parser = argparse.ArgumentParser(description="Look up whether this tree already passed PR agent QA.")
    parser.add_argument("--repo", required=True)
    parser.add_argument("--event", required=True)
    parser.add_argument("--ref", required=True)
    parser.add_argument("--tree", required=True)
    args = parser.parse_args(argv)

    run, why = find(args.repo, args.event, args.ref, args.tree, _github_get)
    hit = "true" if run is not None else "false"
    run_id = str(run.get("id")) if run else ""
    print(f"PASSED_ON_PR hit={hit} why={why}")

    out_file = os.environ.get("GITHUB_OUTPUT")
    if out_file:
        with open(out_file, "a", encoding="utf-8") as fh:
            fh.write(f"hit={hit}\nrun={run_id}\n")
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as fh:
            fh.write(f"- **PR tree reuse**: `{hit}` ({why})\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
