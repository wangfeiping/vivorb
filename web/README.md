# 宣传网页

纯静态页面，没有构建步骤，把这个目录（除了 `tools/`）原样上传就能用。支持中文、英文、日文，
按 `?lang=zh|en|ja`、上次的选择、浏览器语言的顺序决定。

```sh
python3 html5/tools/serve.py 8001 --directory web     # 打开 http://localhost:8001/
node web/tools/render.mjs                             # 重新生成 assets/ 里的画面（需要 google-chrome、ffmpeg）
```

- **文案**：中文在 `index.html`，英文和日文在 `i18n.js`，改的时候一起改。
- **上架后**：在 `main.js` 填 `STORE_URL`，主按钮会变成 Google Play 的链接。
- **画面**：全部由 `html5/whale.html` 逐帧渲染，镜头设置在 `tools/shots.mjs`。首屏动画是一次完整的摆尾
  （约 3.5 秒、50 帧），首尾姿势相同，海水部分交叠渐变，所以循环没有接缝。每段有横竖两版，
  各有 WebP 动图和 JPG 截图（加载前、浏览器不支持 WebP、以及系统设置了“减少动态效果”时显示）。
- **沙丁鱼群**：`sardines.webp` 是 3.6 秒的循环（镜头在鱼群里，与鱼同速），不支持 WebP 时显示 `sardines.jpg`。`feed.jpg`（鲸鱼冲向鱼群）和 `dusk.jpg`（落日跃身）目前页面没有用到。
- **整页截图**：首屏文字下面的压暗直接画在动画里（`shots.mjs` 的 `shade`），页面上不盖半透明层，静态图不延迟加载，沙丁鱼动画下面垫着截图——
  iPhone 的整页截图才不会缺图。
- **图标**：无鲸尾版本，取自 `icons/vivorb-icon-no-tail-platform-pack.zip`（应用图标目前仍是带鲸尾的）。
