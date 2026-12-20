// 海洋环境：海面（反射 + 波纹）、天空与云、远处雪山、水下（雾、海面底面、光束、悬浮颗粒）、
// 浪花（水滴、气泡、浪尖的白沫）、鲸鱼身上的水下吸收与焦散。
//
// 约定：海面在世界坐标 y = 0，1 单位约 1 米。
// 用法：
//   const ocean = new OceanEnvironment({ renderer, scene, camera, sun, base: '.' });
//   ocean.patchMaterial(whaleMaterial);      // 鲸鱼皮肤：入水部分变暗变蓝、加焦散
//   ocean.enable() / ocean.disable();
//   每帧：ocean.track(points, dt)（可选，传入身体上的跟踪点，用于出入水浪花和身上流水）
//         ocean.update(dt)
//         ocean.render()            // 代替 renderer.render(scene, camera)
//   水下灯光：ocean.setUnderwaterLight(w)（0 = 自然的水下光照，1 = 与 sardine-school.html 相同的明亮水下：
//             水色 0x0b4a6e、雾 0.03、曝光 1.0、阳光 2.2、半球光 0.6、环境光 1.0，鲸鱼和鱼身上不再按深度变暗），可取中间值做渐变
//   水下补光：ocean.setUnderwaterBoost(k)（0 = 正常，1 = 最亮：阳光、环境光、曝光一起加强），只影响水下
//   一天中的时刻：ocean.setTimeOfDay(hour)（0–24，当地太阳时），太阳、月亮、天空、海面、水下随之变化，见 env/daylight.js
//
// 半水半空镜头：相机贴近海面时，分别渲染水上和水下两张画面，再按“镜头前的防水罩”
// 与起伏的水面相交的位置合成，水线随波浪起伏、随相机倾斜，并带一条水膜（暗线 + 亮边）。
//
// 资源：Water.js 与 textures/waternormals.jpg 来自 three.js（MIT）；
// 远处雪山与天空为真实照片 textures/aialik-panorama.jpg（阿拉斯加 Aialik Bay，美国国家公园管理局，公有领域，见 textures/README.md）。
// 焦散、光束、浪花为程序生成。
import * as THREE from 'three';
import { Water } from 'three/addons/objects/Water.js';
import { DEFAULT_HOUR, lightState } from './daylight.js';

const EXPOSURE_ABOVE = 0.46, EXPOSURE_BELOW = 0.52;
const ENV_ABOVE = 4.0;          // 水上环境光强度（照片背景比原来的程序天空暗，需要放大）
// 水下灯光（setUnderwaterLight）的目标值：与 sardine-school.html 相同
const LIGHT = { water: new THREE.Color(0x0b4a6e), fog: 0.03, exposure: 1.0, env: 1.0, sun: 2.2, sunColor: new THREE.Color(0xd8f4ff), hemi: 0.6,
  envMatch: 0.9 };   // 渐变到一半换贴图时水下环境贴图的强度（实测此时鲸鱼亮度与照片环境贴图相接，见 _setMedium）

// ---- 照片背景：照片是显示颜色，要先反算 ACES 色调映射，画出来才和照片一致，
//      同时海面倒影、环境光照里拿到的也是同一套“场景亮度”。
const ACES_IN = new THREE.Matrix3().set(0.59719, 0.35458, 0.04823, 0.07600, 0.90834, 0.01566, 0.02840, 0.13383, 0.83777);
const ACES_OUT = new THREE.Matrix3().set(1.60475, -0.53108, -0.07367, -0.10208, 1.10813, -0.00605, -0.00327, -0.07276, 1.07602);
function inverseACES(color, exposure) {          // 显示颜色（线性）→ 场景颜色
  const v = new THREE.Vector3(color.r, color.g, color.b).applyMatrix3(ACES_OUT.clone().invert());
  const f = (y) => {
    y = Math.min(Math.max(y, 0), 0.995);
    const A = 1 - 0.983729 * y, B = 0.0245786 - 0.432951 * y, C = -(0.000090537 + 0.238081 * y);
    return (-B + Math.sqrt(B * B - 4 * A * C)) / (2 * A);
  };
  v.set(f(v.x), f(v.y), f(v.z)).applyMatrix3(ACES_IN.clone().invert()).multiplyScalar(0.6 / exposure);
  return new THREE.Color(Math.max(v.x, 0), Math.max(v.y, 0), Math.max(v.z, 0));
}
const PANO = {                                  // 由 tools/build_panorama.py 生成：海平线已拉平，左右两端和顶边已渐变成共同的晴空
  url: 'textures/aialik-panorama.jpg', mask: 'textures/aialik-panorama-mask.jpg',
  width: 4096, height: 833, horizonRow: 814.1,  // 海平线所在的行
  land: 'textures/aialik-panorama-land.jpg', landFrom: 0.72509,   // 山脉一条：同一张图从这个高度（0 = 顶，1 = 底）往下，分辨率高一倍
  fov: 204.7,                                   // 整张照片覆盖的水平角度：按原照片的镜头（17 mm）换算，山的大小与实景一致
  centerAzimuth: 180,                           // 照片正中朝向 -X（几个预设视角大致都朝这个方向看）
};
const HAZE = inverseACES(new THREE.Color(0x60719d), EXPOSURE_ABOVE);   // 远处海面的颜色（取自原先背景照片的海岸线下方；换照片后保留，现在的照片海面在晨光阴影里偏暗）
const WATER_COLOR = new THREE.Color(0x0d3346);   // 海水颜色（从上方看）
const UW_SHALLOW = new THREE.Color(0x1a6e98);    // 水下近海面的雾色
const UW_DEEP = new THREE.Color(0x03243a);       // 水下深处的雾色
const PORT_DIST = 1.5;          // 半水半空：假想防水罩到镜头的距离（米），决定水线能出现的相机高度范围
const PORT_WAVE = 0.12;         // 防水罩处水面起伏的最大幅度（米）
// 防水罩处的水面高度：_buildComposite 着色器里 wave() 的 JS 版本
const portWave = (x, z, t) => 0.050 * Math.sin((x * 0.83 + z * 0.31) * 1.1 + t * 1.30)
  + 0.032 * Math.sin((x * -0.35 + z * 0.94) * 1.9 - t * 1.05 + 1.7)
  + 0.018 * Math.sin((x * 0.62 - z * 0.78) * 3.7 + t * 2.10 + 0.4)
  + 0.008 * Math.sin((x * 0.97 + z * 0.24) * 8.3 - t * 3.20 + 2.9)
  + 0.004 * Math.sin((x * -0.71 + z * 0.70) * 17.0 + t * 4.70);
// 白天（默认时刻）的颜色：其它时刻按 daylight.js 给出的比例换算
const DAY_SUN = new THREE.Color(0xfff1de);       // 阳光（平行光）
const WATER_SUN = new THREE.Color(0xfff4e6);     // 海面高光
const UW_SUN = new THREE.Color(0x9fd4ff);        // 水下的阳光
const SNOW_COLOR = new THREE.Color(0xcfe6f2);
const ENV_SEA = new THREE.Color(0x0b2a3a);
const FOAM_COLOR = new THREE.Color(1.15, 1.2, 1.25);

// ---- 跃身激起的浪：身体穿过海面时产生“波源”，每个波源有中心的隆起/凹坑（随后回弹振荡）
//      和向外扩散的环形波列。波速按深水色散关系：ω² = g·k，波列前沿以群速度 ω/(2k) 推进，
//      所以长波跑在前面、短波跟在后面，越远越低、逐渐消失。
const WAVE_SOURCES = 12;
const WAVE_GLSL = /* glsl */`
  uniform vec4 uWaveSrc[${WAVE_SOURCES}];     // xy = 位置(x,z)，z = 产生时刻，w = 振幅（米，正 = 隆起，负 = 凹坑）
  uniform float uWaveTime;
  float waveRing(float r, float tau, float k) {
    float w = sqrt(9.8 * k), R = 0.5 * w / k * tau;            // 群速度 = 相速度 / 2
    float spread = 0.8 + 0.7 * tau;
    float env = r < R ? exp(-(R - r) / spread) : exp(-(r - R) * (r - R) / 1.2);
    return env * sin(k * r - w * tau);
  }
  float breachWave(vec2 p) {
    float h = 0.0;
    for (int i = 0; i < ${WAVE_SOURCES}; i++) {
      vec4 s = uWaveSrc[i];
      float tau = uWaveTime - s.z;
      if (s.w == 0.0 || tau < 0.0 || tau > 16.0) continue;
      float r = length(p - s.xy);
      if (r > 60.0) continue;
      float core = exp(-r * r / 7.0) * cos(4.2 * tau) * exp(-1.3 * tau);          // 中心隆起/凹坑并回弹
      float rings = (1.0 * waveRing(r, tau, 0.7) + 0.55 * waveRing(r, tau, 1.9))   // 长波 + 短波
                  * smoothstep(0.0, 0.35, tau) * exp(-0.1 * tau) / sqrt(1.0 + 0.25 * r);
      h += s.w * (core + rings);
    }
    return h;
  }
  vec2 breachWaveGrad(vec2 p) {
    const float e = 0.2;
    return vec2(breachWave(p + vec2(e, 0.0)) - breachWave(p - vec2(e, 0.0)),
                breachWave(p + vec2(0.0, e)) - breachWave(p - vec2(0.0, e))) / (2.0 * e);
  }
`;

// 海面顶点：浪高、斜率和白沫的多少（0–1）。浪高取中心和前后左右共 5 点，斜率和弯曲程度都由它们得出
const SURFACE_GLSL = WAVE_GLSL + /* glsl */`
  varying vec2 vWaveGrad; varying float vFoam;
  float surfaceWave(vec2 p) {
    const float e = 0.2;
    float h = breachWave(p), x1 = breachWave(p + vec2(e, 0.0)), x0 = breachWave(p - vec2(e, 0.0)),
          z1 = breachWave(p + vec2(0.0, e)), z0 = breachWave(p - vec2(0.0, e));
    vWaveGrad = vec2(x1 - x0, z1 - z0) / (2.0 * e);
    // 浪尖：高出海面、向上拱起的地方；很陡的浪面也有一些
    float bend = -(x1 + x0 + z1 + z0 - 4.0 * h) / (e * e);
    float crest = smoothstep(0.08, 0.9, bend) * smoothstep(0.0, 0.15, h), steep = smoothstep(0.35, 0.9, length(vWaveGrad));
    // 身体出入水处打碎的水：留下一片稀疏的白沫，慢慢散开、消失
    float left = 0.0;
    for (int i = 0; i < ${WAVE_SOURCES}; i++) {
      vec4 s = uWaveSrc[i];
      float tau = uWaveTime - s.z;
      if (s.w == 0.0 || tau < 0.0 || tau > 12.0) continue;
      float R = 1.8 + 1.3 * sqrt(tau);
      left = max(left, smoothstep(0.03, 0.3, abs(s.w)) * min(1.0, tau * 5.0) * exp(-tau / 3.5) * (1.0 - smoothstep(0.3 * R, R, length(p - s.xy))));
    }
    vFoam = min(1.0, 0.7 * crest + 0.3 * steep + 0.6 * left);
    return h;
  }
`;

