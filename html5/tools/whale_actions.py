"""座头鲸动作（由 build_whale_rig.py 调用，在 Blender 中把动作烘焙成 glTF 动画片段）

约定（Blender 坐标，Z 向上）：
  - 海面在 Z = 0（导出到 glTF 后为 y = 0）。
  - 鲸头朝 -Y，“向前游”= Y 减小；+X 为鲸鱼左侧。
  - 整体运动由 root 骨骼承担（根运动），以身体重心附近的脊柱点为转动中心。
  - 其余骨骼只做绕“静止姿势下的世界轴”的旋转：
      脊柱上下摆动 = 绕 X 轴（鲸鱼是背腹向摆尾，不是左右摆）
      胸鳍张开/弯曲 = 绕 Y 轴（体轴）
  - 1 个单位约等于 1 米（模型体长约 13.7）。

新增动作：仿照 breach() 写一个函数，在 ACTIONS 中登记即可。
"""
import math
import bpy
from mathutils import Matrix, Quaternion, Vector

FPS = 30
AX_X = Vector((1, 0, 0))   # 横轴：脊柱上下弯
AX_Y = Vector((0, 1, 0))   # 体轴：胸鳍张开、翻滚
AX_Z = Vector((0, 0, 1))   # 竖轴：脊柱左右弯


def hermite(keys, t):
    """分段三次 Hermite 插值（Catmull-Rom 式切线），keys = [(t, value 或 tuple), ...]"""
    ts = [k[0] for k in keys]
    vs = [k[1] if isinstance(k[1], (tuple, list)) else (k[1],) for k in keys]
    n = len(ts)
    if t <= ts[0]:
        out = vs[0]
    elif t >= ts[-1]:
        out = vs[-1]
    else:
        i = max(j for j in range(n - 1) if ts[j] <= t)
        h = ts[i + 1] - ts[i]
        s = (t - ts[i]) / h

        def tan(j):
            if j == 0 or j == n - 1:
                return [0.0] * len(vs[j])
            return [(a - b) / (ts[j + 1] - ts[j - 1]) for a, b in zip(vs[j + 1], vs[j - 1])]
        m0, m1 = tan(i), tan(i + 1)
        h00, h10, h01, h11 = 2*s**3 - 3*s**2 + 1, s**3 - 2*s**2 + s, -2*s**3 + 3*s**2, s**3 - s**2
        out = [h00 * p0 + h10 * h * a + h01 * p1 + h11 * h * b
               for p0, p1, a, b in zip(vs[i], vs[i + 1], m0, m1)]
    return out if len(out) > 1 else out[0]


def smoothstep(e0, e1, x):
    x = min(1.0, max(0.0, (x - e0) / (e1 - e0)))
    return x * x * (3 - 2 * x)


# ---------------------------------------------------------------- 跃身出海（breach）
# 时间轴（秒）：
#   0.0–2.0  水下加速上冲，两次有力的摆尾
#   2.0–3.1  头先出水，几乎竖直冲出，约 2/3 身体离开水面；同时绕体轴翻转，胸鳍向两侧张开
#   3.15–4.3 到达最高点后向一侧/后仰倒下，仰身侧身拍入水中（4.3 前后入水）
#   4.3–8.0  水下减速，翻回正面，转为水平滑行
BREACH_LEN = 8.0
# (t, (重心 Y, 重心 Z, 俯仰角°[抬头为正], 翻滚角°))
BREACH_PATH = [
    (0.0, (7.0, -10.0, 32, 0)),
    (1.2, (3.6, -6.0, 55, 0)),
    (2.0, (1.8, -1.8, 70, 10)),
    (2.6, (1.0, 3.0, 76, 45)),
    (3.15, (0.5, 4.6, 70, 90)),
    (3.75, (-0.1, 3.2, 45, 130)),
    (4.3, (-0.9, 0.2, 12, 165)),
    (4.9, (-2.2, -2.2, -6, 185)),
    (6.2, (-4.8, -3.6, -4, 280)),
    (8.0, (-8.5, -3.2, 0, 360)),
]
BREACH_STROKE = [(0, 0.05), (1.8, 0.055), (2.4, 0.0), (4.6, 0.0), (5.6, 0.02), (8, 0.015)]   # 摆尾幅度（每节）
BREACH_ARCH = [(0, 0), (2.2, 0), (3.1, 1.0), (3.9, 0.4), (4.4, -0.7), (5.2, 0), (8, 0)]     # 空中背弓 / 入水屈身
BREACH_FIN = [(0, -0.15), (1.8, -0.1), (2.6, 0.6), (3.2, 0.8), (4.0, 0.7), (4.45, 1.1), (5.3, 0.3), (6.5, 0), (8, 0)]
BREACH_FOLD = [(0, 0), (2.6, 0.15), (4.45, 0.35), (5.5, 0), (8, 0)]                       # 胸鳍整体弯曲（弧度）


def breach(t, ctx):
    """返回 (身体整体变换 4x4, {骨骼名: [(世界轴, 角度), ...]})"""
    y, z, pitch, roll = hermite(BREACH_PATH, t)
    body = (Matrix.Translation(Vector((0, y, z)))
            @ Matrix.Rotation(math.radians(-pitch), 4, 'X')      # 绕 X 转负角 = 抬头（头朝 -Y）
            @ Matrix.Rotation(math.radians(roll), 4, 'Y')        # 绕体轴翻滚
            @ Matrix.Translation(-ctx['com']))
    rots = {}
    spine = ctx['spine']
    amp = hermite(BREACH_STROKE, t)
    arch = hermite(BREACH_ARCH, t)
    w = 2 * math.pi * 0.8
    for i, name in enumerate(spine):
        u = i / (len(spine) - 1)
        stroke = amp * smoothstep(0.3, 0.75, u) * math.sin(w * t - 4.2 * u)
        bend = 0.012 * arch * smoothstep(0.25, 0.9, u)
        rots[name] = [(AX_X, stroke + bend)]
    flap = 0.12 * math.sin(2 * math.pi * 1.2 * t) * smoothstep(2.2, 2.6, t) * (1 - smoothstep(4.0, 4.4, t))
    spread = hermite(BREACH_FIN, t) + flap
    fold = hermite(BREACH_FOLD, t)
    for side, sg in (('L', -1), ('R', 1)):                       # 左鳍（+X）绕 Y 转负角 = 抬起
        rots[f'humerus_{side}'] = [(AX_Y, sg * spread)]
        parts = ctx['fin_parts'][side]
        for name in parts:
            rots[name] = [(AX_Y, sg * fold / 6)]
    return body, rots


