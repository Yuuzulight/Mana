import ast
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import nbformat
from build_mana_dataset import PUBLIC, extract, rows, write
from grounding import canvas, example, pixel, strict

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1] / "node-bot"


class Contracts(unittest.TestCase):
    def test_books(self):
        books = list(HERE.glob("mana_*.ipynb"))
        self.assertEqual(len(books), 2)
        for path in books:
            book = nbformat.read(path, as_version=nbformat.NO_CONVERT)
            self.assertEqual(book.nbformat, 4)
            nbformat.validate(book)
            for cell in book.cells:
                if cell.cell_type == "code":
                    ast.parse(cell.source)
                    self.assertFalse(cell.outputs)
            source = "\n".join(cell.source for cell in book.cells)
            if "coding" in path.name:
                self.assertIn(repr(extract(ROOT)), source)
                scope = {"json": json}
                exec(next(c.source for c in book.cells if "def correct(" in c.source).split("hits =")[0], scope)
                judge = {"complete": True, "missing": []}
                self.assertTrue(scope["correct"](json.dumps(judge), judge))
                for bad in ['{"complete":1,"missing":[]}', '{"complete":true,"complete":true,"missing":[]}',
                            '{"complete":true,"missing":[],"extra":1}', '{} extra']:
                    self.assertFalse(scope["correct"](bad, judge))
            else:
                self.assertIn((HERE/"grounding.py").read_text().strip(), source)

    def test_exact_abstentions(self):
        book = nbformat.read(HERE / "mana_ui_grounding_vlm_lora.ipynb", as_version=4)
        cell = next(c.source for c in book.cells if c.source.startswith("def evaluate("))
        scores = []
        scope = {"strict": strict, "print": scores.append, "predict": lambda row: row[0]}
        exec(cell.split("evaluate(test)")[0], scope)
        for status in ("missing", "ambiguous"):
            expected = dict(status=status, unit="grid1000", x=0, y=0)
            for axis in ("x", "y"):
                for value in (False, 0.0, 0):
                    with self.subTest(status=status, axis=axis, value=value):
                        raw = json.dumps({**expected, axis: value})
                        scope["evaluate"]([(raw, None, json.dumps(expected), None)])
                        self.assertEqual(scores.pop()["exact_abstentions"], int(type(value) is int))

    def test_allowlist(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, {"TOKEN": "ENV_CANARY"}):
            base = Path(folder)
            (base/".env").write_text("TOKEN=PRIVATE_CANARY")
            for file in PUBLIC:
                path = base/file
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text((ROOT/file).read_text(encoding="utf8")+"\n// SECRET_CANARY", encoding="utf8")
            write(base, extract(base))
            prompts = set()
            for split in ("train", "test"):
                raw = (base/(split+".jsonl")).read_text()
                self.assertNotIn("CANARY", raw)
                data = list(map(json.loads, raw.splitlines()))
                self.assertEqual(data, [r for r in rows(extract(ROOT)) if r["split"] == split])
                for r in data:
                    self.assertNotIn(r["prompt"], prompts)
                    prompts.add(r["prompt"])
                    a = r["answer"]
                    if a.get("name") == "computer_use__click_point":
                        p = a["arguments"]
                        self.assertEqual(pixel(json.dumps(dict(status="unique", unit="pixel", x=p["x"], y=p["y"])),
                                               640, 480), (p["x"], 20))
            (base/"self-work.js").write_text("SECRET_CANARY")
            with self.assertRaises(ValueError):
                extract(base)

    def test_bounds(self):
        def convert(unit, x, y=0):
            return pixel(json.dumps(dict(status="unique", unit=unit, x=x, y=y)), 8, 6)
        self.assertEqual(convert("normalized", .5, 1), (4,5))
        self.assertEqual(convert("grid1000", 1000, 500), (7,3))
        for args in [("pixel",8), ("pixel",0,6), ("pixel",-1), ("pixel",True),
                     ("grid1000",1001), ("grid1000",.5), ("normalized",1.01), ("pixel",float("nan"))]:
            with self.assertRaises(ValueError):
                convert(*args)
        for seed in range(20):
            image, _, answer, xy = canvas(seed)
            if xy is None:
                with self.assertRaises(ValueError):
                    pixel(answer,*image.size)
            else:
                self.assertEqual(pixel(answer,*image.size), xy)
        with self.assertRaises(ValueError):
            example(image, "bad", (0,0,561,10))


if __name__ == "__main__":
    unittest.main()