// 白沫的花纹：可平铺的贴图，亮处是气泡之间的细网（离最近两个气泡中心的距离之差小），大小两层气泡叠加
function makeFoamTexture() {
  const S = 256, data = new Uint8Array(S * S), sum = new Float32Array(S * S);
  for (const [cells, amp] of [[14, 0.6], [34, 0.4]]) {
    const ox = Float32Array.from({ length: cells * cells }, Math.random), oy = Float32Array.from(ox, Math.random);
    for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
      const gx = x / S * cells, gy = y / S * cells, cx = Math.floor(gx), cy = Math.floor(gy);
      let d1 = 9, d2 = 9;
      for (let j = cy - 1; j <= cy + 1; j++) for (let i = cx - 1; i <= cx + 1; i++) {
        const k = ((j + cells) % cells) * cells + (i + cells) % cells, d = Math.hypot(i + ox[k] - gx, j + oy[k] - gy);
        if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) d2 = d;
      }
      sum[y * S + x] += amp * Math.max(0, 1 - (d2 - d1) * 1.6);
    }
  }
  for (let i = 0; i < data.length; i++) data[i] = sum[i] * 255;
  const t = new THREE.DataTexture(data, S, S, THREE.RedFormat);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter;
  t.generateMipmaps = true; t.anisotropy = 4;
  t.needsUpdate = true;
  return t;
}

