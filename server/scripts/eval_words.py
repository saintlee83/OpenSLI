"""Measure a running server's isolated-sign recognition on labelled pose clips.

Each clip goes through the same door a browser uses (POST /v1/recognize, mode "word"), so the
number includes the protocol's rounding, the face subset and the server's resampling — it is the
accuracy of the deployed path, not of the model in its training harness.

  python scripts/eval_words.py MANIFEST.jsonl --language ase [--root OLD=NEW] [--limit 300]

MANIFEST: one JSON object per line with `npz` (a pose file) and `gloss` (a list with the label),
as ksl-sign2text writes them. An npz holds `data` (T, 543, 3) normalized Holistic landmarks,
`conf` (T, 543) uint8 or float, `fps`, `width`, `height`. `--root OLD=NEW` rewrites the start of
each npz path, for manifests written on another machine.
"""
from __future__ import annotations

import argparse
import json
import random
import sys
import urllib.error
import urllib.request

import numpy as np

sys.path.insert(0, str(__import__("pathlib").Path(__file__).resolve().parents[1]))
from opensli_server.frames import landmarks_to_frames  # noqa: E402


def capture_of(path: str) -> dict:
    z = np.load(path)
    data = z["data"].astype(np.float32)
    conf = z["conf"].astype(np.float32)
    if z["conf"].dtype == np.uint8:
        conf /= 255.0
    fps = float(z["fps"])
    return {"frames": landmarks_to_frames(data, conf, fps), "width": int(z["width"]), "height": int(z["height"])}


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("manifest")
    ap.add_argument("--language", required=True)
    ap.add_argument("--server", default="http://127.0.0.1:8200")
    ap.add_argument("--root", help="OLD=NEW: rewrite the start of each npz path")
    ap.add_argument("--limit", type=int, default=0, help="evaluate a random sample of this many clips")
    ap.add_argument("--seed", type=int, default=0)
    args = ap.parse_args()

    rows = [json.loads(line) for line in open(args.manifest, encoding="utf-8") if line.strip()]
    if args.limit and args.limit < len(rows):
        rows = random.Random(args.seed).sample(rows, args.limit)
    old, new = args.root.split("=", 1) if args.root else ("", "")

    top1 = top5 = empty = failed = 0
    for i, row in enumerate(rows, 1):
        path = row["npz"]
        if old and path.startswith(old):
            path = new + path[len(old):]
        want = row["gloss"][0]
        body = json.dumps({"language": args.language, "mode": "word", "top_k": 5, "capture": capture_of(path)}).encode()
        req = urllib.request.Request(args.server + "/v1/recognize", data=body, headers={"content-type": "application/json"})
        try:
            with urllib.request.urlopen(req) as r:
                tokens = json.load(r)["tokens"]
        except urllib.error.HTTPError as e:
            failed += 1
            print(f"{row.get('id', path)}: HTTP {e.code} {e.read().decode()[:200]}", file=sys.stderr)
            continue
        if not tokens:
            empty += 1
            continue
        got = tokens[0]["gloss"]
        candidates = [got] + [a["gloss"] for a in tokens[0].get("alternatives", [])]
        top1 += got == want
        top5 += want in candidates[:5]
        if i % 100 == 0:
            print(f"{i}/{len(rows)}  top-1 {100 * top1 / i:.1f}%", file=sys.stderr)
    n = len(rows)
    print(json.dumps({
        "clips": n, "top1": round(100 * top1 / n, 2), "top5": round(100 * top5 / n, 2),
        "no_sign_read": empty, "request_failed": failed,
    }))


if __name__ == "__main__":
    main()