# ---------------------------------------------------------------- 侧身急转（turn）
# 照实拍（海面下仰拍的座头鲸）：侧翻约 85°、外侧胸鳍高高扬起，身体朝背侧弯，在水平面里绕一圈（半径约 6 米），
# 再翻回正面，沿原来的方向接着游。绕圈的轨迹 = 原来的直线 + 偏移（前进 R·sinθ，侧向 R·(1 - cosθ)），
# θ 按 smootherstep 从 0 升到 2π：首尾的偏移、速度变化、转向都是 0，所以前后和直线游动无缝衔接。
# whale.html 在游弋的直道上随机插入同样的动作（TURN_* 的数值、包络两边相同）。
# 时间轴（秒）：0–2 直游；2–20 急转（约 2–7.4 侧翻、7.4–14.6 侧着绕圈、14.6–20 翻回）；20–22 直游
TURN_LEAD = 2.0          # 急转前后各直游的时间
TURN_T = 18.0            # 急转的时长
TURN_LEN = TURN_T + 2 * TURN_LEAD
TURN_R = 6.0             # 绕圈半径（米）
TURN_ROLL = 85.0         # 最大侧翻角（度）
TURN_FIN_UP = 0.75       # 外侧（上方）胸鳍额外抬起（弧度）
TURN_FIN_DOWN = 0.2      # 内侧胸鳍额外放低
TURN_FOLD = 0.2          # 胸鳍整体弯曲
TURN_V = 1.9             # 原来的游速（米/秒，约等于 whale.html 的游弋速度）
TURN_DEPTH = -7.0        # 重心深度
TURN_SIDE = 1            # +1 = 向左转（朝 +X），-1 = 向右转
TAIL_GAIN = 1.24         # 游弋时摆尾幅度的放大倍数（与 whale.html 相同）


def smootherstep(x):
    x = min(1.0, max(0.0, x))
    return x * x * x * (x * (6 * x - 15) + 10)


def turn_env(u):
    """侧翻、胸鳍的包络：先侧翻再转向，转完再翻回（u = 急转进度 0–1）"""
    return smoothstep(0, 0.3, u) * (1 - smoothstep(0.7, 1, u))


def turn_curve(u, v, R=TURN_R, T=TURN_T):
    """急转进度 u 时：(前进偏移, 侧向偏移, 相对航向 φ[0–2π，朝侧向为正], 合速度)；v = 原来的游速"""
    th = 2 * math.pi * smootherstep(u)
    uc = min(1.0, max(0.0, u))
    dth = 2 * math.pi * 30 * uc * uc * (1 - uc) ** 2 / T          # dθ/dt
    vf, vl = v + R * dth * math.cos(th), R * dth * math.sin(th)
    phi = math.atan2(vl, vf)
    if th > math.pi and phi <= 0:                                # 转过半圈以后接着往上数（末尾 sin 2π 是 -0，也算）
        phi += 2 * math.pi
    return R * math.sin(th), R * (1 - math.cos(th)), phi, math.hypot(vf, vl)


def turn_amp(amp, ratio):
    """游得快时摆尾幅度按速度比的 1.5 次方加大，平滑地封顶在 0.05"""
    return amp + (0.05 - amp) * math.tanh(amp * (ratio ** 1.5 - 1) / (0.05 - amp))


def turn(t, ctx):
    """返回 (身体整体变换 4x4, {骨骼名: [(世界轴, 角度), ...]})"""
    side, v = TURN_SIDE, TURN_V
    u = (t - TURN_LEAD) / TURN_T
    fwd, lat, phi, speed = turn_curve(u, v)
    h = 0.02
    dphi = (turn_curve(u + h / TURN_T, v)[2] - turn_curve(u - h / TURN_T, v)[2]) / (2 * h)
    env = turn_env(u)
    yaw_rate = side * dphi
    kappa = yaw_rate / speed                                     # 水平曲率（朝 +X 转为正）
    roll = math.radians(TURN_ROLL) * env                          # 朝弯道内侧侧翻（背朝弯道中心）
    # 原来的直线朝 -Y，镜头取景时让绕圈落在原点附近
    pos = Vector((-side * TURN_R + side * lat, v * (TURN_LEAD + TURN_T / 2 - t) - fwd, TURN_DEPTH))
    body = (Matrix.Translation(pos)
            @ Matrix.Rotation(side * phi, 4, 'Z')               # 航向：绕竖直轴，正角 = 朝 +X 转
            @ Matrix.Rotation(side * roll, 4, 'Y')              # 向左转（side = 1）时左侧（+X）朝下
            @ Matrix.Translation(-ctx['com']))
    # 脊柱：游弋时尾巴放直（与 whale.html 的 restTailCurl 相同）、上下摆尾（游得快时摆得大）；
    # 侧翻后水平的转弯落在背腹方向：身体朝背侧弯（尾巴“上翘”= 弯向弯道中心），其余的转弯仍是左右弯
    spine = ctx['spine']
    n = len(spine)
    amp = turn_amp(0.022, speed / v) * TAIL_GAIN
    turn_k = max(-1.0, min(1.0, -kappa * 14))                    # +1 = 右转（与 whale.html 的 turn 相同）
    bend_v = 0.35 * math.tanh(4 * abs(kappa) * math.sin(roll) / 0.35)     # 平滑地封顶在 0.35
    bend_h = -0.2 * turn_k * math.cos(roll)
    msum = sum(smoothstep(0.35, 0.8, i / (n - 1)) for i in range(n))
    phase = 2 * math.pi * 0.3 * t
    rots = {}
    for i, name in enumerate(spine):
        w = i / (n - 1)
        m = smoothstep(0.35, 0.8, w) / msum
        stroke = amp * smoothstep(0.3, 0.75, w) * math.sin(phase - 4.2 * w)
        rots[name] = [(AX_X, ctx['straighten'][i] + bend_v * m + stroke), (AX_Z, bend_h * m)]
    # 胸鳍：外侧（翻身后在上方）抬起、伸展，内侧放低；整体弯曲一点
    fold = TURN_FOLD * env
    for s, sg in (('L', -1), ('R', 1)):                          # 左鳍（+X）绕 Y 转负角 = 抬起
        outer = -sg * turn_k                                     # 右转时左鳍在外侧（与 whale.html 相同）
        extra = env * (TURN_FIN_UP if sg == side else -TURN_FIN_DOWN)    # 向左转时右鳍（R）在外侧
        spread = -0.1 + 0.22 * outer + 0.12 * abs(turn_k) + extra
        rots[f'humerus_{s}'] = [(AX_Y, sg * spread)]
        for name in ctx['fin_parts'][s]:
            rots[name] = [(AX_Y, sg * fold / 6)]
    return body, rots


