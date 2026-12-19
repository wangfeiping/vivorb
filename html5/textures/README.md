# 贴图来源

## waternormals.jpg — 海面法线贴图

- **来源**：three.js 示例贴图（r170）
  https://raw.githubusercontent.com/mrdoob/three.js/r170/examples/textures/waternormals.jpg
- **授权**：随 three.js 仓库以 MIT 许可发布（https://github.com/mrdoob/three.js/blob/r170/LICENSE）
- **下载日期**：2026-12-16
- **用途**：`env/ocean.js` 中的海面（`Water.js`）和从水下看到的海面底面

## aialik-panorama.jpg、aialik-panorama-land.jpg、aialik-panorama-mask.jpg — 远处雪山与天空（海洋环境背景）

- **原图**：「Pederson and Aialik Glaciers (9027082360).jpg」，Wikimedia Commons
  https://commons.wikimedia.org/wiki/File:Pederson_and_Aialik_Glaciers_(9027082360).jpg
  原始来源：美国国家公园管理局阿拉斯加地区的 Flickr 账号
  https://www.flickr.com/photos/alaskanps/9027082360/
- **作者**：National Park Service, Alaska Region（美国国家公园管理局阿拉斯加地区）
- **拍摄**：2013-06-05 07:02，阿拉斯加 Kenai Fjords 国家公园 Aialik Bay（与原先的背景同一海湾），
  Nikon D3100，17 mm（等效 25 mm），清晨阳光照在 Pedersen 与 Aialik 冰川和周围雪山上
- **授权**：公有领域（Public domain）——美国联邦政府雇员在职务中创作的作品，
  Commons 标注为 PD-USGov-NPS（https://commons.wikimedia.org/wiki/Template:PD-USGov-NPS）。
  可以自由使用、修改和再发布，不要求署名，改动后的图片也没有任何许可条件。
  该页面同时带有一个从 Flickr 照搬过来的 CC BY 2.0 标签，对公有领域作品没有约束力；
  Kenai Fjords 国家公园的说明见 https://www.nps.gov/kefj/learn/photosmultimedia/index.htm
- **下载日期**：2026-12-16（原图 4608×3072，4,155,597 字节，SHA-1 2c5516048b80f6caacce0696cedbd332bf0f7ece，
  与 Commons 记录的 SHA-1 一致）
  https://upload.wikimedia.org/wikipedia/commons/6/68/Pederson_and_Aialik_Glaciers_%289027082360%29.jpg
- **改动**：
  1. 项目作者在原图基础上编辑成一张 12288×3072 的连续全景（2026-12-20）：向两侧和上方扩展了画面，
     山脉和云层完整，不再需要拼接；中间部分保持原图的清晰度。仓库里存为 `src/aialik-panorama-edited.jpg`
     （尺寸不变，由 PNG 转成 JPEG 质量 93）；
  2. `tools/build_panorama.py` 由它生成贴图：把海平线逐列拉平，裁掉下方的近处海面和沙滩；
     抹平天空里编辑时留下的一道竖直明暗分界；左右两端和顶边渐变成共同的晴空，接到照片以外的天空时没有接缝。
     输出整张背景（4096×833）、山脉一条（8192×458，同一张图的底部，细节都在这里，省显存）、
     遮罩图（红 = 山，挡住日月星辰，昼夜调色时算地面；绿 = 云，挡住星星）。
  `src/` 不打包进应用。
- **用法**：`env/ocean.js` 的 `_buildBackdrop()`（参数见 `PANO`）。整张照片按柱面投影贴在跟随相机的背景球上，
  不重复、不镜像，覆盖水平 204.7°（按原图镜头换算：焦距 3391 像素；编辑后的照片缩到 2576 宽时，1 像素 = 原图 4.7 像素），
  照片正中朝 -X；其余方向是晴空和海平线，照片顶边以上渐变到天顶。
  同一个背景也用来生成环境光照（PMREM，生成时把天空补亮）和海面倒影。

## 已移除：aialik-glaciers-panorama.jpg

2026-12-19 之前用的是从上面那张原图直接裁出的 3300×760 一条，镜像拼接成半圈雪山。

## 已移除：aialik-bay-panorama.jpg

2026-12-16 之前的背景照片「Aialik Bay, Kenai Fjords National Park, Alaska.jpg」（Rac80209，CC BY-SA 4.0，
https://commons.wikimedia.org/wiki/File:Aialik_Bay,_Kenai_Fjords_National_Park,_Alaska.jpg ）。
CC BY-SA 要求署名，改动后的图片也必须以同样的许可发布，限制较多，所以换成了上面的公有领域照片。
仓库历史中较早的提交仍包含这张图片，那些版本仍受 CC BY-SA 4.0 约束。
