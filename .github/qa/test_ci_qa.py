import json
from pathlib import Path
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))

import journey_coverage  # noqa: E402
import merge_shards  # noqa: E402
import passed_on_pr  # noqa: E402
import skill_trigger  # noqa: E402


class JourneyCoverageTests(unittest.TestCase):
    def test_repo_journeys_are_100_percent_covered(self):
        rows, problems = journey_coverage.coverage(ROOT)
        self.assertEqual(problems, [])
        self.assertGreaterEqual(len(rows), 10)

    def test_uncovered_journey_fails_without_long_waiver(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            qa = root / ".github/qa"
            qa.mkdir(parents=True)
            (qa / "journeys.json").write_text(json.dumps({
                "journeys": [{"id": "orphan", "promise": "p", "source": "s", "surface": "cli", "waiver": "too short"}]
            }))
            (qa / "checklist.md").write_text("# C\n## Checks\n## Out\n")
            (qa / "cli-journey.json").write_text('{"steps":[]}')
            _, problems = journey_coverage.coverage(root)
            self.assertTrue(any("orphan" in p for p in problems))


class MergeShardsTests(unittest.TestCase):
    def test_repo_workflow_shard_plans_match_checklist(self):
        nums = merge_shards.checklist_numbers((HERE / "checklist.md").read_text())
        for wf in ("qa.yml", "pr-agent-checks.yml"):
            shards = merge_shards.plan((ROOT / ".github/workflows" / wf).read_text())
            self.assertEqual(merge_shards.plan_problems(shards, nums), [], f"shard mismatch in {wf}")

    def test_rejects_missing_or_rogue_shard_check(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            s1 = root / "qa-report-1"
            s2 = root / "qa-report-2"
            s1.mkdir()
            s2.mkdir()
            (s1 / "qa-verdict.json").write_text(json.dumps({"pass": True, "checks": [{"n": 1, "result": "pass"}]}))
            # Rogue shard 2 answers check 1 instead of check 2!
            (s2 / "qa-verdict.json").write_text(json.dumps({"pass": True, "checks": [{"n": 1, "result": "pass"}]}))
            verdict = merge_shards.merge({1: s1, 2: s2}, [1, 2], {1: [1], 2: [2]}, root / "out")
            self.assertFalse(verdict["pass"])
            self.assertTrue(any("not assigned" in p for p in verdict["problems"]))
            self.assertTrue(any("check 2 has no result" in p for p in verdict["problems"]))


class PassedOnPrTests(unittest.TestCase):
    def test_hits_only_on_same_repo_push_matching_tree_and_both_pr_workflows(self):
        tree = "b" * 40
        sha = "c" * 40
        repo = "lekt9/vibestack"

        def fake_get(path):
            if "/actions/artifacts?" in path:
                return {"artifacts": [{"name": f"qa-pr-tree-{tree}", "expired": False,
                                       "workflow_run": {"id": 101, "repository_id": 7, "head_repository_id": 7}}]}
            if path.endswith("/runs/101"):
                return {
                    "id": 101,
                    "path": passed_on_pr.AGENT_WORKFLOW,
                    "event": "pull_request",
                    "status": "completed",
                    "conclusion": "success",
                    "head_sha": sha,
                    "repository": {"full_name": repo},
                    "head_repository": {"full_name": repo},
                }
            if "/actions/runs?head_sha=" in path:
                return {"workflow_runs": [{
                    "id": 102,
                    "path": passed_on_pr.PR_CHECK_WORKFLOW,
                    "status": "completed",
                    "conclusion": "success",
                    "repository": {"full_name": repo},
                    "head_repository": {"full_name": repo},
                }]}
            return None

        run, _ = passed_on_pr.find(repo, "push", "refs/heads/main", tree, fake_get)
        self.assertIsNotNone(run)
        # Nightly schedule NEVER reuses PR passes.
        nightly, _ = passed_on_pr.find(repo, "schedule", "refs/heads/main", tree, fake_get)
        self.assertIsNone(nightly)
        # Fork artifact NEVER counts.
        def fork_get(path):
            if "/actions/artifacts?" in path:
                return {"artifacts": [{"name": f"qa-pr-tree-{tree}", "expired": False,
                                       "workflow_run": {"id": 101, "repository_id": 7, "head_repository_id": 999}}]}
            return None
        fork_hit, _ = passed_on_pr.find(repo, "push", "refs/heads/main", tree, fork_get)
        self.assertIsNone(fork_hit)


class SkillTriggerTests(unittest.TestCase):
    def test_scores_positive_and_near_miss_trials(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            evals = d / "evals.json"
            evals.write_text(json.dumps({
                "trials": 2,
                "passes_at": 0.5,
                "tasks": [
                    {"id": "t-prove", "prompt": "dafny", "wants": "prove"},
                    {"id": "t-miss", "prompt": "css", "wants": "none"},
                ],
            }))
            open_prove = json.dumps({"type": "assistant", "message": {"content": [{"type": "tool_use", "name": "Skill", "input": {"skill": "prove"}}]}})+"\n"
            no_skill = json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": "done"}]}})+"\n"
            (d / "t-prove-t1.jsonl").write_text(open_prove)
            (d / "t-prove-t2.jsonl").write_text(open_prove)
            (d / "t-miss-t1.jsonl").write_text(no_skill)
            (d / "t-miss-t2.jsonl").write_text(no_skill)

            res = skill_trigger.score_folder(evals, d, {"prove", "remote"})
            self.assertTrue(res["pass"])
            self.assertEqual(res["should_rate"], 1.0)
            self.assertEqual(res["should_not_rate"], 1.0)


if __name__ == "__main__":
    unittest.main()