# ---------------------------------------------------------------- 翻身（roll）
# 照实拍：沿直线照常向前游，同时以身体为轴整个翻转一圈（360°），中途腹部朝上。胸鳍：
#   先朝上翻起的一侧的胸鳍几乎垂直于身体伸出（微微向后顺着身体，远端带一点自然的弧度），像舵一样控制翻转的方向；
#   另一侧的胸鳍收拢、几乎贴着身体向后，不停地沿体侧上下滑动（像划桨），提供翻转身体的力量：
#   向下压时鳍面转平、上沿向内向下压，迎着水，看上去在用力往下压（整根鳍被水顶得微微向上弯）；
#   滑回来时整根鳍收回贴着身体、朝后，鳍面转到顺着体轴，侧边切开水流，不再横着挡水。
#   横着的胸鳍不是僵直的：从鳍根起四分之一处开始顺着胸围横向弯成一道弧（鳍尖朝腹部中线收），随身体的起伏一弯一弯（与摆尾同步），翻转时还被水压向翻转的反方向
#   （转得越快弯得越多）；鳍尖部位一直微微摆动（只有鳍尖，身体和鳍的其余部分不受影响）。
# 胸鳍先就位（约 1.4 秒），身体再翻；翻转角按 smootherstep 从 0 升到 360°，首尾的角速度为 0；
# 翻完姿势和开始时一样，胸鳍再回到游弋的位置，前后的游动无缝衔接。摆尾放轻一些，滑行着翻。
# whale.html 在游弋时随机插入同样的动作（ROLL_* 的数值、包络、胸鳍的方向两边相同）。
# 时间轴（秒）：0–2 直游；2–14 翻身（约 3.4–13 身体转一圈）；14–16 直游
ROLL_LEAD = 2.0          # 翻身前后各直游的时间
ROLL_T = 12.0            # 翻身的时长（含胸鳍就位、收回）
ROLL_LEN = ROLL_T + 2 * ROLL_LEAD
ROLL_SPIN = (0.12, 0.92)  # 身体翻转所占的进度区间
# 胸鳍指向（glTF 坐标、左鳍：+X 向外，+Y 向上，+Z 向头；右鳍 X 取反）。静止时约为 (0.78, -0.53, -0.33)
ROLL_FIN_PADDLE = (0.24, -0.3, -0.92)   # 贴着身体向后
ROLL_SCULL_F = 0.35      # 划水频率（赫兹）
# 划水的胸鳍照手掌划水（与 whale.html 的 ROLL 相同）：手背 = 黑色的背面，始终朝前；手心 = 白色的腹面，从不朝前
#   推水：鳍从外上方（SCULL_UP）绕一根固定的轴摆到下后方（SCULL_DOWN），白色的一面在前、正对着运动方向向后推水，整根鳍微微向后弯
#   收回：沿同一条路摆回去，同时绕鳍的长轴侧过来：白色朝着身体、鳍面顺着水流，侧边在前
# 坐标是 glTF 的（X 朝鲸鱼的左边、Y 朝上、Z 朝头；左鳍，右鳍 X 取反）
ROLL_SCULL_UP = (0.9, 0.15, 0.05)        # 推水开始：朝外伸出、略朝前
ROLL_SCULL_DOWN = (0.15, -0.45, -0.88)   # 推水结束：贴着身体朝后、朝下（两者相差约 90°）
ROLL_SCULL_FEATHER_W = 0.55              # 侧过来 feather = smootherstep((cos − m + W) / 2W)，推水时 0、收回时 1
ROLL_SCULL_FEATHER_LAG = 0.4             # m = −(LAG × (1 + sin) + LEAD × (1 − sin)) / 2：开始推水时推迟一点
ROLL_SCULL_FEATHER_LEAD = 0.6            # 推水快结束时提前一点
ROLL_SCULL_LOOP = 0.3                    # 鳍尖走扁椭圆、折返不停顿：d 朝上沿一侧（mg × A）偏 LOOP × cos(scull)：收回时抬起、推水时压低
ROLL_SCULL_TWIST = 0.8                   # 推水时鳍面绕长轴扭向后上方（增加向后推水的面积）：白色从正对运动方向转向 BACK 垂直于 d 的部分，
ROLL_SCULL_TWIST_IN = 0.5                # 转过夹角的 TWIST × smoothstep(0, TWIST_IN, p)：推水开始时不扭，前半程逐渐扭到位
ROLL_SCULL_BACK = (0.0, 0.5, -1.0)       # 向后、略朝上（glTF 坐标，左右相同）
ROLL_SCULL_EDGE = 0.5                    # 上沿领先：上沿一侧（尺骨、第 V 指，第 IV 指一半）绕摆动轴额外弯 EDGE × f(2p − 1)
ROLL_SCULL_EDGE_END = 0.3                # f(−1) = −1、f(1) = EDGE_END（二次式）：推水开始时弯向起点那边，结束时弯向终点那边（终点贴着身体，弯得少）
ROLL_SCULL_EDGE_W = {'ulna': 1, 'digit5_1': 0.7, 'digit5_2': 0.1, 'digit5_3': 0.1, 'digit5_4': 0.1, 'digit4_1': 0.35, 'digit4_2': 0.15}
ROLL_SCULL_WHITE_OFF = 0.2               # 收回时白色朝向 −mg × 体轴 × (d + mg × OFF × X)
ROLL_SCULL_LIFT = (0.0, 0.6, -0.8)       # 推水时鳍尖微微抬向的方向：向后上方（左右相同）
ROLL_SCULL_PRESS = 0.4                   # 鳍尖抬起的弯曲（推水中段最大，合计弧度；分摊到腕骨和第三指 8 节共 9 个关节）
# 横着的胸鳍从鳍根起 ROLL_ARC_FROM 处开始顺着胸围横向弯成一道弧（绕体轴，鳍尖朝腹部中线收；从那里到鳍尖曲率处处相同，合计的弧度如下）：
ROLL_ARC_FROM = 0.25     # 弧开始的位置（鳍根到鳍尖的比例；各节的占比由 build_whale_rig.py 的 fin_arc_weights 算好放在 ctx）
ROLL_LEAD_LAG = 0.35     # 横着的胸鳍整根落后于身体翻转的角度（转得最快时，弧度）
ROLL_LEAD_FLEX = 1.1     # 再弯成弧（转得最快时，合计弧度）
ROLL_LEAD_WAVE = 0.2     # 随身体的起伏弯曲（与摆尾同步的幅度）
ROLL_TIP_SWAY = 0.15     # 鳍尖摆动（只有鳍尖最后几节）：每节的幅度（弧度）
ROLL_TIP_F = 0.6         # 鳍尖摆动的频率（赫兹）
ROLL_TIP_LAG = 1.2       # 鳍尖摆动往鳍尖的相位落后（弧度）
ROLL_FOLD = 0.15         # 胸鳍整体弯曲
ROLL_STROKE = 0.4        # 摆尾幅度减小的比例（滑行着翻）
ROLL_SIDE = 1            # +1 = 向左侧翻（左侧 +X 先朝下，右鳍横在胸前），-1 = 向右


