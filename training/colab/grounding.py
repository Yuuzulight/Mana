"""Coordinates are client-relative. No desktop offsets."""
import json
import math
import random
from PIL import Image, ImageDraw


def strict(raw):
    def unique(items):
        if len(dict(items)) != len(items):
            raise ValueError("duplicate")
        return dict(items)
    return json.loads(raw, object_pairs_hook=unique)


def pixel(raw, w, h):
    p = strict(raw)
    if type(p) != dict or set(p) != {"status", "unit", "x", "y"} or p["status"] != "unique":
        raise ValueError("no unique target")

    def axis(v, n):
        if type(n) != int or n < 1 or type(v) not in (int, float) or not 0 <= v:
            raise ValueError("axis")
        if p["unit"] == "normalized" and v <= 1:
            return math.floor(v*(n-1)+0.5)
        if type(v) == int:
            if p["unit"] == "pixel" and v < n:
                return v
            if p["unit"] == "grid1000" and v <= 1000:
                return math.floor(v*(n-1)/1000+0.5)
        raise ValueError("bounds or unit")
    return axis(p["x"], w), axis(p["y"], h)


def example(image, target, box):
    w, h = image.size
    l, t, r, b = box
    if not target.strip() or not (0 <= l < r <= w and 0 <= t < b <= h):
        raise ValueError("invalid target or xyxy box")
    x, y = min(w-1, int((l+r)/2)), min(h-1, int((t+b)/2))

    def grid(v, n):
        return math.floor(1000*v/max(1, n-1)+0.5)
    point = dict(status="unique", unit="grid1000", x=grid(x,w), y=grid(y,h))
    return image.convert("RGB"), f"Image {w}x{h}. Target: {target}", json.dumps(point), (x,y)


def canvas(seed):
    rng = random.Random(seed)
    im = Image.new("RGB", (560, 336), "#f3f3f3")
    d = ImageDraw.Draw(im)
    d.rectangle((0,0,559,32), fill="#cee5ff")
    d.text((14,10), "Settings    -    Canvas                      _    []    X", fill="black")
    names = "Apply Open Save Cancel Reset Print Copy Paste Close Help Edit Next".split()
    rng.shuffle(names)
    for i, name in enumerate(names):
        x, y = 12+i%4*138+rng.randrange(10), 56+i//4*92+rng.randrange(12)
        box = (x,y,x+112,y+54)
        d.rounded_rectangle(box, 6, fill="white", outline="#777777")
        d.text((x+38,y+20), name, fill="black")
        if name == names[seed % len(names)]:
            chosen = name, box
    image, prompt, answer, xy = example(im, *chosen)
    if seed % 10 in (8,9):
        status = "missing" if seed % 10 == 8 else "ambiguous"
        target = "Delete" if status == "missing" else "button"
        return image, "Image 560x336. Target: "+target, json.dumps(
            dict(status=status, unit="grid1000", x=0, y=0)), None
    return image, prompt, answer, xy


def external(dataset, approved_sources=(), limit=16):
    from datasets import load_dataset
    split = {"bevaya/ScreenSpot": "test", "agentsea/wave-ui": "train"}[dataset]
    records = load_dataset(dataset, split=split, streaming=True)
    for row in records.take(limit):
        if split == "train":
            source = row["source"]
            if source not in approved_sources or any(s in source.lower() for s in ("screen", "test", "valid", "eval")):
                continue
            if tuple(row["resolution"]) != row["image"].size:
                raise ValueError("resolution mismatch")
        yield example(row["image"], row["instruction"], row["bbox"])
