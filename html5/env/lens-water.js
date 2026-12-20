// 镜头上的水：水花飞溅到屏幕上，留下水滴；水滴多了又不擦，屏幕会慢慢起雾；用手指（或鼠标）擦掉。
//
// 用法：
//   const lens = new LensWater(renderer);
//   lens.splash();                // 溅一次水花（参数：新增水滴大约占屏幕的比例，默认 0.5）
//   每帧画完场景以后：lens.render()  // 没有水时什么也不做
//   lens.render(line)             // 镜头可能入水时：line 是屏幕上的水线（ocean.waterline()），水线以下的水滴和雾被水带走
//   lens.wet / lens.coverage / lens.fog   屏幕上有没有水 / 水滴占屏幕的比例 / 水雾的浓度（0–1）
//
// 做法：水滴画在一张二维画布上，每个像素存“法线 xy（红绿）、厚度（蓝）、有没有水（透明度，0.5 为边界）”，
// 相邻水滴的透明度叠加后自然连成一片。最后把已经画好的画面复制成贴图，按法线折射后盖回整个屏幕。
// 大水滴单独记录（会往下淌、合并），小水珠和擦过的水直接画在“静止水”画布上，擦就是从这张画布上抹掉。
//
// 有水时在画布上按下的手指只用来擦水，事件不传给镜头控制器；水溅上来时正在转镜头的手指也改为擦水。
import * as THREE from 'three';

const FOG_COVER = 0.3;         // 水滴占屏幕超过这个比例……
const FOG_DELAY = 3;           // ……并且这么多秒没有擦，就开始起雾
const FOG_STEP = 0.1;          // 每隔这么久雾浓一点（2/255），约 13 秒到最浓
const DRY_COVER = 0.03;        // 只剩这么一点水时自己干掉，不必把每个小水珠都擦到
const MAP_SIZE = 1280;         // 水滴画布的长边上限（像素）
const TAU = Math.PI * 2;

const rand = (a, b) => a + Math.random() * (b - a);
function makeCanvas(w, h, opts) {
  const cv = document.createElement('canvas');
  cv.width = Math.max(1, Math.round(w)); cv.height = Math.max(1, Math.round(h));
  return cv.getContext('2d', opts);
}

// 一颗水滴的图样：可见半径是图样半宽的 1 / SPRITE_PAD
const SPRITE_PAD = 1.3;
function makeSprite(size) {
  const c = makeCanvas(size, size), img = c.createImageData(size, size);
  for (let y = 0, i = 0; y < size; y++) {
    for (let x = 0; x < size; x++, i += 4) {
      const dx = ((x + 0.5) / size * 2 - 1) * SPRITE_PAD, dy = ((y + 0.5) / size * 2 - 1) * SPRITE_PAD;
      const d = Math.hypot(dx, dy) || 1e-6, k = Math.min(d, 1) ** 1.6 / d;
      img.data[i] = 127.5 + 127.5 * dx * k;
      img.data[i + 1] = 127.5 + 127.5 * dy * k;
      img.data[i + 2] = 255 * Math.sqrt(Math.max(0, 1 - d * d));
      img.data[i + 3] = 255 * Math.min(1, Math.max(0, (SPRITE_PAD - d) / 0.6));
    }
  }
  c.putImageData(img, 0, 0);
  return c.canvas;
}

// 擦除用的软边圆
function makeBrush(size, core) {
  const c = makeCanvas(size, size), g = c.createRadialGradient(size / 2, size / 2, size / 2 * core, size / 2, size / 2, size / 2);
  g.addColorStop(0, '#000'); g.addColorStop(1, 'rgba(0,0,0,0)');
  c.fillStyle = g; c.fillRect(0, 0, size, size);
  return c.canvas;
}

export class LensWater {
  constructor(renderer) {
    this.renderer = renderer;
    this.canvas = renderer.domElement;
    this.big = makeSprite(128); this.small = makeSprite(24);
    this.brush = makeBrush(64, 0.55);
    this.drops = [];            // 大水滴 { x, y, r, sx, v, grip, trail, rest }，单位 CSS 像素
    this.flying = [];           // 正飞向屏幕的水滴
    this.coverage = 0; this.fog = 0;
    this.last = performance.now();
    this.sinceWipe = 0; this.sinceSplash = 0; this.fogT = 0; this.dryT = 0; this.measureT = 0;
    this.pointers = new Map();  // 在画布上按着的手指 id → { x, y, wiping }
    this._buildPass();
    this._resize();
    this._listen();
  }

