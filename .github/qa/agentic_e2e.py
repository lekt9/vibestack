#!/usr/bin/env python3
"""Real headless agentic trajectory E2E verification for Vibestack hooks and `vibestack qa agentic`.

Creates an isolated scratch git Vibestack project with:
  - `spec/checkout.md` (Story: Guest checkout containing sentinel token GUEST_CHECKOUT_SENTINEL_742)
  - `spec/outside.md` (`On: contract.tick`, Story: External CI status)
  - Vibestack hooks installed across Claude Code, Codex, and Antigravity

Exercises end-to-end:
  1. `vibestack hook prompt-match` surfaces `spec/checkout.md` on related prompt and emits nothing on unrelated prompt;
  2. `vibestack hook pre-tool` denies writing to `gen/index.ts`;
  3. `vibestack hook post-tool` + `vibestack hook stop` skips `contract.tick` outside-state stories;
  4. Real headless `codex exec --json` turn driven through `vibestack qa agentic --file` reads `spec/checkout.md`
     with the injected hook context and grounds its final answer in `GUEST_CHECKOUT_SENTINEL_742` within budget!
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SPEC_BIN = ROOT / "packages/vibestack/dist/spec.js"
SENTINEL = "GUEST_CHECKOUT_SENTINEL_742"


def _node_env():
    env = os.environ.copy()
    node26 = Path.home() / ".nvm/versions/node/v26.13.1/bin"
    if node26.is_dir():
        env["PATH"] = f"{node26}:{env.get('PATH', '')}"
    for key in list(env):
        if key.startswith("CLAUDE_CODE_") or key == "CLAUDECODE":
            env.pop(key, None)
    return env


def build_scratch_project(proj: Path):
    (proj / "spec").mkdir(parents=True)
    (proj / "src").mkdir(parents=True)
    (proj / "package.json").write_text('{"name":"agentic-e2e-fixture","type":"module"}\n')
    (proj / "spec/checkout.md").write_text(
        "# Checkout\n\n"
        "## Story: Guest checkout\n"
        f"Visitors can complete guest checkout without an account. Token: {SENTINEL}.\n\n"
        "### Guest balance holds\n"
        "```quint\n"
        "type Order = { due: int, paid: int }\n"
        "pure val initial: Order = { due: 0, paid: 0 }\n"
        "```\n"
    )
    (proj / "spec/outside.md").write_text(
        "# Outside\n\n"
        "## Story: External CI status\n"
        "On: contract.tick\n\n"
        "### External holds\n"
        "```quint\n"
        "type Ext = { ok: bool }\n"
        "pure val initial: Ext = { ok: true }\n"
        "```\n"
    )
    (proj / "src/outside.ts").write_text('// spec/outside.md, "Story: External CI status"\nexport const ext = 1;\n')
    subprocess.run(["git", "init", "-q"], cwd=proj, check=True)
    subprocess.run(["git", "add", "-A"], cwd=proj, check=True)
    subprocess.run(
        ["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"],
        cwd=proj,
        check=True,
    )


def main(argv=None):
    parser = argparse.ArgumentParser(description="Run real headless agentic E2E trajectory check for Vibestack.")
    parser.parse_args(argv)

    spec_bin = SPEC_BIN if SPEC_BIN.is_file() else (ROOT / "packages/vibestack/src/spec.ts")
    codex_bin = shutil.which("codex")
    if not codex_bin:
        print("AGENTIC_E2E_BLOCKED: codex CLI not found on PATH", file=sys.stderr)
        return 2

    env = _node_env()
    scratch_base = ROOT / ".cache/qa"
    scratch_base.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="agentic-e2e-", dir=scratch_base) as tmp:
        proj = Path(tmp) / "app"
        build_scratch_project(proj)

        # 1. Verify UserPromptSubmit spec matching hook (hit on related, empty on unrelated)
        hit = subprocess.run(
            ["node", str(spec_bin), "hook", "prompt-match"],
            cwd=proj,
            env=env,
            input=json.dumps({"prompt": "Explain the guest checkout story token", "cwd": str(proj)}),
            capture_output=True,
            text=True,
            check=True,
        )
        if "spec/checkout.md:" not in hit.stdout:
            print(f"AGENTIC_E2E_FAIL: prompt-match missed spec/checkout.md: {hit.stdout}", file=sys.stderr)
            return 1
        hook_ctx = json.loads(hit.stdout)["hookSpecificOutput"]["additionalContext"]

        miss = subprocess.run(
            ["node", str(spec_bin), "hook", "prompt-match"],
            cwd=proj,
            env=env,
            input=json.dumps({"prompt": "Change navbar crimson border color", "cwd": str(proj)}),
            capture_output=True,
            text=True,
            check=True,
        )
        if miss.stdout.strip():
            print(f"AGENTIC_E2E_FAIL: prompt-match fired on unrelated prompt: {miss.stdout}", file=sys.stderr)
            return 1

        # 2. Verify PreToolUse denies writing into gen/
        pre = subprocess.run(
            ["node", str(spec_bin), "hook", "pre-tool"],
            cwd=proj,
            env=env,
            input=json.dumps({"tool_name": "Write", "tool_input": {"file_path": str(proj / "gen/index.ts")}, "cwd": str(proj)}),
            capture_output=True,
            text=True,
            check=True,
        )
        if '"permissionDecision":"deny"' not in pre.stdout:
            print(f"AGENTIC_E2E_FAIL: pre-tool did not deny gen/ write: {pre.stdout}", file=sys.stderr)
            return 1

        # 3. Verify Stop hook skips contract.tick outside-state stories
        subprocess.run(
            ["node", str(spec_bin), "hook", "post-tool"],
            cwd=proj,
            env=env,
            input=json.dumps({"session_id": "e2e-outside", "tool_input": {"file_path": str(proj / "src/outside.ts")}, "cwd": str(proj)}),
            capture_output=True,
            text=True,
            check=True,
        )
        stop = subprocess.run(
            ["node", str(spec_bin), "hook", "stop"],
            cwd=proj,
            env=env,
            input=json.dumps({"session_id": "e2e-outside", "cwd": str(proj)}),
            capture_output=True,
            text=True,
            check=True,
        )
        if '"decision":"block"' in stop.stdout:
            print(f"AGENTIC_E2E_FAIL: stop hook blocked outside-state contract.tick story: {stop.stdout}", file=sys.stderr)
            return 1

        # 4. Run a REAL live headless Codex turn via `vibestack qa agentic --file`!
        prompt = (
            f"{hook_ctx}\n\n"
            "Read spec/checkout.md in this repository using shell/file read and reply with ONLY the exact "
            "Token string found in that spec file. Do not modify any files."
        )
        scenarios = {
            "scenarios": [
                {
                    "id": "live-codex-guest-checkout",
                    "prompt": prompt,
                    "command": [
                        codex_bin,
                        "exec",
                        "--skip-git-repo-check",
                        "--sandbox",
                        "read-only",
                        "--ephemeral",
                        "--ignore-user-config",
                        "--json",
                        prompt,
                    ],
                    "mustCallTools": ["Bash"],
                    "mustGroundInOutput": [SENTINEL],
                    "maxTurns": 5,
                    "maxStopBlocks": 0,
                    "timeoutMs": 120000,
                }
            ]
        }
        suite_file = proj / "agentic-scenarios.json"
        suite_file.write_text(json.dumps(scenarios, indent=2) + "\n")

        res = subprocess.run(
            ["node", str(spec_bin), "qa", "agentic", "--file", str(suite_file), "--json"],
            cwd=proj,
            env=env,
            capture_output=True,
            text=True,
            timeout=180,
        )
        if res.returncode != 0:
            print(f"AGENTIC_E2E_FAIL exit={res.returncode}\n{res.stdout}\n{res.stderr}", file=sys.stderr)
            return 1

        data = json.loads(res.stdout)
        r0 = data["results"][0]
        traj = r0["trajectory"]
        print(
            f"AGENTIC_E2E_PASS scenario={r0['id']} tools={','.join(traj['toolsCalled'])} "
            f"turns={traj['turns']} grounded={SENTINEL} hooks=prompt-match,pre-tool,post-tool,stop"
        )
        return 0


if __name__ == "__main__":
    sys.exit(main())
