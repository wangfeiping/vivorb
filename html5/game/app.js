// whale.html 嵌在应用里时的界面和流程（?stage=game 养殖游戏 / ?stage=wallpaper 壁纸、屏保、录制）。
// 画面全部由 whale.html 负责，这里只通过 window.whale 控制镜头、场景、体型和捕食；
// 规则在 farm.js；存档、商店、壁纸通过 host.js 交给应用。
import { DEFAULT_HOUR } from '../env/daylight.js';
import { call, on, platform } from './host.js';
import * as F from './farm.js';

const { whale } = window;
const $ = (id) => document.getElementById(id);
const ready = new Promise((res, rej) => {
  if (whale.stage.ready) res();
  addEventListener('whale:ready', res, { once: true });
  addEventListener('whale:error', (e) => rej(new Error(e.detail)), { once: true });
});

// ------------------------------------------------------------ 场景、镜头（游戏和壁纸共用）
let scene = null;
function applyScene(id, perks) {
  scene = F.allowedScene(id, perks);
  whale.setLamp(scene.lamp);
  tickClock();
}
function tickClock() {
  if (!scene) return;
  const d = new Date();
  whale.ocean.setTimeOfDay(scene.hour === 'clock' ? d.getHours() + d.getMinutes() / 60 : scene.hour ?? DEFAULT_HOUR);
}
setInterval(() => { if (scene?.hour === 'clock') tickClock(); }, 60e3);

// 鱼吃完、鲸鱼游回航线时，镜头重新跟踪鲸鱼
setInterval(() => {
  if (whale.stage.ready && !whale.track.on && !whale.follow.want && ['off', 'return', 'rejoin'].includes(whale.hunt.mode)) whale.setTrack(true);
}, 1000);

// 每天按原样跃身的本地时刻（壁纸设置里的 breachTime，分钟）；浏览器里没有这项设置时用网址参数或默认的 6:00
function applyBreachTime(config) {
  if (Number.isInteger(config?.breachTime)) whale.setBreachTime(config.breachTime);
}
const pad2 = (n) => String(n).padStart(2, '0');
const timeText = (min) => `${pad2(Math.floor(min / 60))}:${pad2(min % 60)}`;

const canHunt = () => whale.hunt.mode === 'off' || (whale.school?.count === 0 && whale.hunt.mode !== 'load');

// 点按（不是拖动）画面：fn(x, y)
function onTap(fn) {
  const view = $('view');
  let down = null;
  view.addEventListener('pointerdown', (e) => { down = down ? { multi: true } : { x: e.clientX, y: e.clientY, t: e.timeStamp }; });
  view.addEventListener('pointercancel', () => { down = null; });
  view.addEventListener('pointerup', (e) => {
    const d = down; down = null;
    if (d && !d.multi && e.timeStamp - d.t < 350 && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 12) fn(e.clientX, e.clientY);
  });
}
// 点在鲸鱼身上：离身体任一跟踪点的屏幕距离够近
function hitWhale(x, y) {
  const v = new whale.THREE.Vector3();
  return whale.trackPts().some((p) => {
    v.copy(p).project(whale.camera);
    return v.z < 1 && Math.hypot((v.x + 1) / 2 * innerWidth - x, (1 - v.y) / 2 * innerHeight - y) < 36;
  });
}

// ------------------------------------------------------------ 壁纸、屏保、录制：只有画面
async function startWallpaper() {
  // 录制（?record=1）：接着游戏里按下录制时的场景、镜头、鲸鱼和鱼群往下演（见 record()）
  const view = new URLSearchParams(location.search).has('record') ? await call('recording.view') : null;
  const apply = async () => {
    const [config, saved, perks] = await Promise.all([call('wallpaper.config'), call('game.load'), call('commerce.perks')]);
    applyScene(view?.scene ?? config.scene, perks);
    applyBreachTime(config);
    whale.setBodyScale(F.sizeOf(F.activeWhale(F.restore(saved, Date.now()))));
  };
  await Promise.all([ready, apply()]);
  if (view) {
    // 先把镜头放好再等灯光渐变（1.5 秒）：这段时间里不会出现默认角度的画面
    await whale.restore(view.state);
    await new Promise((res) => setTimeout(res, 2000));
    await whale.restore(view.state);                     // 鱼群和鲸鱼回到按下录制的那一刻
    // 画面要经过好几帧才真正显示出来：多等一会儿，免得切换前的旧画面成为视频的第一帧
    const t0 = performance.now();
    for (let n = 0; n < 30 || performance.now() - t0 < 500; n++) await new Promise((res) => requestAnimationFrame(res));
  } else whale.setTrack(true);
  on('wallpaper.changed', apply);
  // 双击放出一群沙丁鱼；拖动转镜头由 whale.html 处理
  let last = 0;
  onTap(() => {
    const now = performance.now();
    if (now - last < 400 && canHunt()) whale.startHunt();
    last = now;
  });
  requestAnimationFrame(() => requestAnimationFrame(() => call('stage.ready')));   // 跟踪镜头就位以后才算准备好（录制从这里开始）
}