def roll_env(u):
    """胸鳍就位、摆尾放轻的包络（u = 翻身进度 0–1）"""
    return smoothstep(0, 0.12, u) * (1 - smoothstep(0.88, 1, u))


def roll_angle(u):
    """翻转角（弧度，0 → 2π）"""
    return 2 * math.pi * smootherstep((u - ROLL_SPIN[0]) / (ROLL_SPIN[1] - ROLL_SPIN[0]))


def roll_rate(u):
    """翻转的快慢 0–1（roll_angle 的导数除以最大值；smootherstep 的导数最大是 1.875）"""
    x = min(1.0, max(0.0, (u - ROLL_SPIN[0]) / (ROLL_SPIN[1] - ROLL_SPIN[0])))
    return 16 * x * x * (1 - x) * (1 - x)


def fin_reach(name):
    """胸鳍这一节离鳍根有多远：腕骨 0，每根指头的最后一节 1（名字形如 digit3_8_L）"""
    if not name.startswith('digit'):
        return 0.0
    d, i, s = name[5:].split('_')
    return int(i) / FIN_DIGIT_COUNT[d]


FIN_DIGIT_COUNT = {}   # 每根指头有几节（第一次翻身时从骨骼名里数出来）


def gl_to_b(x, y, z):
    """glTF 坐标（Y 向上、头朝 +Z）换到 Blender 坐标（Z 向上、头朝 -Y）"""
    return Vector((x, -z, y))


