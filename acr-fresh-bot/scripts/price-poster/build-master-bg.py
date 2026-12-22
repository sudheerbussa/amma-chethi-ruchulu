#!/usr/bin/env python3
"""Build the master background for the ACR Fresh daily price-list poster.

Reuses the reference poster's top produce/logo header and bottom fruit/footer artwork,
removes the old baked-in footer text (old 8 PM cutoff line, old pill text) and extends
the plain green side band so the canvas can be tall (1080x1750).
"""
import sys
import cv2
import numpy as np

REF = sys.argv[1] if len(sys.argv) > 1 else 'reference-poster.jpg'
OUT = sys.argv[2] if len(sys.argv) > 2 else 'master-bg.png'
CANVAS_W, CANVAS_H = 1080, 1750

im = cv2.imread(REF).astype(np.float32)
H, W = im.shape[:2]
S = CANVAS_W / W

def patch(img, src, y0, y1, x0, x1, src_a, src_b):
    for y in range(y0, y1 + 1):
        t = (y - src_a) / (src_b - src_a)
        img[y, x0:x1] = src[src_a, x0:x1] * (1 - t) + src[src_b, x0:x1] * t

# 1+2) remove the two old footer text lines by inpainting only the pale text pixels
hsv = cv2.cvtColor(np.clip(im, 0, 255).astype(np.uint8), cv2.COLOR_BGR2HSV)
tmask = ((hsv[..., 2] > 170) & (hsv[..., 1] < 110)).astype(np.uint8) * 255
band = np.zeros_like(tmask)
band[1140:1185, 150:760] = 255
tmask = cv2.bitwise_and(tmask, band)
tmask = cv2.dilate(tmask, np.ones((3, 3), np.uint8), iterations=2)
im = cv2.inpaint(np.clip(im, 0, 255).astype(np.uint8), tmask, 5, cv2.INPAINT_TELEA).astype(np.float32)

# 3) clear old pill text -> cream
cream = np.median(im[1224:1246, 200:650].reshape(-1, 3), axis=0)
im[1197:1216, 290:565] = cream
im = np.clip(im, 0, 255).astype(np.uint8)

HEADER_END = 377   # ref rows 0..376 (above the old list card)
BOTTOM_START = 1140  # ref rows 1140..end (yellow curve, fruit bottoms, pill)
header = im[0:HEADER_END]
bottom = im[BOTTOM_START:H]
hh = int(round(header.shape[0] * S))
bh = int(round(bottom.shape[0] * S))
header = cv2.resize(header, (CANVAS_W, hh), interpolation=cv2.INTER_LANCZOS4)
bottom = cv2.resize(bottom, (CANVAS_W, bh), interpolation=cv2.INTER_LANCZOS4)

# middle: plain green band, built from the side edges of a clean middle row range, stretched vertically
mid_src = im[420:900]
left = mid_src[:, 0:4].mean(axis=1)
right = mid_src[:, W - 4:W].mean(axis=1)
prof = np.zeros((mid_src.shape[0], CANVAS_W, 3), np.float32)
for x in range(CANVAS_W):
    t = x / (CANVAS_W - 1)
    prof[:, x] = left * (1 - t) + right * t
mid_h = CANVAS_H - hh - bh
mid = cv2.resize(prof, (CANVAS_W, mid_h), interpolation=cv2.INTER_LINEAR).astype(np.uint8)

canvas = np.vstack([header, mid, bottom])
# soften the two seams
for seam in (hh, hh + mid_h):
    a, b = max(0, seam - 6), min(CANVAS_H, seam + 6)
    canvas[a:b] = cv2.GaussianBlur(canvas[a:b], (1, 9), 0)
cv2.imwrite(OUT, canvas)
print(OUT, canvas.shape, 'header_h', hh, 'bottom_h', bh, 'bottom_top', CANVAS_H - bh)
