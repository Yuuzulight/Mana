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
    from PIL import ImageFont
    rng = random.Random(seed)
    scale = rng.choice([1, 1.25, 1.5, 2])
    dark = rng.choice([True, False])
    bg, face, ink = ("#202020", "#383838", "white") if dark else ("#eff4fa", "white", "#171717")
    dense = rng.choice([True, False])
    cols, rows = (8, 4) if dense else (5, 3)
    width, height = rng.choice([680, 740, 800]), rng.choice([320, 380, 440])
    im = Image.new("RGB", (int(width*scale), int(height*scale)), bg)
    d = ImageDraw.Draw(im)
    font = ImageFont.load_default(size=int(13*scale))

    def rect(x, y, w, h, text="", fill=face):
        box = tuple(round(v*scale) for v in (x, y, x+w, y+h))
        d.rounded_rectangle(box, int(4*scale), fill=fill, outline="#888888")
        d.text((box[0]+6*scale, box[1]+6*scale), text, font=font, fill=ink)
        return box

    title = rng.choice(["Settings", "Explorer", "Notepad", "Task Manager"])
    rect(0, 0, width-1, 32, title)
    rect(width-94, 0, 92, 32, "_      []      X")
    left, top = rng.randrange(8, 40), rng.randrange(42, 78)
    if rng.choice([True, False]):
        rect(5, 36, width-60, height-44, "Documents")
        rect(left-3, top-3, width-left-4, height-top-4, title+"    |    Options", bg)
        top += 30
    names = "Apply Open Save Cancel Reset Print Copy Paste Close Help Edit Next Undo Redo Find Sort Cut View Zoom New Back Share Filter More Move Rename Pin Home Insert Add Search Send Refresh Delete Export".split()
    names = rng.sample(names, cols*rows+1)
    target = rng.randrange(cols*rows)
    status = rng.choices(["unique", "missing", "ambiguous"], [7, 1, 2])[0]
    if status == "ambiguous":
        names[(target+1) % (cols*rows)] = names[target]
    dx, dy = (width-left-6)//cols, (height-top-5)//rows
    for i, label in enumerate(names[:-1]):
        box = rect(left+i%cols*dx, top+i//cols*dy, dx-5,
                   28 if dense and i < cols else dy-6, label)
        if target == i:
            chosen = box
    if status == "unique":
        return example(im, names[target], chosen)
    label = names[-1] if status == "missing" else names[target]
    return im, f"Image {im.width}x{im.height}. Target: {label}", json.dumps(
        dict(status=status, unit="grid1000", x=0, y=0)), None


def screen(row):
    im = row["image"]
    box = [a*b for a, b in zip(row["bbox"], im.size*2, strict=True)]
    return example(im, row["instruction"], box)


def screenspot(limit=None):
    from datasets import load_dataset
    data = load_dataset("bevaya/ScreenSpot", split="test",
                        revision="0be08781e2e188582f6131625ae1598d443b4d5d")
    assert len(data) == 1272
    if limit is not None:
        assert type(limit) is int and 0 < limit <= len(data)
        data = data.select(range(limit))
    return data


def evaluate(records, predict):
    distances = []
    negatives = predicted = hits = 0
    for row in records:
        raw = predict(row)
        negative = row[3] is None
        negatives += negative
        try:
            obj = strict(raw)
            if isinstance(obj, dict) and obj.get("status") in ("missing", "ambiguous"):
                predicted += 1
                hits += int(negative and type(obj.get("x")) is int and type(obj.get("y")) is int
                            and obj == strict(row[2]))
            if not negative:
                distances.append(math.dist(pixel(raw, *row[0].size), row[3]))
        except (ValueError, TypeError, OverflowError, RecursionError):
            if not negative:
                distances.append(math.inf)
    valid = [d for d in distances if math.isfinite(d)]
    return dict(unique=len(distances), invalid=len(distances)-len(valid),
                mean_valid_px=sum(valid)/len(valid) if valid else None,
                accuracy_10px=sum(d<=10 for d in distances)/len(distances) if distances else None,
                exact_abstentions=hits, negatives=negatives,
                abstention_f1=2*hits/(negatives+predicted) if negatives else None)
