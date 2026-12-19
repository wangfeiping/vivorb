#!/usr/bin/env node
// 生成立体图层壁纸的素材（android/wallpaper/src/main/assets/layers/）：
//   node html5/tools/layers/build.mjs                  全部（背景 + 360 帧动画）
//   node html5/tools/layers/build.mjs --frames 0,90    只输出这几帧的 PNG 到 --out，用来检查
// 需要 google-chrome（或用 CHROME 指定）和 ffmpeg。页面把每一帧 POST 回来，直接交给 ffmpeg 编码。
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? null : process.argv[i + 1]; };
const frames = arg('frames');
const out = path.resolve(arg('out') ?? path.join(root, '../android/wallpaper/src/main/assets/layers'));
mkdirSync(out, { recursive: true });

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.jpg': 'image/jpeg', '.glb': 'model/gltf-binary' };
// closed GOP：结尾的帧不依赖开头，播放器可以把第一个样本直接接在最后一个后面循环
const ffmpeg = frames ? null : spawn('ffmpeg', ['-v', 'error', '-y', '-f', 'image2pipe', '-framerate', '30', '-c:v', 'png', '-i', '-',
  '-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p', '-c:v', 'libx265', '-preset', 'veryslow', '-crf', arg('crf') ?? '36.7', '-tag:v', 'hvc1',
  // 色彩标准写进码流，否则有的解码器按 BT.601 还原，鱼会偏绿；不用 open GOP，见上
  '-x265-params', 'log-level=error:keyint=60:bframes=3:open-gop=0:colorprim=bt709:transfer=bt709:colormatrix=bt709:range=limited',
  '-movflags', '+faststart', path.join(out, 'sardines.mp4')], { stdio: ['pipe', 'inherit', 'inherit'] });

const body = async (req) => { const parts = []; for await (const p of req) parts.push(p); return Buffer.concat(parts); };
let finish;
const finished = new Promise((res, rej) => { finish = { res, rej }; });
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'POST') {
      const data = await body(req);
      if (url.pathname === '/frame') {
        const n = +url.searchParams.get('n');
        if (!ffmpeg) writeFileSync(path.join(out, `frame-${n}.png`), data);
        else if (!ffmpeg.stdin.write(data)) await new Promise((r) => ffmpeg.stdin.once('drain', r));
        if (n % 30 === 0) console.log(`第 ${n} 帧`);
      } else if (url.pathname === '/background') writeFileSync(path.join(out, 'background.jpg'), data);
      else if (url.pathname === '/done') { console.log('鱼的数量', data.toString()); finish.res(); }
      else if (url.pathname === '/failed') finish.rej(new Error(data.toString()));
      res.end();
      return;
    }
    const file = path.join(root, path.normalize(decodeURIComponent(url.pathname)));
    if (!file.startsWith(root + path.sep)) throw new Error('路径不对');
    const data = await readFile(file);
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream' }).end(data);
  } catch (e) { res.writeHead(404).end(String(e)); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));

const profile = mkdtempSync(path.join(tmpdir(), 'layers-'));
const page = `http://127.0.0.1:${server.address().port}/tools/layers/render.html?${process.argv.includes('--no-background') ? '' : 'background'}${frames ? `&frames=${frames}` : ''}`;
const chrome = spawn(process.env.CHROME ?? 'google-chrome', ['--headless=new', `--user-data-dir=${profile}`, '--no-first-run', '--enable-gpu', '--ignore-gpu-blocklist',
  '--use-angle=gl', '--window-size=1200,2500', '--disable-background-timer-throttling', page], { stdio: 'ignore' });
chrome.on('exit', (code) => finish.rej(new Error(`Chrome 退出：${code}`)));
try {
  await finished;
  if (ffmpeg) { ffmpeg.stdin.end(); const code = await new Promise((r) => ffmpeg.on('close', r)); if (code) throw new Error(`ffmpeg：${code}`); }
  console.log('完成', out);
} finally {
  chrome.removeAllListeners('exit');
  const gone = new Promise((r) => chrome.on('exit', r));
  chrome.kill(); await gone;
  server.close(); server.closeAllConnections();
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