// ------------------------------------------------------------ 界面小工具
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  el.append(...children.filter((c) => c != null && c !== false));
  return el;
}
let toastTimer = 0;
function toast(text) {
  $('toast').textContent = text;
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), 2600);
}
// 按钮执行期间不能重复点；出错时提示
const run = (fn) => async (e) => {
  const b = e?.currentTarget;
  if (b) b.disabled = true;
  try { await fn(e); } catch (err) { toast(err.message || String(err)); } finally { if (b) b.disabled = false; }
};

// ------------------------------------------------------------ 养殖游戏
async function startGame() {
  let perks = {}, farm;
  const now = () => Date.now();
  const save = () => call('game.save', { state: farm }).catch((e) => toast(`存档失败：${e.message}`));
  const stylesheet = h('link', { rel: 'stylesheet', href: './game/app.css' });
  const styled = new Promise((res) => { stylesheet.onload = stylesheet.onerror = res; });
  document.head.append(stylesheet);
  const [saved, p, wp] = await Promise.all([call('game.load'), call('commerce.perks'), call('wallpaper.config').catch(() => null), styled]);
  applyBreachTime(wp);
  on('wallpaper.changed', () => call('wallpaper.config').then(applyBreachTime, () => {}));
  perks = p ?? {};
  farm = F.advance(F.restore(saved, now()), now(), perks);

  // ---------- 布局
  const meter = (id, label) => h('div', { class: 'meter' }, h('span', {}, label), h('div', { class: 'track', role: 'meter', 'aria-label': label, id }, h('i')));
  const dock = (id, label, icon, fn) => {
    const b = h('button', { id, onclick: run(fn) });
    b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg>`;
    b.append(h('span', {}, label));
    return b;
  };
  const hud = h('div', { id: 'hud' },
    h('button', { id: 'card', 'aria-label': '鲸鱼档案', onclick: run(() => openSheet(whaleSheet)) },
      h('div', { class: 'title' }, h('b', { id: 'w-name' }), h('span', { id: 'w-stage' })),
      meter('m-satiety', '饱食'), meter('m-mood', '心情'), meter('m-growth', '成长')),
    h('nav', { id: 'dock' },
      dock('b-feed', '投喂', '<path d="M2 12c3-5 9-6 14-2l5-4-1.5 6 1.5 6-5-4c-5 4-11 3-14-2Z"/><circle cx="7" cy="11" r="1" class="hole"/>', feed),
      dock('b-sing', '唱歌', '<path d="M9 17.5V5l11-2v12.5"/><circle cx="6" cy="17.5" r="3"/><circle cx="17" cy="15.5" r="3"/>', sing),
      dock('b-scene', '场景', '<circle cx="12" cy="9" r="4"/><path d="M2 17c3-2 5-2 7 0s5 2 7 0 4-2 6 0M2 21c3-2 5-2 7 0s5 2 7 0 4-2 6 0"/>', () => openSheet(sceneSheet)),
      dock('b-wall', '壁纸', '<rect x="6" y="2" width="12" height="20" rx="2"/><path d="M6 15l4-4 3 3 2-2 3 3"/>', () => openSheet(wallpaperSheet)),
      dock('b-shop', '商店', '<path d="M4 9h16l-1.5 11h-13ZM8 9V7a4 4 0 0 1 8 0v2"/>', () => openSheet(shopSheet))));
  const sheet = h('section', { id: 'sheet', hidden: true, role: 'dialog', 'aria-modal': 'true' });
  const scrim = h('div', { id: 'scrim', hidden: true, onclick: closeSheet });
  document.body.append(hud, scrim, sheet, h('div', { id: 'toast', role: 'status' }));
  $('b-feed').append(h('em', { id: 'food' }));

  // ---------- 状态栏
  function refresh() {
    const w = F.activeWhale(farm), next = F.nextStage(w), st = F.stageOf(w);
    $('w-name').textContent = w.name;
    $('w-stage').textContent = st.name;
    $('food').textContent = farm.food;
    const set = (id, v) => {
      $(id).firstChild.style.width = `${v}%`; $(id).setAttribute('aria-valuenow', Math.round(v));
      $(id).classList.toggle('low', id !== 'm-growth' && v < 20);
    };
    set('m-satiety', w.satiety); set('m-mood', w.mood);
    set('m-growth', next ? (w.growth - st.at) / (next.at - st.at) * 100 : 100);
    whale.setBodyScale(F.sizeOf(w));
  }
  function tick() { F.advance(farm, now(), perks); refresh(); }
  function commit() { tick(); return save(); }

  // ---------- 动作
  async function feed() {
    await ready;
    F.advance(farm, now(), perks);
    if (farm.pending > 0 || !canHunt()) { toast('鲸鱼正在捕食，看它冲过鱼群吧'); return; }
    if (!F.feed(farm)) { toast(`没有鱼群了，每 ${perks.doubleFood ? 15 : 30} 分钟会游来一群`); return; }
    await commit();
    await whale.startHunt();
    if (whale.hunt.mode === 'off') { F.cancelFeed(farm); await commit(); throw new Error('鱼群加载失败，已退还'); }
  }
  addEventListener('whale:bite', (e) => {
    if (farm.pending <= 0) return;
    F.bite(farm, e.detail.left === 0 ? farm.pending : e.detail.eaten / e.detail.total);
    commit();
    if (e.detail.left === 0) toast(`${F.activeWhale(farm).name}吃饱了一些`);
  });

  let audio = null;
  async function playSong() {
    audio ??= { ctx: new AudioContext(), src: null, buffer: null };
    await audio.ctx.resume();
    audio.buffer ??= await audio.ctx.decodeAudioData(await (await fetch('./sounds/humpback-song.ogg')).arrayBuffer());
    audio.src?.stop();
    const src = audio.src = audio.ctx.createBufferSource();
    src.buffer = audio.buffer;
    src.connect(audio.ctx.destination);
    src.start();
  }
  async function sing() {
    if (farm.sound) await playSong();
    if (F.sing(farm, now())) { toast(`${F.activeWhale(farm).name}跟着唱了起来`); await commit(); }
  }
  onTap((x, y) => {
    if (!whale.stage.ready || !hitWhale(x, y)) return;
    if (F.pet(farm, now())) { ripple(x, y); commit(); }
  });
  function ripple(x, y) {
    const r = h('div', { class: 'ripple' });
    r.style.left = `${x}px`; r.style.top = `${y}px`;
    r.addEventListener('animationend', () => r.remove());
    document.body.append(r);
  }

  // ---------- 面板：builder() 返回内容；状态变化时用 renderSheet() 重画
  let current = null, render = 0;
  async function renderSheet() {
    const build = current, n = ++render;
    if (!build) return;
    const body = await build();
    if (n !== render || build !== current) return;      // 等待期间换了面板或又重画了一次
    sheet.replaceChildren(h('button', { class: 'close', 'aria-label': '关闭', onclick: closeSheet }, '✕'), ...body.filter(Boolean));
    sheet.hidden = scrim.hidden = false;
  }
  async function openSheet(build) {
    current = build;
    try { await renderSheet(); } catch (e) { closeSheet(); throw e; }
  }
  function closeSheet() { current = null; render++; sheet.hidden = scrim.hidden = true; }
  on('app.back', () => { if (recording) return; if (current) closeSheet(); else call('app.exit'); });

  const row = (title, desc, ...actions) => h('div', { class: 'row' }, h('div', {}, h('b', {}, title), desc && h('small', {}, desc)), ...actions);

  function whaleSheet() {
    const w = F.activeWhale(farm), next = F.nextStage(w);
    const name = h('input', { value: w.name, maxlength: 12, 'aria-label': '名字', onchange: () => { F.rename(farm, name.value); name.value = F.activeWhale(farm).name; commit(); } });
    const days = Math.floor((now() - w.born) / 864e5);
    const pickOther = farm.whales.filter((x) => x.id !== w.id).map((x) => row(x.name, `${F.stageOf(x).name} · 在深海漫游`,
      h('button', { onclick: run(async () => { if (!F.choose(farm, x.id)) throw new Error('等它吃完这群鱼再换'); await commit(); await renderSheet(); }) }, '照看它')));
    return [h('h2', {}, '鲸鱼档案'), h('label', { class: 'name' }, '名字', name),
      row(`${F.SPECIES[w.species].name} · ${F.stageOf(w).name}`, `来到海湾第 ${days + 1} 天${next ? `，再长 ${Math.ceil(next.at - w.growth)} 点成为${next.name}` : ''}`),
      h('p', {}, '吃得饱、心情好，长得就快。点一点它的身体可以抚摸，单指拖动转镜头，双指缩放。'),
      ...pickOther,
      F.canAdopt(farm) && h('button', { class: 'wide', onclick: run(async () => {
        const x = F.adopt(farm, `小浪${farm.whales.length + 1}号`, now());
        if (!x) throw new Error('等它吃完这群鱼再领养');
        await commit(); await renderSheet(); toast('一头幼鲸游进了海湾');
      }) }, '领养一头幼鲸'),
      h('label', { class: 'switch' }, '声音', h('input', { type: 'checkbox', checked: farm.sound, onchange: (e) => { farm.sound = e.target.checked; if (!farm.sound) audio?.src?.stop(); commit(); } }))];
  }

  const sceneButtons = (selected, pick) => h('div', { class: 'chips' }, ...F.SCENES.map((s) => {
    const open = s.free || perks.allScenes;
    return h('button', { 'aria-pressed': String(s.id === selected), onclick: run(async () => {
      if (!open) { await openSheet(shopSheet); toast(`解锁后可以使用“${s.name}”`); return; }
      await pick(s.id);
    }) }, s.name, !open && ' 🔒');
  }));
  function sceneSheet() {
    return [h('h2', {}, '场景'), sceneButtons(F.allowedScene(farm.scene, perks).id, async (id) => { farm.scene = id; applyScene(id, perks); await commit(); await renderSheet(); })];
  }

  // ---------- 壁纸
  let recording = false;
  const RECORD_SECONDS = 15;
  async function wallpaperSheet() {
    const s = await call('wallpaper.status');
    const configure = async (change) => { await call('wallpaper.configure', change); await renderSheet(); };
    const mode = (id, text) => h('button', { 'aria-pressed': String(s.config.mode === id), onclick: run(async () => {
      if (id === 'video' && !s.clip) throw new Error('先录制一段视频');
      await configure({ mode: id });
    }) }, text);
    return [h('h2', {}, '壁纸和屏保'),
      h('h3', {}, '画面'), sceneButtons(F.allowedScene(s.config.scene, perks).id, (scene) => configure({ scene })),
      h('h3', {}, '播放方式'), h('div', { class: 'chips' }, mode('live', '实时渲染'), mode('video', '录制的视频'), mode('layers', '立体图层')),
      h('p', {}, {
        live: '可以拖动转镜头，双击放出鱼群；较耗电，省电模式下自动降低帧率。',
        video: '循环播放录好的视频，省电，但不能互动。',
        layers: '测试版：三层沙丁鱼随手机倾斜前后错开，比实时渲染省电。画面是固定的，不受上面的场景影响。',
      }[s.config.mode]),
      h('h3', {}, '完整跃身'),
      row('每天的时刻', '鲸鱼每 10 分钟跃身一次，每次高度、角度不同；每天这个时刻（手机时间）跳得最高最完整。游戏里也一样。',
        h('label', { class: 'time' }, h('input', { type: 'time', value: timeText(s.config.breachTime ?? whale.breachTime),
          'aria-label': '完整跃身的时刻', onchange: run(async (e) => {
            const [hh, mm] = e.target.value.split(':').map(Number);
            if (!Number.isInteger(hh) || !Number.isInteger(mm)) return;
            await call('wallpaper.configure', { breachTime: hh * 60 + mm });
            whale.setBreachTime(hh * 60 + mm);
            toast(`每天 ${timeText(hh * 60 + mm)} 完整跃身`);
          }) }))),
      row('录制视频', `接着游戏里现在的画面录。${s.clip ? `已有 ${s.clip.seconds} 秒，${s.clip.width}×${s.clip.height}` : `${RECORD_SECONDS} 秒，${s.hd ? '高清' : '标清（会员可录高清）'}`}`,
        h('button', { onclick: run(record) }, s.clip ? '重录' : '录制'),
        s.clip && h('button', { onclick: run(async () => { await call('wallpaper.export'); toast('已保存到相册的 Movies/Vivorb'); }) }, '导出')),
      h('button', { class: 'wide', onclick: run(() => call('wallpaper.install')) }, s.installed ? '重新设置桌面壁纸' : '设为桌面壁纸'),
      h('button', { class: 'wide plain', onclick: run(() => call('wallpaper.screensaver')) }, '设为屏保')];
  }
  const progress = h('div', { id: 'progress', hidden: true, role: 'status' }, h('span'), h('div', { class: 'track' }, h('i')),
    h('button', { onclick: () => call('wallpaper.cancelRecording') }, '取消'));
  document.body.append(progress);
  on('wallpaper.progress', ({ phase, value }) => {
    progress.querySelector('span').textContent = phase === 'prepare' ? '正在准备画面…' : '正在录制…';
    progress.querySelector('i').style.width = `${value * 100}%`;
  });
  async function record() {
    closeSheet();
    while (whale.hunt.mode === 'load') await new Promise((res) => setTimeout(res, 50));   // 鱼群模型还在加载
    const view = { scene: scene.id, state: whale.snapshot() };
    recording = true; whale.stage.paused = true;         // 录制用另一份画面，暂停这里的渲染，把显卡让给它
    progress.querySelector('i').style.width = '0';
    progress.hidden = false;
    try {
      await commit();                                    // 录制的画面从存档读鲸鱼的体型
      await call('wallpaper.record', { seconds: RECORD_SECONDS, view });
    } finally {
      recording = false; whale.stage.paused = false; progress.hidden = true;
      await openSheet(wallpaperSheet);
    }
  }

  // ---------- 商店
  async function claimGrants() {
    const grants = await call('commerce.claims');
    if (!grants.length) return;
    const food = F.claim(farm, grants);
    await call('game.save', { state: farm });            // 先存档再回执：中途退出时靠 claimed 去重
    await call('commerce.ack', { ids: grants.map((g) => g.id) });
    refresh();
    if (food) toast(`收到 ${food} 群沙丁鱼`);
  }
  async function shopSheet() {
    const c = await call('commerce.catalog');
    return [h('h2', {}, '商店'),
      c.ad.available && row('每日补给', c.ad.left > 0 ? `${perks.noAds ? '直接领取' : '看一段广告'}，得 ${c.ad.food} 群沙丁鱼，今天还有 ${c.ad.left} 次` : '今天领完了，明天再来',
        h('button', { disabled: c.ad.left <= 0, onclick: run(async () => { await call('commerce.reward'); await claimGrants(); await renderSheet(); }) }, '领取')),
      ...c.products.map((x) => row(x.title, x.description,
        h('button', { disabled: x.owned, onclick: run(async () => { const r = await call('commerce.buy', { id: x.id }); if (r === 'pending') toast('付款处理中，完成后自动到账'); }) }, x.owned ? '已拥有' : x.price))),
      c.store === 'unavailable' && h('p', {}, '暂时连接不上应用商店，已购买的权益不受影响。'),
      c.store === 'simulated' && h('p', {}, '测试版：购买和广告都是模拟的，不会扣款。'),
      c.store !== 'unavailable' && h('div', { class: 'links' },
        h('button', { onclick: run(async () => { await call('commerce.restore'); await renderSheet(); toast('已刷新购买记录'); }) }, '恢复购买'),
        h('button', { onclick: run(() => call('commerce.manage')) }, '管理订阅'),
        c.privacy && h('button', { onclick: run(() => call('commerce.privacy')) }, '广告隐私选项'))];
  }
  on('commerce.changed', run(async () => {
    const next = await call('commerce.perks');
    F.advance(farm, now(), perks);                       // 之前的时间按旧权益结算
    perks = next;
    applyScene(farm.scene, perks);
    await claimGrants();
    if (current) await renderSheet();
  }));

  // ---------- 开始
  refresh();
  applyScene(farm.scene, perks);
  setInterval(tick, 5000);
  setInterval(() => commit(), 60e3);
  document.addEventListener('visibilitychange', () => { commit(); if (document.hidden) audio?.ctx.suspend(); else audio?.ctx.resume(); });
  claimGrants().catch((e) => toast(e.message));
  await ready;
  whale.setTrack(true);
  call('stage.ready');
}

(whale.stage.name === 'game' ? startGame() : startWallpaper()).catch((err) => {
  console.error(err);
  if (platform !== 'browser') call('stage.failed', { message: String(err.message || err) });
});
