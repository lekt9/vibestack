from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import autofix  # noqa: E402
import ci_scope  # noqa: E402


class AutofixGuardTests(unittest.TestCase):
    def test_accepts_clean_source_fix_with_added_test(self):
        diff = (
            "+++ b/packages/vibestack/src/qa/graph.ts\n"
            "+export const ok = true;\n"
            "+++ b/packages/vibestack/src/qa/test/contract-qa.test.ts\n"
            "+expect(ok).toBe(true);\n"
        )
        violations = autofix.guard_diff(
            ["packages/vibestack/src/qa/graph.ts", "packages/vibestack/src/qa/test/contract-qa.test.ts"],
            diff,
        )
        self.assertEqual(violations, [])

    def test_refuses_protected_files_disabled_checks_and_dropped_assertions(self):
        for protected in (
            ".github/workflows/qa.yml",
            "AGENTS.md",
            "qa-spec/spec/lock.json",
            "template/apps/app/test/counterexamples/app/x.json",
            "pnpm-lock.yaml",
        ):
            v = autofix.guard_diff([protected], f"+++ b/{protected}\n+line\n")
            self.assertTrue(v, f"expected refusal for {protected}")

        skip_diff = "+++ b/packages/vibestack/src/qa/test/qa.test.ts\n+it.skip('broken', () => {});\n"
        self.assertTrue(autofix.guard_diff(["packages/vibestack/src/qa/test/qa.test.ts"], skip_diff))

        drop_diff = (
            "+++ b/packages/vibestack/src/qa/test/qa.test.ts\n"
            "-expect(a).toBe(1);\n"
            "-expect(b).toBe(2);\n"
            "+expect(a).toBe(1);\n"
        )
        v_drop = autofix.guard_diff(["packages/vibestack/src/qa/test/qa.test.ts"], drop_diff)
        self.assertTrue(any("lost assertions" in item for item in v_drop))

    def test_plan_deduplicates_claimed_signatures(self):
        fake_run = {
            "workflowName": "QA",
            "headSha": "a" * 40,
            "headBranch": "main",
            "event": "push",
            "url": "https://example.invalid/run/1",
            "jobs": [{"name": "cli-check", "conclusion": "failure", "steps": [{"name": "Run check", "conclusion": "failure"}]}],
        }
        sig = "QA / cli-check :: Run check"
        open_prs = [{"number": 10, "body": f"Working on it\n{autofix.marker(sig)}"}]

        def fake_gh(args):
            import json
            if args[:2] == ["run", "view"]:
                return json.dumps(fake_run)
            if args[:2] == ["pr", "list"]:
                return json.dumps(open_prs)
            return ""

        res = autofix.plan_autofix(1, "/tmp/unused", "lekt9/vibestack", gh_fn=fake_gh)
        self.assertFalse(res["act"])
        self.assertIn("already claimed", res["why"])


class CiScopeTests(unittest.TestCase):
    def test_docs_only_skips_qa_and_code_or_incomplete_runs_qa(self):
        self.assertEqual(ci_scope.classify(["README.md", "CONTRIBUTING.md"])["qa"], False)
        self.assertEqual(ci_scope.classify(["packages/vibestack/src/qa/cli.ts"])["qa"], True)
        self.assertEqual(ci_scope.classify([], complete=False)["qa"], True)
        self.assertEqual(ci_scope.classify(["README.md"], event="push")["qa"], True)


if __name__ == "__main__":
    unittest.main()
