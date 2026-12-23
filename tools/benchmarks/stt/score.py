"""Corpus counts, with bounded-memory edit distance."""
import unicodedata as ud
from collections import Counter


def tokens(text):
    result, word = [], ""
    for c in ud.normalize("NFKC", text).casefold() + " ":
        if ud.category(c)[0] in "LNM" and not ud.name(c, "").startswith(
            ("CJK", "HIRAGANA", "KATAKANA")
        ):
            word += c
            continue
        if word:
            result.append(word)
            word = ""
        if ud.category(c)[0] in "LNM":
            result.append(c)
    return result


def distance(a, b):
    row = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        prev, row = row, [i]
        for j, y in enumerate(b, 1):
            row.append(min(row[-1]+1, prev[j]+1, prev[j-1]+(x != y)))
    return row[-1]


def score(item, text, times=None):
    counts = Counter()
    ref = item["reference"]
    a, b = tokens(ref), tokens(text)
    if not ref.strip():
        return Counter(silence=1, hallucinations=int(bool(b)))

    def edits(key, x, y):
        counts[key] = distance(x, y)
        counts[key+"_units"] = len(x)

    edits("raw_wer", ref.split(), text.split())
    edits("wer", a, b)
    if item["language"].split("-")[0] in ("zh", "ja"):
        edits("cer", "".join(a), "".join(b))
    if item.get("code_switch"):
        edits("mixed_er", a, b)
    for key in ("names", "wake"):
        for term in item.get(key, []):
            needle = tokens(term)

            def occurrences(seq):
                return sum(seq[i:i+len(needle)] == needle for i in range(len(seq)))

            n = occurrences(a)
            if not needle or not n:
                raise ValueError("bad recall annotation")
            counts[key+"_units"] += n
            counts[key] += min(n, occurrences(b))
    if item.get("timestamps_ms"):
        expected = item["timestamps_ms"]
        counts["expected_segments"] = len(expected)
        if times and len(times) == len(expected):
            counts["boundary_mae_ms"] = sum(
                abs(x-u)+abs(y-v) for (x,y),(u,v) in zip(expected, times)
            )
            counts["boundary_mae_ms_units"] = 2*len(times)
    return counts


def rates(c):
    def ratio(k, den):
        return c[k]/c[den] if c[den] else None

    return {**{k: ratio(k, k+"_units") for k in
               ("raw_wer", "wer", "cer", "mixed_er", "names", "wake", "boundary_mae_ms")},
            "silence_hallucination": ratio("hallucinations", "silence"),
            "timestamp_coverage": ratio("boundary_mae_ms_units", "expected_segments") / 2
            if c["expected_segments"] else None}
