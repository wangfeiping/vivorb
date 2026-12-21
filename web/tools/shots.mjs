// 每个画面的镜头。位置都相对鲸鱼：side = 鲸鱼右侧多少米，ahead = 前方，up = 上方；look 是注视点，同样的坐标。
// hour：当地太阳时（null = 默认下午）；lamp：明亮的水下灯光；at：周期时间（秒，0 = 跃身开始），不写则自动找一段平稳的直游。
// loop：循环动画，一个循环是 beats 次摆尾；delay = 帧间隔（1/100 秒），fade = 首尾交叠的帧数，poster = 动画从第几秒开始播放（截图也取这一帧）。
// shade：把首屏文字下面压暗，直接画进画面（down 从上到下，right 从左到右：[位置, 颜色, 不透明度]）。
// 不在网页上盖半透明层：iPhone 的整页截图会把它变成实色，盖住动画
const top = '0, 40, 74', low = '0, 44, 79';
const shadeWide = { down: [[0, top, 0.9], [0.08, top, 0.6], [0.24, top, 0], [0.55, low, 0], [1, low, 0.85]], right: [[0, low, 0.7], [0.55, low, 0]] };
const shadeTall = { down: [[0, top, 0.9], [0.085, top, 0.6], [0.22, top, 0], [0.45, low, 0], [0.72, low, 0.9], [1, low, 0.9]] };
// 成长一节：宽屏文字在左侧，竖屏文字在下半部（只稍微压暗，水波和鲸鱼要透出来；可读性靠文字阴影）
const shadeRollWide = { right: [[0, low, 0.85], [0.25, low, 0.7], [0.45, low, 0.35], [0.7, low, 0]] };
const shadeRollTall = { down: [[0, top, 0.6], [0.1, top, 0], [0.35, low, 0], [0.7, low, 0.3], [1, low, 0.5]] };
const loop = { beats: 1, delay: 7, fade: 14, quality: 80 };
export const SHOTS = {
  'hero-wide': { w: 1280, h: 720, lamp: true, hour: null, depth: -4.5, eye: { side: -2.6, ahead: -12.6, up: -3.7 }, look: { side: -0.4, ahead: -4, up: 1.4 }, shade: shadeWide, loop },
  'hero-tall': { w: 720, h: 1440, lamp: true, hour: null, depth: -4.5, eye: { side: -1.3, ahead: -15, up: -4 }, look: { side: 0.5, ahead: -4, up: -1.8 }, shade: shadeTall, loop },
  breach: { w: 960, h: 600, lamp: false, hour: null, at: 2.7, fixed: { eye: [27, 2.2, 8], look: [0, 4.2, 3] } },
  dusk: { w: 960, h: 600, lamp: false, hour: 18.6, at: 3.6, fixed: { eye: [27, 2.2, 8], look: [0, 4.2, 3] } },
  grow: { w: 960, h: 600, lamp: true, hour: null, depth: -4.5, eye: { side: 7, ahead: 13, up: -1.5 }, look: { side: 0, ahead: 1.5, up: 0.2 } },
  tail: { w: 960, h: 600, lamp: true, hour: null, depth: -4.5, eye: { side: 7, ahead: -14, up: -2.5 }, look: { side: 0, ahead: -3.2, up: 0 } },
  // 翻身：成长一节的背景。从下方仰视水面，鲸鱼迎着镜头从画面下边缘进来、翻着身从上边缘游出去。镜头固定不动：eye、look 都相对
  // 翻身开始后 mid 秒（身体翻转的中点，正好腹部朝上）鲸鱼的位置，方向按这段航线（ahead = 前进方向）——镜头在鲸鱼下方，几乎朝正上方，
  // 只向它游来的方向偏约 10°：画面下边缘不能斜到远处的深水，否则鲸鱼是从远处的暗处慢慢显现，而不是从下边缘游进来。
  // 鲸鱼尽量大，不必拍全身：宽屏把镜头挪近（视角不收窄，右侧要斜看到水波），竖屏本来看不到水波，直接收窄视角。
  // poster 对准 mid（腹部朝上的那一刻）。
  // from、seconds：从翻身开始后几秒起录、录多长；开头和结尾（加上交叠的 fade 帧，约 1 秒）画面里都必须没有鲸鱼，
  // 首尾交叠时只有海水渐变，循环才没有接缝。改了镜头要重新量鲸鱼进出画面的时刻（现在：宽屏约 1.7～14 秒，竖屏约 0.2～15.2 秒）
  'roll-wide': { w: 1120, h: 630, lamp: false, hour: null, fov: 60, roll: { mid: 6.2, from: 0.5, seconds: 14.3 }, shade: shadeRollWide,
    eye: { side: 3.5, ahead: 4, up: -7 }, look: { side: 3.5, ahead: 3.05, up: -1.6 }, loop: { delay: 12, fade: 8, quality: 40, poster: 5.7 } },
  'roll-tall': { w: 720, h: 1440, lamp: false, hour: null, fov: 40, roll: { mid: 6.2, from: -1, seconds: 16.4 }, shade: shadeRollTall,
    eye: { side: 0, ahead: 4, up: -14 }, look: { side: 0, ahead: 2.4, up: -4.7 }, loop: { delay: 12, fade: 8, quality: 40, poster: 7.2 } },
  // 捕食：放一群沙丁鱼，鲸鱼张着嘴冲进鱼群时
  feed: { w: 960, h: 600, lamp: true, hour: null, depth: -4.5, hunt: true },
  // 鱼群里面，从侧面看，鱼都向右游。eye、look 相对鱼群中心：side = 远离镜头一侧，ahead = 鱼头方向（画面右边）；
  // clear = 离镜头多近的鱼不画（米），tilt = 鱼身侧倾（弧度，侧面迎着水面的光）；seconds = 循环的长度
  sardines: { w: 800, h: 500, lamp: true, hour: null, depth: -5, fov: 50, school: { clear: 0.27, tilt: -0.1 },
    eye: { side: -0.8, ahead: 0.1, up: 0.05 }, look: { side: 3.2, ahead: 0.3, up: 0 }, loop: { seconds: 3.6, delay: 6, fade: 14, quality: 70 } },
};