// 海面网格：以原点（鲸鱼跃身处）为中心的环形网格，36 米内每 0.3 米一圈，之外逐圈放大到 15 公里。
// 建在 XY 平面上（与 PlaneGeometry 相同），使用时绕 X 轴转 -90°。
function makeSurfaceGeometry() {
  const radii = [];
  for (let j = 0; j <= 120; j++) radii.push(j * 0.3);
  while (radii[radii.length - 1] < 15000) radii.push(radii[radii.length - 1] * 1.06);
  const A = 256, pos = [], idx = [];
  for (const r of radii) for (let i = 0; i <= A; i++) {
    const th = (i / A) * Math.PI * 2;
    pos.push(Math.cos(th) * r, Math.sin(th) * r, 0);
  }
  for (let j = 0; j < radii.length - 1; j++) for (let i = 0; i < A; i++) {
    const a = j * (A + 1) + i, b = a + 1, c = a + A + 1, d = c + 1;
    idx.push(a, c, b, c, d, b);                 // 从 +Z 看逆时针：法线朝上（转动后朝 +Y）
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeBoundingSphere();
  return g;
}

export class OceanEnvironment {
  // hemi（可选）：场景里的半球光，开启海洋环境时随天色变暗，关闭时恢复
  constructor({ renderer, scene, camera, sun, hemi = null, base = '.' }) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.sun = sun;
    this.hemi = hemi;
    this.enabled = false;
    this.time = 0;
    // 一天中的时刻：主光（太阳或月亮）方向 sunDir 随时刻原地更新，各材质直接引用它
    this.hour = DEFAULT_HOUR;
    this.state = lightState(DEFAULT_HOUR);
    this.sunDir = this.state.keyDir;
    this.haze = HAZE.clone();                // 远处海面 / 雾的颜色（随天色变化）
    this.lightRel = new THREE.Color(1, 1, 1); // 不受光照计算的东西（浪花、泡沫等）相对白天的亮度
    this.uwShallow = UW_SHALLOW.clone();
    this.uwDeep = UW_DEEP.clone();
    this.uwDeepView = UW_DEEP.clone();       // 水下背景、海面底面用的深处颜色（= uwDeep，水下灯光打开时渐变到灯光水色）
    this.uwLight = 0;
    this.lightTarget = LIGHT;                // 水下灯光的目标值（调试用）

    this.root = new THREE.Group();
    this.root.name = 'ocean-environment';
    this.root.visible = false;
    scene.add(this.root);

    this.above = new THREE.Group();      // 只在水面上可见：天空、云、雪山
    this.below = new THREE.Group();      // 只在水下可见：底面、背景、光束、颗粒
    this.root.add(this.above, this.below);

    // 所有材质共享的 uniform
    this.uniforms = {
      uTime: { value: 0 },
      uOceanOn: { value: 0 },
      uWaterColor: { value: UW_SHALLOW.clone() },
      uCaustic: { value: 1.0 },
      uLight: { value: this.lightRel },
      uAbsorb: { value: 1.0 },          // 材质按深度变暗的程度（水下灯光打开时为 0）
    };

    // 跃身激起的浪（所有海面相关材质共用）
    this.waveSrc = Array.from({ length: WAVE_SOURCES }, () => new THREE.Vector4(0, 0, -100, 0));
    this.waveUniforms = { uWaveSrc: { value: this.waveSrc }, uWaveTime: { value: 0 } };
    this.surfaceGeometry = makeSurfaceGeometry();

    const loader = new THREE.TextureLoader();
    this.normals = loader.load(`${base}/textures/waternormals.jpg`, (t) => { t.wrapS = t.wrapT = THREE.RepeatWrapping; });
    this.normals.wrapS = this.normals.wrapT = THREE.RepeatWrapping;

    this._buildBackdrop(base);
    this._buildWater();
    this._buildUnderwater();
    this.splash = new Splash(this);
    this.root.add(this.splash.object);
    this.envMap = null;                      // 照片加载完成后生成（见 _buildBackdrop）
    this._applyLight();
  }

  // ---------------------------------------------------------------- 天空与远处雪山（真实照片）
  // 一张连续的全景照片，按柱面投影贴在跟随相机的大球内侧，不重复、不镜像。照片以外的方向是开阔的海面：
  // 照片左右两端是同一列晴空的颜色，直接延伸出去；顶边以上过渡到天顶，海平线以下过渡成海水颜色（实际被海面挡住）。
  // 昼夜：照片（白天拍的）按天空亮度和色调调暗、变色；山和天空按遮罩图分开
  // 调色，再加上太阳一侧地平线的霞光、日轮、月亮和星星——日月星辰被山挡住，星星也被云挡住。
  _buildBackdrop(base) {
    let waiting = 3;
    const loaded = () => { if (--waiting === 0) this._buildEnvMap(); };
    const loader = new THREE.TextureLoader();
    const tex = loader.load(`${base}/${PANO.url}`, loaded), mask = loader.load(`${base}/${PANO.mask}`, loaded),
      land = loader.load(`${base}/${PANO.land}`, loaded);
    for (const t of [tex, land]) { t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8; }
    this.backdropUniforms = {
      tPhoto: { value: tex }, tMask: { value: mask }, tLand: { value: land }, uLandFrom: { value: PANO.landFrom },
      uExposure: { value: EXPOSURE_ABOVE },
      uK: { value: THREE.MathUtils.degToRad(PANO.fov) / PANO.width },   // 每个像素对应的角度
      uSize: { value: new THREE.Vector2(PANO.width, PANO.height) },
      uHorizon: { value: PANO.horizonRow },
      uCenter: { value: THREE.MathUtils.degToRad(PANO.centerAzimuth) },
      uZenith: { value: new THREE.Color(0x061d4d) },             // 天顶颜色（显示颜色），比照片顶边略深
      uSea: { value: new THREE.Color(0x24314f) },
      uACESIn: { value: ACES_IN.clone().invert() },
      uACESOutInv: { value: ACES_OUT.clone().invert() },
      // 昼夜（见 _applyLight）
      uTime: this.uniforms.uTime,
      uSkyK: { value: 1 }, uDesat: { value: 0 }, uStars: { value: 0 }, uMoonVis: { value: 0 },
      uDiscs: { value: 1 },                                      // 生成环境光照时不画日月星辰
      uTintLand: { value: new THREE.Color(1, 1, 1) }, uTintSky: { value: new THREE.Color(1, 1, 1) },
      uGlow: { value: new THREE.Color(0, 0, 0) }, uSunCol: { value: new THREE.Color(1, 1, 1) },
      uSunDir: { value: this.state.sunDir }, uMoonDir: { value: this.state.moonDir },
    };
    const mat = new THREE.ShaderMaterial({
      uniforms: this.backdropUniforms,
      vertexShader: /* glsl */`
        varying vec3 vDir;
        void main() {
          vDir = position;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: /* glsl */`
        uniform sampler2D tPhoto, tMask, tLand; uniform float uLandFrom, uExposure, uK, uHorizon, uCenter;
        uniform vec2 uSize; uniform vec3 uZenith, uSea; uniform mat3 uACESIn, uACESOutInv;
        uniform float uTime, uSkyK, uDesat, uStars, uMoonVis, uDiscs;
        uniform vec3 uTintLand, uTintSky, uGlow, uSunCol, uSunDir, uMoonDir;
        varying vec3 vDir;
        float hash3(vec3 p) { p = fract(p * 0.1031); p += dot(p, p.zyx + 31.32); return fract((p.x + p.y) * p.z); }
        // 星星：把方向放大后落在哪个立方格里，少数格子里有一颗星（位置、亮度、颜色随机），轻微闪烁
        vec3 starField(vec3 d) {
          vec3 p = d * 420.0, c = floor(p);
          float h = hash3(c);
          if (h < 0.99) return vec3(0.0);
          vec3 o = vec3(hash3(c + 17.1), hash3(c + 41.7), hash3(c + 73.3)) * 0.5 + 0.25;
          float r = length(p - c - o);
          float b = 0.08 + pow((h - 0.99) / 0.01, 4.0);           // 暗星多、亮星少
          float tw = 0.7 + 0.3 * sin(uTime * (2.0 + 3.0 * fract(h * 91.7)) + h * 600.0);
          return mix(vec3(0.8, 0.86, 1.0), vec3(1.0, 0.88, 0.72), fract(h * 37.3)) * b * tw * smoothstep(0.4, 0.05, r);
        }
        float invFit(float y) {
          y = clamp(y, 0.0, 0.995);
          float A = 1.0 - 0.983729 * y, B = 0.0245786 - 0.432951 * y, C = -(0.000090537 + 0.238081 * y);
          return (-B + sqrt(B * B - 4.0 * A * C)) / (2.0 * A);
        }
        vec3 inverseACES(vec3 c) {
          vec3 v = uACESOutInv * c;
          v = vec3(invFit(v.r), invFit(v.g), invFit(v.b));
          return max(uACESIn * v, 0.0) * (0.6 / uExposure);
        }
        void main() {
          vec3 d = normalize(vDir);
          d.x += length(d.xz) < 1e-5 ? 1e-5 : 0.0;                 // 正上/正下方：atan(0, 0) 没有定义（会得到 NaN）
          float az = mod(atan(d.z, d.x) - uCenter + 3.14159265, 6.2831853) - 3.14159265;   // [-π, π]
          float u = 0.5 + az / uK / uSize.x;                       // 照片以外：贴图夹在边缘，就是晴空
          float rows = d.y / max(length(d.xz), 1e-4) / uK;         // 海平线以上多少像素
          float v = (uHorizon - rows) / uSize.y;                   // 0 = 照片顶边，1 = 底边
          float el = asin(clamp(d.y, -1.0, 1.0));
          // 贴图默认 flipY：纹理坐标 y = 1 是照片顶边。方位角在背后由 π 跳到 -π，用 textureGrad 免得那里选错 mipmap
          vec2 uv = vec2(clamp(u, 0.0, 1.0), 1.0 - clamp(v, 0.0, 1.0));
          vec2 gx = dFdx(uv), gy = dFdy(uv);
          if (abs(gx.x) + abs(gy.x) > 0.5) { gx.x = 0.0; gy.x = 0.0; }
          vec3 col = textureGrad(tPhoto, uv, gx, gy).rgb;
          vec2 ls = vec2(1.0, 1.0 / (1.0 - uLandFrom));            // 山脉一条用高分辨率的那张，上边缘渐变过去
          col = mix(col, textureGrad(tLand, uv * ls, gx * ls, gy * ls).rgb, smoothstep(uLandFrom + 0.005, uLandFrom + 0.03, v));
          vec2 mask = textureGrad(tMask, uv, gx, gy).rg;           // 山、云
          col = mix(col, uZenith, smoothstep(0.0, 0.9, el - atan(uHorizon * uK)));
          col = mix(col, uSea, smoothstep(1.0, 1.1, v));
          // ---- 昼夜：land = 1 是山和海，0 是天空
          float land = v < 0.0 ? 0.0 : mask.r;
          vec3 rad = inverseACES(col);
          rad = mix(rad, vec3(dot(rad, vec3(0.2126, 0.7152, 0.0722))), uDesat) * uSkyK * mix(uTintSky, uTintLand, land);
          float skyW = (1.0 - land) * smoothstep(-0.003, 0.003, el);
          // 太阳一侧地平线上的霞光：先把那里的天空（和远处的雾气、淡山）染成霞光的颜色，再加亮
          vec2 hd = normalize(d.xz + 1e-6), sd = normalize(uSunDir.xz + 1e-6);
          float toward = clamp(0.5 + 0.5 * dot(hd, sd), 0.0, 1.0), e0 = max(el, 0.0);
          float g = pow(toward, 12.0) * exp(-e0 / 0.1) + 0.35 * pow(toward, 3.0) * exp(-e0 / 0.3);
          vec3 hue = uGlow / max(uGlow.r, 1e-3);
          float gw = clamp(uGlow.r * 0.3 * g, 0.0, 1.0) * (skyW + 0.5 * land * step(0.0, el));
          rad = mix(rad, rad * hue * 1.5, gw) + uGlow * uSkyK * g * skyW * 0.5;
          // 日轮（视半径约 0.27°）和光晕
          float cs = length(d - uSunDir);
          rad += uSunCol * (smoothstep(0.0056, 0.0046, cs) * 40.0 + exp(-cs / 0.02) * 1.2 + exp(-cs / 0.08) * 0.1) * skyW * uDiscs;
          // 满月：圆盘上几块暗色的“月海”，周围一圈淡淡的光晕
          vec3 md = d - uMoonDir;
          float cm = length(md);
          vec3 t1 = normalize(cross(uMoonDir, vec3(0.0, 1.0, 0.0))), t2 = cross(t1, uMoonDir);
          vec2 q = vec2(dot(md, t1), dot(md, t2)) / 0.0047;
          float mare = 0.35 * smoothstep(0.38, 0.2, length(q - vec2(-0.25, 0.22))) + 0.3 * smoothstep(0.3, 0.14, length(q - vec2(0.22, 0.3)))
                     + 0.25 * smoothstep(0.26, 0.1, length(q - vec2(0.05, -0.32)));
          rad += uMoonVis * (vec3(0.95, 0.96, 1.0) * smoothstep(0.0054, 0.0046, cm) * 0.6 * (1.0 - mare)
                            + vec3(0.6, 0.7, 1.0) * (exp(-cm / 0.03) * 0.02 + exp(-cm / 0.25) * 0.004)) * skyW * uDiscs;
          // 星星：天黑以后出现，月亮附近和地平线附近看不见
          rad += starField(d) * 0.1 * uStars * skyW * uDiscs * (1.0 - (v < 0.0 ? 0.0 : mask.g)) * smoothstep(0.0, 0.1, el) * (1.0 - 0.85 * uMoonVis * exp(-cm / 0.35));
          // 生成环境光照时（uDiscs = 0）把天空补亮：照片的天空很深，直接用的话鲸鱼背上太暗
          rad *= 1.0 + (1.0 - uDiscs) * (1.0 - land) * (0.5 + 1.9 * smoothstep(0.0, 0.8, el));
          gl_FragColor = vec4(rad, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
      side: THREE.BackSide, depthWrite: false, fog: false,
    });
    this.backdropMaterial = mat;
    const dome = new THREE.Mesh(new THREE.SphereGeometry(50000, 64, 32), mat);
    dome.renderOrder = -10;
    dome.frustumCulled = false;
    dome.name = 'backdrop';
    this.backdrop = dome;
    this.above.add(dome);
  }

  // ---------------------------------------------------------------- 海面（从上方看）
  _buildWater() {
    const water = new Water(this.surfaceGeometry, {
      textureWidth: 1024, textureHeight: 1024,
      waterNormals: this.normals,
      sunDirection: this.sunDir.clone(),
      sunColor: WATER_SUN,
      waterColor: WATER_COLOR.clone(),
      distortionScale: 2.2,
      fog: true,
      alpha: 0.94,
    });
    water.rotation.x = -Math.PI / 2;
    water.material.transparent = true;
    water.material.uniforms.size.value = 1.6;
    // 倒影贴图用半精度浮点：夜里亮度很低，8 位贴图会量化出成块的偏色
    water.material.uniforms.mirrorSampler.value.type = THREE.HalfFloatType;
    // 跃身激起的浪：顶点上下起伏，法线叠加波面斜率，浪尖和出入水处有细碎的白沫
    Object.assign(water.material.uniforms, this.waveUniforms);
    // 昼夜：uAmbient 是天空亮度（原来固定的 0.1 底色随之变暗），
    // uGlint：太阳低或月夜时，日/月在海面上的那条闪光带（白天为 0，与原来一样）
    Object.assign(water.material.uniforms, { uAmbient: { value: new THREE.Color(1, 1, 1) }, uGlint: { value: 0 },
      uLight: this.uniforms.uLight, tFoam: { value: makeFoamTexture() } });
    water.material.vertexShader = water.material.vertexShader
      .replace('void main() {', SURFACE_GLSL + '\nvoid main() {')
      .replace(/mirrorCoord = modelMatrix \* vec4\( position, 1\.0 \);\s*worldPosition = mirrorCoord\.xyzw;\s*mirrorCoord = textureMatrix \* mirrorCoord;\s*vec4 mvPosition =\s*modelViewMatrix \* vec4\( position, 1\.0 \);/,
        `worldPosition = modelMatrix * vec4( position, 1.0 );
         worldPosition.y += surfaceWave( worldPosition.xz );
         mirrorCoord = textureMatrix * worldPosition;
         vec4 mvPosition = viewMatrix * worldPosition;`);
    water.material.fragmentShader = water.material.fragmentShader
      .replace('void main() {', 'varying vec2 vWaveGrad; varying float vFoam;\nuniform vec3 uAmbient, uLight; uniform float uGlint; uniform sampler2D tFoam;\nvoid main() {')
      // 倒影亮度仍然限制在 1 以内（与原来的 8 位贴图一致，白天画面不变）
      .replace('vec3 reflectionSample = vec3( texture2D( mirrorSampler, mirrorCoord.xy / mirrorCoord.w + distortion ) );',
        'vec3 reflectionSample = min( texture2D( mirrorSampler, mirrorCoord.xy / mirrorCoord.w + distortion ).rgb, vec3( 1.0 ) );')
      .replace('( vec3( 0.1 ) + reflectionSample * 0.9 + reflectionSample * specularLight )',
        '( uAmbient * 0.1 + reflectionSample * 0.9 + reflectionSample * specularLight + specularLight * uGlint )')
      .replace('vec3 surfaceNormal = normalize( noise.xzy * vec3( 1.5, 1.0, 1.5 ) );',
        'vec3 surfaceNormal = normalize( noise.xzy * vec3( 1.5, 1.0, 1.5 ) + vec3( -vWaveGrad.x, 0.0, -vWaveGrad.y ) * 2.5 );')
      // 倒影按波面斜率扭曲：浪的起伏主要就是靠倒影的变形看出来的
      .replace('vec2 distortion = surfaceNormal.xz * ( 0.001 + 1.0 / distance ) * distortionScale;',
        'vec2 distortion = surfaceNormal.xz * ( 0.001 + 1.0 / distance ) * distortionScale - vWaveGrad * 0.2;')
      .replace('vec3 outgoingLight = albedo;',
        `vec3 outgoingLight = albedo;
         if ( vFoam > 0.01 ) {
           // 两层细网（约 2.4 米、0.9 米一块）缓慢错动，再用一层大花纹打散，免得连成整片均匀的网
           vec2 fp = worldPosition.xz - vWaveGrad * 0.4;
           float web = texture2D( tFoam, fp * 0.41 + vec2( time * 0.008, 0.0 ) ).r * 0.5 + texture2D( tFoam, fp.yx * 1.13 - vec2( 0.0, time * 0.015 ) ).r * 0.5;
           float amount = vFoam * ( 0.45 + 1.1 * texture2D( tFoam, fp * 0.09 + 0.3 ).r );
           float edge = mix( 0.8, 0.2, min( amount, 1.0 ) );
           float foam = smoothstep( edge, edge + 0.42, web ) * smoothstep( 0.01, 0.15, vFoam );
           outgoingLight = mix( outgoingLight, vec3( ${FOAM_COLOR.toArray().map((v) => v.toFixed(2)).join(', ')} ) * ( 0.6 + 0.4 * web ) * uLight, 0.85 * foam );
         }`);
    if (!water.material.vertexShader.includes('surfaceWave( worldPosition.xz )')) console.warn('ocean: Water.js 顶点着色器未能打补丁');
    if (!water.material.fragmentShader.includes('uAmbient * 0.1') || !water.material.fragmentShader.includes('min( texture2D( mirrorSampler') || !water.material.fragmentShader.includes('tFoam, fp')) console.warn('ocean: Water.js 片元着色器未能打补丁（昼夜、白沫）');
    water.renderOrder = 1;
    this.water = water;
    this.root.add(water);
  }

  // ---------------------------------------------------------------- 水下
  _buildUnderwater() {
    const U = this.uniforms;
    // 从水下看到的海面：每个像素用多层波浪的法线做真实折射——
    //   折射光线能出水的地方看到天空（正上方约 48.6° 的“斯涅尔窗”，被波浪打碎成亮斑），
    //   出不去的地方发生全反射，映出下面深蓝的海水；太阳经波面折射形成闪烁的亮点。
    this.uwFog = { color: UW_SHALLOW.clone(), density: 0.019 };
    this.fogAbove = new THREE.FogExp2(HAZE, 0.00007);
    this.fogAbove.color = this.haze;
    this.fogBelow = new THREE.FogExp2(0xffffff, this.uwFog.density);
    this.fogBelow.color = this.uwFog.color;          // 与水下各材质共用同一个颜色对象
    const surf = new THREE.Mesh(this.surfaceGeometry, new THREE.ShaderMaterial({
      uniforms: {
        ...this.waveUniforms,
        uTime: U.uTime, normalSampler: { value: this.normals },
        uFogColor: { value: this.uwFog.color }, uFogDensity: { value: this.uwFog.density },
        uDeep: { value: this.uwDeepView }, uSun: { value: this.sunDir },
        uSkyCol: { value: new THREE.Color(1, 1, 1) }, uSunCol: { value: new THREE.Color(1.0, 0.96, 0.88) },
      },
      vertexShader: /* glsl */`
        ${WAVE_GLSL}
        varying vec3 vWorld; varying vec2 vWaveGrad;
        void main() {
          vec4 w = modelMatrix * vec4(position, 1.0);
          w.y += breachWave(w.xz);
          vWaveGrad = breachWaveGrad(w.xz);
          vWorld = w.xyz;
          gl_Position = projectionMatrix * viewMatrix * w;
        }`,
      fragmentShader: /* glsl */`
        uniform float uTime; uniform sampler2D normalSampler; uniform vec3 uFogColor, uDeep, uSun, uSkyCol, uSunCol; uniform float uFogDensity;
        varying vec3 vWorld; varying vec2 vWaveGrad;
        vec2 tn(vec2 uv) { return texture2D(normalSampler, uv).rg * 2.0 - 1.0; }
        // 海面法线（朝上）：长涌浪 + 中等波 + 细碎波纹，各自朝不同方向移动
        vec3 waveNormal(vec2 p, float fade) {
          vec2 g = tn(p / 23.0 + vec2(0.011, 0.007) * uTime) * 1.0
                 + tn(p / 7.3 + vec2(-0.021, 0.016) * uTime) * 0.8
                 + tn(p / 2.6 + vec2(0.035, -0.028) * uTime) * 0.55 * fade
                 + tn(p / 0.9 + vec2(-0.05, -0.043) * uTime) * 0.3 * fade;
          return normalize(vec3(g.x * 0.3 - vWaveGrad.x, 1.0, g.y * 0.3 - vWaveGrad.y));
        }
        void main() {
          vec3 D = vWorld - cameraPosition;
          float dist = length(D);
          vec3 V = D / dist;                                      // 视线（向上）
          float fade = exp(-dist * 0.04);                         // 远处细波纹会闪烁，逐渐去掉
          vec3 N = waveNormal(vWorld.xz, fade);
          vec3 T = refract(V, -N, 1.333);                         // 水 → 空气
          vec3 R = reflect(V, -N);                                // 全反射 / 部分反射（向下）
          // 反射：反射光线近乎水平时看到的就是远处的水色（与下方开阔水域一致），越往下越暗
          vec3 refl = mix(uFogColor, mix(uFogColor, uDeep, 0.5) * 0.8, smoothstep(0.0, 0.8, -R.y));
          vec3 col = refl;
          if (dot(T, T) > 0.0) {
            float cosT = max(dot(T, N), 0.0);
            float F = 0.02 + 0.98 * pow(1.0 - cosT, 5.0);         // 接近临界角时反射迅速增强
            vec3 sky = mix(vec3(0.75, 0.92, 1.1), vec3(0.35, 0.62, 1.05), pow(max(T.y, 0.0), 0.5)) * 1.35 * uSkyCol;
            float sunDot = max(dot(T, uSun), 0.0);
            vec3 sun = uSunCol * (pow(sunDot, 400.0) * 60.0 + pow(sunDot, 40.0) * 2.5);
            col = mix(sky + sun, refl, F);
          }
          // 水对光的吸收：距离越远越接近水色，远处与下方的水自然衔接，没有硬边
          col = mix(uFogColor, col, exp(-dist * uFogDensity));
          gl_FragColor = vec4(col, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
      side: THREE.BackSide,
    }));
    surf.rotation.x = -Math.PI / 2;
    surf.position.y = -0.02;
    this.below.add(surf);
    this.uwSurface = surf;

    // 水下背景：上亮下暗的渐变球，跟随相机
    const bg = new THREE.Mesh(new THREE.SphereGeometry(500, 32, 16), new THREE.ShaderMaterial({
      uniforms: { uFogColor: { value: this.uwFog.color }, uDeep: { value: this.uwDeepView } },
      vertexShader: /* glsl */`varying vec3 vDir; void main() { vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: /* glsl */`
        uniform vec3 uFogColor; uniform vec3 uDeep; varying vec3 vDir;
        void main() {
          vec3 col = mix(uFogColor, uDeep, smoothstep(0.05, -0.8, vDir.y));
          col = mix(col, uFogColor * 1.25, smoothstep(0.1, 0.8, vDir.y));
          gl_FragColor = vec4(col, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
      side: THREE.BackSide, depthWrite: false, fog: false,
    }));
    bg.renderOrder = -2;
    this.uwBackground = bg;
    this.below.add(bg);

    // 光束：从海面斜射下来的几道光（加法混合的竖直面片，始终朝向相机）
    const shaftMat = new THREE.ShaderMaterial({
      uniforms: { uTime: U.uTime, uShaft: { value: new THREE.Color(0.55, 0.85, 1.0).multiplyScalar(0.32) } },
      vertexShader: /* glsl */`
        varying vec2 vUv; varying vec3 vWorld;
        void main() {
          vUv = uv;
          vec4 w = modelMatrix * vec4(position, 1.0);
          vWorld = w.xyz;
          gl_Position = projectionMatrix * viewMatrix * w;
        }`,
      fragmentShader: /* glsl */`
        uniform float uTime; uniform vec3 uShaft; varying vec2 vUv; varying vec3 vWorld;
        void main() {
          float fall = pow(vUv.y, 2.2);
          float flick = 0.65 + 0.35 * sin(uTime * 0.7 + vUv.x * 3.0);
          float taper = smoothstep(0.0, 0.35 + 0.15 * (1.0 - vUv.y), min(vUv.x, 1.0 - vUv.x));
          vec3 V = normalize(vWorld - cameraPosition);
          float d = length(vWorld - cameraPosition);
          float fade = exp(-d * 0.045) * smoothstep(2.0, 7.0, d)  // 远处淡出（水的吸收），贴脸的也淡出
                     * smoothstep(1.0, 0.85, vUv.y)            // 顶端柔和
                     * pow(1.0 - abs(V.y), 2.0);               // 仰视/俯视时淡出，避免看到面片
          gl_FragColor = vec4(uShaft * taper * fall * flick * fade, 1.0);
        }`,
      transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
    });
    this.shaftMaterial = shaftMat;
    this.shafts = [];
    for (let i = 0; i < 22; i++) {
      const w = 1 + Math.random() * 3.5, h = 26 + Math.random() * 22;
      const g = new THREE.PlaneGeometry(w, h);
      g.translate(0, -h / 2, 0);
      const m = new THREE.Mesh(g, shaftMat);
      m.userData.off = new THREE.Vector2((Math.random() - 0.5) * 60, (Math.random() - 0.5) * 60);
      m.userData.phase = Math.random() * 6.28;
      m.renderOrder = 3;
      this.shafts.push(m);
      this.below.add(m);
    }

    // 悬浮颗粒（海雪）
    const N = 1600, p = new Float32Array(N * 3);
    for (let i = 0; i < N * 3; i++) p[i] = (Math.random() - 0.5) * 50;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(p, 3));
    this.snow = new THREE.Points(g, new THREE.PointsMaterial({
      color: SNOW_COLOR.clone(), size: 0.05, transparent: true, opacity: 0.55, depthWrite: false,
    }));
    this.snow.frustumCulled = false;
    this.below.add(this.snow);
  }

  // ---------------------------------------------------------------- 环境光照（照片背景 → PMREM）
  // 天色变化时重新生成（见 update：变化明显时才生成，最多每 0.3 秒一次）
  _buildEnvMap() {
    if (!this.envScene) {
      this.pmrem = new THREE.PMREMGenerator(this.renderer);
      const s = this.envScene = new THREE.Scene();
      s.add(new THREE.Mesh(new THREE.SphereGeometry(5000, 64, 32), this.backdropMaterial));
      this.envSea = new THREE.MeshBasicMaterial({ color: ENV_SEA.clone() });
      const sea = new THREE.Mesh(new THREE.CircleGeometry(4000, 32), this.envSea);
      sea.rotation.x = -Math.PI / 2;
      s.add(sea);
    }
    this.envSea.color.copy(ENV_SEA).multiply(this.state.ambient);
    this.backdropUniforms.uExposure.value = EXPOSURE_ABOVE;
    this.backdropUniforms.uDiscs.value = 0;
    const old = this.envMap;
    this.envMap = this.pmrem.fromScene(this.envScene, 0.02, 0.1, 10000).texture;
    this.backdropUniforms.uDiscs.value = 1;
    if (this.enabled && !(this.uwLight >= 0.5 && this.camera.position.y < 0)) this.scene.environment = this.envMap;   // 水下灯光时用水下贴图
    old?.dispose();
    this.envKey = this._envKey();
    this.envAt = performance.now();
  }

  // 环境光照依赖的天色参数，变化超过一定程度才重新生成
  _envKey() {
    const st = this.state, g = st.glow;
    return [Math.log(st.skyK), st.tintLand.r, st.tintLand.g, st.tintLand.b, st.tintSky.r, st.tintSky.g, st.tintSky.b,
      st.desat, g.r, g.g, g.b, st.sunDir.x * g.r, st.sunDir.z * g.r];
  }

  // ---------------------------------------------------------------- 鲸鱼皮肤：水下吸收 + 焦散（也用于实例化的鱼）
  patchMaterial(material) {
    const U = this.uniforms;
    material.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, U);
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vOceanWorld;')
        .replace('#include <project_vertex>', `#include <project_vertex>
          #ifdef USE_INSTANCING
            vOceanWorld = (modelMatrix * instanceMatrix * vec4(transformed, 1.0)).xyz;
          #else
            vOceanWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;
          #endif`);
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>
          varying vec3 vOceanWorld;
          uniform float uTime; uniform float uOceanOn; uniform vec3 uWaterColor; uniform float uCaustic; uniform float uAbsorb;
          vec2 oceanHash(vec2 p) { p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3))); return fract(sin(p) * 43758.5453); }
          float oceanCell(vec2 p, float t) {               // Voronoi F2-F1：越接近 0 越靠近网格边缘
            vec2 g = floor(p), f = fract(p); float d1 = 8.0, d2 = 8.0;
            for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
              vec2 o = vec2(float(x), float(y));
              vec2 h = 0.5 + 0.45 * sin(t + 6.2831 * oceanHash(g + o));
              float d = length(o + h - f);
              if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) d2 = d;
            }
            return d2 - d1;
          }
          float oceanCaustic(vec2 p, float t) {
            float a = 1.0 - smoothstep(0.0, 0.22, oceanCell(p, t * 0.9));
            float b = 1.0 - smoothstep(0.0, 0.18, oceanCell(p * 1.63 + 7.3, t * 1.2));
            return pow(a, 3.0) + 0.6 * pow(b, 3.0);
          }`)
        // 在色调映射之前（线性颜色空间）叠加
        .replace('#include <tonemapping_fragment>', `
          if (uOceanOn > 0.5 && vOceanWorld.y < 0.0) {
            float d = -vOceanWorld.y;
            vec3 nW = normalize((vec4(normal, 0.0) * viewMatrix).xyz);
            float c = oceanCaustic(vOceanWorld.xz * 0.45, uTime);
            gl_FragColor.rgb += vec3(0.6, 0.85, 1.0) * c * uCaustic * max(nW.y, 0.0) * exp(-d * 0.1) * 0.35;
            gl_FragColor.rgb = mix(gl_FragColor.rgb, uWaterColor * 0.4, (1.0 - exp(-d * 0.12)) * uAbsorb);
          }
          #include <tonemapping_fragment>`);
    };
    material.customProgramCacheKey = () => 'ocean-patched';
    material.needsUpdate = true;
  }

  // ---------------------------------------------------------------- 开关
  enable() {
    if (this.enabled) return;
    this.enabled = true;
    const r = this.renderer, c = this.camera, s = this.scene;
    this.saved = {
      background: s.background, fog: s.fog, environment: s.environment, envI: s.environmentIntensity,
      exposure: r.toneMappingExposure, near: c.near, far: c.far,
      sunPos: this.sun.position.clone(), sunColor: this.sun.color.clone(), sunI: this.sun.intensity,
      hemiI: this.hemi?.intensity,
    };
    s.environment = this.envMap;
    c.near = 0.3; c.far = 120000; c.updateProjectionMatrix();
    this.root.visible = true;
    this.uniforms.uOceanOn.value = 1;
    this._medium = null;
    this.split = false;
    this._applyLight();
    this.update(0);
  }

  disable() {
    if (!this.enabled) return;
    this.enabled = false;
    const r = this.renderer, c = this.camera, s = this.scene, v = this.saved;
    s.background = v.background; s.fog = v.fog; s.environment = v.environment; s.environmentIntensity = v.envI;
    r.toneMappingExposure = v.exposure;
    c.near = v.near; c.far = v.far; c.updateProjectionMatrix();
    this.sun.position.copy(v.sunPos); this.sun.color.copy(v.sunColor); this.sun.intensity = v.sunI;
    if (this.hemi) this.hemi.intensity = v.hemiI;
    this.root.visible = false;
    this.uniforms.uOceanOn.value = 0;
    this.splash.clear();
  }

  // 在 (x, z) 处激起浪：amp > 0 隆起（出水），< 0 凹坑（入水）。
  // 0.5 秒内 4 米以内的同号波源合并（同一次出入水的多个身体点），振幅累加到上限。
  waveImpulse(x, z, amp) {
    const t = this.time;
    for (const s of this.waveSrc) {
      if (s.w !== 0 && t - s.z < 0.5 && Math.sign(s.w) === Math.sign(amp) && Math.hypot(s.x - x, s.y - z) < 4) {
        const k = Math.abs(amp) / (Math.abs(s.w) + Math.abs(amp));
        s.x += (x - s.x) * k; s.y += (z - s.y) * k;
        s.w = THREE.MathUtils.clamp(s.w + amp, -0.75, 0.45);
        return;
      }
    }
    // 换掉已经消失或影响最小的波源
    let best = this.waveSrc[0], bestScore = Infinity;
    for (const s of this.waveSrc) {
      const score = s.w === 0 ? -1 : Math.abs(s.w) * Math.exp(-0.2 * (t - s.z));
      if (score < bestScore) { best = s; bestScore = score; }
    }
    best.set(x, z, t, THREE.MathUtils.clamp(amp, -0.75, 0.45));
  }

  clearWaves() { for (const s of this.waveSrc) s.set(0, 0, -100, 0); }

  // 传入身体上的跟踪点（世界坐标），用于出入水的浪花和出水后身上往下淌的水
  // upper（可选）：points 中上半身（头、颈椎、胸椎）的下标，用来判断“上半身已落水”
  // fins（可选）：points 中胸鳍的下标
  track(points, dt, upper, fins) {
    if (this.enabled) this.splash.track(points, dt, upper, fins);
  }

  resetTracking() { this.splash.resetTracking(); }

  // ---------------------------------------------------------------- 一天中的时刻
  // hour：0–24（当地太阳时），超出范围自动折回
  setTimeOfDay(hour) {
    this.hour = ((hour % 24) + 24) % 24;
    lightState(this.hour, this.state);
    this._applyLight();
  }

  // 把 this.state（daylight.js）换算到各材质、灯光、雾和曝光上。白天（默认时刻）各值与原来相同。
  _applyLight() {
    const st = this.state, c = this._c ??= new THREE.Color();
    // 主光相对白天阳光的颜色和强度（每个通道分别算）
    const direct = (this._direct ??= new THREE.Color()).copy(st.keyColor).multiplyScalar(st.keyI);
    direct.r /= DAY_SUN.r; direct.g /= DAY_SUN.g; direct.b /= DAY_SUN.b;
    this.lightRel.copy(st.ambient).add(direct).multiplyScalar(0.5);
    const lum = this.lightRel.r * 0.2126 + this.lightRel.g * 0.7152 + this.lightRel.b * 0.0722;
    // 天空和远处
    const bu = this.backdropUniforms;
    bu.uSkyK.value = st.skyK; bu.uDesat.value = st.desat; bu.uStars.value = st.stars; bu.uMoonVis.value = st.moonVis;
    bu.uTintLand.value.copy(st.tintLand); bu.uTintSky.value.copy(st.tintSky); bu.uGlow.value.copy(st.glow);
    bu.uSunCol.value.copy(st.sunColor).multiplyScalar(st.sunDisc);
    this.haze.copy(HAZE).multiply(st.tintLand).multiplyScalar(st.skyK);
    // 海面：反射的天空由镜面渲染自动得到；这里是高光、底色和海水颜色
    const wu = this.water.material.uniforms;
    wu.sunDirection.value.copy(st.keyDir);
    wu.sunColor.value.copy(WATER_SUN).multiply(direct);
    wu.waterColor.value.copy(WATER_COLOR).multiply(st.ambient);
    wu.uAmbient.value.copy(st.ambient);
    // 月光很弱（约为阳光的 2.5%），月光带要放大才能看出来
    wu.uGlint.value = st.keyIsSun ? 3 * (1 - THREE.MathUtils.smoothstep(st.sunEl, 6, 20)) : 12;
    // 水下：海水本身仍然是蓝的，只按亮度变暗（保留少量色调）
    c.setRGB(lum, lum, lum).lerp(this.lightRel, 0.4);
    this.uwShallow.copy(UW_SHALLOW).multiply(c);
    this.uwDeep.copy(UW_DEEP).multiply(c);
    const su = this.uwSurface.material.uniforms;
    su.uSkyCol.value.copy(st.tintSky).multiplyScalar(st.skyK);
    su.uSunCol.value.setRGB(1.0, 0.96, 0.88).multiply(direct);
    this.shaftMaterial.uniforms.uShaft.value.setRGB(0.55, 0.85, 1.0).multiplyScalar(0.32).multiply(direct);
    this.snow.material.color.copy(SNOW_COLOR).multiply(c);
    this.uniforms.uCaustic.value = st.keyI;
    if (this.enabled) {
      if (this.hemi) this.hemi.intensity = this.saved.hemiI * (st.skyK + st.fill);
      this.sun.position.copy(st.keyDir).multiplyScalar(60);
      this._medium = null;
      this._setMedium(this.camera.position.y < 0);
    }
  }

  // sardine-school.html 的水下环境贴图：上亮下暗的渐变，正上方有太阳光斑（金属银光的反射来源）
  _waterEnv() {
    if (this.waterEnv) return this.waterEnv;
    const s = new THREE.Scene();
    const mat = new THREE.ShaderMaterial({
      side: THREE.BackSide, depthWrite: false,
      vertexShader: 'varying vec3 vd; void main(){ vd = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.); }',
      fragmentShader: `varying vec3 vd; void main(){
        float h = vd.y;
        vec3 deep = vec3(0.01, 0.06, 0.10), mid = vec3(0.05, 0.28, 0.42), top = vec3(0.75, 0.95, 1.0);
        vec3 c = h < 0.0 ? mix(mid, deep, -h) : mix(mid, top, pow(h, 2.5));
        c += vec3(2.5, 2.6, 2.4) * pow(max(h, 0.0), 40.0);
        gl_FragColor = vec4(c, 1.0); }`,
    });
    s.add(new THREE.Mesh(new THREE.SphereGeometry(10, 32, 16), mat));
    this.pmrem ??= new THREE.PMREMGenerator(this.renderer);
    this.waterEnv = this.pmrem.fromScene(s, 0.02).texture;
    mat.dispose();
    return this.waterEnv;
  }

  // 水下灯光 w（0–1）：在自然光照和 sardine-school.html 的明亮水下之间渐变（灯光打开时补光不起作用）
  setUnderwaterLight(w) {
    w = THREE.MathUtils.clamp(w, 0, 1);
    if (Math.abs(w - this.uwLight) < 1e-4) return;
    this.uwLight = w;
    this.uniforms.uAbsorb.value = 1 - w;
    if (this.enabled) { this._medium = null; this._setMedium(this.camera.position.y < 0); }
  }

  // 水下补光 k（0–1）：阳光 ×2.2、环境光 ×2.5、曝光 ×1.35
  setUnderwaterBoost(k) {
    k = THREE.MathUtils.clamp(k, 0, 1);
    if (Math.abs(k - (this.uwBoost ?? 0)) < 1e-4) return;
    this.uwBoost = k;
    if (this.enabled) { this._medium = null; this._setMedium(this.camera.position.y < 0); }
  }

  // 切换“水上 / 水下”的渲染状态（雾、背景、曝光、光照、可见物体）
  _setMedium(under) {
    if (this._medium === under) return;
    this._medium = under;
    const st = this.state;
    this.above.visible = !under;
    this.below.visible = under;
    this.water.visible = !under;
    this.scene.fog = under ? this.fogBelow : this.fogAbove;
    this.scene.background = under ? this.uwFog.color : this.haze;
    // 天黑后曝光放大（相机/人眼的适应），见 daylight.js
    const b = this.uwBoost ?? 0, expK = 1 + 0.35 * b, w = this.uwLight, lerp = THREE.MathUtils.lerp;
    // 水下灯光 w：各值从自然光照（含补光）渐变到 sardine-school.html 的设置
    const expBelow = lerp(EXPOSURE_BELOW * expK * st.adapt, LIGHT.exposure, w);
    this.renderer.toneMappingExposure = under ? expBelow : EXPOSURE_ABOVE * st.adapt;
    if (this.compositeMat) this.compositeMat.uniforms.uBelowGain.value = expBelow / (EXPOSURE_ABOVE * st.adapt);
    this.fogBelow.density = lerp(this.uwFog.density, LIGHT.fog, w);
    // 水下：环境光变弱变蓝，阳光被水吸收（补光时加强）
    // 灯光过半时换成与 sardine-school.html 相同的水下环境贴图（上亮下暗的水体）；换的那一刻两张贴图的亮度相接（envMatch）
    const useWater = under && w >= 0.5 && this.renderer;
    if (this.envMap || useWater) this.scene.environment = useWater ? this._waterEnv() : this.envMap;
    this.scene.environmentIntensity = !under ? ENV_ABOVE
      : useWater ? lerp(LIGHT.envMatch, LIGHT.env, (w - 0.5) / 0.5)
      : lerp(0.45 * (1 + 1.5 * b), LIGHT.env, w);
    this.sun.intensity = under ? lerp(1.8 * (1 + 1.2 * b) * st.keyI, LIGHT.sun, w) : 4.0 * st.keyI;
    this.sun.color.copy(st.keyColor);
    if (under) this.sun.color.multiply(UW_SUN).multiply(this._invDay ??= new THREE.Color(1 / DAY_SUN.r, 1 / DAY_SUN.g, 1 / DAY_SUN.b)).lerp(LIGHT.sunColor, w);
    if (this.hemi && this.saved) {
      const h = this.saved.hemiI * (st.skyK + st.fill);
      this.hemi.intensity = under ? lerp(h, LIGHT.hemi, w) : h;
    }
  }

  // 防水罩（镜头前 PORT_DIST 处的画面矩形）是否跨过水面：是则用半水半空合成
  _portCrossesSurface() {
    const c = this.camera, v = this._v ??= new THREE.Vector3();
    const hh = PORT_DIST * Math.tan(THREE.MathUtils.degToRad(c.fov / 2)), hw = hh * c.aspect;
    let lo = Infinity, hi = -Infinity;
    for (const [sx, sy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      v.set(sx * hw, sy * hh, -PORT_DIST).applyMatrix4(c.matrixWorld);
      lo = Math.min(lo, v.y); hi = Math.max(hi, v.y);
    }
    return lo < PORT_WAVE && hi > -PORT_WAVE;
  }

  // 屏幕上的水线：从左到右 n 列，每列水面占画面的高度（0 = 这一列全在水上，1 = 全在水下）；画面里没有水线、镜头在水上时返回 null。
  // 与 _buildComposite 着色器里的水线一致（改波浪公式时两边要一起改）
  waterline(n = 33) {
    if (!this.enabled) return null;
    const c = this.camera, line = this._line ??= [];
    line.length = n;
    if (!this.split) return c.position.y < 0 ? line.fill(1) : null;
    const v = this._v ??= new THREE.Vector3(), hh = PORT_DIST * Math.tan(THREE.MathUtils.degToRad(c.fov / 2)) / c.zoom, hw = hh * c.aspect;
    const above = (x, y) => {
      v.set(x * hw, y * hh, -PORT_DIST).applyMatrix4(c.matrixWorld);
      return v.y - portWave(v.x, v.z, this.time) - this._breachWave(v.x, v.z);
    };
    for (let i = 0; i < n; i++) {
      const x = i / (n - 1) * 2 - 1;
      let lo = -1, hi = 1;
      if (above(x, lo) >= 0) { line[i] = 0; continue; }
      if (above(x, hi) <= 0) { line[i] = 1; continue; }
      for (let k = 0; k < 10; k++) { const m = (lo + hi) / 2; if (above(x, m) < 0) lo = m; else hi = m; }
      line[i] = (lo + hi) / 4 + 0.5;
    }
    return line;
  }
  // WAVE_GLSL 里 breachWave 的 JS 版本
  _breachWave(x, z) {
    let h = 0;
    for (const s of this.waveSrc) {
      const tau = this.time - s.z;
      if (s.w === 0 || tau < 0 || tau > 16) continue;
      const r = Math.hypot(x - s.x, z - s.y);
      if (r > 60) continue;
      const ring = (k) => {
        const w = Math.sqrt(9.8 * k), R = 0.5 * w / k * tau;
        return (r < R ? Math.exp(-(R - r) / (0.8 + 0.7 * tau)) : Math.exp(-((r - R) ** 2) / 1.2)) * Math.sin(k * r - w * tau);
      };
      h += s.w * (Math.exp(-r * r / 7) * Math.cos(4.2 * tau) * Math.exp(-1.3 * tau)
        + (ring(0.7) + 0.55 * ring(1.9)) * THREE.MathUtils.smoothstep(tau, 0, 0.35) * Math.exp(-0.1 * tau) / Math.sqrt(1 + 0.25 * r));
    }
    return h;
  }

  update(dt) {
    if (!this.enabled) return;
    this.time += dt;
    this.uniforms.uTime.value = this.time;
    this.water.material.uniforms.time.value = this.time * 0.6;
    this.waveUniforms.uWaveTime.value = this.time;
    for (const w of this.waveSrc) if (w.w !== 0 && this.time - w.z > 16) w.set(0, 0, -100, 0);
    const cam = this.camera.position;
    this.camera.updateMatrixWorld();
    this.split = this._portCrossesSurface();
    const under = cam.y < 0;
    this._setMedium(under);
    if (under || this.split) {
      // 越深越暗
      const k = THREE.MathUtils.clamp(-cam.y / 45, 0, 1);
      this.uwFog.color.copy(this.uwShallow).lerp(this.uwDeep, k).lerp(LIGHT.water, this.uwLight);
      this.uwDeepView.copy(this.uwDeep).lerp(LIGHT.water, this.uwLight);
      this.uwBackground.position.copy(cam);
      for (const m of this.shafts) {
        const o = m.userData.off;
        let x = m.position.x, z = m.position.z;
        if (Math.abs(x - cam.x) > 32 || Math.abs(z - cam.z) > 32 || (x === 0 && z === 0)) {
          x = cam.x + o.x; z = cam.z + o.y;
        }
        m.position.set(x + Math.sin(this.time * 0.15 + m.userData.phase) * 0.02, 0, z);
        m.rotation.set(0, Math.atan2(cam.x - x, cam.z - z), 0);
        m.rotateX(-0.25);           // 顺着阳光方向略微倾斜
      }
      const p = this.snow.geometry.attributes.position;
      for (let i = 0; i < p.count; i++) {
        let x = p.getX(i) + Math.sin(this.time * 0.3 + i) * 0.002, y = p.getY(i) - dt * 0.05, z = p.getZ(i);
        x = cam.x + THREE.MathUtils.euclideanModulo(x - cam.x + 25, 50) - 25;
        y = cam.y + THREE.MathUtils.euclideanModulo(y - cam.y + 25, 50) - 25;
        z = cam.z + THREE.MathUtils.euclideanModulo(z - cam.z + 25, 50) - 25;
        if (y > -0.3) y = -0.3 - Math.random() * 20;                     // 颗粒只在水里，不在水面排成一行
        const dx = x - cam.x, dy = y - cam.y, dz = z - cam.z;
        if (dx * dx + dy * dy + dz * dz < 2.25) x += dx >= 0 ? 3 : -3;     // 别贴在镜头上变成大方块
        p.setXYZ(i, x, y, z);
      }
      p.needsUpdate = true;
    }
    if (!under || this.split) {
      // 背景球跟随相机，保持“无限远”
      this.backdrop.position.copy(cam);
    }
    this.uniforms.uWaterColor.value.copy(under || this.split ? this.uwFog.color : this.uwShallow);
    this.splash.update(dt);
    // 天色变化明显时重新生成环境光照
    if (this.envMap && performance.now() - this.envAt > 300) {
      const k = this._envKey();
      if (k.some((x, i) => Math.abs(x - this.envKey[i]) > 0.02)) this._buildEnvMap();
    }
  }

  // 每帧调用，代替 renderer.render(scene, camera)
  render() {
    const r = this.renderer, s = this.scene, c = this.camera;
    if (!this.enabled || !this.split) { r.render(s, c); return; }
    const size = r.getDrawingBufferSize(this._size ??= new THREE.Vector2());
    if (!this.rtAbove) {
      const opt = { type: THREE.HalfFloatType, samples: 4 };
      this.rtAbove = new THREE.WebGLRenderTarget(size.x, size.y, opt);
      this.rtBelow = new THREE.WebGLRenderTarget(size.x, size.y, opt);
      this._buildComposite();
    }
    if (this.rtAbove.width !== size.x || this.rtAbove.height !== size.y) {
      this.rtAbove.setSize(size.x, size.y); this.rtBelow.setSize(size.x, size.y);
    }
    // 两次渲染都从同一个镜头出发，只把相机稍微挪到水面的一侧，避免看到水面本身的切面
    const y0 = c.position.y, prevRT = r.getRenderTarget();
    this._setMedium(false);
    c.position.y = Math.max(y0, 0.12); c.updateMatrixWorld();
    r.setRenderTarget(this.rtAbove); r.render(s, c);
    this._setMedium(true);
    c.position.y = Math.min(y0, -0.12); c.updateMatrixWorld();
    r.setRenderTarget(this.rtBelow); r.render(s, c);
    c.position.y = y0; c.updateMatrixWorld();
    this._setMedium(false);                       // 合成时按水上曝光做色调映射
    const u = this.compositeMat.uniforms;
    u.uInvProj.value.copy(c.projectionMatrixInverse);
    u.uCamWorld.value.copy(c.matrixWorld);
    u.uTime.value = this.time;
    r.setRenderTarget(prevRT);
    r.render(this.composite, this.compositeCam);
    this._setMedium(y0 < 0);
  }

  _buildComposite() {
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        tAbove: { value: this.rtAbove.texture }, tBelow: { value: this.rtBelow.texture },
        uInvProj: { value: new THREE.Matrix4() }, uCamWorld: { value: new THREE.Matrix4() },
        uTime: { value: 0 }, uPort: { value: PORT_DIST }, uBelowGain: { value: EXPOSURE_BELOW / EXPOSURE_ABOVE },
        uLight: { value: this.lightRel },
        ...this.waveUniforms,
      },
      vertexShader: /* glsl */`varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
      fragmentShader: /* glsl */`
        uniform sampler2D tAbove, tBelow; uniform mat4 uInvProj, uCamWorld; uniform float uTime, uPort, uBelowGain; uniform vec3 uLight;
        varying vec2 vUv;
        ${WAVE_GLSL}
        // 防水罩处的水面高度：几组不同方向、不同波长的波叠加，再加细碎波纹
        float wave(vec2 p, float t) {
          float h = 0.050 * sin(dot(p, vec2(0.83, 0.31)) * 1.1 + t * 1.30)
                  + 0.032 * sin(dot(p, vec2(-0.35, 0.94)) * 1.9 - t * 1.05 + 1.7)
                  + 0.018 * sin(dot(p, vec2(0.62, -0.78)) * 3.7 + t * 2.10 + 0.4)
                  + 0.008 * sin(dot(p, vec2(0.97, 0.24)) * 8.3 - t * 3.20 + 2.9)
                  + 0.004 * sin(dot(p, vec2(-0.71, 0.70)) * 17.0 + t * 4.70);
          return h;
        }
        vec3 portPoint(vec2 uv) {
          vec4 v = uInvProj * vec4(uv * 2.0 - 1.0, 0.0, 1.0);
          vec3 d = v.xyz / v.w;
          return (uCamWorld * vec4(d * (uPort / -d.z), 1.0)).xyz;
        }
        void main() {
          vec3 P = portPoint(vUv);
          float s = P.y - wave(P.xz, uTime) - breachWave(P.xz);   // >0：水线以上
          // 水线附近的水膜：轻微折射，让画面在水线两侧有点扭曲
          float near = exp(-abs(s) / 0.03);
          vec2 wob = vec2(sin(P.x * 40.0 + uTime * 3.0), cos(P.z * 37.0 - uTime * 2.6)) * 0.004 * near;
          // 水线以上一小段还挂着往下淌的水膜
          float film = smoothstep(0.09, 0.0, s) * step(0.0, s);
          // 水线以上的画面不做扭曲：远处的雪山（背景照片）不能随波浪变形
          vec3 above = texture2D(tAbove, vUv).rgb;
          // 水线上方看到的近处海面：掠射角下反光过于均匀，补上细碎波纹的明暗和一点海水的颜色
          vec3 C = uCamWorld[3].xyz, D = normalize(P - C);
          if (D.y < -0.002 && C.y > -0.5) {
            vec3 hit = C + D * (max(C.y, 0.12) / -D.y);
            float dist = length(hit - C);
            float k = exp(-dist / 35.0);
            float rip = sin(dot(hit.xz, vec2(1.7, 0.5)) * 1.6 + uTime * 1.5 + 2.0 * sin(hit.z * 0.6 - uTime * 0.7))
                      + 0.6 * sin(dot(hit.xz, vec2(-0.6, 1.9)) * 2.3 - uTime * 1.9 + sin(hit.x * 0.9));
            above *= 1.0 + 0.10 * rip * k;
            above = mix(above, vec3(0.035, 0.11, 0.15) * uLight, 0.45 * k);
          }
          vec3 below = texture2D(tBelow, vUv + wob * 1.5).rgb * uBelowGain;
          float w = max(fwidth(s), 1e-4);
          vec3 col = mix(below, above, smoothstep(-w, w, s));
          // 水线下方一条暗线（水面边缘全反射），上方一条细亮边（弯月面反光）
          col *= 1.0 - 0.6 * exp(-pow((s + 0.010) / 0.007, 2.0));
          col += vec3(0.85, 0.92, 1.0) * uLight * 0.35 * exp(-pow((s - 0.003) / 0.0025, 2.0));
          // 水膜让水线上方稍微发灰发亮
          col = mix(col, col * 0.9 + vec3(0.05, 0.07, 0.08) * uLight, film * 0.5);
          gl_FragColor = vec4(col, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
      depthTest: false, depthWrite: false,
    });
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
    quad.frustumCulled = false;
    this.composite = new THREE.Scene();
    this.composite.add(quad);
    this.compositeMat = mat;
    this.compositeCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  }
}

