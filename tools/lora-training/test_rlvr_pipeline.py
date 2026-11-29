import json
import tempfile
import unittest
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import rlvr_pipeline as rp


class TestRlvrPipeline(unittest.TestCase):
    def test_verify_and_rest_em_filter_rejects_unverified_diffs(self):
        with tempfile.TemporaryDirectory() as tmp:
            out_file = Path(tmp) / "rest_em.jsonl"
            stats = rp.filter_rest_em_dataset(
                [
                    {
                        "prompt": "Fix off-by-one",
                        "diff": "--- a/x\n+++ b/x\n@@ -1 +1 @@",
                        "dotnet_build_ok": True,
                        "node_test_ok": True,
                        "duetbench_pass_rate": 0.95,
                        "regressions": 0,
                    },
                    {
                        "prompt": "Broken diff",
                        "diff": "bad",
                        "dotnet_build_ok": False,
                        "node_test_ok": True,
                        "duetbench_pass_rate": 0.96,
                        "regressions": 0,
                    },
                    {
                        "prompt": "Regressed diff",
                        "diff": "regressed",
                        "dotnet_build_ok": True,
                        "node_test_ok": True,
                        "duetbench_pass_rate": 0.90,
                        "regressions": 1,
                    },
                ],
                out_file,
            )
            self.assertEqual(stats["kept"], 1)
            self.assertEqual(stats["rejected"], 2)
            lines = out_file.read_text(encoding="utf-8").strip().splitlines()
            self.assertEqual(len(lines), 1)
            parsed = json.loads(lines[0])
            self.assertEqual(parsed["reward"], 1.0)

    def test_grpo_advantages_zero_mean_and_handles_constant_rewards(self):
        adv = rp.compute_grpo_advantages([0.0, 0.5, 1.0, 0.5])
        self.assertAlmostEqual(sum(adv) / len(adv), 0.0, places=6)
        self.assertTrue(adv[2] > adv[1] > adv[0])
        self.assertEqual(rp.compute_grpo_advantages([1.0, 1.0]), [0.0, 0.0])

    def test_pi_harness_adapter_registry_gates_and_rolls_back(self):
        with tempfile.TemporaryDirectory() as tmp:
            reg = rp.PiHarnessAdapterRegistry(Path(tmp) / "adapters.json")
            r1 = reg.register_and_maybe_promote("coding", "v1", "adapters/coding-v1", 0.94, 0)
            self.assertTrue(r1["promoted"])
            self.assertEqual(r1["active_version"], "v1")

            r2 = reg.register_and_maybe_promote("coding", "v2-bad", "adapters/coding-v2", 0.88, 1)
            self.assertFalse(r2["promoted"])
            self.assertEqual(r2["active_version"], "v1")

            r3 = reg.register_and_maybe_promote("coding", "v3", "adapters/coding-v3", 0.96, 0)
            self.assertTrue(r3["promoted"])
            self.assertEqual(r3["active_version"], "v3")

            rb = reg.rollback("coding", "v1")
            self.assertTrue(rb["ok"])
            self.assertEqual(rb["active_version"], "v1")


if __name__ == "__main__":
    unittest.main()
