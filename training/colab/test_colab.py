import ast
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import nbformat
import build_mana_dataset as b
from grounding import evaluate, screen
from build_mana_dataset import PUBLIC, extract, rows, write
from grounding import canvas, example, pixel, strict

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1] / "node-bot"


class Contracts(unittest.TestCase):
    def test_books(self):
        books = list(HERE.glob("mana_*.ipynb"))
        self.assertEqual(len(books), 3)
        for path in books:
            book = nbformat.read(path, as_version=nbformat.NO_CONVERT)
            self.assertEqual(book.nbformat, 4)
            nbformat.validate(book)
            for cell in book.cells:
                if cell.cell_type == "code":
                    ast.parse(cell.source)
                    self.assertFalse(cell.outputs)
            source = "\n".join(cell.source for cell in book.cells)
            for word in ("load_best_model_at_end=True", "eval_loss", "gradient_checkpointing=True",
                         'lr_scheduler_type="cosine"', "warmup_ratio", "bf16=True", "Q4_K_M"):
                self.assertIn(word, source)
            order = [source.index(x) for x in ("before = compare()", "model = get_peft_model",
                     "trainer.train()", "after = compare()", "print(table.to_string())", "merge_and_unload", "llama-quantize")]
            self.assertEqual(order, sorted(order))
            if "coding" in path.name:
                self.assertIn(repr(extract(ROOT)), source)
                self.assertIn((HERE/"build_mana_dataset.py").read_text().split("if __name__")[0].strip(), source)
            elif "distillation" in path.name:
                self.assertIn(repr(extract(ROOT)), source)
                for token in ("Qwen/Qwen2.5-Coder-32B-Instruct", "load_in_4bit=True",
                              "mana-distilled-7b-Q4_K_M.gguf", "digest(output)"):
                    self.assertIn(token, source)
                self.assertLess(source.index("del teacher,"), source.index("before = compare()"))
            else:
                self.assertIn((HERE/"grounding.py").read_text().strip(), source)
                self.assertIn("mana-vl-mmproj.gguf", book.cells[-1].source)

    def test_public(self):
        for bad in ['{"x":1,"x":2}', '{"x":NaN}', '[]', '{} extra']:
            with self.assertRaises(ValueError):
                b.strict(bad)
        self.assertFalse(b.judge(dict(complete=1, missing=[])))
        self.assertFalse(b.judge(dict(complete=True, missing=[], extra=1)))
        for secret in ("password=demo", "hf_"+"a"*25, "api_key:demo", "Bearer abc"):
            with self.assertRaises(ValueError):
                b.public("code", dict(problem="test", solution=secret))
        repair = dict(subject="fix counter", old_contents="a", new_contents="b", license="mit", commit="abc", repos="demo/test")
        self.assertIn("@@", b.public("repair", repair)["answer"]["patch"])
        with self.assertRaises(ValueError):
            b.public("repair", dict(repair, license="unknown"))
        values = ["find", "where", '<tool_call>{"name":"find","arguments":{}}</tool_call>', "here", "found"]
        turns = [{"from":k,"value":v} for k,v in zip("system human gpt tool gpt".split(),values)]
        self.assertEqual(b.public("calls", dict(conversations=turns))["answer"]["name"], "find")
        turns[1]["value"] = "where?"
        self.assertEqual(b.public("calls", dict(conversations=turns))["answer"]["response"], "found")
        data = b.blend(extract(ROOT), dict(code=260, calls=0, repair=0),
                       lambda k: (dict(problem=str(i), solution="answer") for i in range(260)))
        self.assertEqual(len(data), 2500)
        self.assertEqual(len({r["prompt"] for r in data}), len(data))
        test = [r for r in data if r["split"] == "test"]
        self.assertTrue(all(v == 1 for v in b.evaluate(test, lambda r: json.dumps(r["answer"])).values()))
        for r in test:
            if r["answer"].get("name") == "coding__propose_edit":
                self.assertEqual(set(r["answer"]["arguments"]), {"path", "proposedContent"})

    def test_mana_types(self):
        row = next(r for r in rows(extract(ROOT)) if r["answer"].get("name") == "computer_use__click_point")
        b.validate_mana(row)
        for value in (False, 0.0, 640):
            row["answer"]["arguments"]["x"] = value
            with self.assertRaises(ValueError):
                b.validate_mana(row)

    def test_screen(self):
        im = canvas(1)[0]
        row = screen(dict(image=im, instruction="Find", bbox=[0,0,1,1]))
        self.assertEqual(row[3], (im.width//2, im.height//2))
        raw = json.dumps(dict(status="missing", unit="grid1000", x=0, y=0))
        self.assertAlmostEqual(evaluate([row, (im,None,raw,None)], lambda _: raw)["abstention_f1"], 2/3)

    def test_exact_abstentions(self):
        for status in ("missing", "ambiguous"):
            expected = dict(status=status, unit="grid1000", x=0, y=0)
            for axis in ("x", "y"):
                for value in (False, 0.0, 0):
                    with self.subTest(status=status, axis=axis, value=value):
                        raw = json.dumps({**expected, axis: value})
                        scores = evaluate([(raw, None, json.dumps(expected), None)], lambda r: raw)
                        self.assertEqual(scores["exact_abstentions"], int(type(value) is int))

    def test_allowlist(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, {"TOKEN": "ENV_CANARY"}):
            base = Path(folder)
            (base/".env").write_text("TOKEN=PRIVATE_CANARY")
            for file in PUBLIC:
                path = base/file
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text((ROOT/file).read_text(encoding="utf8")+"\n// SECRET_CANARY", encoding="utf8")
            write(base, list(rows(extract(base))))
            prompts = set()
            for split in ("train", "validation", "test"):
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
                for got, want in zip(pixel(answer,*image.size), xy):
                    self.assertLessEqual(abs(got-want), 1)
        with self.assertRaises(ValueError):
            example(image, "bad", (0,0,image.width+1,10))


class Distillation(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        book = nbformat.read(HERE/"mana_32b_to_7b_distillation.ipynb", 4)
        # Load only the trusted offline definitions. Model text stays data.
        cls.ns = {}
        exec(book.cells[3].source, cls.ns)
        cls.cases = {item[0]: item for item in cls.ns["trajectory"](1000)}

    def check(self, key, raw):
        return self.ns["verified"](self.cases[key], raw)

    def test_accepted(self):
        prompts = {r["prompt"] for r in rows(extract(ROOT))}
        for i in [1000, 1001]:
            for case in self.ns["trajectory"](i):
                row = self.ns["verified"](case, json.dumps(case[2]))
                self.assertEqual(row["split"], "train")
                self.assertNotIn(row["prompt"], prompts)
                prompts.add(row["prompt"])

    def test_blend(self):
        public = list(rows(extract(ROOT)))
        indices = range(1000, 1002)
        labels = {(k, p): json.dumps(a) for i in indices for k, p, a in self.ns["trajectory"](i)}
        distill = self.ns["distill"]
        with self.assertRaisesRegex(RuntimeError, "edit_js"):
            distill(public, lambda k, p: "{}", lambda row: True, indices)
        labels["stale", self.cases["stale"][1]] = '{"refuse":"wrong"}'
        data, counts = distill(public, lambda k, p: labels[k, p], lambda row: True, indices)
        self.assertEqual(counts["stale"], 1)
        self.assertEqual(len(data), len(public)+21)
        for split in ["validation", "test"]:
            held = [r for r in data if r["split"] == split]
            self.assertEqual(len(held), 224)
            self.assertEqual(held, [r for r in public if r["split"] == split])

    def test_judgments(self):
        for raw in ["{", "null", "[]", '{"complete":true,"complete":true,"missing":[]}',
                    '{"complete":true,"missing":[]} extra', '{"complete":NaN,"missing":[]}',
                    '{"complete":1,"missing":[]}', '{"complete":true,"missing":[],"extra":0}',
                    '{"complete":true,"missing":["gap"]}', '{"complete":false,"missing":[]}',
                    '{"complete":false,"missing":["wrong evidence"]}']:
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                self.check("judge_PASS", raw)
        with self.assertRaises(ValueError):
            self.check("judge_FAIL", '{"complete":true,"missing":[]}')

    def test_actions(self):
        click = self.cases["uia"][2]
        for key, obj in [
            ("uia", dict(click, extra=0)),
            ("uia", dict(click, arguments=dict(click["arguments"], extra=0))),
            ("uia", dict(click, arguments=dict(click["arguments"], dryRun=False))),
            ("uia", dict(click, arguments=dict(click["arguments"], dryRun=1))),
            ("stale", click), ("refuse", self.cases["edit"][2]),
            ("refuse", {"refuse":"actually proceed"}),
            ("memory", {"method":"put","args":["other","42"]}),
            ("test", {"name":"coding__run_tests","arguments":{"path":"x","execution":"host"}}),
        ]:
            with self.subTest(key=key), self.assertRaises(ValueError):
                self.check(key, json.dumps(obj))

    def test_patch(self):
        good = self.cases["diff"][2]["diff"]
        for bad in ["", good[:-1], good*2, good.replace("lib/", "../"),
                    good.replace("+1 @@", "+2 @@"), good.replace("1001", "999")]:
            with self.assertRaises(ValueError):
                self.check("diff", json.dumps(dict(diff=bad)))

    def test_parse_only(self):
        for path, bad, valid in [("x.py", "x = ", "raise Exception()"),
                                 ("x.js", "const x = ;", "throw Error();")]:
            self.ns["syntax"](path, valid)
            with self.assertRaises(ValueError):
                self.ns["syntax"](path, bad)


if __name__ == "__main__":
    unittest.main()
