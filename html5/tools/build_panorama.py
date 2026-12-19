#!/usr/bin/env python3
"""由编辑好的雪山全景照片生成背景贴图（env/ocean.js 用）：python3 html5/tools/build_panorama.py（需要 Pillow、numpy）

输入 textures/src/aialik-panorama-edited.jpg，输出：
  textures/aialik-panorama.jpg       整张背景：海平线拉平到同一行；左右两端、顶边渐变到共同的晴空，
                                     照片以外的天空直接接着用边缘的颜色，看不到接缝
  textures/aialik-panorama-land.jpg  同一张图的底部（山脉一条），分辨率高一倍：细节都在山上，天空不需要
  textures/aialik-panorama-mask.jpg  红 = 山（挡住日月星辰，按“地面”调色），绿 = 云（挡住星星）
下面的坐标都以“照片缩到 2576 像素宽”为单位；海平线、山脊线的折线是对着照片量的，换照片要重新量。
"""
from pathlib import Path
import numpy as np
from PIL import Image, ImageFilter

TEX = Path(__file__).resolve().parent.parent / 'textures'
W = 2576
OUT, SKY = 8192, 4096                       # 处理时（也是山脉一条）的宽度；整张背景的宽度
HORIZON, BELOW, BAND = 512, 12, 380         # 拉平后的海平线行、线下保留的行数；山脉一条从哪一行开始
EDGE, TOP = 260, 170                        # 左右两端、顶边渐变的宽度
SEAM = (1640, 1705)                         # 照片里天空的一道竖直明暗分界（编辑时留下的），见 fix_seam

# 岸线 / 海平线
WATER = [(0, 494.5), (250, 502), (400, 505.5), (650, 507), (870, 507), (1000, 505.5), (1250, 507), (1430, 507.5), (1600, 510), (1690, 519),
         (1800, 525), (2000, 525), (2160, 522.5), (2300, 521), (2575, 521)]
# 山脊线的大致位置，再在上下几行内找明暗变化最大的地方
RIDGE = [(0, 494), (250, 498), (330, 491), (390, 488), (420, 492), (450, 486), (500, 475), (540, 460), (600, 449), (650, 430), (695, 417),
         (750, 414), (800, 401), (830, 396), (850, 393), (870, 403), (890, 418), (920, 435), (950, 438), (970, 431), (985, 425), (1000, 427),
         (1050, 431), (1100, 438), (1150, 428), (1190, 416), (1205, 412), (1225, 424), (1240, 424), (1290, 446), (1350, 462), (1395, 449),
         (1430, 452), (1460, 446), (1530, 443), (1550, 442), (1600, 448), (1635, 450), (1655, 460), (1700, 470), (1725, 463), (1745, 470),
         (1770, 460), (1785, 447), (1810, 447), (1850, 454), (1900, 465), (1950, 477), (1980, 480), (2025, 486), (2050, 487), (2100, 494),
         (2150, 499), (2200, 501), (2270, 501), (2350, 506), (2400, 515), (2450, 520), (2575, 521)]


def smooth(a, b, x):
    t = np.clip((x - a) / (b - a), 0, 1)
    return (t * t * (3 - 2 * t)).astype(np.float32)


def blur1(a, sigma):
    """沿第 0 维高斯模糊，两端按边缘延伸"""
    r = int(sigma * 3) + 1; k = np.exp(-0.5 * (np.arange(-r, r + 1) / sigma) ** 2); k /= k.sum()
    p = np.concatenate([np.repeat(a[:1], r, 0), a, np.repeat(a[-1:], r, 0)])
    return np.stack([np.convolve(p[:, c], k, 'valid') for c in range(a.shape[1])], 1)


def find_ridge(small):
    """在折线上下 7 行内取一条连续、明暗变化最大的线"""
    xs = np.arange(W); guide = np.interp(xs, *zip(*RIDGE)).round().astype(int)
    lum = small @ [0.3, 0.59, 0.11]
    off = np.arange(-7, 8)
    gain = np.stack([np.abs(lum[guide + o + 1, xs] - lum[guide + o - 1, xs]) - 1.2 * abs(o) for o in off], 1)
    cost = gain[0].copy(); back = np.zeros((W, len(off)), int)
    for x in range(1, W):
        step = (guide[x] + off)[:, None] - (guide[x - 1] + off)[None, :]
        c = cost[None, :] - 3.0 * np.abs(step)
        back[x] = c.argmax(1); cost = c.max(1) + gain[x]
    k = int(cost.argmax()); ridge = np.zeros(W)
    for x in range(W - 1, -1, -1):
        ridge[x] = guide[x] + off[k]; k = back[x][k]
    return ridge


