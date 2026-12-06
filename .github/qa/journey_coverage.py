#!/usr/bin/env python3
"""Every journey in .github/qa/journeys.json has a QA step, and the run report shows how each journey did.

    journey_coverage.py check [--out <folder>]
        Fails (exit 1, JOURNEYS_UNCOVERED) if any journey has no QA step and no >=40-char waiver,
        if a checklist check or cli-journey step names an unknown/missing journey, or if a
        `runs_in` workflow#job does not exist. Prints JOURNEYS_COVERED on pass.

    journey_coverage.py report --out <folder> [--verdict qa-verdict.json] [--cli cli-check.json]
                               [--job qa.yml#skills=success ...]
        Writes journeys.md summarizing every journey's results across jobs.

Standard library only so it runs before any dependency install.
"""

import argparse
import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
MIN_WAIVER = 40


def checklist_checks(text):
    """{check_number: [journey_ids]} from checklist.md's `## Checks` section."""
    checks = {}
    body = text.split("\n## Checks", 1)[-1].split("\n## ", 1)[0]
    for block in re.split(r"(?m)^(?=\d+\. \*\*)", body):
        start = re.match(r"(\d+)\. \*\*", block)
        if not start:
            continue
        named = re.search(r"(?m)^\s*Journeys:\s*([^\n]+?)\.?\s*$", block)
        checks[int(start.group(1))] = (
            [j.strip() for j in named.group(1).split(",") if j.strip()] if named else []
        )
    return checks


def workflow_jobs(path):
    """(job_ids, runs_on_push, runs_nightly) for a workflow YAML read as plain text."""
    if not path.is_file():
        return set(), False, False
    text = path.read_text()
    jobs = set(re.findall(r"(?m)^  ([A-Za-z0-9_-]+):\s*$", text.split("\njobs:", 1)[-1]))
    on = text.split("\njobs:", 1)[0]
    push = bool(re.search(r"(?m)^  push:", on))
    pr = bool(re.search(r"(?m)^  pull_request:", on))
    nightly = bool(re.search(r"(?m)^  schedule:", on))
    return jobs, (push or pr), nightly


def coverage(root=ROOT, qa=None):
    """Return (rows, problems) across journeys.json, checklist.md, cli-journey.json, and workflows."""
    qa = Path(qa) if qa else root / ".github/qa"
    journeys = json.loads((qa / "journeys.json").read_text())["journeys"]
    checks = checklist_checks((qa / "checklist.md").read_text())
    steps = json.loads((qa / "cli-journey.json").read_text())["steps"]

    problems = []
    ids = [j["id"] for j in journeys]
    known = set(ids)
    for dup in sorted({i for i in ids if ids.count(i) > 1}):
        problems.append(f"journey {dup} is listed twice")

    walks = {i: [] for i in ids}
    for n, named in sorted(checks.items()):
        if not named:
            problems.append(f"checklist.md check {n} names no journey (add a `Journeys:` line)")
        for j in named:
            if j in known:
                walks[j].append(f"check {n}")
            else:
                problems.append(f"checklist.md check {n} names unknown journey {j}")

    for step in steps:
        named = step.get("journeys") or []
        if not named:
            problems.append(f"cli-journey.json step {step['id']} names no journey")
        for j in named:
            if j in known:
                walks[j].append(f"cli {step['id']}")
            else:
                problems.append(f"cli-journey.json step {step['id']} names unknown journey {j}")

    rows = []
    for j in journeys:
        jid = j["id"]
        for field in ("promise", "source", "surface"):
            if not j.get(field):
                problems.append(f"journey {jid} has no {field}")
        for ref in j.get("runs_in") or []:
            workflow, _, job = ref.partition("#")
            jobs, on_push_or_pr, nightly = workflow_jobs(root / ".github/workflows" / workflow)
            if job not in jobs:
                problems.append(f"journey {jid}: {ref} names a job that does not exist")
            elif on_push_or_pr:
                walks[jid].append(f"job {ref}")
            elif nightly:
                walks[jid].append(f"job {ref} (nightly)")
            else:
                problems.append(f"journey {jid}: {workflow} does not run on push/PR or nightly")

        waiver = (j.get("waiver") or "").strip()
        covered_by = walks[jid]
        if not covered_by:
            if len(waiver) < MIN_WAIVER:
                problems.append(
                    f"journey {jid} has no QA step and no waiver (>={MIN_WAIVER} chars)"
                )
        rows.append({
            "id": jid,
            "surface": j.get("surface", ""),
            "promise": j.get("promise", ""),
            "steps": covered_by,
            "waiver": waiver,
        })

    return rows, problems


