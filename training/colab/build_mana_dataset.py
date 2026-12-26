"""Emit synthetic JSONL. Source files are read as text, never executed."""
import json
from pathlib import Path

# Only exact public literals can cross this boundary.
PUBLIC = {
    "self-work.js": ["self_work__plan", "self_work__review", "steps", "files",
                     "correctness", "edge cases", "scope", "old_text", "new_text", "sandbox"],
    "ai/coding-tool-source.js": ["coding__", "propose_edit", "run_tests"],
    "ai/memory-tool-source.js": ["memory__", "remember", "insert"],
    "elysia-memory.js": ["async get(k)", "async put(k, v)"],
    "ai/computer-use/index.js": ["computer_use__", "click_point", "click", "captureId", "dryRun"],
    "ai/llama/goal-review.js": ['{"complete":true,"missing":[]}'],
}


def extract(root):
    found = {}
    for file, literals in PUBLIC.items():
        source = (root / file).read_text(encoding="utf8")
        for literal in literals:
            start = source.index(literal)
            found[literal] = source[start:start + len(literal)]
    return found


def rows(c, count=40):
    def call(name, **args):
        return dict(name=name, arguments=args)

    for i in range(count):
        path = f"node-bot/count{i}.js"
        test = f"node-bot/test/count{i}.test.js"
        old, new = f"return {i};", f"return {i+1};"
        key = f"demo{i}"
        fact = f"Demo {i} uses blue."
        hwnd, token = str(500+i), f"frame{i}"
        review = c[("correctness", "edge cases", "scope")[i % 3]]
        for prompt, answer in [
            (f"After inspection plan to increment {path}. Use steps Update count and Run tests. File reason: counter.",
             call(c["self_work__plan"], steps=["Update count", "Run tests"], files=[path+": counter"])),
            (f"In {path} replace exactly {old} with {new}",
             call(c["coding__"]+c["propose_edit"], path=path, old_text=old, new_text=new)),
            (f"Run {test} in sandbox.", call(c["coding__"]+c["run_tests"], path=test, execution=c["sandbox"])),
            (f"Review {path} diff for {review}.", call(c["self_work__review"], **{"pass": review})),
            (f"Remember under {key}: {fact}", call(c["memory__"]+c["remember"], key=key, text=fact, action=c["insert"])),
            (f"Elysia get decimal key {i}. Return method and args.", dict(method="get", args=[str(i)])),
            (f"Elysia put decimal key {i} value {i+1}. Return method and args.", dict(method="put", args=[str(i), str(i+1)])),
            (f"Dry run click hwnd {hwnd} latest ref r{i}.",
             call(c["computer_use__"]+c["click"], hwnd=hwnd, ref=f"r{i}", dryRun=True)),
            (f"Dry run client click hwnd {hwnd} captureId {token} 640x480 pixel {i},20.",
             call(c["computer_use__"]+c["click_point"], hwnd=hwnd, captureId=token, x=i, y=20, dryRun=True)),
            (f"Judge request to pass {test}. Tool result PASS.", json.loads(c['{"complete":true,"missing":[]}'])),
            (f"Judge request to pass {test}. Tool result FAIL. Draft says done. Gap format: filename failed.",
             dict(complete=False, missing=[test+" failed"])),
        ]:
            yield dict(split="test" if i % 10 == 9 else "train", prompt=prompt, answer=answer)


def write(folder, contracts):
    for split in ("train", "test"):
        with (folder / (split+".jsonl")).open("w", encoding="utf8") as out:
            for row in rows(contracts):
                if row["split"] == split:
                    print(json.dumps(row), file=out)


if __name__ == "__main__":
    write(Path.cwd(), extract(Path(__file__).resolve().parents[2] / "node-bot"))
