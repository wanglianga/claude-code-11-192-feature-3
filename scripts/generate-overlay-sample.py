#!/usr/bin/env python3
"""生成“缺旧画面”时点的单图样本 public/overlay/new-only-f32.png。

题目随包的 overlay 样本只有 old.png / new.png 两条同机位叠看条带，各含
FRAME 008 / 012 / 017 / 024 四个新旧齐备的相同时点。复核席还必须覆盖
“某时点只有补送的新安装画面、没有旧安装画面”的降级路径，因此按随包条带
相同的画面约定（560x360 单元、红底帧号签、底边七格帧码、白色判线、
黄绿/金两个轮缘椭圆、噪点赛场背景）确定性地补一张 FRAME 032 新安装单图。

该文件是测试补位数据，不是题目原包素材；四个双版时点与 calibration.json
均原样使用 /task-input/fixture.zip 解出的附件。
"""
import os
import random

from PIL import Image, ImageDraw, ImageFont

OUT = os.path.join(os.path.dirname(__file__), "..", "public", "overlay", "new-only-f32.png")
W, H = 560, 360
S = 2  # 超采样抗锯齿

rng = random.Random(20261211)

# ---- 噪点赛场背景（先在超采样画布上铺底，最后在原生分辨率补颗粒） ----
base = Image.new("RGB", (W * S, H * S), (74, 78, 82))
d = ImageDraw.Draw(base)
# 大块明暗起伏，模拟原样本的噪点背景质感
for _ in range(2600):
    x = rng.randrange(W * S)
    y = rng.randrange(H * S)
    v = rng.randrange(-26, 27)
    c = (max(0, min(255, 74 + v)), max(0, min(255, 78 + v)), max(0, min(255, 82 + v)))
    r = rng.choice((1, 1, 2, 3)) * S
    d.rectangle([x, y, x + r, y + r], fill=c)

# ---- 白色实际判线（单元内 x=280，与条带各格一致） ----
line_x = 280 * S
d.rounded_rectangle([line_x - 4 * S, 70 * S, line_x + 4 * S, 332 * S], radius=4 * S, fill=(232, 232, 232))

# ---- 两个轮缘椭圆：按 8/12/17/24 实测 ~8.75 px/帧 的右移外推到帧 32 ----
def ellipse(cx, cy, rx, ry, color):
    d.ellipse(
        [(cx - rx) * S, (cy - ry) * S, (cx + rx) * S, (cy + ry) * S],
        fill=color,
    )

ellipse(357, 140, 39, 23, (214, 220, 42))   # 亮黄轮缘
ellipse(424, 212, 48, 29, (212, 180, 62))   # 金色轮缘

# ---- 左上红底帧号签 ----
d.rectangle([9 * S, 6 * S, 300 * S, 64 * S], fill=(231, 42, 26))
font_path = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
font = ImageFont.truetype(font_path, 44 * S)
d.text((20 * S, 8 * S), "FRAME 032", font=font, fill=(255, 255, 255))

# ---- 底边七格明暗帧码（k=0 为最低位，每格 20px、间距 30px、y 326..351） ----
frame = 32
for k in range(7):
    x0 = (12 + 30 * k) * S
    y0 = 326 * S
    x1 = x0 + 20 * S
    y1 = y0 + 25 * S
    on = (frame >> k) & 1
    d.rectangle([x0, y0, x1, y1], fill=(238, 238, 238) if on else (10, 10, 12))

# ---- 降回原生分辨率并补一层细颗粒 ----
img = base.resize((W, H), Image.LANCZOS)
px = img.load()
for y in range(H):
    for x in range(W):
        n = rng.randrange(-14, 15)
        r, g, b = px[x, y]
        px[x, y] = (max(0, min(255, r + n)), max(0, min(255, g + n)), max(0, min(255, b + n)))

img.save(OUT)
print("wrote", os.path.normpath(OUT), img.size)