def seam_step(small):
    """分界两侧晴空的颜色差（逐行）：两侧各取最不像云的像素（红色最少的四分之一）"""
    def clear(a, b):
        p = small[:470, a:b]; n = (b - a) // 4
        i = np.argsort(p[..., 0], 1)[:, :n]
        return np.take_along_axis(p, i[..., None], 1).mean(1)
    d = clear(SEAM[1] + 5, SEAM[1] + 85) - clear(SEAM[0] - 85, SEAM[0] - 5)
    d[440:] = d[425:440].mean(0)                        # 再往下是山
    return blur1(d, 14)


def main():
    src = Image.open(TEX / 'src/aialik-panorama-edited.jpg').convert('RGB')
    h = round(src.height * W / src.width)
    small = np.asarray(src.resize((W, h), Image.LANCZOS)).astype(float)
    ridge, step = find_ridge(small), seam_step(small)

    s = OUT / W
    img = np.asarray(src.resize((OUT, round(h * s)), Image.LANCZOS)).astype(np.float32)
    x = (np.arange(OUT) + 0.5) / s                      # 每列在 2576 单位里的位置
    row = lambda n: (np.arange(n) + 0.5) / s
    rx = np.interp(x, np.arange(W) + 0.5, ridge)

    # 抹平天空的分界：把突变的一级换成很宽的渐变，只改山脊线以上
    y = row(len(img))
    d = np.stack([np.interp(y, np.arange(470) + 0.5, step[:, c]) for c in range(3)], 1).astype(np.float32)
    ramp = smooth(*SEAM, x) - smooth(1250, 2150, x)
    for j in range(len(img)):
        sky = np.clip((rx - y[j]) / 1.5 + 0.5, 0, 1).astype(np.float32)
        img[j] -= d[j] * (ramp * sky)[:, None]

    # 逐列上下平移，把海平线拉平（缓慢变化，看不出变形）
    H = round((HORIZON + BELOW) * s)
    dy = np.interp(x, np.arange(W), blur1(np.interp(np.arange(W), *zip(*WATER))[:, None], 18)[:, 0]) - HORIZON
    cols = np.arange(OUT); out = np.empty((H, OUT, 3), np.float32)
    for j in range(H):
        yy = np.clip(j + dy * s, 0, len(img) - 1.001); y0 = yy.astype(int); f = (yy - y0)[:, None].astype(np.float32)
        out[j] = img[y0, cols] * (1 - f) + img[y0 + 1, cols] * f
    img = out; y = row(H); rx = np.minimum(rx - dy, HORIZON)

    # 共同的晴空：两端各取一段按行平均，上下平滑；海平线以下单独算
    ends = (img[:, x < 60].mean(1) + img[:, x > W - 60].mean(1)) / 2
    n = round((HORIZON - 20) * s)                       # 再往下，左端有一条远处的暗色海岸，用上面的天空延伸
    top = blur1(ends[:n], 14 * s); slope = (top[-1] - top[-60]) / 59
    hz = round((HORIZON + 1) * s)
    gap = top[-1] + slope * np.arange(1, hz - n + 1)[:, None]
    sky = np.concatenate([top, gap, blur1(ends[hz + 3:], 2 * s)[[0] * 3 + list(range(H - hz - 3))]]).astype(np.float32)
    k = np.minimum(smooth(0, EDGE, x), smooth(0, EDGE, W - x))[None, :, None]
    img = sky[:, None, :] * (1 - k) + img * k
    k = smooth(0, TOP, y)[:, None, None]
    img = img[:8].mean((0, 1)) * (1 - k) + img * k

    full = Image.fromarray(np.clip(img + 0.5, 0, 255).astype(np.uint8))
    band = round(BAND * s)
    size = (SKY, round(H * SKY / OUT))
    full.resize(size, Image.LANCZOS).save(TEX / 'aialik-panorama.jpg', quality=80, optimize=True)
    full.crop((0, band, OUT, H)).save(TEX / 'aialik-panorama-land.jpg', quality=85, optimize=True)

    # 遮罩。云：比同一行的晴空更灰（饱和度低）
    m = (2048, round(H * 2048 / OUT))
    a = np.asarray(full.resize(m, Image.LANCZOS)).astype(float)
    my = (np.arange(m[1]) + 0.5) * W / 2048; mx = np.interp((np.arange(2048) + 0.5) * W / 2048, x, rx)
    sat = 1 - a.min(2) / np.maximum(a.max(2), 1)
    clear = np.percentile(sat, 75, axis=1)[:, None]
    land = np.clip((my[:, None] - mx[None, :]) * 2048 / W + 0.5, 0, 1)
    cloud = smooth(0.08, 0.4, (clear - sat) / clear) * (1 - smooth(440, 480, my))[:, None] * (1 - land)
    Image.fromarray((np.stack([land, cloud, land * 0], 2) * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(0.5)) \
        .save(TEX / 'aialik-panorama-mask.jpg', quality=70, optimize=True, subsampling=0)
    print('整张', size, '海平线在第 %.1f 行；山脉一条 %s，从整张高度的 %.5f 开始；顶边颜色' % (HORIZON * SKY / W, (OUT, H - band), band / H), img[0, 0].round())


main()