def render_coverage_md(rows, problems):
    lines = ["| Journey | Surface | Covered by |", "| --- | --- | --- |"]
    for row in rows:
        how = ", ".join(row["steps"]) if row["steps"] else f"waived: {row['waiver']}"
        lines.append(f"| `{row['id']}` | {row['surface']} | {how} |")
    if problems:
        lines.append("")
        lines.append("**Problems:**")
        for p in problems:
            lines.append(f"- {p}")
    return "\n".join(lines) + "\n"


def render_report(rows, verdict_path, cli_path, job_statuses):
    check_results = {}
    if verdict_path and Path(verdict_path).is_file():
        data = json.loads(Path(verdict_path).read_text())
        for c in data.get("checks") or []:
            if isinstance(c, dict) and isinstance(c.get("n"), int):
                check_results[c["n"]] = c.get("result", "unknown")

    cli_results = {}
    if cli_path and Path(cli_path).is_file():
        data = json.loads(Path(cli_path).read_text())
        for s in data.get("steps") or []:
            if isinstance(s, dict) and s.get("id"):
                cli_results[s["id"]] = "pass" if s.get("passed") else "fail"

    lines = ["| Journey | Surface | Outcomes | Status |", "| --- | --- | --- | --- |"]
    for row in rows:
        outcomes = []
        any_fail = False
        any_pass = False
        for step in row["steps"]:
            if step.startswith("check "):
                num = int(step.split()[1])
                res = check_results.get(num, "not run")
            elif step.startswith("cli "):
                sid = step.split()[1]
                res = cli_results.get(sid, "not run")
            elif step.startswith("job "):
                ref = step.split()[1]
                res = job_statuses.get(ref, "not run")
            else:
                res = "unknown"
            outcomes.append(f"{step}: {res}")
            if res in ("fail", "failure"):
                any_fail = True
            elif res in ("pass", "success"):
                any_pass = True
        status = "FAIL" if any_fail else ("PASS" if any_pass else ("WAIVED" if row["waiver"] else "PENDING"))
        lines.append(f"| `{row['id']}` | {row['surface']} | {', '.join(outcomes) or 'waived'} | **{status}** |")
    return "\n".join(lines) + "\n"


def main(argv=None):
    parser = argparse.ArgumentParser(description="Verify and report Vibestack QA journey coverage.")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_check = sub.add_parser("check")
    p_check.add_argument("--root", type=Path, default=ROOT)
    p_check.add_argument("--out", type=Path)

    p_rep = sub.add_parser("report")
    p_rep.add_argument("--root", type=Path, default=ROOT)
    p_rep.add_argument("--out", type=Path, required=True)
    p_rep.add_argument("--verdict", type=Path)
    p_rep.add_argument("--cli", type=Path)
    p_rep.add_argument("--job", action="append", default=[])

    args = parser.parse_args(argv)
    rows, problems = coverage(args.root)

    if args.cmd == "check":
        md = render_coverage_md(rows, problems)
        if args.out:
            args.out.mkdir(parents=True, exist_ok=True)
            (args.out / "coverage.md").write_text(md)
            (args.out / "coverage.json").write_text(json.dumps({"rows": rows, "problems": problems}, indent=2) + "\n")
        walked = sum(1 for r in rows if r["steps"])
        waived = sum(1 for r in rows if not r["steps"] and r["waiver"])
        if problems:
            print(f"JOURNEYS_UNCOVERED problems={len(problems)}")
            for p in problems:
                print(f"  - {p}")
            return 1
        print(f"JOURNEYS_COVERED journeys={len(rows)} walked={walked} waived={waived}")
        return 0

    jobs = {}
    for item in args.job:
        if "=" in item:
            k, v = item.split("=", 1)
            jobs[k.strip()] = v.strip()
    args.out.mkdir(parents=True, exist_ok=True)
    md = render_report(rows, args.verdict, args.cli, jobs)
    (args.out / "journeys.md").write_text(md)
    print(f"Wrote {args.out / 'journeys.md'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
