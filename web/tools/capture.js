// 由 render.mjs 注入 whale.html 的最前面：把页面的时钟换成手动推进的，逐帧渲染，结果与电脑快慢无关。
(() => {
  const query = new URLSearchParams(location.search);
  let now = Date.UTC(2026, 11, 20, 3, 0, 0), perf = 0, queue = [], ids = 0;
  Date.now = () => now;
  performance.now = () => perf;
  window.requestAnimationFrame = (fn) => { queue.push([++ids, fn]); return ids; };
  window.cancelAnimationFrame = (id) => { queue = queue.filter((q) => q[0] !== id); };
  window.setInterval = () => 0;                 // app.js 每秒会把镜头拉回自动跟踪，这里不要
  const step = (dt) => { now += dt * 1000; perf += dt * 1000; const q = queue; queue = []; for (const [, fn] of q) fn(perf); };
  // 固定种子：每次渲染结果相同
  let seed = 20261220;
  Math.random = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const post = (path, body) => fetch(path, { method: 'POST', body });
  const TAU = Math.PI * 2;

  // 鱼群循环：先让鱼群自己游一段，取那一刻的队形；之后镜头与鱼群同速前进，每条鱼在自己的位置附近起伏，
  // 起伏和摆尾在一个循环里都是整数次，所以首尾完全相同。相邻的鱼起伏的步调接近，不会互相穿过
  async function swimSchool(w, shot, start, T, step, sleep, state) {
    const { camera, controls, THREE } = w;
    await w.loadSchool();
    const s = w.school, o = shot.school, A = state(start), origin = new THREE.Vector3(A.x + 60, shot.depth, A.z);
    s.object.visible = true; s.lodDistance = 30;                         // 全部用最细的模型
    s.spawn(origin, new THREE.Vector3(0, 0, 1));
    s.travelTo(origin.clone().add(new THREE.Vector3(0, 0, 200)), 0.4);
    s.setPredators([]);
    for (let i = 0; i < 30 * 25; i++) { s._step(1 / 45); s._step(1 / 45); }
    const n = s.count, c = s.centroid.clone(), P = s.pos.slice(), V = s.vel.slice(), mv = new THREE.Vector3();
    for (let i = 0; i < n; i++) mv.add(new THREE.Vector3(V[i * 3], 0, V[i * 3 + 2]));
    mv.divideScalar(n);
    const f = mv.clone().normalize(), side = new THREE.Vector3(f.z, 0, -f.x);   // 看向 side 时，f 在画面右边
    const at = (v, q, m) => v.copy(c).addScaledVector(f, q.ahead).addScaledVector(side, q.side).add(new THREE.Vector3(0, q.up, 0)).add(m);
    const eye = at(new THREE.Vector3(), shot.eye, new THREE.Vector3());
    const seed = s.seed.slice(), w1 = TAU / T, move = new THREE.Vector3();
    const keep = [];
    for (let i = 0; i < n; i++) if (Math.hypot(P[i * 3] - eye.x, P[i * 3 + 1] - eye.y, P[i * 3 + 2] - eye.z) > o.clear) keep.push(i);
    s.count = keep.length;
    o.place = (t) => {
      const k = t - start; move.copy(mv).multiplyScalar(k);
      at(camera.position, shot.eye, move); at(controls.target, shot.look, move);
      if (camera.fov !== shot.fov || camera.near > 0.02) { camera.fov = shot.fov; camera.near = 0.02; camera.updateProjectionMatrix(); }
    };
    s.update = (dt, cam) => {
      const k = now / 1000 - start; move.copy(mv).multiplyScalar(k);
      keep.forEach((i, j) => {
        const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2], q = seed[i];
        const a = w1 * k + x * 2.1 + y * 3.3 + z * 1.7, b = w1 * k + x * 1.3 - y * 2.7 + z * 2.3 + 1;
        const surge = 0.028 * Math.sin(a), lift = 0.012 * Math.sin(b);
        s.pos[j * 3] = x + move.x + f.x * surge; s.pos[j * 3 + 1] = y + lift; s.pos[j * 3 + 2] = z + move.z + f.z * surge;
        s.vel[j * 3] = V[i * 3]; s.vel[j * 3 + 1] = V[i * 3 + 1] * 0.5 + 0.012 * w1 * Math.cos(b); s.vel[j * 3 + 2] = V[i * 3 + 2];
        const beats = 5 + Math.floor(q) % 3;
        s.phase[j] = (((w1 * beats * k + q * 7) % TAU) + TAU) % TAU; s.amp[j] = 0.8;
        s.bend[j] = 0.06 * Math.sin(b + 2); s.roll[j] = o.tilt + 0.16 * Math.sin(a + q % 1);
      });
      s._lastWrite = performance.now();                                  // 间隔 0：只写实例数据，不再推进摆尾
      s._writeInstances(cam);
    };
  }

  async function main() {
    const { SHOTS } = await import('/_capture/shots.mjs'), { DEFAULT_HOUR } = await import('/env/daylight.js');
    const shot = SHOTS[query.get('shot')], still = query.has('still') || !shot.loop;
    // 两倍尺寸渲染再缩小，边缘平滑
    Object.defineProperty(window, 'innerWidth', { get: () => shot.w * 2 });
    Object.defineProperty(window, 'innerHeight', { get: () => shot.h * 2 });
    addEventListener('whale:error', (e) => post('/failed', String(e.detail)));
    for (let i = 0; !window.whale?.stage.ready; i++) { if (i > 1200) throw new Error('whale.html 没有就绪'); step(0.033); await sleep(50); }
    for (let i = 0; i < 20; i++) { step(0.033); await sleep(50); }       // 等 app.js 的初始设置结束
    dispatchEvent(new Event('resize'));
    const w = window.whale, { camera, controls, TL } = w;
    w.setTrack(false); w.setLamp(shot.lamp); w.ocean.setTimeOfDay(shot.hour ?? DEFAULT_HOUR); w.setBodyScale(1); w.ocean.snow.material.size = 0.035;

    // 从 day 起找时刻 t（秒）：一次摆尾前后姿势几乎一样、没有动作和睡眠
    const base = Math.floor(now / 1000), state = (t) => { now = t * 1000; return { ...w.bodyState(w.nowCycle(), {}) }; };
    const period = (t) => {                                              // beats 次摆尾用的时间
      const c0 = (t % 86400) % 600, want = TAU * (shot.loop?.beats ?? 1), p0 = TL.phase(c0);
      let a = 0.5, b = 20;
      for (let i = 0; i < 40; i++) { const m = (a + b) / 2; if (TL.phase(c0 + m) - p0 < want) a = m; else b = m; }
      return a;
    };
    let start, T;
    if (shot.at !== undefined) { start = Math.ceil(base / 600) * 600 + shot.at; while (w.sleepAt(0, (now = start * 1000))) start += 600; T = 1;
      const d = new Date(start * 1000); w.setBreachTime(d.getHours() * 60 + d.getMinutes()); }   // 用跃得最高的那一种
    else if (shot.school) { start = base; T = shot.loop.seconds; }
    else if (shot.roll) {                                                // 找下一次翻身（避开睡眠的那次）
      let a;
      for (let n = Math.floor(base / 600); !a; n++) a = w.actionsOf(n).find((q) => q.kind === 'roll' && q.t0 > base + 60);
      start = a.t0 + shot.roll.from; T = shot.roll.seconds;
      const P0 = state(a.t0 + 1.5), P1 = state(a.t0 + 10.5), f = new w.THREE.Vector3(P1.x - P0.x, 0, P1.z - P0.z).normalize(), side = new w.THREE.Vector3(-f.z, 0, f.x);
      const at = (P, o) => new w.THREE.Vector3(P.x, P.y + o.up, P.z).addScaledVector(f, o.ahead).addScaledVector(side, o.side);
      const M = state(a.t0 + shot.roll.mid);
      shot.fixedV = { eye: at(M, shot.eye), look: at(M, shot.look) };
      if (shot.fov) { camera.fov = shot.fov; camera.updateProjectionMatrix(); }
    }
    else {
      let best = Infinity;
      for (let t = base; t < base + 7200; t += 0.5) {
        const c = (t % 86400) % 600;
        if (c < 40 || c > 540) continue;
        const p = period(t), s = [0, 0.5, 1, 1.4].map((k) => state(t + k * p));
        if (s.some((q) => q.sleeping || q.turnFin || q.rollFin || q.sleep)) continue;
        const [a, , b] = s;
        const cost = Math.abs(a.y - b.y) * 0.4 + Math.abs(a.y - shot.depth) * 0.25 + Math.abs(a.amp - b.amp) * 100 + s.reduce((m, q) => m + Math.abs(q.turn) * 0.8 + Math.abs(q.climb) * 2, 0)
          + Math.abs(a.turn - b.turn) * 4 + Math.abs(a.pitch - b.pitch) * 8 + Math.abs(a.bank - b.bank) * 4 - a.amp * 20;
        if (cost < best) { best = cost; start = t; T = p; }
      }
    }
    const N = still ? 1 : Math.round(T * 100 / shot.loop.delay), dt = T / Math.max(N, 1), K = still ? 0 : shot.loop.fade;
    const A = state(start), B = state(start + T);
    // 镜头跟着鲸鱼匀速走（不跟身体的起伏）
    const place = (t) => {
      if (shot.fixed) { camera.position.set(...shot.fixed.eye); controls.target.set(...shot.fixed.look); return; }
      if (shot.fixedV) { camera.position.copy(shot.fixedV.eye); controls.target.copy(shot.fixedV.look); return; }
      if (shot.school) { shot.school.place(t); return; }
      const s = state(t), k = (t - start) / T, yaw = A.yaw + Math.atan2(Math.sin(B.yaw - A.yaw), Math.cos(B.yaw - A.yaw)) * k, y = A.y + (B.y - A.y) * k;
      const set = (v, o) => v.set(s.x + Math.sin(yaw) * o.ahead - Math.cos(yaw) * o.side, y + o.up, s.z + Math.cos(yaw) * o.ahead + Math.sin(yaw) * o.side);
      set(camera.position, shot.eye); set(controls.target, shot.look);
    };
    const go = (t) => { place(t); camera.lookAt(controls.target); now = t * 1000 - dt * 1000; step(dt); };

    const cv = document.createElement('canvas'); cv.width = shot.w; cv.height = shot.h;
    const ctx = cv.getContext('2d'); ctx.imageSmoothingQuality = 'high';
    const shade = () => {
      ctx.globalAlpha = 1;
      for (const [stops, x, y] of [[shot.shade.right, shot.w, 0], [shot.shade.down, 0, shot.h]]) if (stops) {
        const g = ctx.createLinearGradient(0, 0, x, y);
        for (const [p, c, a] of stops) g.addColorStop(p, `rgba(${c}, ${a})`);
        ctx.fillStyle = g; ctx.fillRect(0, 0, shot.w, shot.h);
      }
    };
    const send = async (n) => { const r = await post(`/frame?n=${n}`, await new Promise((r) => cv.toBlob(r, 'image/png'))); if (!r.ok) throw new Error('frame'); };
    if (shot.school) await swimSchool(w, shot, start, T, step, sleep, state);
    if (shot.hunt) {                                                     // 放一群沙丁鱼，镜头由页面自己跟
      now = start * 1000; for (let i = 0; i < 30; i++) step(1 / 30);
      w.setTrack(true); w.startHunt();
      for (let i = 0; w.hunt.mode === 'load' || !w.school?.count; i++) { if (i > 400) throw new Error('鱼群没有就绪'); step(1 / 30); await sleep(20); }
      for (let i = 0; !(w.hunt.mode === 'lunge' && w.mouth.jaw > 0.95 && w.hunt.mouthD < 2.4); i++) { if (i > 6000) throw new Error('没有捕食'); step(1 / 30); }
      // 从侧面看鲸鱼的嘴和鱼群
      const h = w.dyn.heading, p = w.school.centroid;
      w.setTrack(false); camera.position.set(p.x - h.z * 17 - h.x * 2, p.y - 1, p.z + h.x * 17 - h.z * 2);
      controls.target.set(p.x - h.x * 7.5, p.y - 0.8, p.z - h.z * 7.5); step(1 / 60);
      ctx.drawImage(document.getElementById('view'), 0, 0, shot.w, shot.h);
      await send(0);
      return post('/done', JSON.stringify({ hunt: w.hunt.mode, count: w.school.count }));
    }
    const pre = still && !shot.fixed ? 20 : 40;                          // 先走一小段：浮尘、光柱、水花就位
    const step0 = shot.fixed ? 1 / 30 : dt;
    if (shot.fixed) { for (let i = 120; i > 0; i--) { const t = start - i * step0; place(t); now = t * 1000 - step0 * 1000; step(step0); } }
    else for (let i = pre; i > 0; i--) go(start - i * dt);
    // 循环：结尾之后多渲染 K 帧，与开头的 K 帧交叠。鲸鱼的姿势相同，只有海水、浮尘渐变
    const head = [], view = document.getElementById('view');
    for (let n = 0; n < N + K; n++) {
      if (shot.fixed) { place(start); now = start * 1000 - step0 * 1000; step(step0); } else go(start + n * dt);
      ctx.globalAlpha = 1; ctx.save();
      if (shot.turn) { ctx.translate(shot.w, shot.h); ctx.rotate(Math.PI); }   // 画面转 180°（仰视时远处的海面放到上边）
      ctx.drawImage(view, 0, 0, shot.w, shot.h); ctx.restore();
      if (n < K) { head.push(await createImageBitmap(cv)); continue; }
      if (n >= N) { ctx.globalAlpha = (n - N + 1) / (K + 1); ctx.drawImage(head[n - N], 0, 0); }
      if (shot.shade) shade();
      await send(n % N);
    }
    await post('/done', JSON.stringify({ c: (start % 86400) % 600, T, frames: N, y: [A.y, B.y], turn: [A.turn, B.turn], climb: A.climb, vs: A.vs, hidden: document.hidden }));
  }
  addEventListener('load', () => main().catch((e) => post('/failed', String(e.stack ?? e))));
})();
