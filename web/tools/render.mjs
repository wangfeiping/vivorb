#!/usr/bin/env node
// 生成宣传页的画面素材（web/assets/），全部由 html5/whale.html 渲染：
//   node web/tools/render.mjs                     全部
//   node web/tools/render.mjs hero-wide night     只生成这几个
//   node web/tools/render.mjs hero-wide --still   动画只出第一帧（PNG，存到 --out），用来调镜头
// 需要 google-chrome（或用 CHROME 指定）和 ffmpeg。镜头和画面的设置在 capture.js。
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHOTS } from './shots.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), html5 = path.resolve(here, '../../html5');
const args = process.argv.slice(2), still = args.includes('--still');
const at = args.indexOf('--out');
const out = path.resolve(at < 0 ? path.join(here, '../assets') : args[at + 1]);
const names = args.filter((a, i) => !a.startsWith('--') && (at < 0 || i !== at + 1));
mkdirSync(out, { recursive: true });

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.jpg': 'image/jpeg', '.glb': 'model/gltf-binary' };

async function render(name) {
  const shot = SHOTS[name];
  if (!shot) throw new Error(`没有这个画面：${name}`);
  const tmp = mkdtempSync(path.join(tmpdir(), 'vivorb-web-'));
  let finish;
  const finished = new Promise((res, rej) => { finish = { res, rej }; });
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    try {
      if (req.method === 'POST') {
        const parts = []; for await (const p of req) parts.push(p);
        const data = Buffer.concat(parts);
        if (url.pathname === '/frame') writeFileSync(path.join(tmp, `${url.searchParams.get('n').padStart(4, '0')}.png`), data);
        else if (url.pathname === '/done') finish.res(JSON.parse(data));
        else finish.rej(new Error(data.toString()));
        res.end();
        return;
      }
      const p = decodeURIComponent(url.pathname), own = p.startsWith('/_capture/');
      const root = own ? here : html5, file = path.join(root, path.normalize(own ? p.slice(9) : p));
      if (!file.startsWith(root + path.sep)) throw new Error('路径不对');
      let data = await readFile(file);
      // 时钟要在页面自己的脚本之前换掉
      if (p === '/whale.html') data = data.toString().replace('<head>', '<head><script src="/_capture/capture.js"></script>');
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream' }).end(data);
    } catch (e) { res.writeHead(404).end(String(e)); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const page = `http://127.0.0.1:${server.address().port}/whale.html?stage=wallpaper&dpr=1&shot=${name}${still ? '&still' : ''}`;
  const chrome = spawn(process.env.CHROME ?? 'google-chrome', ['--headless=new', `--user-data-dir=${path.join(tmp, 'profile')}`, '--no-first-run',
    '--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=gl', '--disable-background-timer-throttling', page], { stdio: 'ignore' });
  chrome.on('exit', (code) => finish.rej(new Error(`Chrome 退出：${code}`)));
  const timer = setTimeout(() => finish.rej(new Error('超时')), 10 * 60e3);
  try {
    const info = await finished;
    const ff = (...a) => { const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...a], { stdio: 'inherit' }); if (r.status) throw new Error('ffmpeg 出错'); };
    const first = path.join(tmp, '0000.png');
    if (shot.loop?.poster && !still) {
      // 动画从第 poster 秒那一帧开始播放（循环本身不变，只是转一圈）：截图、动画的第一帧是同一张
      const frames = readdirSync(tmp).filter((f) => /^\d{4}\.png$/.test(f)).sort(), p = Math.round(shot.loop.poster * 100 / shot.loop.delay);
      frames.forEach((f) => renameSync(path.join(tmp, f), path.join(tmp, `r${f}`)));
      frames.forEach((f, i) => renameSync(path.join(tmp, `r${f}`), path.join(tmp, `${String((i - p + frames.length) % frames.length).padStart(4, '0')}.png`)));
    }
    if (still) ff('-i', first, path.join(out, `${name}.png`));
    else if (shot.loop) {
      // 帧间隔以 1/100 秒为单位
      const input = ['-framerate', `100/${shot.loop.delay}`, '-i', path.join(tmp, '%04d.png')];
      // 用 libwebp 逐帧编码：libwebp_anim 只更新变化的小块，海水的渐变会留下方块
      ff(...input, '-c:v', 'libwebp', '-quality', String(shot.loop.quality), '-compression_level', '6', '-loop', '0', path.join(out, `${name}.webp`));
      ff('-i', first, '-q:v', '4', path.join(out, `${name}.jpg`));     // 动画下载完以前、不支持 WebP、以及“减少动态效果”时显示
    } else ff('-i', first, '-q:v', '4', path.join(out, `${name}.jpg`));
    console.log(name, JSON.stringify(info));
  } finally {
    clearTimeout(timer);
    chrome.removeAllListeners('exit');
    const gone = new Promise((r) => chrome.on('exit', r));
    chrome.kill(); await gone;
    server.close(); server.closeAllConnections();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
for (const name of names.length ? names : Object.keys(SHOTS)) await render(name);
