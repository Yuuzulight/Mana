import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import torch
from train_router import LABELS, MAX_LEN, MiniMindRouterModel, build_datasets, collate_batch


class MiniMindRouterTests(unittest.TestCase):
    def test_param_count_and_forward_shape(self) -> None:
        model = MiniMindRouterModel()
        params = sum(p.numel() for p in model.parameters())
        self.assertGreater(params, 50_000_000)
        self.assertLess(params, 80_000_000)

        train_rows, val_rows = build_datasets(n_train=40, n_val=20)
        self.assertEqual(len(train_rows), 40)
        self.assertEqual(len(val_rows), 20)

        ids, mask, y = collate_batch(val_rows[:4], torch.device("cpu"))
        self.assertEqual(tuple(ids.shape), (4, MAX_LEN))
        self.assertEqual(tuple(mask.shape), (4, MAX_LEN))
        self.assertEqual(tuple(y.shape), (4,))
        with torch.inference_mode():
            logits = model(ids, mask)
        self.assertEqual(tuple(logits.shape), (4, len(LABELS)))


if __name__ == "__main__":
    unittest.main()