// ==================================================================== 浪花
// 粒子：水滴和气泡（小、亮）、雾团（大、柔、带噪声，用于鲸鱼喷气等；跃身出入水不产生雾团），
// 海面上的白沫在海面着色器里画（见 SURFACE_GLSL 的 vFoam）。

// 雾团的形状：可平铺的噪声贴图（三层），每个雾团取不同的位置和角度
function makeNoiseTexture() {
  const S = 128, data = new Uint8Array(S * S), sum = new Float32Array(S * S);
  for (const [cells, amp] of [[8, 0.55], [16, 0.3], [32, 0.15]]) {
    const grid = Float32Array.from({ length: cells * cells }, Math.random), step = S / cells;
    for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
      const gx = x / step, gy = y / step, x0 = Math.floor(gx), y0 = Math.floor(gy);
      const ease = (f) => f * f * (3 - 2 * f), u = ease(gx - x0), v = ease(gy - y0);
      const at = (i, j) => grid[((y0 + j) % cells) * cells + (x0 + i) % cells];
      sum[y * S + x] += amp * ((at(0, 0) * (1 - u) + at(1, 0) * u) * (1 - v) + (at(0, 1) * (1 - u) + at(1, 1) * u) * v);
    }
  }
  for (let i = 0; i < data.length; i++) data[i] = sum[i] * 255;
  const t = new THREE.DataTexture(data, S, S, THREE.RedFormat);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.minFilter = t.magFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
}

