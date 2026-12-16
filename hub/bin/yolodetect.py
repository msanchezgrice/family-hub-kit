#!/usr/bin/env python3
"""yolodetect: on-device cat and dog detector (YOLO11 via ONNX Runtime). Same output as the animaldetect Swift helper.
Usage: yolodetect.py img1.jpg [img2.jpg ...]
Prints JSON: [{"file": "...", "cats": [{"conf": 0.91, "box": [x0, y0, x1, y1]}], "dogs": [...]}]
Box is in image fractions, origin top-left. Pictures never leave this machine.
Model: ~/familyhub/models/yolo11s.onnx (export it yourself; see docs/HARDWARE.md. Ultralytics models are AGPL-3.0).
"""
import json, os, sys
import numpy as np
import onnxruntime as ort
from PIL import Image

MODEL = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "models", os.environ.get("YOLODETECT_MODEL", "yolo11s.onnx"))
SIZE = 640            # the exported model is fixed at 640x640
# Wide-angle frames shrink a cat to a few pixels, so also scan a 3x2 grid of overlapping tiles.
TILES = [(0, 0, 1, 1)] + [(c * 0.275, r * 0.4, c * 0.275 + 0.45, r * 0.4 + 0.6) for c in range(3) for r in range(2)]
CAT, DOG = 15, 16     # COCO class ids
MIN = 0.25

sess = ort.InferenceSession(MODEL, providers=["CPUExecutionProvider"])


def letterbox(img):
    w, h = img.size
    r = SIZE / max(w, h)
    nw, nh = round(w * r), round(h * r)
    canvas = Image.new("RGB", (SIZE, SIZE), (114, 114, 114))
    px, py = (SIZE - nw) // 2, (SIZE - nh) // 2
    canvas.paste(img.resize((nw, nh), Image.BILINEAR), (px, py))
    x = np.asarray(canvas, dtype=np.float32).transpose(2, 0, 1)[None] / 255.0
    return x, r, px, py, w, h


def nms(boxes, scores, thr=0.45):
    order, keep = scores.argsort()[::-1], []
    while order.size:
        i = order[0]; keep.append(i)
        xx1 = np.maximum(boxes[i, 0], boxes[order[1:], 0]); yy1 = np.maximum(boxes[i, 1], boxes[order[1:], 1])
        xx2 = np.minimum(boxes[i, 2], boxes[order[1:], 2]); yy2 = np.minimum(boxes[i, 3], boxes[order[1:], 3])
        inter = np.clip(xx2 - xx1, 0, None) * np.clip(yy2 - yy1, 0, None)
        area = lambda b: (b[:, 2] - b[:, 0]) * (b[:, 3] - b[:, 1])
        iou = inter / (area(boxes[[i]]) + area(boxes[order[1:]]) - inter + 1e-9)
        order = order[1:][iou < thr]
    return keep


def run(img):
    """One pass over a PIL image; returns {cls: (boxes in image fractions, scores)}."""
    x, r, px, py, w, h = letterbox(img)
    out = sess.run(None, {"images": x})[0][0].T          # (anchors, 84): cx, cy, bw, bh, 80 class scores
    res = {}
    for cls in (CAT, DOG):
        sc = out[:, 4 + cls]; m = sc >= MIN
        cx, cy, bw, bh = out[m, 0], out[m, 1], out[m, 2], out[m, 3]
        b = np.stack([cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2], 1) if m.any() else np.zeros((0, 4))
        if len(b):
            b[:, [0, 2]] = (b[:, [0, 2]] - px) / r / w; b[:, [1, 3]] = (b[:, [1, 3]] - py) / r / h
        res[cls] = (b.clip(0, 1), sc[m])
    return res


def detect(path):
    im = Image.open(path).convert("RGB")
    W, H = im.size
    acc = {CAT: ([], []), DOG: ([], [])}
    for (x0, y0, x1, y1) in TILES:
        tile = im if (x0, y0, x1, y1) == (0, 0, 1, 1) else im.crop((int(x0 * W), int(y0 * H), int(x1 * W), int(y1 * H)))
        for cls, (b, s) in run(tile).items():
            if not len(b):
                continue
            b = b.copy()
            b[:, [0, 2]] = x0 + b[:, [0, 2]] * (x1 - x0); b[:, [1, 3]] = y0 + b[:, [1, 3]] * (y1 - y0)
            acc[cls][0].append(b); acc[cls][1].append(s)
    res = {}
    for cls, (bs, ss) in acc.items():
        if not bs:
            res[cls] = []; continue
        b, s = np.concatenate(bs), np.concatenate(ss)
        res[cls] = [{"conf": round(float(s[i]), 3), "box": [round(float(v), 3) for v in b[i]]} for i in nms(b, s)]
    return {"file": path, "cats": res[CAT], "dogs": res[DOG]}


if __name__ == "__main__":
    out = []
    for p in sys.argv[1:]:
        try:
            out.append(detect(p))
        except Exception as e:
            out.append({"file": p, "cats": [], "dogs": [], "error": str(e)})
    print(json.dumps(out))