  get wet() { return this.drops.length > 0 || this.flying.length > 0 || this.coverage > 0; }

  // ------------------------------------------------------------ 溅水花
  // 几团水从画面中下部飞来，打在屏幕上：每团中间是连片的大水滴，四周是溅开的小水珠
  splash(cover = 0.5) {
    const { w, h } = this, u = this.unit;
    // 随机撒的水滴会互相重叠：总面积按“盖住 cover 的比例”反推
    let area = -Math.log(1 - Math.min(cover, 0.9)) * w * h * 1.6;       // 1.6：水滴成团，重叠比均匀撒的多（实测）
    const ox = w * rand(0.35, 0.65), oy = h * rand(0.6, 0.85);
    const add = (x, y, r, delay) => {
      area -= Math.PI * r * r;
      this.flying.push({ x0: ox, y0: oy, x, y, r, sx: rand(0.85, 1.15), t: -delay, dur: rand(0.16, 0.34) });
    };
    while (area > 0) {
      const cx = rand(0, w), cy = rand(-0.02, 0.98) * h, delay = rand(0, 0.7) ** 1.3, R = rand(14, 44) * u;
      for (let i = 0, n = 2 + Math.random() * 4; i < n; i++) {
        const a = rand(0, TAU), d = R * rand(0, 0.9);
        add(cx + Math.cos(a) * d, cy + Math.sin(a) * d, R * rand(0.4, 0.85), delay);
      }
      for (let i = 0, n = 10 + Math.random() * 18; i < n; i++) {
        const a = rand(0, TAU), d = R * (1 + Math.random() ** 2 * 5);
        add(cx + Math.cos(a) * d, cy + Math.sin(a) * d, rand(1.2, 3) * u + Math.random() ** 4 * 8 * u, delay + rand(0, 0.12));
      }
    }
    this.sinceSplash = 0;
    // 正在转镜头的手指改为擦水：先让镜头控制器以为它已经抬起
    for (const [id, p] of this.pointers) {
      if (p.wiping) continue;
      p.wiping = true;
      this.canvas.dispatchEvent(new PointerEvent('pointercancel', { pointerId: id, pointerType: p.type }));
    }
  }

  clear() {
    this.drops.length = this.flying.length = 0;
    this.coverage = this.fog = 0;
    for (const c of [this.still, this.out, this.mist]) this._wipeAll(c);
    this.dirty = this.mistDirty = true;
  }

  // ------------------------------------------------------------ 擦
  _listen() {
    const on = (type, fn) => window.addEventListener(type, fn, { capture: true });
    on('pointerdown', (e) => {
      if (e.target !== this.canvas) return;
      const p = { x: e.clientX, y: e.clientY, type: e.pointerType, wiping: this.wet };
      this.pointers.set(e.pointerId, p);
      if (!p.wiping) return;
      e.stopImmediatePropagation();
      try { this.canvas.setPointerCapture(e.pointerId); } catch { /* 手指已经抬起 */ }
      this._wipe(p.x, p.y, p.x, p.y);
    });
    on('pointermove', (e) => {
      const p = this.pointers.get(e.pointerId);
      if (!p) return;
      if (p.wiping) { e.stopImmediatePropagation(); this._wipe(p.x, p.y, e.clientX, e.clientY); }
      p.x = e.clientX; p.y = e.clientY;
    });
    for (const t of ['pointerup', 'pointercancel']) on(t, (e) => {
      const p = this.pointers.get(e.pointerId);
      if (!p || !e.isTrusted) return;                       // 上面 splash() 里发的 pointercancel 只给镜头控制器
      this.pointers.delete(e.pointerId);
      if (p.wiping) e.stopImmediatePropagation();
    });
  }

