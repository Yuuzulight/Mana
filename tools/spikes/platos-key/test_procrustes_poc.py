import unittest
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import procrustes_poc as pp


class TestProcrustesPoc(unittest.TestCase):
    def test_orthogonal_procrustes_recovers_rotation_with_low_residual(self):
        stats = pp.run_demo(n_samples=32, dim=8, seed=42)
        self.assertLess(stats["relative_residual"], 1e-4)
        self.assertLess(stats["orthogonality_error"], 1e-4)
        self.assertGreater(stats["cosine_after"], 0.999)
        self.assertGreater(stats["cosine_after"], stats["cosine_before"])


if __name__ == "__main__":
    unittest.main()
