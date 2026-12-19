// 立体图层壁纸的素材：三层沙丁鱼（远 / 中 / 近），每层是一段首尾相接的循环动画。
//
// 循环的做法：每条鱼的位置是时间的周期函数。中层的鱼沿倾斜的环游一圈；远、近两层是比画面宽的鱼流，
// 一个周期正好前进一个鱼流的长度（游出去的鱼从另一头回来，接缝在画面外）。摆尾、起伏每个周期都是整数次。
//
// 一帧画面的排列（安卓的 LayerPlayer 按同样的排列取用，改这里时要一起改）：
//   ┌──────────┬──────────┬─────┬─────┐
//   │ 中层颜色 │ 中层透明 │近 色│远 色│   颜色已乘透明度，黑底；透明度是灰度图（H.264 没有透明通道）
//   │ 720×1600 │          ├─────┼─────┤   小格 360×800
//   │          │          │近 透│远 透│
//   └──────────┴──────────┴─────┴─────┘
import * as THREE from 'three';
import { SardineSchool } from '../../school/sardine-school.js';

const FPS = 30, SECONDS = 12, FRAMES = FPS * SECONDS, TAU = Math.PI * 2;
const TILE = { w: 720, h: 1600 }, SHEET = { w: 2160, h: 1600 }, ASPECT = TILE.w / TILE.h, FOV = 40;
const query = new URLSearchParams(location.search);

// 固定种子：每次渲染结果相同
let seed = 20261219;
const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const range = (a, b) => a + (b - a) * rnd();

// 摆放 n 条鱼的起点：make() 给出随机的一条，与已有的鱼（t = 0 时）至少相距 gap
function scatter(n, gap, make, at) {
  const out = [], p = [], v = new THREE.Vector3();
  for (let tries = 0; out.length < n && tries < n * 400; tries++) {
    const f = make();
    at(f, 0, v);
    if (p.some((q) => q.distanceToSquared(v) < gap * gap)) continue;
    out.push(f); p.push(v.clone());
  }
  return out;
}
// 每条鱼各自的小幅游移（整数个周期）
const wobble = () => ({ a: range(0, TAU), b: range(0, TAU), ka: rnd() < 0.5 ? 1 : 2, kb: rnd() < 0.5 ? 2 : 3 });

// 鱼流：沿 x 方向长 W，u ∈ [0, 1) 是在流里的位置；中心线起伏 A，整条流再绕 z 轴转 tilt
function stream({ W, dir, A, tilt, bands, n, gap, depth }) {
  const c = Math.cos(tilt), s = Math.sin(tilt);
  const at = (f, t, out) => {
    const u = THREE.MathUtils.euclideanModulo(f.u + dir * t, 1), w = TAU * u;
    const x = (u - 0.5) * W + 0.05 * Math.sin(TAU * f.ka * t + f.a);
    const y = f.y + A * Math.sin(w + f.band * 2.1) + 0.3 * A * Math.sin(2 * w + TAU * t + f.band) + 0.04 * Math.sin(TAU * f.kb * t + f.b);
    const z = f.z + 0.5 * A * Math.cos(w + f.band);
    return out.set(x * c - y * s, x * s + y * c, z);
  };
  const make = () => {
    const band = Math.floor(rnd() * bands.length), b = bands[band];
    // 高斯分布：中间密、边上疏
    const g = Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(TAU * rnd());
    return { u: rnd(), band, y: b.y + g * b.h, z: range(-depth, depth), ...wobble() };
  };
  return { at, fish: scatter(n, gap, make, at) };
}
// 鱼环：一群鱼绕着倾斜的轴转，前面的鱼往右、后面的往左，自己就交错
function ring({ R, H, tilt, n, gap }) {
  const X = new THREE.Vector3(1, 0, 0), Z = new THREE.Vector3(0, 0, 1);
  const at = (f, t, out) => {
    const a = f.th + TAU * t;
    const r = f.r * (1 + 0.1 * Math.sin(2 * f.th + TAU * t)) + 0.05 * Math.sin(TAU * f.ka * t + f.a);
    const y = f.y + 0.16 * Math.sin(a * 2 - TAU * t) + 0.05 * Math.sin(TAU * f.kb * t + f.b);
    out.set(Math.sin(a) * r, y, Math.cos(a) * r);
    out.applyAxisAngle(X, tilt + 0.06 * Math.sin(TAU * t)).applyAxisAngle(Z, 0.22);
    out.y += 0.1 * Math.sin(TAU * t);
    return out;
  };
  const make = () => {
    const k = Math.max(-1, Math.min(1, 0.45 * Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(TAU * rnd())));
    return { th: range(0, TAU), y: k * H, r: R * (0.62 + 0.45 * Math.sqrt(rnd())) * (1 - 0.35 * k * k) * (1 + 0.18 * k), ...wobble() };
  };
  return { at, fish: scatter(n, gap, make, at) };
}