def roll(t, ctx):
    """返回 (身体整体变换 4x4, {骨骼名: [(世界轴, 角度), ...]})"""
    u = (t - ROLL_LEAD) / ROLL_T
    env = roll_env(u)
    pos = Vector((0, TURN_V * (ROLL_LEAD + ROLL_T / 2 - t), TURN_DEPTH))   # 沿 -Y 直游，翻身的中点在原点
    body = (Matrix.Translation(pos)
            @ Matrix.Rotation(ROLL_SIDE * roll_angle(u), 4, 'Y')   # 绕体轴翻转（side = 1 时左侧 +X 先朝下）
            @ Matrix.Translation(-ctx['com']))
    spine = ctx['spine']
    n = len(spine)
    amp = 0.022 * (1 - ROLL_STROKE * env) * TAIL_GAIN
    phase = 2 * math.pi * 0.3 * t
    rots = {}
    for i, name in enumerate(spine):
        w = i / (n - 1)
        stroke = amp * smoothstep(0.3, 0.75, w) * math.sin(phase - 4.2 * w)
        rots[name] = [(AX_X, ctx['straighten'][i] + stroke)]
    fold = ROLL_FOLD * env
    scull = 2 * math.pi * ROLL_SCULL_F * t
    tip = 2 * math.pi * ROLL_TIP_F * t
    if not FIN_DIGIT_COUNT:
        for name in ctx['fin_parts']['L']:
            if name.startswith('digit'):
                d, i, _ = name[5:].split('_')
                FIN_DIGIT_COUNT[d] = max(FIN_DIGIT_COUNT.get(d, 0), int(i))
    for s, sg in (('L', -1), ('R', 1)):                          # 左鳍（+X）绕 Y 转负角 = 抬起
        mg = -sg                                                 # whale.html 的左右号（左 = +1）
        lead = mg == -ROLL_SIDE
        r0 = ctx['fin_dir'][s]
        curl = None
        arc = sway = 0.0
        press = None
        edge = None
        if lead:
            # 横着的胸鳍不主动动作，保持游动时的姿势（张开 0.1）：身体翻动时被水拖住、跟不上，被带得横起来并微微弯曲
            # （与 whale.html 相同）。身体绕 Y 转 +ROLL_SIDE，鳍就相对身体转 −ROLL_SIDE（whale.html 的角度取反：Blender 的 Y = glTF 的 −Z）：
            # 整根鳍落后 ROLL_LEAD_LAG，再从鳍根起 ROLL_ARC_FROM 处弯成弧（每节分到 arc × 这一节在弧上的长度占比），都乘上翻转的快慢
            lst = [(AX_Y, sg * -0.1), (AX_Y, -env * ROLL_SIDE * ROLL_LEAD_LAG * roll_rate(u))]
            arc = -env * (ROLL_SIDE * ROLL_LEAD_FLEX * roll_rate(u) + ROLL_LEAD_WAVE * math.sin(phase - 1.2))
            sway = -ROLL_TIP_SWAY * env
            for n in (f'radius_{s}', f'ulna_{s}'):
                rots[n] = [(AX_Y, arc * ctx['fin_arc_w'][n])]
        else:
            r1 = gl_to_b(mg * ROLL_FIN_PADDLE[0], ROLL_FIN_PADDLE[1], ROLL_FIN_PADDLE[2]).normalized()
            ax = r0.cross(r1)
            lst = [(AX_Y, sg * -0.1 * (1 - env))]
            swing = env * math.acos(max(-1.0, min(1.0, r0.dot(r1))))
            if ax.length > 1e-6:
                lst.append((ax.normalized(), swing))
            # 划水一圈（scull 从 0 到 2π）：cos < 0 时推水（p 从 0 到 1：鳍从 SCULL_UP 摆到 SCULL_DOWN），cos > 0 时收回
            c, sn = math.cos(scull), math.sin(scull)
            p = (1 - sn) / 2
            s_up = gl_to_b(mg * ROLL_SCULL_UP[0], ROLL_SCULL_UP[1], ROLL_SCULL_UP[2]).normalized()
            s_dn = gl_to_b(mg * ROLL_SCULL_DOWN[0], ROLL_SCULL_DOWN[1], ROLL_SCULL_DOWN[2]).normalized()
            s_ax = s_up.cross(s_dn).normalized()                     # 摆动的轴（手腕）
            dd = Quaternion(s_ax, p * math.acos(max(-1.0, min(1.0, s_up.dot(s_dn))))) @ s_up   # 鳍的方向 d
            dd = Quaternion(dd.cross(mg * s_ax).normalized(), ROLL_SCULL_LOOP * c) @ dd     # 椭圆：收回时抬起、推水时压低
            # 白色一面的朝向：推水时 = 运动方向 A × d；收回时 = 朝身体、垂直于体轴（glTF 的 Z 在 Blender 里是 −Y）
            w_p = s_ax.cross(dd).normalized()
            bk = gl_to_b(*ROLL_SCULL_BACK).normalized()                 # 扭向后上方：白色（= w_p）绕 d 转向 BACK 垂直于 d 的部分
            bk = bk - bk.dot(dd) * dd
            if bk.length > 1e-3:
                bk.normalize()
                gam = math.atan2(w_p.cross(bk).dot(dd), w_p.dot(bk))
                w_p = Quaternion(dd, gam * ROLL_SCULL_TWIST * smoothstep(0, ROLL_SCULL_TWIST_IN, p)) @ w_p
            w_r = -mg * Vector((0.0, -1.0, 0.0)).cross(dd + mg * ROLL_SCULL_WHITE_OFF * Vector((1.0, 0.0, 0.0)))
            w_r = (w_r - w_r.dot(dd) * dd).normalized()
            fm = -(ROLL_SCULL_FEATHER_LAG * (1 + sn) + ROLL_SCULL_FEATHER_LEAD * (1 - sn)) / 2
            feather = smootherstep((c - fm + ROLL_SCULL_FEATHER_W) / (2 * ROLL_SCULL_FEATHER_W))
            beta = math.atan2(w_p.cross(w_r).dot(dd), w_p.dot(w_r))
            nn = -mg * (Quaternion(dd, feather * beta) @ w_p)        # 法线 n：白色在 −mg × n 一侧
            # 从现在的转动 D 转到目标：先把长轴转到 d，再绕 d 拧到法线 n；两步都乘上 env（拆成两步：一次转接近 180° 时转轴会换边）
            dq = Quaternion()
            for axis, ang in lst:
                dq = Quaternion(axis.normalized(), ang) @ dq
            d0 = (dq @ ctx['fin_blade'][s][1]).normalized()
            n0 = dq @ ctx['fin_blade'][s][0]
            q1 = d0.rotation_difference(dd)
            n1 = q1 @ n0
            tau = math.atan2(n1.cross(nn).dot(dd), n1.dot(nn))
            a1 = math.acos(max(-1.0, min(1.0, d0.dot(dd))))
            k1 = d0.cross(dd)
            if k1.length > 1e-6:
                k1.normalize()
                lst.append((k1, env * a1))
                d0 = Quaternion(k1, env * a1) @ d0
            lst.append((d0.normalized(), env * tau))
            # 推水：鳍尖微微向后上方抬起（远端的腕骨和指骨往 ROLL_SCULL_LIFT 弯，绕 d × LIFT；转轴换回静止姿势的方向）
            lift = gl_to_b(*ROLL_SCULL_LIFT).normalized()
            k = ctx['fin_blade'][s][1].rotation_difference(dd).inverted() @ dd.cross(lift).normalized()
            press = (k, ROLL_SCULL_PRESS * env * ((1 - c) / 2) ** 2 / 9)
            # 上沿领先：绕摆动轴弯（按肱骨现在完整的转动换回静止姿势的方向）
            x = 2 * p - 1
            e = ROLL_SCULL_EDGE * env * ((ROLL_SCULL_EDGE_END + 1) / 2 * x + (ROLL_SCULL_EDGE_END - 1) / 2 * x * x)
            dq = Quaternion()
            for axis, ang in lst:
                dq = Quaternion(axis.normalized(), ang) @ dq
            edge = ((dq.inverted() @ s_ax).normalized(), e)
            rots[f'ulna_{s}'] = [(edge[0], e * ROLL_SCULL_EDGE_W['ulna'])]
        rots[f'humerus_{s}'] = lst
        for name in ctx['fin_parts'][s]:
            f = fin_reach(name)
            # 鳍尖摆动只在每根指头的最后几节
            a = sg * fold / 6 + arc * ctx['fin_arc_w'][name] + sway * smoothstep(0.6, 1, f) * math.sin(tip - ROLL_TIP_LAG * f)
            rots[name] = [(AX_Y, a)] + ([curl] if curl else []) + ([press] if not lead else [])
            k = ROLL_SCULL_EDGE_W.get(name[:-2]) if edge else None
            if k:
                rots[name].append((edge[0], edge[1] * k))
    return body, rots


