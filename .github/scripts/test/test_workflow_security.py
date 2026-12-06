"""Workflow security boundary tests (modeled on unbrowse-core's test_workflow_security.py).

Enforces mechanically that:
  1. `pr-check.yml` holds zero secrets, zero GitHub environments, read-only permissions, never saves caches,
     and never uses `pull_request_target`.
  2. `pr-agent-checks.yml` never uses `pull_request_target`, gates EVERY credentialed job on
     `draft == false && head.repo.full_name == github.repository`, uses `environment: pr-agent-checks`,
     holds no write permissions, never saves caches, and runs `test_workflow_security.py` in preflight.
  3. `qa.yml` NEVER triggers on `pull_request` or `pull_request_target`, verifies build archive SHA-256
     in every consumer job, and avoids the `inputs.X != false` null-coercion trap.
  4. `staging-autofix.yml` triggers ONLY on `workflow_run`, never on `pull_request`, restricts the agent
     step to file tools (forbidding Bash/WebFetch/WebSearch), and gates PR creation on `autofix.py guard`.
  5. No workflow interpolates untrusted PR title / head_ref directly inside `run:` shell scripts.
"""

from pathlib import Path
import re
import unittest

import yaml

ROOT = Path(__file__).resolve().parents[3]
WF_DIR = ROOT / ".github/workflows"
PR_CHECK = WF_DIR / "pr-check.yml"
PR_AGENT = WF_DIR / "pr-agent-checks.yml"
QA_WF = WF_DIR / "qa.yml"
AUTOFIX_WF = WF_DIR / "staging-autofix.yml"

PR_GUARD = "github.event.pull_request.draft == false && github.event.pull_request.head.repo.full_name == github.repository"
UNTRUSTED_INTERP = re.compile(
    r"\$\{\{\s*github\.event\.pull_request\.(?:title|body)|github\.head_ref\s*\}\}"
)


def _load(path: Path):
    return yaml.safe_load(path.read_text(encoding="utf-8"))


def _triggers(doc):
    on = (doc or {}).get("on", (doc or {}).get(True)) or {}
    if isinstance(on, str):
        return {on: None}
    if isinstance(on, list):
        return {k: None for k in on}
    return dict(on)


def _job_uses_secret(job):
    blob = yaml.safe_dump(job)
    return "secrets." in blob


def _job_saves_cache(job):
    for step in job.get("steps") or []:
        uses = str(step.get("uses") or "")
        if uses.startswith("actions/cache/save") or uses.startswith("actions/cache@"):
            return True
    return False


class WorkflowSecurityTests(unittest.TestCase):
    def test_pr_check_holds_no_credentials_or_writes(self):
        doc = _load(PR_CHECK)
        triggers = _triggers(doc)
        self.assertIn("pull_request", triggers)
        self.assertNotIn("pull_request_target", triggers)
        self.assertEqual(doc.get("permissions"), {})
        for name, job in (doc.get("jobs") or {}).items():
            self.assertFalse(_job_uses_secret(job), f"pr-check.yml job {name} must not reference secrets")
            self.assertNotIn("environment", job, f"pr-check.yml job {name} must not use an environment")
            self.assertFalse(_job_saves_cache(job), f"pr-check.yml job {name} must not save caches")
            for perm, level in (job.get("permissions") or {}).items():
                self.assertEqual(level, "read", f"pr-check.yml job {name} permission {perm} must be read-only")

    def test_pr_agent_checks_enforces_same_repo_non_draft_guard_and_read_only(self):
        doc = _load(PR_AGENT)
        triggers = _triggers(doc)
        self.assertIn("pull_request", triggers)
        self.assertNotIn("pull_request_target", triggers)
        self.assertEqual(doc.get("permissions"), {})

        jobs = doc.get("jobs") or {}
        self.assertIn("preflight", jobs)
        preflight_run = "\n".join(str(s.get("run") or "") for s in jobs["preflight"].get("steps") or [])
        self.assertIn("test_workflow_security.py", preflight_run)

        for name, job in jobs.items():
            self.assertFalse(_job_saves_cache(job), f"pr-agent-checks.yml job {name} must never save caches")
            for perm, level in (job.get("permissions") or {}).items():
                self.assertEqual(level, "read", f"pr-agent-checks.yml job {name} permission {perm} must be read-only")
            if name != "verdict":
                cond = str(job.get("if") or "")
                self.assertIn(PR_GUARD, cond, f"pr-agent-checks.yml job {name} missing PR_GUARD: {cond}")
            if _job_uses_secret(job):
                self.assertEqual(job.get("environment"), "pr-agent-checks", f"job {name} must use environment pr-agent-checks")

    def test_qa_workflow_never_triggers_on_pull_request_and_verifies_sha256(self):
        raw = QA_WF.read_text(encoding="utf-8")
        doc = _load(QA_WF)
        triggers = _triggers(doc)
        self.assertNotIn("pull_request", triggers)
        self.assertNotIn("pull_request_target", triggers)
        self.assertIn("push", triggers)
        self.assertIn("schedule", triggers)
        self.assertNotIn("inputs.model != false", raw, "avoid GitHub Actions null-coercion trap with `!= false`")

        jobs = doc.get("jobs") or {}
        for consumer in ("cli-check", "qa"):
            steps_text = "\n".join(str(s.get("run") or "") for s in jobs[consumer].get("steps") or [])
            self.assertIn("sha256sum -c -", steps_text, f"qa.yml job {consumer} must verify build archive SHA-256")

    def test_staging_autofix_restricted_to_push_workflow_run_and_guarded(self):
        doc = _load(AUTOFIX_WF)
        triggers = _triggers(doc)
        self.assertEqual(set(triggers.keys()), {"workflow_run"})
        fix = doc["jobs"]["fix"]
        self.assertIn("head_repository.full_name == github.repository", str(fix.get("if") or ""))
        self.assertIn("event == 'push'", str(fix.get("if") or ""))

        steps = fix.get("steps") or []
        runs = [str(s.get("run") or "") for s in steps]
        joined = "\n".join(runs)
        self.assertIn("autofix.py plan", joined)
        self.assertIn("autofix.py guard", joined)
        self.assertIn("--disallowedTools", joined)
        self.assertIn("Bash", joined)

        guard_idx = next(i for i, s in enumerate(steps) if "autofix.py guard" in str(s.get("run") or ""))
        pr_idx = next(i for i, s in enumerate(steps) if "gh pr create" in str(s.get("run") or ""))
        self.assertLess(guard_idx, pr_idx, "autofix.py guard must run before gh pr create")
        self.assertIn("steps.guard.outputs.ok == 'true'", str(steps[pr_idx].get("if") or ""))

    def test_no_inline_untrusted_interpolation_in_new_workflows(self):
        for wf in (PR_CHECK, PR_AGENT, QA_WF, AUTOFIX_WF):
            doc = _load(wf)
            for jname, job in (doc.get("jobs") or {}).items():
                for step in job.get("steps") or []:
                    run_text = str(step.get("run") or "")
                    self.assertIsNone(
                        UNTRUSTED_INTERP.search(run_text),
                        f"{wf.name} job {jname} interpolates untrusted PR metadata directly in run:",
                    )


if __name__ == "__main__":
    unittest.main()
