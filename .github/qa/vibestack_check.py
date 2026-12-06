#!/usr/bin/env python3
"""Deterministic (no-model) contract check of the built Vibestack CLI, hooks, QA engine, and skills.

Walks `.github/qa/cli-journey.json` against the built CLI (`node packages/vibestack/dist/spec.js` or
`packages/vibestack/src/spec.ts`) with zero model credentials and writes `cli-check.json` and `cli-check.md`.
"""

import argparse
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]


def _run(cmd, cwd, stdin_text=None, timeout=180):
    env = os.environ.copy()
    node26 = Path.home() / ".nvm/versions/node/v26.13.1/bin"
    if node26.is_dir():
        env["PATH"] = f"{node26}:{env.get('PATH', '')}"
    proc = subprocess.run(
        cmd,
        cwd=cwd,
        input=stdin_text,
        capture_output=True,
        text=True,
        timeout=timeout,
        env=env,
    )
    return proc.returncode, (proc.stdout or ""), (proc.stderr or "")


def _check_skills(root):
    skills_dir = Path(root) / ".agents/skills"
    if not skills_dir.is_dir():
        return False, "missing .agents/skills directory"
    found = sorted(skills_dir.glob("*/SKILL.md"))
    if not found:
        return False, "no SKILL.md files found under .agents/skills"
    for skill in found:
        text = skill.read_text(encoding="utf-8")
        if not text.startswith("---\n") or "name:" not in text[:500] or "description:" not in text[:500]:
            return False, f"{skill.relative_to(root)} missing YAML frontmatter name/description"
    return True, f"verified {len(found)} shipped skills"