  // 沿手指走过的一段擦：每一下只抹掉一部分，来回几次才擦干净
  _wipe(x0, y0, x1, y1) {
    if (!this.wet && this.fog <= 0) return;
    const R = 44 * Math.max(1, this.unit), L = Math.hypot(x1 - x0, y1 - y0), n = Math.max(1, Math.ceil(L / (R * 0.3)));
    // 碰到的大水滴先变成静止水，这样只擦掉手指盖住的那部分
    const dx = x1 - x0, dy = y1 - y0;
    this.drops = this.drops.filter((d) => {
      const t = L > 0 ? Math.min(1, Math.max(0, ((d.x - x0) * dx + (d.y - y0) * dy) / (L * L))) : 0;
      if (Math.hypot(d.x - x0 - dx * t, d.y - y0 - dy * t) > R + d.r) return true;
      this._draw(this.still, d);
      return false;
    });
    for (const [c, strength] of [[this.still, 0.16], [this.mist, 0.25]]) {
      c.globalCompositeOperation = 'destination-out';
      c.globalAlpha = strength;
      for (let i = 1; i <= n; i++) c.drawImage(this.brush, x0 + dx * i / n - R, y0 + dy * i / n - R, R * 2, R * 2);
      c.globalAlpha = 1;
      c.globalCompositeOperation = 'source-over';
    }
    this.sinceWipe = 0;
    this.dirty = this.mistDirty = true;
  }

  // ------------------------------------------------------------ 镜头入水
  // 水线以下的屏幕泡在水里，没有水滴也没有雾；水线扫过的地方，退下去以后是干净的
  _submerge() {
    const line = this.line, { w, h } = this;
    if (!line) return;
    if (line.every((v) => v >= 1)) { this.clear(); return; }
    if (line.every((v) => v <= 0)) return;
    this.drops = this.drops.filter((d) => {
      const y = this._lineY(d.x);
      if (d.y > y) return false;
      if (d.v || d.y + d.r < y) return true;
      this._draw(this.still, d);                            // 水线碰到的：变成静止水，只切掉泡在水里的部分
      return false;
    });
    for (const c of this.fog > 0 ? [this.still, this.mist] : [this.still]) this._cut(c);
    this.dirty = true;
    if (this.fog > 0) this.mistDirty = true;
  }
  _lineY(x) {                                               // 屏幕横坐标 x 处水线的纵坐标
    if (!this.line) return Infinity;
    const n = this.line.length - 1, f = Math.min(1, Math.max(0, x / this.w)) * n, i = Math.min(n - 1, Math.floor(f));
    const v = this.line[i] + (this.line[i + 1] - this.line[i]) * (f - i);
    return v <= 0 ? Infinity : (1 - v) * this.h;
  }
  _cut(c) {                                                 // 抹掉水线以下的部分
    const { line, w, h } = this, n = line.length - 1;
    c.globalCompositeOperation = 'destination-out';
    c.beginPath();
    c.moveTo(0, h + 1);
    line.forEach((v, i) => c.lineTo(i / n * w, v <= 0 ? h + 1 : v >= 1 ? -1 : (1 - v) * h));
    c.lineTo(w, h + 1);
    c.fill();
    c.globalCompositeOperation = 'source-over';
  }

  // ------------------------------------------------------------ 画布
  _resize() {
    const w = innerWidth, h = innerHeight;
    if (w === this.w && h === this.h) return;
    const scale = Math.min(Math.min(devicePixelRatio, 2), MAP_SIZE / Math.max(w, h)), old = this.w ? this : null;
    const make = (k, prev) => {
      const c = makeCanvas(w * k, h * k);
      if (prev) c.drawImage(prev.canvas, 0, 0, c.canvas.width, c.canvas.height);   // 转屏时保留已有的水
      c.setTransform(c.canvas.width / w, 0, 0, c.canvas.height / h, 0, 0);
      return c;
    };
    this.still = make(scale, old?.still);
    this.out = make(scale);
    this.mist = make(scale / 3, old?.mist);
    for (const d of [...this.drops, ...this.flying]) { d.x *= w / this.w; d.y *= h / this.h; }
    this.w = w; this.h = h;
    this.unit = Math.min(1.6, Math.max(0.7, Math.sqrt(w * h) / 800));            // 水滴大小随屏幕略变
    this.probe = makeCanvas(96, 96 * h / w, { willReadFrequently: true });
    this.waterTex?.dispose(); this.mistTex?.dispose();
    const tex = (c) => Object.assign(new THREE.CanvasTexture(c.canvas), { generateMipmaps: false, minFilter: THREE.LinearFilter });
    this.material.uniforms.tWater.value = this.waterTex = tex(this.out);
    this.material.uniforms.tMist.value = this.mistTex = tex(this.mist);
    this.dirty = this.mistDirty = true;
  }

