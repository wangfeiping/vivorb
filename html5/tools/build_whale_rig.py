"""座头鲸解剖级骨骼绑定脚本（Blender 4.2）

用法：
  blender -b -P html5/tools/build_whale_rig.py -- \
      html5/models/humpback-whale.glb html5/models/humpback-whale-rigged.glb

做的事：
  1. 导入原始 GLB（合并 UV 接缝处的重复顶点，避免蒙皮后接缝开裂）
  2. 按网格实测尺寸 + 座头鲸真实骨骼比例生成骨架：
       椎骨 C7 T14 L10 Ca21（逐节），头骨，左右下颌骨，
       14 对肋骨、胸骨、骨盆残骨（不参与蒙皮，仅作解剖参考），
       胸鳍：肩胛骨 → 肱骨 → 桡骨 / 尺骨 → 腕骨 → 指骨 II–V（逐节）
     尾鳍、背鳍内部没有骨骼，不设骨头。
  3. 自动计算蒙皮权重（每顶点最多 4 根骨头）
  3b. 张嘴（whale_mouth.py）：沿唇线切开口缝，补上颚、口腔底、舌头、鲸须（两个新材质、程序贴图），
      重设下颌骨权重（最大张嘴约 60°），加喉囊形变目标 pouch
  4. 烘焙动作（定义见 whale_actions.py，例如 breach 跃身出海），导出为 glTF 动画片段
  5. 导出 GLB，并在每个关节节点 extras 中写入中文名、分组、骨尾坐标、是否参与蒙皮

骨骼命名用 _L / _R 后缀（不用 .L：three.js 加载 glTF 时会删除节点名中的“.”）。

坐标（Blender，Z 向上）：头朝 -Y，尾朝 +Y，+X 为鲸鱼左侧。
导出到 glTF 后：头朝 +Z，+X 仍为左侧，Y 向上。
"""
import bpy
import os
import sys
import json
import math
import struct
import numpy as np
from mathutils import Vector

argv = sys.argv[sys.argv.index('--') + 1:]
SRC, DST = argv[0], argv[1]

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=SRC, merge_vertices=True)
scene = bpy.context.scene
mesh_ob = [o for o in scene.objects if o.type == 'MESH'][0]
assert mesh_ob.matrix_world == mesh_ob.matrix_world.Identity(4), '网格对象应无变换'

V = np.empty(len(mesh_ob.data.vertices) * 3, np.float32)
mesh_ob.data.vertices.foreach_get('co', V)
V = V.reshape(-1, 3)
X, Y, Z = V.T
print(f'[rig] 顶点（合并后）: {len(V)}')

# ---------------------------------------------------------------- 体形测量
SNOUT_Y = float(Y.min())
NOTCH_Y = float(Y[np.abs(X) < 0.08].max())          # 尾鳍缺刻（中线最后端）
BODY_L = NOTCH_Y - SNOUT_Y
FIN_Y = (-3.3, -1.7)                                  # 胸鳍根部所在的 Y 区间（测量得）