// 一组粒子（环形缓冲区，满了就覆盖最早的）。CPU 只在发射时写入初始状态、只上传新增的一段；
// 之后的位置、大小、透明度都由顶点着色器按“出生到现在的时间”直接算出，没有逐帧的计算和上传。
const STRIDE = 15;
class ParticlePool {
  constructor(N, uniforms) {
    this.N = N;
    this.next = 0; this.added = 0;
    this.time = 0; this.end = 0;            // 现在的时刻、最后一个粒子消失的时刻（秒）
    this.data = new Float32Array(N * STRIDE);   // 全 0：寿命为 0，不显示
    this.buffer = new THREE.InterleavedBuffer(this.data, STRIDE).setUsage(THREE.DynamicDrawUsage);
    const g = new THREE.BufferGeometry();
    const attr = (name, size, offset) => g.setAttribute(name, new THREE.InterleavedBufferAttribute(this.buffer, size, offset));
    attr('position', 3, 0); attr('aBirth', 1, 3);
    attr('aVel', 3, 4); attr('aLife', 1, 7);
    attr('aLook', 4, 8);                    // 大小、每秒变大多少、透明度、柔和程度
    attr('aDyn', 3, 12);                    // 阻力、重力加速度（水滴 -9.8，气泡 + 上浮）、随机数
    this.uNow = { value: 0 };
    this.points = new THREE.Points(g, new THREE.ShaderMaterial({
      uniforms: { ...uniforms, uNow: this.uNow },
      vertexShader: /* glsl */`
        attribute float aBirth, aLife; attribute vec3 aVel, aDyn; attribute vec4 aLook;
        uniform float uScale, uNow;
        varying float vAlpha, vSoft, vSeed;
        void main() {
          float age = uNow - aBirth, k = aDyn.x, g = aDyn.y, soft = aLook.w;
          vAlpha = 0.0; vSoft = soft; vSeed = aDyn.z;
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0); gl_PointSize = 0.0;      // 默认在画面外
          if (age < 0.0 || age >= aLife) return;
          // 匀加速 + 与速度成正比的阻力，有解析解
          vec3 p = position;
          if (k > 0.0) {
            float e = (1.0 - exp(-k * age)) / k;
            p += aVel * e;
            p.y += g / k * (age - e);
          } else p += aVel * age + vec3(0.0, 0.5 * g * age * age, 0.0);
          // 落回海面的水滴和水雾、浮到海面的气泡消失
          bool bubble = g > 0.0;
          if (bubble ? p.y > -0.05 : p.y < (soft > 0.0 ? 0.0 : -0.05)) return;
          // 粒子画成整块方片、深度只有一个，挡不住时会从海面边缘露出来：
          // 镜头在水下时只画水下的气泡（水滴落到 -0.05 米消失，所以界线取 -0.06），镜头在水上时不画气泡
          if ((cameraPosition.y < 0.0 && p.y > -0.06) || (cameraPosition.y >= 0.0 && p.y < -0.05)) return;
          float t = age / aLife, a = aLook.z;
          if (soft > 0.0) {
            // 气流：相邻的水雾一起被带偏，散成一缕一缕
            p += 0.4 * min(age, 1.5) * vec3(sin(p.y * 1.9 + p.z * 0.8 + age * 1.1), 0.35 * sin(p.x * 1.6 + p.z * 1.3), sin(p.x * 0.9 - p.y * 1.7 + age * 0.9));
            a *= sin(3.14159 * min(1.0, t * 1.15));
          } else if (bubble) a *= min(1.0, aLife - age);
          vec4 mv = modelViewMatrix * vec4(p, 1.0);
          float z = max(-mv.z, 0.1), px = (aLook.x + aLook.y * age) * uScale / z;
          if (soft > 0.0) {
            a *= min(1.0, px * px / 2.25); px = max(px, 1.5);   // 远处不足 1.5 像素：改为变淡，不闪烁
            a *= smoothstep(0.5, 3.0, z);                        // 贴着镜头的水雾会铺满整个屏幕，又糊又费 GPU
          }
          if (a < 0.002) return;
          vAlpha = a;
          gl_Position = projectionMatrix * mv;
          gl_PointSize = px;
        }`,
      fragmentShader: /* glsl */`
        uniform vec3 uLight; uniform sampler2D tNoise;
        varying float vAlpha, vSoft, vSeed;
        void main() {
          vec2 q = gl_PointCoord - 0.5;
          float r = length(q) * 2.0;
          if (r > 1.0) discard;
          float a = mix(1.0 - smoothstep(0.55, 1.0, r), pow(1.0 - r, 1.6), vSoft) * vAlpha;
          if (vSoft > 0.0) {
            float c = cos(vSeed * 6.28), s = sin(vSeed * 6.28);
            float n = texture2D(tNoise, mat2(c, s, -s, c) * q * 0.55 + vec2(vSeed * 7.3, vSeed * 3.1)).r;
            a *= 1.8 * smoothstep(0.3, 0.75, n);
          }
          vec3 col = mix(vec3(0.95, 1.0, 1.05), vec3(0.85, 0.9, 0.95), vSoft) * uLight;
          gl_FragColor = vec4(col, a);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
      transparent: true, depthWrite: false,
    }));
    this.points.frustumCulled = false;
    this.points.renderOrder = 5;
    // 没有粒子时不画；但启动后先空画一次，让着色器提前编译好，免得第一次溅水时卡一下
    this.ready = false;
    this.points.onAfterRender = () => { this.ready = true; };
  }

  spawn(x, y, z, vx, vy, vz, size, alpha, soft, life, grow = 0, drag = 0, grav = -9.8) {
    const d = this.data, o = this.next * STRIDE, birth = this.time;
    this.next = (this.next + 1) % this.N; this.added++;
    d[o] = x; d[o + 1] = y; d[o + 2] = z; d[o + 3] = birth;
    d[o + 4] = vx; d[o + 5] = vy; d[o + 6] = vz; d[o + 7] = life;
    d[o + 8] = size; d[o + 9] = grow; d[o + 10] = alpha; d[o + 11] = soft;
    d[o + 12] = drag; d[o + 13] = grav; d[o + 14] = Math.random();
    this.end = Math.max(this.end, birth + life);
  }

  clear() { this.data.fill(0); this.added = this.N; this.end = this.time; }

  update(dt) {
    this.time += dt;
    // 壁纸会连续运行很多天：定期把时刻往回拨，免得 32 位浮点数的时间精度不够
    if (this.time > 600) {
      for (let o = 3; o < this.data.length; o += STRIDE) this.data[o] -= this.time;
      this.end -= this.time; this.time = 0; this.added = this.N;
    }
    this.uNow.value = this.time;
    this.points.visible = !this.ready || this.time < this.end;
    if (!this.added) return;
    const b = this.buffer, n = Math.min(this.added, this.N), from = (this.next - n + this.N) % this.N, first = Math.min(n, this.N - from);
    b.addUpdateRange(from * STRIDE, first * STRIDE);
    if (n > first) b.addUpdateRange(0, (n - first) * STRIDE);
    b.needsUpdate = true;
    this.added = 0;
  }
}

class Splash {
  constructor(env) {
    this.env = env;
    this.object = new THREE.Group();
    this.uScale = { value: 800 };
    const uniforms = { uScale: this.uScale, uLight: env.uniforms.uLight, tNoise: { value: makeNoiseTexture() } };
    this.particles = new ParticlePool(14000, uniforms);
    this.object.add(this.particles.points);

    this.fins = new Set();
    this.entries = new Map();       // 正在入水的点：i → 入水位置、速度、已放出的水花数
    this.upperIn = false;
    this.prev = new Map();
    this.exitAge = new Map();
  }

  // soft：0 = 水滴或气泡，1 = 雾团
  spawn(...args) { this.particles.spawn(...args); }

  // 水滴：出水时贴着身体往上冲成水幕；入水时向外溅开成水冠
  drops(x, z, s, entering, n) {
    for (let k = 0; k < n; k++) {
      const a = Math.random() * Math.PI * 2, rr = 0.8 + Math.random() * 1.2;
      const out = entering ? 1.5 + Math.random() * 4.5 : 0.2 + Math.random() * 1.3;
      const up = entering ? s * (0.25 + Math.random() * 0.8) + 1.5 : s * (0.55 + Math.random() * 0.5);
      this.spawn(x + Math.cos(a) * rr, 0.05, z + Math.sin(a) * rr,
        Math.cos(a) * out, up, Math.sin(a) * out,
        0.03 + Math.random() * 0.09, 0.6, 0, 3);
    }
  }

  // 身体第 i 个点穿过海面：vy > 0 出水，vy < 0 入水
  crossing(p, vy, i) {
    const s = Math.abs(vy), entering = vy < 0;
    if (entering) {
      // 入水：水花不在穿过水面的一瞬间全部放出，而是随这个点没入的深度逐渐放出（见 entryUpdate）
      // 胸鳍：薄而宽，拍进水里也会溅起水花；气泡不等上半身，入水就开始冒
      // 背部平拍落水时各点的竖直速度不大，但整片背部砸进水里水花很多：按至少 5 米/秒算水花的量
      const fin = this.fins.has(i), amt = Math.max(s, fin ? 6 : 5);
      this.entries.set(i, {
        x: p.x, z: p.z, s: fin ? Math.max(s, 6) : s, fin, drop: 0, bub: 0, bubFrom: fin ? 0 : -1,
        nDrop: Math.min(70, Math.floor(amt * 5)),
        nBub: fin ? Math.min(40, Math.floor(amt * 4)) : Math.min(60, Math.floor(amt * 8)),
      });
    } else {
      this.drops(p.x, p.z, s, false, Math.min(70, Math.floor(s * 5)));
    }
    // 激起的浪：出水把水顶起，入水砸出凹坑
    this.env.waveImpulse(p.x, p.z, (entering ? -1 : 1) * Math.min(0.12, s * 0.014));
  }

  // 入水后的各个点：按没入的深度逐渐放出水面上的水花和水下的气泡。
  // 身体各点入水有先后，所以水花也按入水的顺序一处接一处地出现。
  entryUpdate(points, dt) {
    for (const [i, e] of this.entries) {
      const p = points[i], depth = -p.y;
      if (depth < -0.05) { this.entries.delete(i); continue; }      // 又出水了
      // 水冠：没入 0 → 0.6 米的过程中放完（集中成一圈水冠）；胸鳍 1 米内放完
      const f = THREE.MathUtils.clamp(depth / (e.fin ? 1.0 : 0.6), 0, 1);
      const nd = Math.floor(e.nDrop * f);
      if (nd > e.drop) { this.drops(e.x, e.z, e.s, true, nd - e.drop); e.drop = nd; }
      // 气泡：上半身落水之后才开始，随下沉逐渐放出，
      // 身体的气泡在入水处周围上浮（身体拖下去的空气、背上翻起的白水）
      // 胸鳍的点入水就开始（鳍拍进水里卷进去的空气）
      if (!this.upperIn && !e.fin) continue;
      if (e.bubFrom < 0) { e.bubFrom = depth; e.bt = 0; }
      e.bt = (e.bt ?? 0) + dt;
      // 再下沉 2 米（胸鳍 1 米）或开始后 0.6 秒，哪个先到就放完：背部平躺着下沉得慢，也要很快冒出一大团
      const nb = Math.floor(e.nBub * THREE.MathUtils.clamp(Math.max((depth - e.bubFrom) / (e.fin ? 1.0 : 2.0), e.bt / 0.6), 0, 1));
      for (; e.bub < nb; e.bub++) {
        // 围绕已经入水的这一段身体：水平方向在它周围（身体 1.6 米、胸鳍 0.8 米内，能从身体两侧露出来），
        // 竖直方向从水下 0.3 米到它当前的深度再往下一点——还没入水的地方不出现气泡
        const a = Math.random() * Math.PI * 2, rr = (0.3 + 0.7 * Math.random()) * (e.fin ? 0.8 : 1.6);
        const x = p.x + Math.cos(a) * rr, z = p.z + Math.sin(a) * rr;
        const y = -0.3 - Math.random() * Math.max(0.3, depth + 0.3);
        this.spawn(x, y, z,
          (Math.random() - 0.5) * 0.4, 0.2 + Math.random() * 0.4, (Math.random() - 0.5) * 0.4,
          (e.fin ? 0.05 : 0.03) + Math.random() * 0.08, 0.7, 0, 4 + Math.random() * 3, 0, 1.2, 1.2);
      }
      if (e.drop >= e.nDrop && e.bub >= e.nBub) this.entries.delete(i);
    }
  }

  // upper：points 中属于上半身（头、颈椎、胸椎）的下标；不传则不等上半身，入水后直接放出气泡
  // fins：points 中属于胸鳍的下标（胸鳍先入水时，围绕胸鳍先产生水花和气泡）
  track(points, dt, upper, fins) {
    if (dt <= 0) return;
    if (fins && this.finsSrc !== fins) { this.finsSrc = fins; this.fins = new Set(fins); }
    // 上半身八成以上没入水中（低于 -0.3 米）才算“上半身落水”；大部分回到水面以上再复位
    if (upper && upper.length) {
      const frac = upper.reduce((n, i) => n + (points[i].y < -0.3 ? 1 : 0), 0) / upper.length;
      if (frac >= 0.8) this.upperIn = true;
      else if (frac < 0.2) this.upperIn = false;
    } else this.upperIn = true;
    // 贴着海面快速游动的身体会把水顶起（尾迹上涌），每 0.3 秒取最快的一个点
    this.wakeTimer = (this.wakeTimer ?? 0) + dt;
    if (this.wakeTimer > 0.3) {
      let best = null, bestV = 2.0;
      points.forEach((p, i) => {
        const prev = this.prev.get(i);
        if (!prev || p.y > 0 || p.y < -2.0) return;
        const v = Math.hypot(p.x - prev.x, p.z - prev.z) / dt;
        if (v > bestV) { best = p; bestV = v; }
      });
      if (best) this.env.waveImpulse(best.x, best.z, Math.min(0.08, bestV * 0.008) * (1 + best.y / 2.0));
      this.wakeTimer = 0;
    }
    points.forEach((p, i) => {
      const prev = this.prev.get(i);
      if (prev) {
        const vy = (p.y - prev.y) / dt;
        if ((prev.y > 0) !== (p.y > 0)) {
          this.crossing(p, vy, i);
          if (vy > 0) this.exitAge.set(i, 0);
        }
        // 刚出水的身体往下淌水
        const age = this.exitAge.get(i);
        if (age !== undefined && p.y > 0.3) {
          this.exitAge.set(i, age + dt);
          const rate = Math.max(0, 1 - age / 2.2);
          const n = Math.random() < rate * 0.9 ? 1 + Math.floor(rate * 3) : 0;
          const vx = (p.x - prev.x) / dt, vz = (p.z - prev.z) / dt;
          for (let k = 0; k < n; k++) {
            this.spawn(p.x + (Math.random() - 0.5) * 1.6, p.y - Math.random() * 0.8, p.z + (Math.random() - 0.5) * 1.6,
              vx * 0.6 + (Math.random() - 0.5), vy * 0.5, vz * 0.6 + (Math.random() - 0.5),
              0.03 + Math.random() * 0.07, 0.55, 0, 2.5);
          }
        }
        if (p.y < 0) this.exitAge.delete(i);
        prev.copy(p);
      } else this.prev.set(i, p.clone());
    });
    this.entryUpdate(points, dt);
  }

  resetTracking() { this.prev.clear(); this.exitAge.clear(); this.entries.clear(); this.upperIn = false; }

  clear() {
    this.particles.clear();
    this.resetTracking();
    this.env.clearWaves();
  }

  update(dt) {
    const cam = this.env.camera, r = this.env.renderer;
    this.uScale.value = r.domElement.height / (2 * Math.tan(THREE.MathUtils.degToRad(cam.fov) / 2));
    this.particles.update(dt);
  }
}
