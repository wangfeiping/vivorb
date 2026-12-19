// 沙丁鱼鱼群：GPU 实例化渲染（LOD1 / LOD2 两级，可选加 LOD3 成三级）+ CPU 群体行为模拟。
//
// 约定：与座头鲸场景一致，1 单位 = 1 米，海面在 y = 0；鱼头朝模型的 +Z。
// 用法：
//   const school = new SardineSchool({ count: 1000, center: new THREE.Vector3(0, -6, 0) });
//   await school.load('./models/sardine-fish-lod.glb');
//   scene.add(school.object);
//   每帧：school.setPredators([{ position, velocity, radius }, ...]);  // 可选：鲸鱼、海豚等
//         school.update(dt, camera);
//   school.spawn(center, heading)       在 center 处重新放满 capacity 条鱼，朝 heading 游
//   school.travelTo(point, speed)       整群以 speed（米/秒）快速游到 point，到了以后在那里巡游（point 成为新的中心）
//   school.lod3 = true; school.lod3Distance = 12   三级：近于 lodDistance 用 LOD1，到 lod3Distance 用 LOD2，再远用 LOD3
//   school.removeFish(i)                去掉第 i 条鱼（被吃掉）；count 是还活着的鱼数，最后一条鱼换到 i 的位置
//
// 运动形态（见 mode）：
//   cruise  巡游：方向一致、间距约 0.5–1 个体长，整群跟着缓慢移动的目标点转向，像一条带子
//   ball    鱼球：受惊后收拢成球，绕竖直轴打转，个体朝向更乱
//   auto    自动：平时巡游，被攻击后结成鱼球，平静一段时间后散开恢复巡游
// 任何形态下，捕食者靠近时：近处的鱼急转逃开（身体弯成 C 形、摆尾加快），
// 惊慌沿邻居传开，捕食者经过的地方让出空洞；转弯时鱼体侧倾，侧身的银光随之闪烁。
//
// 游动动作：不用骨骼，在顶点着色器里按体轴位置重现 sardine-rig.html 的身体波动
// （头部几乎不摆、往后幅度增大、波从头传到尾），转弯时身体弯成 C 形。
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const TAU = Math.PI * 2;

// ------------------------------------------------------------ 着色器：身体波动
// aSwim = (相位, 摆幅, 弯曲, 0)。横向位移 lat(u)，u 为从吻端（0）到尾鳍末端（1）的体长位置。
const SWIM_HEAD = /* glsl */`
attribute vec4 aSwim;
uniform float uLen;
uniform float uZHead;
float fishLat(float u, vec4 s) {
  float env = 0.03 + u * u;                                   // 头部几乎不摆，越往后越大
  float wave = s.y * 0.085 * uLen * env * sin(s.x - 5.34 * u); // 波长约 1.2 个体长，从头传到尾
  float head = -s.y * 0.012 * uLen * (1.0 - u) * sin(s.x + 0.6); // 头部轻微反向摆动
  float bend = s.z * 0.5 * uLen * u * u;                      // 转弯：C 形弯曲
  return wave + head + bend;
}
`;
const SWIM_NORMAL = /* glsl */`
#include <beginnormal_vertex>
float fishU = clamp((uZHead - position.z) / uLen, 0.0, 1.0);
float fishU0 = max(fishU - 0.02, 0.0), fishU1 = min(fishU + 0.02, 1.0);
float fishSlope = (fishLat(fishU1, aSwim) - fishLat(fishU0, aSwim)) / (-(fishU1 - fishU0) * uLen); // d lat / d z
float fishAng = atan(fishSlope);
float fishC = cos(fishAng), fishS = sin(fishAng);
objectNormal = vec3(objectNormal.x * fishC + objectNormal.z * fishS, objectNormal.y,
                    -objectNormal.x * fishS + objectNormal.z * fishC);
`;
const SWIM_VERTEX = /* glsl */`
#include <begin_vertex>
transformed.x = position.x * fishC + fishLat(fishU, aSwim);
transformed.z = position.z - position.x * fishS;
`;

function patchSwimMaterial(mat, len, zHead, tint) {
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uLen = { value: len };
    sh.uniforms.uZHead = { value: zHead };
    sh.vertexShader = SWIM_HEAD + sh.vertexShader
      .replace('#include <beginnormal_vertex>', SWIM_NORMAL)
      .replace('#include <begin_vertex>', SWIM_VERTEX);
    mat.userData.shader = sh;
  };
  mat.customProgramCacheKey = () => 'sardine-swim';
  mat.userData.tint = tint;
  return mat;
}

// ------------------------------------------------------------ 群体
// snapshot / restore 用：每条鱼的状态 [数组名, 每条鱼几个数]，整群的位置和方向
const FISH_STATE = [['pos', 3], ['vel', 3], ['fwd', 3], ['phase', 1], ['amp', 1], ['bend', 1], ['roll', 1], ['fear', 1], ['startle', 1], ['seed', 1]];
const GROUP_STATE = ['center', 'heading', '_target', '_ballCenter', '_centroid'];