def smooth(a, w):
    k = np.ones(w) / w
    pad = np.pad(a, w // 2, mode='edge')
    return np.convolve(pad, k, mode='valid')[:len(a)]


step = 0.1
centers = np.arange(SNOUT_Y + step / 2, NOTCH_Y, step)
stripe = V[np.abs(X) < 0.08]
zlo, zhi, hw = [], [], []
for c in centers:
    s = stripe[np.abs(stripe[:, 1] - c) < step / 2]
    zlo.append(s[:, 2].min() if len(s) else np.nan)
    zhi.append(s[:, 2].max() if len(s) else np.nan)
    if FIN_Y[0] <= c <= FIN_Y[1]:
        hw.append(np.nan)                             # 胸鳍根部附近不量宽度，后面插值
    else:
        b = V[(np.abs(Y - c) < step / 2) & (np.abs(X) < 1.6)]
        hw.append(np.abs(b[:, 0]).max() if len(b) else np.nan)


def fill(a):
    a = np.array(a, float)
    ok = ~np.isnan(a)
    return np.interp(np.arange(len(a)), np.flatnonzero(ok), a[ok])


zlo = smooth(fill(zlo), 7)
zhi = smooth(fill(zhi), 11)                           # 抹平背鳍的隆起
hw = smooth(fill(hw), 5)


def zmin(y): return float(np.interp(y, centers, zlo))
def zmax(y): return float(np.interp(y, centers, zhi))
def depth(y): return zmax(y) - zmin(y)
def halfw(y): return float(np.interp(y, centers, hw))
def frac_y(t): return SNOUT_Y + t * BODY_L


# 脊柱在体腔中的高度比例（自腹侧量起），随体长位置变化：胸部偏背侧，尾部居中
K_T = [0.00, 0.26, 0.35, 0.50, 0.65, 0.80, 0.92, 1.00]
K_V = [0.62, 0.62, 0.66, 0.65, 0.60, 0.55, 0.50, 0.50]


def spine_pt(y):
    t = (y - SNOUT_Y) / BODY_L
    return Vector((0.0, y, zmin(y) + float(np.interp(t, K_T, K_V)) * depth(y)))


# ---------------------------------------------------------------- 骨骼比例
# 座头鲸：颅骨约占体长 26%；颈椎 7 节极短（约 3%）；胸椎 14、腰椎 10 各约 20%；
# 尾椎 21 节占其余，前段大、进入尾鳍后迅速变小，末节止于尾鳍缺刻附近。
SKULL_F, CERV_F, THOR_F, LUMB_F = 0.26, 0.03, 0.20, 0.20


def split(total, weights):
    w = np.array(weights, float)
    return list(total * w / w.sum())


y = frac_y(SKULL_F)
Y_OCC = y
vert_defs = []                                        # (name, zh, group, y_head, y_tail)
for grp, zh, n, tot, wts in (
        ('cervical', '颈椎', 7, CERV_F * BODY_L, [1.2, 1, 1, 1, 1, 1, 1]),
        ('thoracic', '胸椎', 14, THOR_F * BODY_L, np.linspace(0.85, 1.1, 14)),
        ('lumbar', '腰椎', 10, LUMB_F * BODY_L, np.linspace(1.0, 1.1, 10)),
):
    prefix = {'cervical': 'C', 'thoracic': 'T', 'lumbar': 'L'}[grp]
    for i, ln in enumerate(split(tot, wts), 1):
        vert_defs.append((f'{prefix}{i}', f'{zh} {prefix}{i}', grp, y, y + ln))
        y += ln
CAUD_END = NOTCH_Y - 0.06
caud_w = [1.0 - 0.02 * i if i < 9 else 0.82 * 0.8 ** (i - 9) for i in range(21)]
for i, ln in enumerate(split(CAUD_END - y, caud_w), 1):
    vert_defs.append((f'Ca{i}', f'尾椎 Ca{i}', 'caudal', y, y + ln))
    y += ln
vert_defs[0] = ('C1', '寰椎 C1', 'cervical', *vert_defs[0][3:])
vert_defs[1] = ('C2', '枢椎 C2', 'cervical', *vert_defs[1][3:])

# ---------------------------------------------------------------- 建骨架
arm = bpy.data.armatures.new('whale_skeleton')
arm_ob = bpy.data.objects.new('humpback-whale-rig', arm)
scene.collection.objects.link(arm_ob)
bpy.context.view_layer.objects.active = arm_ob
bpy.ops.object.mode_set(mode='EDIT')
eb = arm.edit_bones
META = {}                                             # name -> extras
UP = Vector((0, 0, 1))


def bone(name, zh, group, head, tail, parent=None, connect=False, deform=True, roll_to=UP):
    b = eb.new(name)
    b.head, b.tail = Vector(head), Vector(tail)
    b.align_roll(roll_to)
    if parent:
        b.parent = eb[parent]
        b.use_connect = connect
    b.use_deform = deform
    META[name] = {'zh': zh, 'group': group, 'deform': deform}
    return b


bone('root', '根', 'root', (0, 0, 0), (0, -1, 0), deform=False)

prev = 'root'
for name, zh, grp, y0, y1 in vert_defs:
    bone(name, zh, grp, spine_pt(y0), spine_pt(y1), parent=prev, connect=prev != 'root')
    prev = name

# 头骨：枕髁 → 上颌吻端
occ = spine_pt(Y_OCC)
y_r = SNOUT_Y + 0.05
rostrum = Vector((0, y_r, zmin(y_r + 0.1) + 0.6 * depth(y_r + 0.1)))
bone('skull', '头骨', 'skull', occ, rostrum, parent='C1')

# 下颌骨（左右各一块）：颞下颌关节（枕髁前外侧）→ 下颌联合（吻端下方）
y_j = Y_OCC - 0.25
y_m = SNOUT_Y + 0.08
for side, sx, szh in (('L', 1, '左'), ('R', -1, '右')):
    j = Vector((sx * halfw(y_j) * 0.85, y_j, zmin(y_j) + 0.45 * depth(y_j)))
    m = Vector((sx * 0.08, y_m, zmin(y_m + 0.1) + 0.25 * depth(y_m + 0.1)))
    bone(f'mandible_{side}', f'{szh}下颌骨', 'mandible', j, m, parent='skull')

# 肋骨 14 对、胸骨、骨盆残骨：不参与蒙皮
for i in range(1, 15):
    tb = eb[f'T{i}']
    y0 = tb.head.y
    k = 0.55 - 0.25 * math.sin(math.pi * (i - 0.5) / 14)
    for side, sx, szh in (('L', 1, '左'), ('R', -1, '右')):
        h = tb.head + Vector((sx * 0.12, 0, -0.05))
        t = Vector((sx * halfw(y0 + 0.25) * 0.85, y0 + 0.25, zmin(y0 + 0.25) + k * depth(y0 + 0.25)))
        bone(f'rib{i}_{side}', f'{szh}第{i}肋骨', 'rib', h, t, parent=f'T{i}', deform=False,
             roll_to=Vector((0, 1, 0)))
y_s = eb['T1'].head.y
bone('sternum', '胸骨', 'sternum', (0, y_s, zmin(y_s) + 0.2 * depth(y_s)),
     (0, y_s + 0.3, zmin(y_s + 0.3) + 0.18 * depth(y_s + 0.3)), parent='T1', deform=False)
y_p = eb['L10'].tail.y - 0.3
for side, sx, szh in (('L', 1, '左'), ('R', -1, '右')):
    bone(f'pelvis_{side}', f'{szh}骨盆残骨', 'pelvis',
         (sx * 0.18, y_p, zmin(y_p) + 0.15 * depth(y_p)),
         (sx * 0.10, y_p + 0.35, zmin(y_p + 0.35) + 0.15 * depth(y_p + 0.35)),
         parent='L10', deform=False)

# ---------------------------------------------------------------- 胸鳍
# 以左胸鳍（+X）测量，右侧镜像。
F = V[(X > 1.4) & (Y > -3.4) & (Y < -0.5)]
root_band = V[(X > 1.25) & (X < 1.6) & (Y > FIN_Y[0]) & (Y < FIN_Y[1]) & (Z < 2.6)]
G = root_band.mean(0) + np.array([-0.3, 0, 0])        # 肩关节（盂窝）略在体壁内侧
tip = F[np.argmax(np.linalg.norm(F - G, axis=1))]
ax = (tip - G) / np.linalg.norm(tip - G)
FL = float(np.linalg.norm(tip - G))
s_all = (F - G) @ ax
nb = 24
edges = np.linspace(0, FL, nb + 1)
cl, wd = [], []
_, _, vt = np.linalg.svd(F - F.mean(0), full_matrices=False)
chord0 = vt[1] - ax * (vt[1] @ ax)
chord0 /= np.linalg.norm(chord0)
if chord0[1] > 0:                                     # 指向前缘（头部方向 -Y）
    chord0 = -chord0
for a, b in zip(edges[:-1], edges[1:]):
    p = F[(s_all >= a) & (s_all < b)]
    if len(p) < 5:
        cl.append(G + ax * (a + b) / 2); wd.append(np.nan); continue
    cl.append(p.mean(0))
    q = (p - p.mean(0)) @ chord0
    wd.append(np.percentile(q, 95) - np.percentile(q, 5))
cl = np.array(cl)
wd = fill(wd)
s_mid = (edges[:-1] + edges[1:]) / 2
cl = np.vstack([G, cl, tip])
s_cl = np.concatenate([[0], s_mid, [FL]])
for k in range(3):
    cl[1:-1, k] = smooth(cl[:, k], 3)[1:-1]
wd = np.concatenate([[wd[0]], wd, [0.05]])


def fin_pt(f, off=0.0):
    """胸鳍中线上相对长度 f 处的点，沿弦向偏移 off（占当地弦宽的比例，正为前缘）"""
    s = f * FL
    p = np.array([np.interp(s, s_cl, cl[:, k]) for k in range(3)])
    return p + chord0 * off * float(np.interp(s, s_cl, wd))


fin_normal = np.cross(ax, chord0)
HUM, FORE, CARP = 0.12, 0.40, 0.47
# 指骨（含掌骨）节数参照座头鲸胸鳍骨骼：II 3 节、III 8 节、IV 8 节、V 4 节
DIGITS = (('2', 'II', 0.28, 0.66, 3), ('3', 'III', 0.10, 0.985, 8),
          ('4', 'IV', -0.10, 0.92, 8), ('5', 'V', -0.28, 0.72, 4))


def mir(p, sx):
    return (sx * p[0], p[1], p[2])


for side, sx, szh in (('L', 1, '左'), ('R', -1, '右')):
    n = Vector(mir(fin_normal, sx))
    sc_head = Vector((G[0] - 0.15, G[1] - 0.15, G[2] + 0.85))
    bone(f'scapula_{side}', f'{szh}肩胛骨', 'scapula', mir(sc_head, sx), mir(G, sx), parent='T2', roll_to=n)
    bone(f'humerus_{side}', f'{szh}肱骨', 'humerus', mir(G, sx), mir(fin_pt(HUM), sx),
         parent=f'scapula_{side}', connect=True, roll_to=n)
    bone(f'radius_{side}', f'{szh}桡骨', 'forearm', mir(fin_pt(HUM, 0.12), sx), mir(fin_pt(FORE, 0.12), sx),
         parent=f'humerus_{side}', roll_to=n)
    bone(f'ulna_{side}', f'{szh}尺骨', 'forearm', mir(fin_pt(HUM, -0.12), sx), mir(fin_pt(FORE, -0.12), sx),
         parent=f'humerus_{side}', roll_to=n)
    bone(f'carpus_{side}', f'{szh}腕骨', 'carpus', mir(fin_pt(FORE), sx), mir(fin_pt(CARP), sx),
         parent=f'radius_{side}', roll_to=n)
    for d, roman, off, end, cnt in DIGITS:
        r = 0.88
        lens = np.array([r ** i for i in range(cnt)])
        fs = CARP + np.concatenate([[0], np.cumsum(lens)]) / lens.sum() * (end - CARP)
        par = f'carpus_{side}'
        for i in range(cnt):
            # 指骨越往鳍尖越向中线收拢（鳍尖变窄）
            o0 = off * (1 - 0.5 * (fs[i] - CARP) / (1 - CARP))
            o1 = off * (1 - 0.5 * (fs[i + 1] - CARP) / (1 - CARP))
            nm = f'digit{d}_{i + 1}_{side}'
            zh = f'{szh}第{roman}掌骨' if i == 0 else f'{szh}第{roman}指 第{i}节指骨'
            bone(nm, zh, 'digit', mir(fin_pt(fs[i], o0), sx), mir(fin_pt(fs[i + 1], o1), sx),
                 parent=par, connect=i > 0, roll_to=n)
            par = nm

tails = {b.name: tuple(b.tail) for b in eb}
bpy.ops.object.mode_set(mode='OBJECT')
n_def = sum(1 for m in META.values() if m['deform'])
print(f'[rig] 骨骼 {len(META)} 根，参与蒙皮 {n_def} 根')

# ---------------------------------------------------------------- 蒙皮
bpy.ops.object.select_all(action='DESELECT')
mesh_ob.select_set(True)
arm_ob.select_set(True)
bpy.context.view_layer.objects.active = arm_ob
bpy.ops.object.parent_set(type='ARMATURE_AUTO')

bpy.ops.object.select_all(action='DESELECT')
mesh_ob.select_set(True)
bpy.context.view_layer.objects.active = mesh_ob
# 张嘴：自动权重算完后切开口缝（切开的网格上热扩散权重会失败；拆开的顶点沿用原权重），
# 再补口腔内部、鲸须，重设下颌权重，加喉囊形变目标（见 whale_mouth.py）
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import whale_mouth  # noqa: E402

whale_mouth.finish(mesh_ob, whale_mouth.cut_lips(mesh_ob, SNOUT_Y))
bpy.ops.object.vertex_group_limit_total(group_select_mode='ALL', limit=4)
bpy.ops.object.vertex_group_normalize_all(group_select_mode='ALL', lock_active=False)

unweighted = sum(1 for v in mesh_ob.data.vertices if sum(g.weight for g in v.groups) < 1e-4)
print(f'[rig] 无权重顶点: {unweighted}')
used = {mesh_ob.vertex_groups[g.group].name for v in mesh_ob.data.vertices for g in v.groups if g.weight > 0.01}
print(f'[rig] 实际影响网格的骨骼: {len(used)} / {n_def}；未影响: '
      f'{sorted(n for n, m in META.items() if m["deform"] and n not in used)}')

# ---------------------------------------------------------------- 动作
import whale_actions  # noqa: E402



def tail_straighten(names):
    """每节尾椎把上翘的尾巴放直所需的转角（绕 X 轴，抬尾为正；与 whale.html 的 restTailCurl 相同）"""
    bl = arm_ob.data.bones
    P = [bl[n].head_local.copy() for n in names] + [bl[names[-1]].tail_local.copy()]
    ang = lambda a, b: math.atan2(b.z - a.z, b.y - a.y)            # 朝尾方向的线段相对水平的仰角
    out = [0.0] * len(names)
    i3, i14 = names.index('Ca3'), names.index('T14')
    prev = ang(P[i14], P[i3])
    for i in range(i3, len(names)):
        a = ang(P[i], P[i + 1])
        out[i] = prev - a
        prev = a
    return out



def fin_arc_weights(arm_ob, start):
    """各节在弧上的长度（鳍根起 start 以外的部分，沿鳍的长轴量）/ 弧的总长（桡骨 + 腕骨 + 第三指）。
    鳍根 = 肩胛骨末端，鳍尖 = 第三指末端；尺骨用桡骨的值（与 whale.html 的 finReach 相同）"""
    bs = arm_ob.data.bones
    out = {}
    for s in ('L', 'R'):
        g = bs[f'scapula_{s}'].tail_local
        axis = bs[f'digit3_8_{s}'].tail_local - g
        fl = axis.length
        axis = axis.normalized()
        s0 = start * fl

        def on_arc(n):
            b = bs[n]
            return max(0.0, (b.tail_local - g).dot(axis) - max((b.head_local - g).dot(axis), s0))
        names = [n for n, m in META.items() if n.endswith('_' + s) and m['group'] in ('carpus', 'digit')]
        chain = [f'radius_{s}', f'carpus_{s}'] + [n for n in names if n.startswith('digit3_')]
        total = sum(on_arc(n) for n in chain)
        for n in names + [f'radius_{s}']:
            out[n] = on_arc(n) / total
        out[f'ulna_{s}'] = out[f'radius_{s}']
    return out



def fin_blade(arm_ob, s):
    """鳍面法线 n = 弦（第二指 → 第五指，鳍中段）× 长轴 d（腕骨 → 第三指第 6 节），都是单位向量"""
    bs = arm_ob.data.bones
    d = (bs[f'digit3_6_{s}'].head_local - bs[f'carpus_{s}'].head_local).normalized()
    n = (bs[f'digit2_2_{s}'].head_local - bs[f'digit5_2_{s}'].head_local).cross(d).normalized()
    return n, d


ctx = {
    'com': spine_pt(frac_y(0.40)),                    # 转动中心：重心附近的脊柱点
    'spine': [d[0] for d in vert_defs],               # C1 … Ca21
    'straighten': tail_straighten([d[0] for d in vert_defs]),
    # 胸鳍的长轴方向（静止姿势：肩胛骨末端 → 第三指尖，单位向量；与 whale.html 的 finAxis 相同）
    'fin_dir': {s: (arm_ob.data.bones[f'digit3_8_{s}'].tail_local - arm_ob.data.bones[f'scapula_{s}'].tail_local).normalized()
                for s in ('L', 'R')},
    'fin_parts': {s: [n for n, m in META.items() if n.endswith('_' + s) and m['group'] in ('carpus', 'digit')]
                  for s in ('L', 'R')},
    # 翻身时横着的胸鳍弯成弧：各节（前臂、腕骨、指骨）在弧上的长度占比（见 fin_arc_weights）
    'fin_arc_w': fin_arc_weights(arm_ob, whale_actions.ROLL_ARC_FROM),
    # 静止姿势下胸鳍的鳍面法线和长轴（翻身时划水的胸鳍绕自己的长轴转要用长轴；与 whale.html 的 finLong 相同）
    'fin_blade': {s: fin_blade(arm_ob, s) for s in ('L', 'R')},
}
actions = whale_actions.bake_all(arm_ob, ctx, scene)
for name, length, nf in actions:
    print(f'[rig] 动作 {name}: {length:.1f} 秒，{nf} 帧 @ {whale_actions.FPS} fps')

# ---------------------------------------------------------------- 导出
bpy.ops.export_scene.gltf(
    filepath=DST, export_format='GLB', export_yup=True,
    export_skins=True, export_def_bones=False,
    export_animations=True, export_animation_mode='ACTIONS', export_force_sampling=True,
    export_image_format='AUTO', export_extras=False,
)


# 写入 extras：中文名、分组、是否参与蒙皮、骨尾坐标（glTF 模型空间，静止姿势）
def to_gltf(p):
    return [round(p[0], 5), round(p[2], 5), round(-p[1], 5)]


with open(DST, 'rb') as f:
    data = f.read()
jlen = struct.unpack('<I', data[12:16])[0]
gj = json.loads(data[20:20 + jlen])
rest = data[20 + jlen:]
for node in gj['nodes']:
    m = META.get(node.get('name'))
    if m:
        node['extras'] = {**m, 'tail': to_gltf(tails[node['name']])}
gj['asset']['extras'] = {
    'model_source': 'Grab3D "Humpback Whale" https://grab3d.com/models/animals/humpback-whale/ (CC0 1.0)',
    'rig': 'html5/tools/build_whale_rig.py — anatomical humpback skeleton (C7 T14 L10 Ca21)',
    'actions': {name: {'duration': length, 'fps': whale_actions.FPS, 'water_level_y': 0.0}
                for name, length, _ in actions},
}
js = json.dumps(gj, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
js += b' ' * (-len(js) % 4)
out = struct.pack('<III', 0x46546C67, 2, 12 + 8 + len(js) + len(rest)) + struct.pack('<II', len(js), 0x4E4F534A) + js + rest
with open(DST, 'wb') as f:
    f.write(out)
print(f'[rig] 已导出 {DST}（{len(out) / 1048576:.1f} MB）')