  _draw(c, d, r = d.r, x = d.x, y = d.y) {
    const stretch = 1 + Math.min(0.5, (d.v ?? 0) / 500), hw = r * SPRITE_PAD * (d.sx ?? 1), hh = r * SPRITE_PAD * stretch;
    c.drawImage(r < 5 ? this.small : this.big, x - hw, y - hh, hw * 2, hh * 2);
  }
  _wipeAll(c, alpha = 1) {
    c.globalCompositeOperation = 'destination-out';
    c.globalAlpha = alpha;
    c.fillRect(0, 0, this.w, this.h);
    c.globalAlpha = 1;
    c.globalCompositeOperation = 'source-over';
  }

  // ------------------------------------------------------------ 每帧
  _update() {
    const now = performance.now(), real = Math.min((now - this.last) / 1000, 1), dt = Math.min(real, 0.05);
    this.last = now;
    if (!this.wet && this.fog <= 0) return;
    this.sinceWipe += real; this.sinceSplash += real;
    this._fly(real);
    this._slide(dt);
    this._dry(real);
    this._steam(real);
    this._submerge();
    if (this.dirty) {
      const c = this.out;
      c.clearRect(0, 0, this.w, this.h);
      c.drawImage(this.still.canvas, 0, 0, this.w, this.h);
      for (const d of this.drops) this._draw(c, d);
      for (const f of this.flying) {
        if (f.t <= 0) continue;
        const k = f.t / f.dur;                             // 越近越大、越快
        this._draw(c, f, f.r * (0.1 + 0.9 * k * k), f.x0 + (f.x - f.x0) * k, f.y0 + (f.y - f.y0) * k);
      }
      if (this.line) this._cut(c);
      this.waterTex.needsUpdate = true;
      this.measureDirty = true;
      this.dirty = false;
    }
    if (this.mistDirty) { this.mistTex.needsUpdate = true; this.mistDirty = false; this.measureDirty = true; }
    this.measureT += real;
    if (this.measureDirty && this.measureT > 0.25) { this.measureT = 0; this.measureDirty = false; this._measure(); }
  }

  _fly(dt) {
    if (!this.flying.length) return;
    this.flying = this.flying.filter((f) => {
      f.t += dt;
      if (f.t < f.dur) return true;
      if (f.y > this._lineY(f.x)) return false;             // 落点在水下
      if (f.r < 9 * this.unit) this._draw(this.still, f);
      // grip：附着力，水滴比它大才会往下淌；多数大水滴挂着不动
      else this.drops.push({ x: f.x, y: f.y, r: f.r, sx: f.sx, v: 0, grip: rand(26, 190) * this.unit, trail: 0, rest: rand(0.3, 6) });
      return false;
    });
    this.dirty = true;
  }

  // 大水滴往下淌：走走停停，沿途吞掉碰到的水滴，留下一串小水珠，越来越小，直到挂住
  _slide(dt) {
    const u = this.unit;
    for (const d of this.drops) {
      if (d.gone || d.r < d.grip) { d.v = 0; continue; }
      if ((d.rest -= dt) > 0) { d.v *= Math.exp(-6 * dt); if (d.v < 2) { d.v = 0; continue; } }
      else {
        d.v += (d.r * 5 - d.v) * Math.min(1, 1.5 * dt);
        if (Math.random() < 0.5 * dt) d.rest = rand(0.5, 3);
      }
      const step = d.v * dt;
      d.y += step; d.x += Math.sin(d.y * 0.03 + d.grip) * step * 0.15;
      d.trail += step;
      for (const o of this.drops) {
        if (o === d || o.gone || o.r > d.r || Math.hypot(o.x - d.x, o.y - d.y) > d.r * 0.8 + o.r * 0.3) continue;
        d.r = Math.min(60 * u, Math.hypot(d.r, o.r));
        o.gone = true;
      }
      if (d.trail > d.r * 0.9) {
        d.trail = 0;
        const r = rand(0.1, 0.24) * d.r;
        this._draw(this.still, { r, x: d.x + rand(-0.3, 0.3) * d.r, y: d.y - d.r });
        d.r = Math.sqrt(Math.max(1, d.r * d.r - r * r * 2));
      }
      if (d.y - d.r * 2 > this.h) d.gone = true;
      this.dirty = true;
    }
    if (this.drops.some((d) => d.gone)) { this.drops = this.drops.filter((d) => !d.gone); this.dirty = true; }
  }