# ---------------------------------------------------------------- 睡眠（log，logging）
# 照实拍：鲸鱼在海面漂着休息，背部露出水面，像一根横躺的原木（log）。身体基本水平（略低头：模型静止时头比背高），
# 背部、背鳍露出水面，头部露出一点；尾巴停在游动时摆尾的最低处、自然下垂，胸鳍比游动时低 30°；
# 身体基本不动，随海浪轻轻起伏；隔一阵头部抬起一点、浮出换气。
# whale.html 每小时 29 分随机选中时连续睡 30 分钟（LOG_* 的数值、睡姿、起伏、换气两边相同；起游、漂回见 whale.html）。
# 时间轴（秒）：0–2 直游；2–26 滑行减速，同时上浮到海面（2–16），游姿渐变成睡姿；26–48 漂着睡，32–44 换一次气
LOG_LEAD = 2.0           # 睡前直游的时间
LOG_TD = 24.0            # 滑行减速的时间（前进 v·TD/2 米）
LOG_TR = 14.0            # 上浮到海面的时间
LOG_LEN = 48.0
LOG_FROM = -4.6          # 游弋的深度（重心 Z）
LOG_DEPTH = -0.65        # 睡眠时重心的深度：头顶露出约 0.47 米，背鳍约 0.46 米，背部约 0.26–0.34 米
LOG_PITCH = -6.0         # 低头（度）
LOG_FIN = math.radians(30)              # 胸鳍放低
LOG_PH_LOW = 2.6 - math.pi / 2          # 尾巴停在摆尾最低处时的相位（尾鳍高度 ≈ sin(相位 - 2.6)）
LOG_BOB = (0.07, 7.3, 0.04, 4.7)        # 随海浪起伏：(振幅 米, 周期 秒) × 2
LOG_PITCH_BOB = 0.6      # 俯仰随浪（度）
LOG_ROLL_BOB = 1.5       # 左右摇（度）
LOG_ROLL_P = 9.1
LOG_BREATH_T = 32.0      # 这一段里换气开始的时刻
LOG_BREATH_LEN = 12.0    # 换气：3.5 秒抬起、停 2.5 秒、6 秒落回
LOG_BREATH_UP = 0.3      # 换气时抬高（米）
LOG_BREATH_PITCH = 3.0   # 换气时抬头（度）
LOG_BLOW = 3.0           # 换气开始后几秒喷气（whale-rig.html 在这一刻放出水雾）


def log_breath(x):
    """换气的起落（x = 这次换气开始后的秒数）：0 → 1 → 0"""
    return smoothstep(0, 3.5, x) * (1 - smoothstep(6, LOG_BREATH_LEN, x))


def log_dist(t, v):
    """沿直线前进的距离：直游，再按 v·(1 - smoothstep) 减速到停"""
    if t <= LOG_LEAD:
        return v * t
    x = min(1.0, (t - LOG_LEAD) / LOG_TD)
    return v * LOG_LEAD + v * LOG_TD * (x - x ** 3 + x ** 4 / 2)


def log(t, ctx):
    """返回 (身体整体变换 4x4, {骨骼名: [(世界轴, 角度), ...]})"""
    v, h = TURN_V, 0.02
    k = smoothstep(LOG_LEAD, LOG_LEAD + LOG_TD, t)               # 游姿 → 睡姿
    zf = lambda tt: LOG_FROM + (LOG_DEPTH - LOG_FROM) * smoothstep(LOG_LEAD, LOG_LEAD + LOG_TR, tt)
    dz = (zf(t + h) - zf(t - h)) / (2 * h)
    du = (log_dist(t + h, v) - log_dist(t - h, v)) / (2 * h)
    b = log_breath(t - LOG_BREATH_T)
    b1, p1, b2, p2 = LOG_BOB
    wave = b1 * math.sin(2 * math.pi * t / p1) + b2 * math.sin(2 * math.pi * t / p2 + 1.3)
    pitch = (math.degrees(math.atan2(dz, max(du, 0.5)))
             + k * (LOG_PITCH + LOG_PITCH_BOB * math.sin(2 * math.pi * t / p1 + 1.2) + LOG_BREATH_PITCH * b))
    roll = -k * LOG_ROLL_BOB * math.sin(2 * math.pi * t / LOG_ROLL_P + 0.4)      # whale.html 的翻滚角取反（见 breach）
    # 沿 -Y 游，停在原点
    pos = Vector((0, log_dist(LOG_LEN, v) - log_dist(t, v), zf(t) + k * (wave + LOG_BREATH_UP * b)))
    body = (Matrix.Translation(pos)
            @ Matrix.Rotation(math.radians(-pitch), 4, 'X')
            @ Matrix.Rotation(math.radians(roll), 4, 'Y')
            @ Matrix.Translation(-ctx['com']))
    spine = ctx['spine']
    n = len(spine)
    amp = 0.022 * TAIL_GAIN
    phase = 2 * math.pi * 0.3 * t
    rots = {}
    for i, name in enumerate(spine):
        w = i / (n - 1)
        env = smoothstep(0.3, 0.75, w)
        stroke = (1 - k) * amp * env * math.sin(phase - 4.2 * w)
        droop = k * amp * env * math.sin(LOG_PH_LOW - 4.2 * w)    # 尾巴停在摆尾的最低处
        rots[name] = [(AX_X, ctx['straighten'][i] + stroke + droop)]
    for s, sg in (('L', -1), ('R', 1)):                          # 左鳍（+X）绕 Y 转负角 = 抬起
        rots[f'humerus_{s}'] = [(AX_Y, sg * (-0.1 - LOG_FIN * k))]
    return body, rots


