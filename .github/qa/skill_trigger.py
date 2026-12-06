#!/usr/bin/env python3
"""Skill trigger evaluation harness and input-hash cache key for Vibestack CI QA.

    skill_trigger.py --key
        Print `passed-skill-triggers-<sha256>` computed from `git ls-tree -r HEAD` over all
        skill inputs so unchanged skills skip redundant model calls (nightly runs ignore cache).

    skill_trigger.py --plan <folder>/plan.jsonl
        Emit trial specs (`record`, `prompt`, `task_id`, `wants`) from `.github/qa/skill-evals.json`.

    skill_trigger.py --score <folder>
        Score recorded JSONL transcripts and write `skill-trigger.json` and `skill-trigger.md`.
"""

import argparse
import hashlib
import json
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]

INPUTS = (
    ".agents/skills",
    ".github/qa/skill-evals.json",
    ".github/qa/skill_trigger.py",
    ".github/workflows/qa.yml",
    ".github/workflows/pr-agent-checks.yml",
)


def inputs_key(root=ROOT):
    listed = subprocess.run(
        ["git", "-C", str(root), "ls-tree", "-r", "HEAD", "--", *INPUTS],
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    paths = [line.split("\t", 1)[1] for line in listed.splitlines() if "\t" in line]
    for wanted in INPUTS:
        if not any(p == wanted or p.startswith(wanted + "/") for p in paths):
            raise RuntimeError(f"{wanted} is not tracked in HEAD: cache key would miss an input")
    return "passed-skill-triggers-" + hashlib.sha256(listed.encode("utf-8")).hexdigest()


def parse_events(raw_text):
    out = []
    for line in raw_text.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            ev = json.loads(line)
            if isinstance(ev, dict):
                out.append(ev)
        except ValueError:
            continue
    return out


def skills_opened(events):
    opened = []
    for ev in events:
        if ev.get("type") != "assistant":
            continue
        for block in (ev.get("message") or {}).get("content") or []:
            if isinstance(block, dict) and block.get("type") == "tool_use" and block.get("name") == "Skill":
                inp = block.get("input") or {}
                raw = str(inp.get("skill") or inp.get("command") or inp.get("name") or "")
                name = raw.lstrip("/").split(":")[-1]
                if name:
                    opened.append(name)
    return opened


def judge_trial(task, events, owned_skills):
    opened = skills_opened(events)
    wants = task["wants"]
    if wants == "none":
        mine = [s for s in opened if s in owned_skills]
        return (not mine), ("opened no Vibestack skill" if not mine else f"opened unexpected skill {mine[0]}")
    if not opened:
        return False, f"opened no skill (wanted {wants})"
    if opened[0] == wants:
        return True, f"opened {wants} first"
    return False, f"opened {opened[0]} first instead of {wants}"


def write_plan(evals_path, out_plan):
    cfg = json.loads(Path(evals_path).read_text())
    trials = int(cfg.get("trials", 3))
    out_plan.parent.mkdir(parents=True, exist_ok=True)
    rows = []
    for task in cfg["tasks"]:
        for idx in range(1, trials + 1):
            rows.append({
                "record": f"{task['id']}-t{idx}.jsonl",
                "task_id": task["id"],
                "trial": idx,
                "prompt": task["prompt"],
                "wants": task["wants"],
            })
    out_plan.write_text("\n".join(json.dumps(r) for r in rows) + "\n")
    return rows


def score_folder(evals_path, folder, owned_skills):
    cfg = json.loads(Path(evals_path).read_text())
    trials = int(cfg.get("trials", 3))
    threshold = float(cfg.get("passes_at", 0.67))
    folder = Path(folder)

    should_pass, should_total = 0, 0
    neg_pass, neg_total = 0, 0
    per_task = []

    for task in cfg["tasks"]:
        passed = 0
        notes = []
        for idx in range(1, trials + 1):
            rec = folder / f"{task['id']}-t{idx}.jsonl"
            events = parse_events(rec.read_text()) if rec.is_file() else []
            ok, why = judge_trial(task, events, owned_skills)
            if ok:
                passed += 1
            notes.append(f"t{idx}: {'pass' if ok else 'fail'} ({why})")
        rate = passed / trials if trials else 0.0
        if task["wants"] == "none":
            neg_pass += passed
            neg_total += trials
        else:
            should_pass += passed
            should_total += trials
        per_task.append({
            "id": task["id"],
            "wants": task["wants"],
            "passed": passed,
            "trials": trials,
            "rate": round(rate, 3),
            "pass_at_k": passed > 0,
            "pass_all_k": passed == trials,
            "notes": notes,
        })

    should_rate = should_pass / should_total if should_total else 1.0
    neg_rate = neg_pass / neg_total if neg_total else 1.0
    overall = should_rate >= threshold and neg_rate >= threshold
    result = {
        "pass": overall,
        "threshold": threshold,
        "should_rate": round(should_rate, 3),
        "should_not_rate": round(neg_rate, 3),
        "tasks": per_task,
    }
    (folder / "skill-trigger.json").write_text(json.dumps(result, indent=2) + "\n")
    lines = [
        f"Skill trigger verdict: **{'PASS' if overall else 'FAIL'}** "
        f"(should={result['should_rate']}, near-miss={result['should_not_rate']}, threshold={threshold})",
        "",
        "| Task | Wants | Passed | pass@k | pass^k |",
        "| --- | --- | --- | --- | --- |",
    ]
    for item in per_task:
        lines.append(
            f"| `{item['id']}` | `{item['wants']}` | {item['passed']}/{item['trials']} | "
            f"{'yes' if item['pass_at_k'] else 'no'} | {'yes' if item['pass_all_k'] else 'no'} |"
        )
    (folder / "skill-trigger.md").write_text("\n".join(lines) + "\n")
    return result


def discover_owned_skills(root=ROOT):
    skills_dir = Path(root) / ".agents/skills"
    if not skills_dir.is_dir():
        return set()
    return {p.name for p in skills_dir.iterdir() if p.is_dir() and (p / "SKILL.md").is_file()}


def main(argv=None):
    parser = argparse.ArgumentParser(description="Vibestack skill trigger CI evals.")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--key", action="store_true")
    group.add_argument("--plan", type=Path)
    group.add_argument("--score", type=Path)
    parser.add_argument("--evals", type=Path, default=HERE / "skill-evals.json")
    parser.add_argument("--root", type=Path, default=ROOT)
    args = parser.parse_args(argv)

    if args.key:
        print(inputs_key(args.root))
        return 0
    if args.plan:
        rows = write_plan(args.evals, args.plan)
        print(f"Planned {len(rows)} skill trigger trial(s) -> {args.plan}")
        return 0
    owned = discover_owned_skills(args.root)
    result = score_folder(args.evals, args.score, owned)
    print(f"SKILL_TRIGGERS pass={result['pass']} should={result['should_rate']} near_miss={result['should_not_rate']}")
    return 0 if result["pass"] else 1


if __name__ == "__main__":
    sys.exit(main())