export class SardineSchool {
  constructor(opts = {}) {
    this.capacity = opts.count ?? 1000;                 // 最多的鱼数（实例缓冲区的大小）
    this.count = this.capacity;                         // 还活着的鱼数（被吃掉的鱼从数组末尾移走）
    this.heading = (opts.heading ?? new THREE.Vector3(1, 0, 0)).clone().normalize();
    this.wander = opts.wander ?? 1;                     // 巡游路线（8 字形）的大小倍数
    this.travel = null;                                 // { target, speed }：正在快速游向某处
    this.fishLength = opts.fishLength ?? 0.2;           // 真实沙丁鱼约 15–25 cm
    this.center = (opts.center ?? new THREE.Vector3(0, -6, 0)).clone();
    this.mode = opts.mode ?? 'auto';                    // 'auto' | 'cruise' | 'ball'
    this.lodDistance = opts.lodDistance ?? 4;           // 近于此距离用 LOD1，远处用 LOD2（米）
    this.lod3 = opts.lod3 ?? false;                     // 三级：远于 lod3Distance 的鱼改用 LOD3（20 面）
    this.lod3Distance = opts.lod3Distance ?? 12;
    this.surfaceY = opts.surfaceY ?? 0;
    this.object = new THREE.Group();
    this.object.name = 'sardine-school';
    this.predators = [];
    this.state = 'cruise';                              // 自动模式下当前的形态
    this.calmTime = 999;                                // 距上次受到攻击的秒数
    this.time = 0;
    this.stats = { lod1: 0, lod2: 0, lod3: 0, tris: 0, simMs: 0 };
    this.debugLodColors = false;
    this._target = this.center.clone();
    this._ballCenter = this.center.clone();
    this._centroid = this.center.clone();
    this._mig = new THREE.Vector3(1, 0, 0);
    // 巡游时鱼群的大小随数量等比：每条鱼约占 (0.7 个体长)³ 的水体；
    // 外形是沿前进方向拉长、上下扁的椭球（长 : 宽 : 高 = 1.8 : 1 : 0.55），这里是"宽"方向的半轴
    this.cruiseSpacing = opts.cruiseSpacing ?? 0.7;
  }