// dist：镜头距离（米），决定鱼的大小；beats：一个周期摆尾的次数；blur：虚化（小格的像素）
const LAYERS = {
  mid: { dist: 6.6, beats: 42, blur: 0, tile: [0, 0, 720, 1600], alpha: [720, 0], ...ring({ R: 0.92, H: 1.3, tilt: 0.42, n: 620, gap: 0.115 }) },
  near: { dist: 1.8, beats: 26, blur: 1.8, tile: [1440, 0, 360, 800], alpha: [1440, 800],
    ...stream({ W: 3.9, dir: 1, A: 0.12, tilt: -0.3, bands: [{ y: -0.46, h: 0.08 }, { y: 0.5, h: 0.08 }], n: 24, gap: 0.2, depth: 0.18 }) },
  far: { dist: 13, beats: 36, blur: 0.5, tile: [1800, 0, 360, 800], alpha: [1800, 800],
    ...stream({ W: 6.6, dir: -1, A: 0.5, tilt: 0.16, bands: [{ y: 2.5, h: 0.45 }, { y: -0.2, h: 0.5 }, { y: -2.9, h: 0.4 }], n: 560, gap: 0.16, depth: 0.9 }) },
};

// ------------------------------------------------------------ 场景
const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(1);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.setClearColor(0, 0);
const scene = new THREE.Scene();
scene.fog = new THREE.Fog(0x03477c, 1, 10);
// 水下的环境光：上亮下暗
{
  const env = new THREE.Scene();
  env.add(new THREE.Mesh(new THREE.SphereGeometry(10, 32, 16), new THREE.ShaderMaterial({ side: THREE.BackSide,
    vertexShader: 'varying vec3 d; void main() { d = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: 'varying vec3 d; void main() { float k = smoothstep(-0.6, 1.0, normalize(d).y); gl_FragColor = vec4(mix(vec3(0.005, 0.035, 0.07), vec3(0.45, 1.0, 1.25), k * k), 1.0); }' })));
  scene.environment = new THREE.PMREMGenerator(renderer).fromScene(env).texture;
}
const sun = new THREE.DirectionalLight(0xe4f7ff, 2.6);
sun.position.set(1.5, 5, 3);
scene.add(sun, new THREE.HemisphereLight(0x9fdcff, 0x04121e, 0.6));
const camera = new THREE.PerspectiveCamera(FOV, ASPECT, 0.1, 60);

for (const L of Object.values(LAYERS)) {
  L.school = new SardineSchool({ count: L.fish.length });
  await L.school.load('../../models/sardine-fish-lod.glb');
  L.mesh = L.school.meshes[0];                              // 离线渲染，一律用最精细的一级
  for (const m of L.school.meshes) m.visible = m === L.mesh;
  L.mesh.count = L.fish.length;
  for (const f of L.fish) { f.beat = L.beats + Math.round(range(-3, 3)); f.phase = range(0, TAU); f.rk = rnd() < 0.5 ? 1 : 2; f.rp = range(0, TAU); }
  L.school.object.visible = false;
  scene.add(L.school.object);
}

const p0 = new THREE.Vector3(), p1 = new THREE.Vector3(), p2 = new THREE.Vector3(), X = new THREE.Vector3(), Y = new THREE.Vector3(), Z = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0), M = new THREE.Matrix4(), E = 1 / SECONDS / 60;
function pose(L, t) {
  const swim = L.mesh.geometry.attributes.aSwim;
  L.fish.forEach((f, i) => {
    L.at(f, t - E, p0); L.at(f, t, p1); L.at(f, t + E, p2);
    // 鱼流的接缝（画面外）：两侧的点隔了一整条流，差分无意义，沿用流的方向
    const a = Z.subVectors(p1, p0).length() < 0.5, b = X.subVectors(p2, p1).length() < 0.5;
    let turn = 0;
    if (a && b) { turn = Math.atan2(Z.z * X.x - Z.x * X.z, Z.x * X.x + Z.z * X.z) * 60; Z.subVectors(p2, p0); } else if (b) Z.copy(X);
    Z.normalize();
    X.crossVectors(UP, Z).normalize(); Y.crossVectors(Z, X);
    // 侧倾：转弯时倒向内侧，再加一点随机翻动（侧身对着光时闪一下）
    const roll = THREE.MathUtils.clamp(-turn * 0.22, -0.6, 0.6) + 0.22 * Math.sin(TAU * f.rk * t + f.rp);
    M.makeBasis(X, Y, Z).multiply(new THREE.Matrix4().makeRotationZ(roll)).setPosition(p1);
    L.mesh.setMatrixAt(i, M);
    swim.setXYZW(i, f.phase + TAU * f.beat * t, 0.9, THREE.MathUtils.clamp(turn * 0.11, -0.5, 0.5), 0);
  });
  L.mesh.instanceMatrix.needsUpdate = true; swim.needsUpdate = true;
}

const canvas2d = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
const sheet = canvas2d(SHEET.w, SHEET.h), ctx = sheet.getContext('2d'), mask = canvas2d(SHEET.w, SHEET.h), mctx = mask.getContext('2d');
ctx.imageSmoothingQuality = 'high';
function drawFrame(n) {
  const t = (n % FRAMES) / FRAMES;
  ctx.filter = 'none'; ctx.fillStyle = '#000'; ctx.fillRect(0, 0, SHEET.w, SHEET.h);
  for (const L of Object.values(LAYERS)) {
    const [x, y, w, h] = L.tile;
    pose(L, t);
    for (const K of Object.values(LAYERS)) K.school.object.visible = K === L;
    renderer.setSize(w * 2, h * 2, false);                   // 两倍尺寸画好再缩小
    scene.fog.near = L.dist - 0.9; scene.fog.far = L.dist + 2.2;   // 同一层里，后面的鱼也融进海水
    camera.position.set(0, 0, L.dist); camera.lookAt(0, 0, 0);
    renderer.render(scene, camera);
    mctx.globalCompositeOperation = 'copy'; mctx.imageSmoothingQuality = 'high';
    mctx.drawImage(renderer.domElement, 0, 0, w * 2, h * 2, 0, 0, w, h);
    const put = (px, py) => {
      ctx.save(); ctx.beginPath(); ctx.rect(px, py, w, h); ctx.clip();
      ctx.filter = L.blur ? `blur(${L.blur}px)` : 'none';
      ctx.drawImage(mask, 0, 0, w, h, px, py, w, h); ctx.restore();
    };
    put(x, y);
    mctx.globalCompositeOperation = 'source-in'; mctx.fillStyle = '#fff'; mctx.fillRect(0, 0, SHEET.w, SHEET.h);
    put(L.alpha[0], L.alpha[1]);
  }
}

// 背景：whale.html 的水下画面，藏起鲸鱼
async function background() {
  const f = document.createElement('iframe');
  f.style = 'width:1080px;height:2400px;border:0';
  f.src = '../../whale.html?stage=wallpaper&scene=lagoon&dpr=1';
  document.body.append(f);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; !f.contentWindow.whale?.stage?.ready; i++) { if (i > 600) throw new Error('whale.html 没有就绪'); await sleep(100); }
  const w = f.contentWindow.whale;
  await sleep(6000);
  w.setTrack(false); w.stage.paused = true;
  let root = w.byName.skull; while (root.parent) root = root.parent;
  root.traverse((o) => { if (o.isSkinnedMesh) o.visible = false; });
  w.camera.position.set(0, -7, 0); w.camera.lookAt(0, -4.5, -20); w.camera.updateMatrixWorld();
  w.ocean.update(0.033); w.ocean.render();
  const blob = await new Promise((r) => f.contentDocument.getElementById('view').toBlob(r, 'image/jpeg', 0.92));
  f.remove();
  return blob;
}

const post = async (path, body) => { const r = await fetch(path, { method: 'POST', body }); if (!r.ok) throw new Error(await r.text()); };
if (query.has('preview')) {
  document.body.append(sheet);
  const t0 = performance.now();
  const loop = () => { drawFrame(Math.floor((performance.now() - t0) / 1000 * FPS)); requestAnimationFrame(loop); };
  loop();
} else {
  try {
    if (query.has('background')) await post('/background', await background());
    const only = query.get('frames')?.split(',').map(Number) ?? Array.from({ length: FRAMES }, (_, i) => i);
    for (const n of only) {
      drawFrame(n);
      await post(`/frame?n=${n}`, await new Promise((r) => sheet.toBlob(r, 'image/png')));
    }
    await post('/done', JSON.stringify(Object.fromEntries(Object.entries(LAYERS).map(([k, L]) => [k, L.fish.length]))));
  } catch (e) { await post('/failed', String(e.stack ?? e)); }
}