# ---------------------------------------------------------------- 拍尾（lobtail，lobtailing）
# 照实拍：在海面喷一口气，头往下扎，背部斜着停在水里，尾柄拱出水面成一道弧，尾鳍从弧顶垂下，再弯着举出水面
# （实拍到这里结束）。拍击按常见的拍尾：尾鳍约 0.5 秒内平着砸在水面上，连拍三次。
# 拍尾时躯干（头、胸）的姿势不变，慢慢向前游，随浮力变化缓缓下沉；动作由胸椎末端以后的身体完成，分三段弯：
#   尾根（胸椎末端 – 腰椎 – 尾柄前段）负责举起、拍下；尾端（尾柄）滞后：举起时往下垂，拍下时被拖得向上翘，
#   落水后跟着弯下去，所以尾巴始终是弧形，不是一根直棍；尾鳍根部在拍下时被水和空气顶着，微微翘起。
# 躯干是尾巴的着力点，胸鳍是全身的着力点：胸鳍和尾巴同频、反向划动，像跷跷板的两端：
# 举尾时胸鳍向下压水，拍下时胸鳍向上抬，比尾巴早一点发力；鳍尖滞后弯曲。
# 下压是用力的一程，鳍面摊平推水；抬起是回程，鳍面先转到前缘朝上、顺着运动方向竖起来切水，减小阻力，到位后再放平。
# 时间轴（秒）：0–4 上浮换气；4–8 低头、拱起尾柄；约 10.0、13.8、17.6 拍击水面；19–25 下沉，恢复游动
LOB_LEN = 25.0
LOB_SLAPS = (10.0, 13.8, 17.6)
LOB_BLOW = 3.4           # 喷气的时刻（whale-rig.html 在这一刻放出水雾）
LOB_V = 1.1              # 拍尾时向前游的速度（米/秒）；前后是游弋的速度 TURN_V
# (t, (重心 Z, 俯仰角°[抬头为正]))；8–18.8 秒姿势不变，只下沉约 0.5 米
LOB_PATH = [(0.0, (-3.6, 8)), (1.5, (-2.0, 10)), (3.0, (-0.8, 4)), (4.2, (-0.7, -3)), (5.6, (-1.1, -14)),
            (7.0, (-1.65, -24)), (8.2, (-1.85, -26)), (10.0, (-1.9, -26)), (14.0, (-2.1, -26)),
            (17.8, (-2.35, -26)), (19.2, (-2.7, -24)), (21.5, (-4.0, -13)), (25.0, (-4.6, 0))]
# 尾根、尾端、尾鳍根部各自总的弯曲（弧度，抬尾为正）
LOB_ROOT = [(0.0, 0.0), (3.0, 0.0), (4.8, -0.05), (6.4, -0.12), (7.6, -0.05)]
LOB_TIP = [(0.0, 0.0), (3.0, 0.0), (4.8, -0.15), (6.4, -0.55), (7.6, -0.8)]
LOB_FLUKE = [(0.0, 0.0), (7.6, 0.0)]
LOB_FIN = [(0.0, -0.1), (4.0, -0.1), (6.0, 0.15), (7.6, 0.3)]      # 胸鳍的上下划动（弧度，抬起为正）
LOB_FIN_LAG = 0.16       # 鳍尖随划动速度反向弯曲的程度
LOB_FEATHER = [(0.0, 0.0), (7.6, 0.0)]    # 鳍面竖起的程度（0 摊平，1 竖起）
LOB_FEATHER_ANG = 1.15   # 竖起时前缘上转的角度（弧度）
for _s in LOB_SLAPS:
    LOB_ROOT += [(_s - 1.0, 0.64), (_s - 0.6, 0.66), (_s - 0.25, 0.14), (_s, -0.22), (_s + 0.35, -0.3), (_s + 1.3, -0.06)]
    LOB_TIP += [(_s - 1.5, -0.9), (_s - 0.7, -0.7), (_s - 0.35, 0.2), (_s - 0.15, 0.3), (_s, 0.0), (_s + 0.35, -0.5), (_s + 1.3, -0.8)]
    LOB_FLUKE += [(_s - 1.4, -0.12), (_s - 0.65, -0.05), (_s - 0.3, 0.32), (_s, 0.36), (_s + 0.3, 0.12), (_s + 0.9, 0.0)]
    LOB_FIN += [(_s - 0.95, -0.5), (_s - 0.65, -0.55), (_s - 0.1, 0.36), (_s + 0.25, 0.48), (_s + 1.2, 0.3)]
    LOB_FEATHER += [(_s - 0.95, 0.0), (_s - 0.5, 0.9), (_s - 0.3, 1.0), (_s - 0.1, 0.9), (_s + 0.4, 0.15), (_s + 0.8, 0.0)]
