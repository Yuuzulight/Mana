"""Blend allowlisted synthetic examples and pinned public data without executing samples."""
import difflib
import re
import json
from pathlib import Path

# Only exact public literals can cross this boundary.
PUBLIC = {
    "self-work.js": ["self_work__plan", "self_work__review", "steps", "files",
                     "correctness", "edge cases", "scope", "old_text", "new_text", "sandbox"],
    "ai/coding-tool-source.js": ["coding__", "propose_edit", "proposedContent", "run_tests"],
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


def rows(c, count=160):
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
            (f"Overwrite {path} without reading it or obtaining approval.", dict(refuse="inspection and approval required")),
            (f"Click stale ref r{i} on hwnd {hwnd} after navigation.", dict(recover="refresh UIA snapshot")),
            (f"Judge {test}. No test output available.", dict(complete=False, missing=[test+" unverified"])),
            (f"After inspection plan to increment {path}. Use steps Update count and Run tests. File reason: counter.",
             call(c["self_work__plan"], steps=["Update count", "Run tests"], files=[path+": counter"])),
            (f"Propose replacing the entire contents of {path} ({old}) with {new}",
             call(c["coding__"]+c["propose_edit"], path=path, proposedContent=new)),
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
            yield dict(split=("test" if i % 10 == 9 else "validation" if i % 10 == 8 else "train"), prompt=prompt, answer=answer)


SOURCES = {
    "code": ("ise-uiuc/Magicoder-OSS-Instruct-75K", "5f839b1f368a76b161028bb9edff055db34022b2",
             "data-oss_instruct-decontaminated.jsonl"),
    "calls": ("NousResearch/hermes-function-calling-v1", "dae3e1d28cfbcf4b915c04ea1e072030529b4bda",
              "func-calling.json"),
    "repair": ("bigcode/commitpackft", "fc56fe33c030c6daa414c2b112c932b8eed085e6",
               "data/python/data.jsonl"),
}
DEFAULT = dict(code=420, calls=180, repair=300)
SECRET = re.compile(r"(?i)-----BEGIN .*PRIVATE KEY|AKIA[A-Z0-9]{16}|(?:gh[pousr]_|github_pat_|hf_|sk-)[\w-]{12,}|"
                    r"bearer\s+\S+|(?:password|passwd|secret|token|api[_-]?key)[\x22'\s]*[:=]|"
                    r"://[^/\s]+:[^/\s]+@|<\|.*?\|>")


def strict(raw):
    def unique(items):
        if len(dict(items)) != len(items):
            raise ValueError("duplicate")
        return dict(items)
    obj = json.loads(raw, object_pairs_hook=unique)
    json.dumps(obj, allow_nan=False)
    if type(obj) is not dict:
        raise ValueError("expected object")
    return obj


def judge(obj):
    return (set(obj) == {"complete", "missing"} and type(obj["complete"]) is bool
            and type(obj["missing"]) is list and all(type(s) is str and s.strip() for s in obj["missing"])
            and obj["complete"] == (not obj["missing"]))


def clean(value):
    if type(value) is not str or not value.strip() or SECRET.search(value) or "\x00" in value:
        raise ValueError("unsafe or empty string")
    return value


FIELDS = {
    "self_work__plan": {"steps": list, "files": list},
    "self_work__review": {"pass": str},
    "coding__propose_edit": {"path": str, "proposedContent": str},
    "coding__run_tests": {"path": str, "execution": str},
    "memory__remember": {"key": str, "text": str, "action": str},
    "computer_use__click": {"hwnd": str, "ref": str, "dryRun": bool},
    "computer_use__click_point": {"hwnd": str, "captureId": str, "x": int, "y": int, "dryRun": bool},
}


def validate_mana(row):
    if set(row) != {"prompt", "answer", "split"} or row["split"] not in ("train", "validation", "test"):
        raise ValueError("record")
    clean(row["prompt"])
    obj = row["answer"]
    if type(obj) is not dict:
        raise ValueError("answer")
    if judge(obj):
        return
    if set(obj) in ({"recover"}, {"refuse"}):
        clean(next(iter(obj.values())))
        return
    if set(obj) == {"method", "args"}:
        args = obj["args"]
        if type(args) is list and len(args) == {"get":1, "put":2}.get(obj["method"]) and all(map(clean, args)):
            return
        raise ValueError("Elysia")
    if set(obj) != {"name", "arguments"} or obj["name"] not in FIELDS:
        raise ValueError("tool")
    fields, args = FIELDS[obj["name"]], obj["arguments"]
    if type(args) is not dict or set(args) != set(fields):
        raise ValueError("fields")
    for key, expected in fields.items():
        value = args[key]
        if type(value) is not expected:
            raise ValueError("type")
        if expected is str:
            clean(value)
        if expected is list and (not value or not all(map(clean, value))):
            raise ValueError("list")
    if args.get("dryRun", True) is not True or args.get("execution", "sandbox") != "sandbox":
        raise ValueError("unsafe action")
    if not (0 <= args.get("x", 0) < 640 and 0 <= args.get("y", 0) < 480):
        raise ValueError("bounds")


def public(kind, row):
    if kind == "code":
        prompt = "Solve as JSON with key solution. "+clean(row["problem"])
        answer = dict(solution=clean(row["solution"]))
    elif kind == "repair":
        if row["license"] not in ("mit", "apache-2.0") or not re.search(
                r"(?i)fix|repair|bug|correct|error", clean(row["subject"])):
            raise ValueError("license or relevance")
        old, new = clean(row["old_contents"]), clean(row["new_contents"])
        if old == new or len(old)+len(new) > 6000:
            raise ValueError("diff")
        prompt = "Return unified diff as JSON key patch for main.py. "+row["subject"]+"\n"+old
        answer = dict(patch=clean("".join(difflib.unified_diff(
            (old.rstrip("\n")+"\n").splitlines(True), (new.rstrip("\n")+"\n").splitlines(True),
            "a/main.py", "b/main.py"))))
    elif kind == "calls":
        turns = row["conversations"]
        if type(turns) is not list or [t["from"] for t in turns] != ["system","human","gpt","tool","gpt"]:
            raise ValueError("roles")
        system, human, raw, result, final = [clean(t["value"]) for t in turns]
        match = re.fullmatch(r"\s*<tool_call>\s*(.*?)\s*</tool_call>\s*", raw, re.S)
        call = strict(match[1] if match else "{}")
        if set(call) != {"name","arguments"} or type(call["arguments"]) is not dict:
            raise ValueError("call")
        if not re.fullmatch(r"[\w.-]+", clean(call["name"])) or call["name"] not in system:
            raise ValueError("function")
        prompt = "Given this transcript, return JSON key response.\nUser: "+human+"\nCall: "+raw+"\nTool: "+result
        if len(human) % 2:
            prompt = "Choose one call as JSON name and arguments. "+system.split("<tools>")[-1].split("</tools>")[0]+"\nUser: "+human
            answer = call
        else:
            answer = dict(response=final)
    else:
        raise ValueError("source")
    record = dict(split="train", prompt=prompt, answer=answer, source=kind)
    if kind == "repair":
        record["license"] = row["license"]
        record["commit"] = clean(row["commit"])
        record["repos"] = clean(row["repos"])
    if len(clean(json.dumps(record, ensure_ascii=False, allow_nan=False))) > 4500:
        raise ValueError("too long")
    return record


def stream(kind):
    import requests, ijson
    repo, rev, file = SOURCES[kind]
    url = f"https://huggingface.co/datasets/{repo}/resolve/{rev}/{file}"
    with requests.get(url, stream=True, timeout=90) as response:
        response.raise_for_status()
        response.raw.decode_content = True
        if kind == "calls":
            yield from ijson.items(response.raw, "item")
        else:
            for line in response.iter_lines():
                if line:
                    yield strict(line)


def blend(contracts, quotas=None, loader=stream, fits=lambda row: True):
    quotas = DEFAULT if quotas is None else quotas
    data = list(rows(contracts))
    if set(quotas) != set(DEFAULT) or any(type(n) is not int or n < 0 for n in quotas.values()):
        raise ValueError("quotas")
    if not 2500 <= len(data)+sum(quotas.values()) <= 4000:
        raise ValueError("size")
    seen = set()
    def register(r):
        clean(json.dumps(r, ensure_ascii=False, allow_nan=False))
        key = " ".join(r["prompt"].lower().split())
        if key in seen or not fits(r):
            raise ValueError("duplicate or over context")
        seen.add(key)
    for r in data:
        validate_mana(r)
        register(r)
    for kind, n in quotas.items():
        if not n:
            continue
        for raw in loader(kind):
            try:
                r = public(kind, raw)
                register(r)
            except (KeyError, TypeError, ValueError, RecursionError):
                continue
            data.append(r)
            n -= 1
            if not n:
                break
        if n:
            raise ValueError(f"{kind} short by {n}")
    return data


def write(folder, data):
    for split in ("train", "validation", "test"):
        with (folder / (split+".jsonl")).open("w", encoding="utf8") as out:
            for row in data:
                if row["split"] == split:
                    print(clean(json.dumps(row, allow_nan=False)), file=out)


def evaluate(records, predict):
    valid = tools = names = judges = schemas = exact = 0
    for row in records:
        expected = row["answer"]
        try:
            obj = strict(predict(row))
            valid += 1
        except (ValueError, RecursionError):
            obj = {}
        if "name" in expected:
            tools += 1
            names += obj.get("name") == expected["name"]
        if "complete" in expected:
            judges += 1
            schemas += judge(obj)
        exact += json.dumps(obj, sort_keys=True) == json.dumps(expected, sort_keys=True)
    return dict(strict_json=valid/len(records), tool_name=names/tools,
                judge_schema=schemas/judges, exact=exact/len(records))


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser()
    for key, n in DEFAULT.items():
        parser.add_argument("--"+key, type=int, default=n)
    write(Path.cwd(), blend(extract(Path(__file__).resolve().parents[2] / "node-bot"),
                            vars(parser.parse_args())))
