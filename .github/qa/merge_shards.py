#!/usr/bin/env python3
"""Merge verdicts, reports, and costs from parallel agent QA shards.

    merge_shards.py --checklist .github/qa/checklist.md --plan .github/workflows/qa.yml
        Verify every checklist item is assigned to exactly one shard in the workflow matrix.

    merge_shards.py --shards <dir> --checklist .github/qa/checklist.md --plan <workflow> --out <dir>
        Merge qa-report-<shard>/ artifacts into one verdict, report, and cost summary.
        Fails on missing shards, unassigned/duplicate check answers, or any failed check.
        Reads agent outputs strictly as data (never follows symlinks or executes code).
"""

import argparse
import json
import re
import shutil
import sys
from pathlib import Path

ROW = re.compile(r'(?m)^\s*- shard:\s*(\d+)\s*\n\s*checks:\s*"([\d,]+)"')


def checklist_numbers(text):
    body = text.split("\n## Checks\n", 1)[1].split("\n## ", 1)[0]
    return [int(n) for n in re.findall(r"(?m)^(\d+)\. \*\*", body)]


def plan(workflow_text):
    return {int(s): [int(n) for n in checks.split(",")] for s, checks in ROW.findall(workflow_text)}


def plan_problems(shards, numbers):
    problems, given = [], {}
    for shard, checks in sorted(shards.items()):
        for n in checks:
            if n in given:
                problems.append(f"check {n} is given to shard {given[n]} and shard {shard}")
            given[n] = shard
    for n in numbers:
        if n not in given:
            problems.append(f"check {n} is given to no shard")
    for n in sorted(set(given) - set(numbers)):
        problems.append(f"shard {given[n]} is given check {n}, which checklist.md does not have")
    return problems


def _read_json(path):
    if not path.is_file() or path.is_symlink():
        return None
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return None


def merge(shard_dirs, numbers, shards, out):
    out.mkdir(parents=True, exist_ok=True)
    results, problems, reports = {}, [], []
    owner = {n: s for s, checks in shards.items() for n in checks}

    for shard in sorted(shards):
        folder = shard_dirs.get(shard)
        verdict = _read_json(folder / "qa-verdict.json") if folder else None
        if folder is None:
            problems.append(f"shard {shard} left no artifact")
        elif not isinstance(verdict, dict) or not isinstance(verdict.get("checks"), list):
            problems.append(f"shard {shard} wrote no valid verdict")
        else:
            if verdict.get("pass") is not True:
                problems.append(f"shard {shard} verdict is not a pass")
            for check in verdict["checks"]:
                n = check.get("n") if isinstance(check, dict) else None
                if not isinstance(n, int) or isinstance(n, bool):
                    problems.append(f"shard {shard} answered a check with no integer number")
                elif owner.get(n) != shard:
                    problems.append(f"shard {shard} answered check {n}, which it was not assigned")
                elif n in results:
                    problems.append(f"shard {shard} answered check {n} twice")
                else:
                    results[n] = check

        if folder:
            report = folder / "qa-report.md"
            text = report.read_text() if report.is_file() and not report.is_symlink() else "No report from this shard."
            reports.append(f"### Shard {shard}: checks {', '.join(map(str, shards[shard]))}\n\n{text.strip()}\n")
            cost = folder / "qa-cost.json"
            if cost.is_file() and not cost.is_symlink():
                shutil.copyfile(cost, out / f"qa-cost-{shard}.json")

    checks = []
    for n in numbers:
        if n in results:
            checks.append(results[n])
        else:
            problems.append(f"check {n} has no result")
            checks.append({"n": n, "result": "fail", "note": f"shard {owner.get(n, '?')} reported no result"})

    if any(isinstance(c, dict) and c.get("result") == "fail" for c in checks):
        problems.append("one or more checks failed")

    dedup_problems = list(dict.fromkeys(problems))
    verdict = {
        "pass": not dedup_problems,
        "checks": checks,
        "problems": dedup_problems,
        "shards": {str(s): shards[s] for s in sorted(shards)},
    }
    (out / "qa-verdict.json").write_text(json.dumps(verdict, indent=2) + "\n")
    lines = [*reports]
    if dedup_problems:
        lines.append("**Across the shards:** " + "; ".join(dedup_problems) + ".\n")
    (out / "qa-report.md").write_text("\n".join(lines))
    return verdict


def main(argv=None):
    parser = argparse.ArgumentParser(description="Validate shard plans and merge QA shard verdicts.")
    parser.add_argument("--checklist", type=Path, required=True)
    parser.add_argument("--plan", type=Path, required=True)
    parser.add_argument("--shards", type=Path)
    parser.add_argument("--out", type=Path)
    args = parser.parse_args(argv)

    numbers = checklist_numbers(args.checklist.read_text())
    shards = plan(args.plan.read_text())
    problems = plan_problems(shards, numbers)
    if problems:
        for p in problems:
            print(f"PLAN_ERROR: {p}", file=sys.stderr)
        return 1

    if not args.shards:
        print(f"SHARD_PLAN_OK shards={len(shards)} checks={len(numbers)}")
        return 0

    if not args.out:
        print("--out is required when merging --shards", file=sys.stderr)
        return 2

    shard_dirs = {}
    for s in shards:
        candidate = args.shards / f"qa-report-{s}"
        if candidate.is_dir():
            shard_dirs[s] = candidate
    verdict = merge(shard_dirs, numbers, shards, args.out)
    print(f"SHARDS_MERGED pass={verdict['pass']} checks={len(verdict['checks'])} problems={len(verdict['problems'])}")
    return 0 if verdict["pass"] else 1


if __name__ == "__main__":
    sys.exit(main())