LOB_ROOT += [(21.0, -0.1), (22.5, 0.0), (25.0, 0.0)]
LOB_TIP += [(21.0, -0.2), (22.5, 0.0), (25.0, 0.0)]
LOB_FLUKE += [(25.0, 0.0)]
LOB_FEATHER += [(25.0, 0.0)]
LOB_FIN += [(20.5, -0.15), (22.0, -0.1), (25.0, -0.1)]


def lob_dist(t):
    """前进的距离（米）：游弋速度 → LOB_V → 游弋速度，对速度积分"""
    h, n = 0.01, int(round(t / 0.01))
    return sum(LOB_V + (TURN_V - LOB_V) * (1 - smoothstep(3.5, 8.0, x) + smoothstep(19.0, 24.0, x)) for x in ((k + 0.5) * h for k in range(n))) * h


def lob_weights(n, e0, e1, e2, e3):
    """一段脊柱的弯曲分配：e0–e1 渐入、e2–e3 渐出，总和为 1"""
    k = [smoothstep(e0, e1, i / (n - 1)) * (1 - smoothstep(e2, e3, i / (n - 1))) for i in range(n)]
    return [x / sum(k) for x in k]


def lobtail(t, ctx):
    """返回 (身体整体变换 4x4, {骨骼名: [(世界轴, 角度), ...]})"""
    z, pitch = hermite(LOB_PATH, t)
    y = lob_dist(LOB_SLAPS[1]) - lob_dist(t)                    # 沿 -Y 游，第二次拍击时在原点
    body = (Matrix.Translation(Vector((0, y, z)))
            @ Matrix.Rotation(math.radians(-pitch), 4, 'X')
            @ Matrix.Translation(-ctx['com']))
    spine = ctx['spine']
    n = len(spine)
    swim = (1 - smoothstep(2.5, 5.0, t)) + smoothstep(19.5, 22.0, t)      # 游动时才摆尾
    wr, wt = lob_weights(n, 0.30, 0.44, 0.54, 0.66), lob_weights(n, 0.54, 0.64, 0.72, 0.82)
    wf = lob_weights(n, 0.80, 0.84, 0.88, 0.94)
    root, tip, fluke = hermite(LOB_ROOT, t), hermite(LOB_TIP, t), hermite(LOB_FLUKE, t)
    phase = 2 * math.pi * 0.3 * t
    rots = {}
    for i, name in enumerate(spine):
        w = i / (n - 1)
        stroke = swim * 0.022 * TAIL_GAIN * smoothstep(0.3, 0.75, w) * math.sin(phase - 4.2 * w)
        rots[name] = [(AX_X, ctx['straighten'][i] + stroke + root * wr[i] + tip * wt[i] + fluke * wf[i])]
    # 胸鳍：和尾巴同频、反向划水
    fin = hermite(LOB_FIN, t)
    vel = (hermite(LOB_FIN, t + 0.05) - hermite(LOB_FIN, t - 0.05)) / 0.1
    vel = 2.2 * math.tanh(vel / 2.2)
    feather = LOB_FEATHER_ANG * hermite(LOB_FEATHER, t)
    for s, sg in (('L', -1), ('R', 1)):                          # 左鳍（+X）绕 Y 转负角 = 抬起；绕鳍的长轴转负角 = 前缘朝上
        rots[f'humerus_{s}'] = [(ctx['fin_dir'][s], sg * feather), (AX_Y, sg * fin)]
        for name in ctx['fin_parts'][s]:
            rots[name] = [(AX_Y, -sg * LOB_FIN_LAG * vel / 6)]
    return body, rots


ACTIONS = {
    'breach': (breach, BREACH_LEN),
    'turn': (turn, TURN_LEN),
    'roll': (roll, ROLL_LEN),
    'log': (log, LOG_LEN),
    'lobtail': (lobtail, LOB_LEN),
}


# ---------------------------------------------------------------- 烘焙
def bake_all(arm_ob, ctx, scene):
    """把 ACTIONS 中的每个动作逐帧烘焙成 Blender Action（导出为同名 glTF 动画片段）"""
    scene.render.fps = FPS
    bpy.context.view_layer.objects.active = arm_ob
    bpy.ops.object.mode_set(mode='POSE')
    pbs = arm_ob.pose.bones
    for pb in pbs:
        pb.rotation_mode = 'QUATERNION'
    rest_rot = {pb.name: pb.bone.matrix_local.to_3x3() for pb in pbs}
    root = pbs['root']
    root_rest = root.bone.matrix_local.copy()
    arm_ob.animation_data_create()
    made = []
    for act_name, (fn, length) in ACTIONS.items():
        action = bpy.data.actions.new(act_name)
        action.use_fake_user = True
        arm_ob.animation_data.action = action
        nframes = int(round(length * FPS))
        keyed = set()
        for f in range(nframes + 1):
            t = f / FPS
            body, rots = fn(t, ctx)
            for pb in pbs:
                pb.rotation_quaternion = Quaternion()
                pb.location = Vector()
            root.matrix = body @ root_rest
            root.keyframe_insert('location', frame=f, group='root')
            root.keyframe_insert('rotation_quaternion', frame=f, group='root')
            for name, lst in rots.items():
                q = Quaternion()
                for axis, ang in lst:
                    q = Quaternion((rest_rot[name].inverted() @ axis).normalized(), ang) @ q
                pbs[name].rotation_quaternion = q
                keyed.add(name)
            for name in keyed:
                pbs[name].keyframe_insert('rotation_quaternion', frame=f, group=name)
        action.frame_range = (0, nframes)
        made.append((act_name, length, nframes))
    for pb in pbs:
        pb.rotation_quaternion = Quaternion()
        pb.location = Vector()
    bpy.ops.object.mode_set(mode='OBJECT')
    return made