  // 只剩零星水珠：自己干掉，把镜头控制还给手指
  _dry(dt) {
    if (this.flying.length || this.sinceSplash < 2 || this.coverage > DRY_COVER || !this.wet) { this.dryT = 0; return; }
    this.dryT += dt;
    if (this.dryT < 0.06) return;
    this.dryT = 0;
    for (const d of this.drops) this._draw(this.still, d);
    this.drops.length = 0;
    this._wipeAll(this.still, 0.12);
    this.dirty = true;
  }

  // 水雾：水滴超过三成且 3 秒没擦 → 慢慢变浓；水滴少了 → 慢慢散去，水擦干后散得快
  _steam(dt) {
    const many = this.coverage > FOG_COVER;
    if (!many) this.manyT = 0; else this.manyT = (this.manyT ?? 0) + dt;
    this.fogT += dt;
    if (this.fogT < FOG_STEP) return;
    const n = Math.floor(this.fogT / FOG_STEP), c = this.mist;
    this.fogT -= n * FOG_STEP;
    if (many) {
      if (Math.min(this.manyT, this.sinceWipe) < FOG_DELAY) return;
      if (this.fog >= 0.999) return;
      c.globalCompositeOperation = 'lighter';               // 相加而不是混合：8 位精度下也能一直涨到最浓
      c.fillStyle = `rgba(255,255,255,${2 * n / 255})`;
      c.fillRect(0, 0, this.w, this.h);
      c.fillStyle = '#000';
      c.globalCompositeOperation = 'source-over';
      this.fog = Math.max(this.fog, 0.004);
    } else {
      if (this.fog <= 0) return;
      this._wipeAll(c, Math.min(1, (this.wet ? 0.02 : 0.08) * n));
    }
    this.mistDirty = true;
  }

  // 水滴占屏幕的比例、雾的平均浓度：缩小到 96 像素宽再数
  _measure() {
    const c = this.probe, { width, height } = c.canvas, n = width * height;
    const read = (src, f) => {
      c.clearRect(0, 0, width, height);
      c.drawImage(src, 0, 0, width, height);
      const px = c.getImageData(0, 0, width, height).data;
      let s = 0;
      for (let i = 3; i < px.length; i += 4) s += f(px[i]);
      return s / n;
    };
    this.coverage = read(this.out.canvas, (a) => (a > 127 ? 1 : 0));
    if (this.fog > 0) {
      this.fog = read(this.mist.canvas, (a) => a / 255);
      if (this.fog < 0.1 && this.coverage <= FOG_COVER) { this._wipeAll(this.mist); this.fog = 0; this.mistDirty = true; }   // 着色器里 0.1 以下看不见
    }
    if (this.coverage === 0 && !this.flying.length && !this.drops.length) this._wipeAll(this.still);
  }