def run_journey(root, spec_bin, out_dir):
    root = Path(root).resolve()
    spec_bin = Path(spec_bin).resolve()
    steps_meta = json.loads((HERE / "cli-journey.json").read_text())["steps"]
    by_id = {s["id"]: s for s in steps_meta}
    results = []

    def record(step_id, passed, note):
        meta = by_id[step_id]
        results.append({
            "id": step_id,
            "passed": passed,
            "note": note,
            "journeys": meta["journeys"],
        })

    # 1. cli-qa-help
    code, out, err = _run(["node", str(spec_bin), "qa", "--help"], root)
    missing = [sub for sub in ("qualify", "graph", "agentic", "event", "watch", "tick") if sub not in out]
    record("cli-qa-help", code == 0 and not missing, "all contract QA subcommands present" if not missing else f"missing: {missing} {err[:120]}")

    # 2. qa-spec-frozen
    if (root / "qa-spec/spec/qaEngine.md").is_file():
        code, out, err = _run(["node", str(spec_bin), "check", "qa-spec", "--frozen"], root)
        ok = code == 0 and "all 122 obligations proved" in out and "all 50 obligations proved" in out
        record("qa-spec-frozen", ok, "qa-spec proved & frozen" if ok else f"exit={code}: {(out + err)[-300:]}")
    else:
        record("qa-spec-frozen", False, "qa-spec/spec/qaEngine.md not found")

    # 3-5. Scratch fixture for graph, proof gate, hooks
    with tempfile.TemporaryDirectory(prefix="vibestack-cli-check-") as tmp:
        proj = Path(tmp) / "proj"
        (proj / "spec").mkdir(parents=True)
        (proj / "src").mkdir(parents=True)
        (proj / "test").mkdir(parents=True)
        (proj / "logs").mkdir(parents=True)
        (proj / "package.json").write_text('{"name":"cli-check","type":"module"}\n')
        (proj / "spec/index.md").write_text(
            "# App\n\n## Story: Auth gate\n### Auth holds\n```quint\ntype S = { ok: bool }\npure val initial: S = { ok: true }\n```\n\n"
            "## Story: Checkout\nRequires: index--auth-gate\n### Checkout holds\n```quint\npure def keep(s: S): S = s\n```\n\n"
            "## Story: External CI\nOn: contract.tick\n### External holds\n```quint\npure def keep2(s: S): S = s\n```\n"
        )
        (proj / "src/ci.ts").write_text('// spec/index.md, "Story: External CI"\nexport const ci = 1;\n')
        (proj / "logs/run.log").write_text("RUN_START\nCHECKOUT_VERIFIED_OK amount=100\nRUN_END\n")
        _run(["git", "init", "-q"], proj)

        # qa-graph-and-proof-gate
        c_graph, o_graph, _ = _run(["node", str(spec_bin), "qa", "graph", "--json"], proj)
        c_bad, _, _ = _run(["node", str(spec_bin), "qa", "record", "--story", "Checkout", "--status", "pass", "--require-proof", "--json"], proj)
        c_good, o_good, _ = _run(
            ["node", str(spec_bin), "qa", "record", "--story", "Checkout", "--status", "pass", "--require-proof",
             "--evidence", "logs/run.log", "--proof", "Observed CHECKOUT_VERIFIED_OK amount=100", "--json"],
            proj,
        )
        ok_gp = (
            c_graph == 0
            and c_bad == 1
            and c_good == 0
            and '"proofVerified": true' in o_good
            and "index--auth-gate" in o_graph
        )
        record("qa-graph-and-proof-gate", ok_gp, "DAG valid, unquoted proof rejected, verbatim proof accepted" if ok_gp else f"graph={c_graph} bad={c_bad} good={c_good}")

        # hook-pre-tool-and-prompt
        pre_payload = json.dumps({"tool_name": "Write", "tool_input": {"file_path": str(proj / "gen/index.ts")}, "cwd": str(proj)})
        c_pre, o_pre, _ = _run(["node", str(spec_bin), "hook", "pre-tool"], proj, stdin_text=pre_payload)
        prompt_payload = json.dumps({"prompt": "Update checkout flow rules", "cwd": str(proj)})
        c_prm, o_prm, _ = _run(["node", str(spec_bin), "hook", "prompt-match"], proj, stdin_text=prompt_payload)
        ok_hp = c_pre == 0 and '"permissionDecision":"deny"' in o_pre and c_prm == 0 and "spec/index.md:" in o_prm
        record("hook-pre-tool-and-prompt", ok_hp, "PreToolUse denied gen/ edit & UserPromptSubmit surfaced spec/index.md" if ok_hp else f"pre={o_pre[:100]} prm={o_prm[:100]}")

        # hook-scoped-stop
        post_payload = json.dumps({"session_id": "cli-stop-test", "tool_input": {"file_path": str(proj / "src/ci.ts")}, "cwd": str(proj)})
        _run(["node", str(spec_bin), "hook", "post-tool"], proj, stdin_text=post_payload)
        stop_payload = json.dumps({"session_id": "cli-stop-test", "cwd": str(proj)})
        c_stop, o_stop, _ = _run(["node", str(spec_bin), "hook", "stop"], proj, stdin_text=stop_payload)
        ok_stop = c_stop == 0 and '"decision":"block"' not in o_stop
        record("hook-scoped-stop", ok_stop, "Stop hook skipped contract.tick outside-state story" if ok_stop else f"unexpected stop output: {o_stop[:120]}")

        # emulate-audit
        c_emu, o_emu, _ = _run(["node", str(spec_bin), "emulate", "audit", "--json"], proj)
        ok_emu = c_emu == 0 and '"ok": true' in o_emu
        record("emulate-audit", ok_emu, "emulate audit JSON succeeded" if ok_emu else f"exit={c_emu} out={o_emu[:120]}")

    # 7. skills-valid
    ok_skills, note_skills = _check_skills(root)
    record("skills-valid", ok_skills, note_skills)

    passed_all = all(r["passed"] for r in results)
    payload = {"pass": passed_all, "steps": results}
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "cli-check.json").write_text(json.dumps(payload, indent=2) + "\n")
    lines = ["| Step | Status | Note |", "| --- | --- | --- |"]
    for r in results:
        lines.append(f"| `{r['id']}` | {'PASS' if r['passed'] else 'FAIL'} | {r['note']} |")
    (out_dir / "cli-check.md").write_text("\n".join(lines) + "\n")
    return payload


def main(argv=None):
    parser = argparse.ArgumentParser(description="Deterministic Vibestack CLI & contract journey checker.")
    parser.add_argument("--root", type=Path, default=ROOT)
    parser.add_argument("--spec-bin", type=Path, default=ROOT / "packages/vibestack/dist/spec.js")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args(argv)

    spec_bin = args.spec_bin if args.spec_bin.is_file() else (args.root / "packages/vibestack/src/spec.ts")
    payload = run_journey(args.root, spec_bin, args.out)
    passed = sum(1 for s in payload["steps"] if s["passed"])
    print(f"CLI_CHECK pass={payload['pass']} steps={passed}/{len(payload['steps'])}")
    return 0 if payload["pass"] else 1


if __name__ == "__main__":
    sys.exit(main())