  async load(url) {
    const gltf = await new GLTFLoader().loadAsync(url);
    gltf.scene.updateMatrixWorld(true);
    const src = {};
    gltf.scene.traverse((o) => { if (o.isMesh) src[o.name] = o; });
    this.meshes = [];
    for (const [name, tint] of [['sardine_LOD1', 0x66ff88], ['sardine_LOD2', 0xff8866], ['sardine_LOD3', 0x66aaff]]) {
      const m = src[name];
      if (!m && name === 'sardine_LOD3') continue;     // 没有 LOD3 的模型只能用两级
      if (!m) throw new Error(`模型里没有 ${name}`);
      const g = m.geometry.clone();
      g.deleteAttribute('skinIndex');
      g.deleteAttribute('skinWeight');
      g.applyMatrix4(m.matrixWorld);
      g.computeBoundingBox();
      const bb = g.boundingBox;
      const s = this.fishLength / (bb.max.z - bb.min.z);
      const c = bb.getCenter(new THREE.Vector3());
      g.translate(-c.x, -c.y, -c.z);
      g.scale(s, s, s);
      g.computeBoundingBox();
      const swim = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity * 4), 4);
      swim.setUsage(THREE.DynamicDrawUsage);
      g.setAttribute('aSwim', swim);
      const mat = patchSwimMaterial(m.material.clone(), this.fishLength, g.boundingBox.max.z, tint);
      const mesh = new THREE.InstancedMesh(g, mat, this.capacity);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.frustumCulled = false;                       // 实例分布在整群范围内，自己不做整体剔除
      mesh.name = name;
      mesh.userData.tris = (g.index ? g.index.count : g.attributes.position.count) / 3;
      this.object.add(mesh);
      this.meshes.push(mesh);
    }
    this._initFish();
    return this;
  }

  setLodColors(on) {
    this.debugLodColors = on;
    for (const m of this.meshes) {
      const mat = m.material;
      if (on) { mat.userData.savedColor ??= mat.color.clone(); mat.color.set(mat.userData.tint); }
      else if (mat.userData.savedColor) mat.color.copy(mat.userData.savedColor);
    }
  }

  // 捕食者：[{ position: Vector3, velocity: Vector3, radius: 米 }]。鲸鱼可以传几段身体上的点。
  setPredators(list) { this.predators = list || []; }

  // 在 center 处重新放满鱼，朝 heading 游；形态回到平静的巡游
  spawn(center, heading) {
    this.center.copy(center);
    if (heading) this.heading.copy(heading).normalize();
    this.count = this.capacity;
    this.travel = null;
    this.state = 'cruise'; this.calmTime = 999; this.time = 0;
    this._target.copy(this.center); this._centroid.copy(this.center); this._ballCenter.copy(this.center);
    this._initFish();
  }

  // 整群以 speed 米/秒游到 point（途中保持巡游的队形），到达后以 point 为中心巡游
  travelTo(point, speed) {
    this.center.copy(point);
    this.travel = { target: point.clone(), speed };
  }

  // 去掉第 i 条鱼：最后一条活着的鱼搬到 i
  removeFish(i) {
    const j = --this.count;
    if (i === j || j < 0) { this.count = Math.max(this.count, 0); return; }
    for (const a of [this.pos, this.vel, this.acc, this.fwd]) { a[i * 3] = a[j * 3]; a[i * 3 + 1] = a[j * 3 + 1]; a[i * 3 + 2] = a[j * 3 + 2]; }
    for (const a of [this.phase, this.amp, this.bend, this.roll, this.fear, this.fear2, this.startle, this.seed, this.lod]) a[i] = a[j];
  }

  // 整群鱼现在的状态（可以转成 JSON），restore 后接着游；两边的 capacity、fishLength 要相同
  snapshot() {
    const fish = {};
    for (const [k, size] of FISH_STATE) {
      const b = new Uint8Array(this[k].buffer, 0, this.count * size * 4);
      let s = '';
      for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
      fish[k] = btoa(s);
    }
    const t = this.travel;
    return { count: this.count, fish, state: this.state, calmTime: this.calmTime, time: this.time,
      travel: t && { target: t.target.toArray(), speed: t.speed, t: t.t, limit: t.limit },
      at: Object.fromEntries(GROUP_STATE.map((k) => [k, this[k].toArray()])) };
  }
  restore(s) {
    this.count = Math.min(s.count, this.capacity);
    for (const [k, size] of FISH_STATE) {
      const b = Uint8Array.from(atob(s.fish[k]), (c) => c.charCodeAt(0));
      this[k].set(new Float32Array(b.buffer).subarray(0, this.count * size));
    }
    this.state = s.state; this.calmTime = s.calmTime; this.time = s.time;
    for (const k of GROUP_STATE) this[k].fromArray(s.at[k]);
    this.travel = s.travel && { ...s.travel, target: new THREE.Vector3().fromArray(s.travel.target) };
  }

  // ---------------------------------------------------------- 初始化
  _initFish() {
    const n = this.capacity, L = this.fishLength;
    this.pos = new Float32Array(n * 3);
    this.vel = new Float32Array(n * 3);
    this.acc = new Float32Array(n * 3);
    this.phase = new Float32Array(n);
    this.amp = new Float32Array(n);
    this.bend = new Float32Array(n);
    this.roll = new Float32Array(n);
    this.fear = new Float32Array(n);
    this.fear2 = new Float32Array(n);
    this.startle = new Float32Array(n);                 // 急转剩余时间（秒）
    this.seed = new Float32Array(n);
    this.lod = new Uint8Array(n);
    this.fwd = new Float32Array(n * 3);                 // 上一帧的朝向，用于求转向角速度
    const r = 0.45 * Math.cbrt(n) * 0.7 * L * 1.6;      // 初始散布半径
    // 沿 heading 拉长的椭球里随机散布，都朝 heading 游
    const hd = this.heading, hh = Math.hypot(hd.x, hd.z) || 1, hx = hd.x / hh, hz = hd.z / hh;
    for (let i = 0; i < n; i++) {
      const a = Math.random() * TAU, b = Math.acos(2 * Math.random() - 1), rr = r * Math.cbrt(Math.random());
      const along = rr * Math.sin(b) * Math.cos(a) * 1.6, side = rr * Math.sin(b) * Math.sin(a);
      this.pos[i * 3] = this.center.x + along * hx - side * hz;
      this.pos[i * 3 + 1] = this.center.y + rr * Math.cos(b) * 0.6;
      this.pos[i * 3 + 2] = this.center.z + along * hz + side * hx;
      const v0 = 2 * L * (1 + 0.1 * Math.random());
      this.vel[i * 3] = hd.x * v0; this.vel[i * 3 + 1] = hd.y * v0; this.vel[i * 3 + 2] = hd.z * v0;
      this.fwd[i * 3] = hd.x; this.fwd[i * 3 + 1] = hd.y; this.fwd[i * 3 + 2] = hd.z;
      this.startle[i] = 0; this.fear[i] = 0; this.fear2[i] = 0; this.bend[i] = 0; this.roll[i] = 0; this.lod[i] = 0;
      this.phase[i] = Math.random() * TAU;
      this.amp[i] = 1;
      this.seed[i] = Math.random() * 1000;
    }
    // 空间网格（哈希表）：格子边长 = 感知半径
    // 感知邻居的半径（也是网格格子边长）：格子小，先找到的 10 条邻居基本就是最近的，
    // 分离才不会漏掉贴身的鱼（格子太大时鱼越多挤得越紧）
    this.R = 1.5 * L;
    this.maxNeighbors = 10;                              // 每条鱼最多参考的邻居数（真实鱼群也只看身边几条）
    // 邻格按离中心由近到远排序：先找本格，再找面相邻、棱相邻、角相邻的格子，找够邻居就停
    this.offsets = [];
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) this.offsets.push([dx, dy, dz]);
    this.offsets.sort((a, b) => (a[0] ** 2 + a[1] ** 2 + a[2] ** 2) - (b[0] ** 2 + b[1] ** 2 + b[2] ** 2));
    this.tableSize = 8192;
    this.cellCount = new Int32Array(this.tableSize + 1);
    this.cellItems = new Int32Array(n);
    this.cellOf = new Int32Array(n);
  }

  _hash(ix, iy, iz) {
    return (((ix * 73856093) ^ (iy * 19349663) ^ (iz * 83492791)) >>> 0) & (this.tableSize - 1);
  }

  _buildGrid() {
    const n = this.count, inv = 1 / this.R, cnt = this.cellCount;
    cnt.fill(0);
    for (let i = 0; i < n; i++) {
      const h = this._hash(Math.floor(this.pos[i * 3] * inv), Math.floor(this.pos[i * 3 + 1] * inv), Math.floor(this.pos[i * 3 + 2] * inv));
      this.cellOf[i] = h;
      cnt[h + 1]++;
    }
    for (let k = 0; k < this.tableSize; k++) cnt[k + 1] += cnt[k];
    const fill = this._fill || (this._fill = new Int32Array(this.tableSize));
    fill.set(cnt.subarray(0, this.tableSize));
    for (let i = 0; i < n; i++) this.cellItems[fill[this.cellOf[i]]++] = i;
  }

  // ---------------------------------------------------------- 每帧
  update(dt, camera) {
    if (!this.meshes) return;
    if (this.count <= 0) { for (const m of this.meshes) m.count = 0; this.stats.lod1 = this.stats.lod2 = this.stats.lod3 = this.stats.tris = 0; return; }
    const t0 = performance.now();
    dt = Math.min(dt, 0.1);
    // 每步不超过 1/45 秒；一帧最多 3 步（帧率太低时宁可模拟变慢，也不让计算越积越多）
    let steps = Math.min(3, Math.ceil(dt / (1 / 45)));
    const h = Math.min(dt / steps, 1 / 30);
    while (steps--) this._step(h);
    this.stats.simMs = performance.now() - t0;
    this._writeInstances(camera);
  }

  _updateGoals(dt) {
    const L = this.fishLength, c = this.center;
    this.time += dt;
    this.calmTime += dt;
    // 鱼群重心
    let sx = 0, sy = 0, sz = 0;
    for (let i = 0; i < this.count; i++) { sx += this.pos[i * 3]; sy += this.pos[i * 3 + 1]; sz += this.pos[i * 3 + 2]; }
    this._centroid.set(sx / this.count, sy / this.count, sz / this.count);
    // 巡游目标：在中心附近沿一条缓慢的 8 字形路线移动，整群跟着转向
    const w = 0.045, t = this.time, k = this.wander;
    this._target.set(c.x + 7 * k * Math.sin(w * t), c.y + 1.2 * k * Math.sin(w * 1.7 * t), c.z + 4 * k * Math.sin(2 * w * t));
    // 快速游向某处：目标就是那里。重心水平方向到了 1.5 米以内就结束，开始巡游——
    // 只看水平距离：赶路时上下方向的转向很弱（见 _mig.y），鱼群常比目标高或低一两米，按三维距离可能永远到不了；
    // 再加一个时限（按直线距离和速度估算的两倍再加 10 秒），以防被捕食者打乱后一直绕不过来
    if (this.travel) {
      const tr = this.travel;
      tr.t = (tr.t ?? 0) + dt;
      tr.limit ??= 2 * Math.hypot(tr.target.x - this._centroid.x, tr.target.z - this._centroid.z) / tr.speed + 10;
      this._target.copy(tr.target);
      if (Math.hypot(this._centroid.x - tr.target.x, this._centroid.z - tr.target.z) < 1.5 || tr.t > tr.limit) { this.travel = null; this.time = 0; }
    }
    // 整群的前进方向：重心指向目标点（所有鱼朝同一个方向，而不是同一个点，鱼群不会被压成一团）
    this._mig.copy(this._target).sub(this._centroid);
    this._mig.y *= 0.5;
    if (this._mig.lengthSq() < 0.01) this._mig.set(1, 0, 0);
    this._mig.normalize();
    // 自动模式：受到攻击后结成鱼球，平静 18 秒后散开
    if (this.travel) this.state = 'cruise';           // 赶路时保持队形
    else if (this.mode === 'auto') {
      if (this.calmTime < 18) { if (this.state !== 'ball') { this.state = 'ball'; this._ballCenter.copy(this._centroid); } }
      else this.state = 'cruise';
    } else {
      if (this.mode === 'ball' && this.state !== 'ball') this._ballCenter.copy(this._centroid);
      this.state = this.mode;
    }
    // 鱼球中心慢慢往上漂（受惊的鱼群常被逼向水面）
    if (this.state === 'ball') {
      const minY = this.surfaceY - 3;
      this._ballCenter.y += (Math.min(c.y + 2, minY) - this._ballCenter.y) * 0.05 * dt;
    }
  }

  _step(dt) {
    this._updateGoals(dt);
    this._buildGrid();
    const n = this.count, L = this.fishLength, R = this.R, R2 = R * R, inv = 1 / R;
    const P = this.pos, V = this.vel, A = this.acc, F = this.fear, F2 = this.fear2;
    const sepR = 1.0 * L, sepR2 = sepR * sepR;          // 分离半径：1 个体长以内互相推开，间距约 0.7 个体长
    const alarmR2 = (2 * L) ** 2;                       // 惊慌只在 2 个体长内的邻居之间传
    const ball = this.state === 'ball';
    const tgt = this._target, bc = this._ballCenter;
    const ballR = 0.55 * Math.cbrt(n) * 0.75 * L;      // 鱼球半径：1000 条约 0.8 m
    const vol = n * (this.cruiseSpacing * L) ** 3;
    const semiB = Math.cbrt(vol / (4 / 3 * Math.PI * 1.8 * 0.55));   // 1000 条约 0.9 m，10000 条约 1.9 m
    const semiA = 1.8 * semiB, semiC = 0.55 * semiB;
    const mig = this._mig, cen = this._centroid;
    const mh = Math.hypot(mig.x, mig.z) || 1, mfx = mig.x / mh, mfz = mig.z / mh;
    const travelV = this.travel ? this.travel.speed : 0;
    const cruiseV = Math.max(2 * L, travelV);
    const preds = this.predators;
    const hs = new Int32Array(27);
    let attacked = false;

    for (let i = 0; i < n; i++) {
      const px = P[i * 3], py = P[i * 3 + 1], pz = P[i * 3 + 2];
      const vx = V[i * 3], vy = V[i * 3 + 1], vz = V[i * 3 + 2];
      let ax = 0, ay = 0, az = 0;
      // ---- 邻居
      let cnt = 0, cx = 0, cy = 0, cz = 0, avx = 0, avy = 0, avz = 0, sx = 0, sy = 0, sz = 0, fmax = 0;
      const ix = Math.floor(px * inv), iy = Math.floor(py * inv), iz = Math.floor(pz * inv);
      let nh = 0;
      const K = this.maxNeighbors;
      scan: for (const [dx, dy, dz] of this.offsets) {
        const hh = this._hash(ix + dx, iy + dy, iz + dz);
        let dup = false;
        for (let k = 0; k < nh; k++) if (hs[k] === hh) { dup = true; break; }
        if (dup) continue;
        hs[nh++] = hh;
        for (let k = this.cellCount[hh], e = this.cellCount[hh + 1]; k < e; k++) {
          const j = this.cellItems[k];
          if (j === i) continue;
          const rx = P[j * 3] - px, ry = P[j * 3 + 1] - py, rz = P[j * 3 + 2] - pz;
          const d2 = rx * rx + ry * ry + rz * rz;
          if (d2 > R2) continue;
          cnt++;
          cx += rx; cy += ry; cz += rz;
          avx += V[j * 3]; avy += V[j * 3 + 1]; avz += V[j * 3 + 2];
          if (d2 < sepR2 && d2 > 1e-8) { const w = (sepR2 - d2) / (d2 * sepR); sx -= rx * w; sy -= ry * w; sz -= rz * w; }
          if (d2 < alarmR2 && F[j] > fmax) fmax = F[j];
          if (cnt >= K) break scan;
        }
      }
      const fear = F[i];
      // 分离、对齐、聚合；越惊慌，对齐越弱（朝向更乱）
      ax += sx * 2 * L; ay += sy * 2 * L; az += sz * 2 * L;
      if (cnt) {
        const ali = (ball ? 0.8 : 2.2) * (1 - 0.6 * fear);
        ax += (avx / cnt - vx) * ali; ay += (avy / cnt - vy) * ali; az += (avz / cnt - vz) * ali;
        const coh = ball ? 0.8 : 0.4;                   // 巡游时局部聚合弱一些，整体由椭球边界兜住
        ax += cx / cnt * coh; ay += cy / cnt * coh; az += cz / cnt * coh;
      }
      // ---- 目标
      let ballSpeed = 0;
      if (ball) {
        // 绕竖直轴打转 + 收向球心
        const rx = px - bc.x, ry = py - bc.y, rz = pz - bc.z;
        const d = Math.hypot(rx, ry, rz) + 1e-6;
        const hr = Math.hypot(rx, rz) + 1e-6;
        // 整体像一个实心球那样转：绕圈速度与离轴距离成正比（内外圈不互相错开），外圈约 3 个体长/秒
        const omega = 3 * L / ballR;
        const spin = Math.min(3.5 * L, omega * hr);
        ballSpeed = spin;
        ax += (-rz / hr * spin - vx) * 1.2; az += (rx / hr * spin - vz) * 1.2; ay += -vy * 0.3;
        // 向心：绕圈需要指向转轴的 ω²r 水平加速度，不够的话鱼会被甩到外圈、中间空掉
        const cen = 1.3 * omega * omega * hr + 0.05;
        ax -= rx / hr * cen; az -= rz / hr * cen;
        // 上下只轻轻往球心收，靠鱼之间的间距把球撑成立体；出了球面再加一把力拉回
        ay -= ry * 0.12;
        if (d > ballR) { const out = 5 * (d - ballR) / ballR + 0.8; ax -= rx / d * out; ay -= ry / d * out; az -= rz / d * out; }
      } else {
        // 朝整群的前进方向游
        ax += (mig.x * cruiseV - vx) * 0.35; ay += (mig.y * cruiseV - vy) * 0.2; az += (mig.z * cruiseV - vz) * 0.35;
        // 椭球外边界：出界的鱼拉回重心方向，界内不加力，疏密由鱼之间的间距决定
        const rx = px - cen.x, ry = py - cen.y, rz = pz - cen.z;
        const along = rx * mfx + rz * mfz, lat = -rx * mfz + rz * mfx;
        const dn = Math.sqrt((along / semiA) ** 2 + (lat / semiB) ** 2 + (ry / semiC) ** 2);
        if (dn > 1) {
          const d = Math.hypot(rx, ry, rz) + 1e-6, k = 1.5 * (dn - 1) + 0.2;
          ax -= rx / d * k; ay -= ry / d * k; az -= rz / d * k;
        }
      }
      // ---- 捕食者：逃离 + 往捕食者行进方向的侧面躲
      let threat = 0, nearest = 1e9;
      for (const pr of preds) {
        const rx = px - pr.position.x, ry = py - pr.position.y, rz = pz - pr.position.z;
        const d = Math.hypot(rx, ry, rz) - pr.radius;
        if (d < nearest) nearest = d;
        const fearR = 4 * L + pr.radius;               // 直接察觉到捕食者的距离：约 4 个体长（再加捕食者粗细）
        if (d > fearR) continue;
        const dd = Math.max(d, 0.02), w = (1 - dd / fearR);
        const len = Math.hypot(rx, ry, rz) + 1e-6;
        let ex = rx / len, ey = ry / len, ez = rz / len;
        // 去掉沿捕食者速度方向的分量，鱼往两侧闪开，留出空洞
        const pv = pr.velocity, ps = Math.hypot(pv.x, pv.y, pv.z);
        if (ps > 0.1) {
          const ux = pv.x / ps, uy = pv.y / ps, uz = pv.z / ps, dot = ex * ux + ey * uy + ez * uz;
          if (dot < 0.3) { ex -= ux * dot * 0.8; ey -= uy * dot * 0.8; ez -= uz * dot * 0.8; }
        }
        const k = 40 * L * w * w + 6 * L * w;
        ax += ex * k; ay += ey * k; az += ez * k;
        threat = Math.max(threat, w);
      }
      if (threat > 0.5) attacked = true;
      // 急转：捕食者很近而且原本还不慌的鱼，转向能力和摆尾瞬间放大
      if (nearest < 0.45 && this.startle[i] <= 0 && fear < 0.7) this.startle[i] = 0.3;
      // ---- 惊慌：自身受威胁，或者附近（2 个体长内）的邻居在慌。每传一条打七折，
      //      所以只有攻击点附近约一米内的鱼会真正逃窜，外围的鱼只是跟着让一让
      F2[i] = Math.max(fear * Math.exp(-dt / 2.5), threat, fmax > 0.25 ? fmax * 0.7 : 0);
      // ---- 水面与深度边界
      const top = this.surfaceY - 0.6;
      if (py > top) ay -= (py - top) * 8;
      const bottom = this.center.y - 10;
      if (py < bottom) ay += (bottom - py) * 4;
      // 远离中心太远时拉回
      const ox = px - this.center.x, oz = pz - this.center.z, od = Math.hypot(ox, oz);
      if (od > 14 && !travelV) { ax -= ox / od * (od - 14) * 0.5; az -= oz / od * (od - 14) * 0.5; }
      // 小幅随机游走，避免过于整齐
      const s = this.seed[i] + this.time * 0.7;
      const jit = (ball ? 1.4 : 0.35) * L * (1 + 2 * fear);
      ax += Math.sin(s * 1.3) * jit; ay += Math.sin(s * 0.9 + 1.7) * jit * 0.5; az += Math.cos(s * 1.1 + 0.3) * jit;
      // ---- 速度控制：巡游约 2 个体长/秒，鱼球约 3，惊慌时最高约 10
      const sp = Math.hypot(vx, vy, vz) + 1e-6;
      const want = (ball ? Math.max(0.8 * L, ballSpeed) : cruiseV) * (1 + 0.1 * Math.sin(s)) + L * 8 * fear * fear;
      const kv = (want - sp) * 1.5;
      ax += vx / sp * kv; ay += vy / sp * kv; az += vz / sp * kv;
      A[i * 3] = ax; A[i * 3 + 1] = ay; A[i * 3 + 2] = az;
    }
    if (attacked) this.calmTime = 0;
    this.fear.set(F2);

    // ---- 积分：限制转向角速度和速度
    for (let i = 0; i < n; i++) {
      const o = i * 3;
      const ox = V[o], oy = V[o + 1], oz = V[o + 2];
      let vx = ox + A[o] * dt, vy = oy + A[o + 1] * dt, vz = oz + A[o + 2] * dt;
      const os = Math.hypot(ox, oy, oz) + 1e-6;
      let ns = Math.hypot(vx, vy, vz) + 1e-6;
      // 转向角速度上限：平时 2.5 rad/s，惊慌时 8，急转瞬间 25
      const st = this.startle[i];
      const maxTurn = (st > 0 ? 25 : 2.5 + 5.5 * this.fear[i]) * dt;
      const cosA = (ox * vx + oy * vy + oz * vz) / (os * ns);
      const ang = Math.acos(Math.min(1, Math.max(-1, cosA)));
      if (ang > maxTurn) {
        // 在旧方向与新方向之间球面插值到 maxTurn
        const f = maxTurn / ang;
        const ux = ox / os, uy = oy / os, uz = oz / os;
        let wx = vx / ns - ux * cosA, wy = vy / ns - uy * cosA, wz = vz / ns - uz * cosA;
        const wl = Math.hypot(wx, wy, wz);
        if (wl > 1e-6) {
          wx /= wl; wy /= wl; wz /= wl;
          const a = ang * f;
          vx = (ux * Math.cos(a) + wx * Math.sin(a)) * ns; vy = (uy * Math.cos(a) + wy * Math.sin(a)) * ns; vz = (uz * Math.cos(a) + wz * Math.sin(a)) * ns;
        }
      }
      const L = this.fishLength;
      const vmax = Math.max(L * (st > 0 ? 14 : 3.5 + 7 * this.fear[i]), travelV * 1.25), vmin = L * 0.6;
      ns = Math.hypot(vx, vy, vz) + 1e-6;
      const sc = ns > vmax ? vmax / ns : ns < vmin ? vmin / ns : 1;
      vx *= sc; vy *= sc; vz *= sc;
      // 鱼体不会长时间竖直：压低上下分量
      const hv = Math.hypot(vx, vz) + 1e-6;
      if (Math.abs(vy) > hv * 0.7) vy = Math.sign(vy) * hv * 0.7;
      V[o] = vx; V[o + 1] = vy; V[o + 2] = vz;
      P[o] += vx * dt; P[o + 1] += vy * dt; P[o + 2] += vz * dt;
      if (st > 0) this.startle[i] = st - dt;
    }
  }

  // ---------------------------------------------------------- 写入实例数据
  _writeInstances(camera) {
    const n = this.count, L = this.fishLength;
    const ms = this.meshes, A = ms.map((m) => m.geometry.attributes.aSwim.array), E = ms.map((m) => m.instanceMatrix.array);
    const cnt = [0, 0, 0];
    const cp = camera.position;
    // 每级的切换距离都有 12% 的缓冲，避免在边界上来回跳；LOD3 的起始距离不小于 LOD2 的
    const near2 = this.lodDistance ** 2, far2 = (this.lodDistance * 1.12) ** 2;
    const use3 = this.lod3 && ms.length > 2, d3 = Math.max(this.lod3Distance, this.lodDistance * 1.12);
    const near3 = d3 ** 2, far3 = (d3 * 1.12) ** 2;
    const dt = this._lastWrite ? Math.min((performance.now() - this._lastWrite) / 1000, 0.1) : 1 / 60;
    this._lastWrite = performance.now();
    for (let i = 0; i < n; i++) {
      const o = i * 3;
      const px = this.pos[o], py = this.pos[o + 1], pz = this.pos[o + 2];
      const vx = this.vel[o], vy = this.vel[o + 1], vz = this.vel[o + 2];
      const sp = Math.hypot(vx, vy, vz) + 1e-6;
      // 朝向：z 轴 = 前进方向
      const zx = vx / sp, zy = vy / sp, zz = vz / sp;
      // 转向角速度（绕竖直轴的分量决定 C 形弯曲和侧倾方向）
      const fx = this.fwd[o], fz = this.fwd[o + 2];
      // turn > 0 为向左转（朝 +X，鱼的左侧）
      const turn = Math.atan2(fz * zx - fx * zz, fx * zx + fz * zz) / Math.max(dt, 1e-3);
      this.fwd[o] = zx; this.fwd[o + 1] = zy; this.fwd[o + 2] = zz;
      // 身体弯曲：身体沿着转弯的弧线，尾部偏向弯道内侧，转得越急弯得越厉害（急转时成 C 形）
      const bTarget = Math.max(-1.1, Math.min(1.1, turn * 0.11));
      this.bend[i] += (bTarget - this.bend[i]) * Math.min(1, dt * 14);
      // 侧倾：背部倒向弯道内侧（左转时向左倾），侧身对着光就会闪一下；惊慌时还会乱翻
      const rTarget = Math.max(-0.9, Math.min(0.9, -turn * 0.22)) + 0.25 * this.fear[i] * Math.sin(this.seed[i] + this.time * 3);
      this.roll[i] += (rTarget - this.roll[i]) * Math.min(1, dt * 6);
      // 摆尾：频率随速度（每摆一次前进约 0.7 个体长），急转、惊慌时摆幅加大
      const freq = Math.max(1.5, Math.min(14, sp / (0.7 * L)));
      this.phase[i] = (this.phase[i] + TAU * freq * dt) % TAU;
      const ampT = 0.8 + 0.5 * this.fear[i] + (this.startle[i] > 0 ? 0.6 : 0);
      this.amp[i] += (ampT - this.amp[i]) * Math.min(1, dt * 8);
      // 基向量：x = up × z，y = z × x，再绕 z 轴侧倾
      let xx = zz, xy = 0, xz = -zx;                   // (0,1,0) × z
      const xl = Math.hypot(xx, xz) || 1; xx /= xl; xz /= xl;
      let yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
      const cr = Math.cos(this.roll[i]), sr = Math.sin(this.roll[i]);
      const rxx = xx * cr + yx * sr, rxy = xy * cr + yy * sr, rxz = xz * cr + yz * sr;
      const ryx = yx * cr - xx * sr, ryy = yy * cr - xy * sr, ryz = yz * cr - xz * sr;
      // LOD：按到相机的距离（带缓冲）
      const d2 = (px - cp.x) ** 2 + (py - cp.y) ** 2 + (pz - cp.z) ** 2;
      let l = this.lod[i] || 2;
      if (d2 < near2) l = 1;
      else if (l === 1 && d2 > far2) l = 2;
      if (use3) { if (d2 > far3) l = 3; else if (l === 3 && d2 < near3) l = 2; }
      else if (l === 3) l = 2;
      if (l === 2 && d2 < near2) l = 1;
      this.lod[i] = l;
      const e = E[l - 1], a = A[l - 1], k = cnt[l - 1]++;
      const m = k * 16;
      e[m] = rxx; e[m + 1] = rxy; e[m + 2] = rxz; e[m + 3] = 0;
      e[m + 4] = ryx; e[m + 5] = ryy; e[m + 6] = ryz; e[m + 7] = 0;
      e[m + 8] = zx; e[m + 9] = zy; e[m + 10] = zz; e[m + 11] = 0;
      e[m + 12] = px; e[m + 13] = py; e[m + 14] = pz; e[m + 15] = 1;
      const q = k * 4;
      a[q] = this.phase[i]; a[q + 1] = this.amp[i]; a[q + 2] = this.bend[i]; a[q + 3] = 0;
    }
    let tris = 0;
    ms.forEach((m, j) => {
      m.count = cnt[j];
      m.instanceMatrix.needsUpdate = true; m.geometry.attributes.aSwim.needsUpdate = true;
      tris += cnt[j] * m.userData.tris;
    });
    this.stats.lod1 = cnt[0]; this.stats.lod2 = cnt[1]; this.stats.lod3 = cnt[2];
    this.stats.tris = tris;
  }

  get centroid() { return this._centroid; }
  get currentState() { return this.state; }
  get meanFear() { let s = 0; for (let i = 0; i < this.count; i++) s += this.fear[i]; return this.count ? s / this.count : 0; }
}