  // ------------------------------------------------------------ 合成到画面上
  _buildPass() {
    this.material = new THREE.ShaderMaterial({
      uniforms: { tScene: { value: null }, tWater: { value: null }, tMist: { value: null }, uSize: { value: new THREE.Vector2() }, uLod: { value: 0 } },
      vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      // tScene 是已经做过色调映射的显示颜色，直接输出，不再转换
      fragmentShader: /* glsl */`
        uniform sampler2D tScene, tWater, tMist; uniform vec2 uSize; uniform float uLod;
        varying vec2 vUv;
        float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
        float noise(vec2 p) {
          vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
          return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
        }
        vec3 blurred(vec2 uv) {
          vec2 d = exp2(uLod) / uSize;                       // 在较粗的 mip 上取 8 个点，消掉方块
          vec3 s = textureLod(tScene, uv, uLod).rgb * 2.0;
          for (int i = 0; i < 8; i++) { float a = float(i) * 0.7854; s += textureLod(tScene, uv + vec2(cos(a), sin(a)) * d * (i % 2 == 0 ? 1.0 : 1.8), uLod).rgb; }
          return s / 10.0;
        }
        void main() {
          vec2 asp = vec2(uSize.y / uSize.x, 1.0);
          vec3 col = textureLod(tScene, vUv, 0.0).rgb;
          // 水雾：模糊、对比变低，亮度跟着画面（夜里的雾不发白）
          float m = smoothstep(0.08, 1.0, texture2D(tMist, vUv).a);
          if (m > 0.0) {
            vec3 b = blurred(vUv), avg = textureLod(tScene, vec2(0.5), 20.0).rgb;
            float grain = noise(vUv / asp * 5.0) * 0.12 + hash(floor(vUv * uSize)) * 0.03;
            vec3 fogged = mix(b, avg * 1.1 + 0.07, 0.5) * (0.95 + grain);
            col = mix(col, fogged, min(1.0, m * 1.6) * 0.95);
          }
          // 水滴在画面上投下的淡影
          col *= 1.0 - 0.22 * smoothstep(0.3, 0.8, texture2D(tWater, vUv + vec2(0.0, 0.004)).a);
          vec4 w = texture2D(tWater, vUv);
          float e = max(fwidth(w.a), 0.04), inside = smoothstep(0.5 - e, 0.5 + e, w.a);
          if (inside > 0.0) {
            vec2 n = (w.rg * 2.0 - 1.0) * vec2(1.0, -1.0);   // 画布的 y 向下
            // 水滴像一个小凸透镜：看到的是周围景物缩小、倒过来的像
            vec3 drop = textureLod(tScene, vUv - n * 0.17 * asp, 1.0).rgb;
            float edge = dot(n, n);
            drop *= 1.08 - 0.5 * smoothstep(0.45, 1.0, edge) * (0.65 + 0.35 * n.y);   // 边缘发暗，上缘更暗
            drop += drop * 0.35 * smoothstep(0.3, 0.9, -n.y) * (1.0 - smoothstep(0.75, 1.0, edge));
            float spec = smoothstep(0.17, 0.05, length(n - vec2(-0.32, 0.42)));
            drop = mix(drop, vec3(1.0), spec * 0.65 * smoothstep(0.1, 0.5, dot(drop, vec3(0.333)) + 0.1));
            col = mix(col, drop, inside);
          }
          gl_FragColor = vec4(col, 1.0);
        }`,
      depthTest: false, depthWrite: false, toneMapped: false,
    });
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.material);
    quad.frustumCulled = false;
    this.scene = new THREE.Scene();
    this.scene.add(quad);
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  }

  render(line = null) {
    this.line = line;
    this._resize();
    this._update();
    if (!this.wet && this.fog <= 0) {
      if (this.frame) { this.frame.dispose(); this.frame = null; }   // 没有水：不占显存
      return;
    }
    const r = this.renderer, u = this.material.uniforms, size = r.getDrawingBufferSize(u.uSize.value);
    if (!this.frame || this.frame.image.width !== size.x || this.frame.image.height !== size.y) {
      this.frame?.dispose();
      this.frame = new THREE.FramebufferTexture(size.x, size.y);
      this.frame.wrapS = this.frame.wrapT = THREE.MirroredRepeatWrapping;
      this.frame.magFilter = THREE.LinearFilter;
      this.frame.minFilter = THREE.LinearMipmapLinearFilter;
      this.frame.generateMipmaps = true;
      u.tScene.value = this.frame;
      u.uLod.value = Math.max(2, Math.log2(size.y / 130));           // 模糊程度与分辨率无关
    }
    r.copyFramebufferToTexture(this.frame);
    const gl = r.getContext();                                       // 这个版本的 three.js 复制以后不会更新 mipmap
    r.state.bindTexture(gl.TEXTURE_2D, r.properties.get(this.frame).__webglTexture);
    gl.generateMipmap(gl.TEXTURE_2D);
    r.state.unbindTexture();
    r.render(this.scene, this.camera);
  }
}
