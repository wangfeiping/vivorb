// 每个画面的镜头。位置都相对鲸鱼：side = 鲸鱼右侧多少米，ahead = 前方，up = 上方；look 是注视点，同样的坐标。
// hour：当地太阳时（null = 默认下午）；lamp：明亮的水下灯光；at：周期时间（秒，0 = 跃身开始），不写则自动找一段平稳的直游。
// loop：循环动画，一个循环是 beats 次摆尾；delay = 帧间隔（1/100 秒），fade = 首尾交叠的帧数。
// shade：把首屏文字下面压暗，直接画进画面（down 从上到下，right 从左到右：[位置, 颜色, 不透明度]）。
// 不在网页上盖半透明层：iPhone 的整页截图会把它变成实色，盖住动画
const top = '0, 40, 74', low = '0, 44, 79';
const shadeWide = { down: [[0, top, 0.9], [0.08, top, 0.6], [0.24, top, 0], [0.55, low, 0], [1, low, 0.85]], right: [[0, low, 0.7], [0.55, low, 0]] };
const shadeTall = { down: [[0, top, 0.9], [0.085, top, 0.6], [0.22, top, 0], [0.45, low, 0], [0.72, low, 0.9], [1, low, 0.9]] };
const loop = { beats: 1, delay: 7, fade: 14, quality: 80 };
export const SHOTS = {
  'hero-wide': { w: 1280, h: 720, lamp: true, hour: null, depth: -4.5, eye: { side: -2.6, ahead: -12.6, up: -3.7 }, look: { side: -0.4, ahead: -4, up: 1.4 }, shade: shadeWide, loop },
  'hero-tall': { w: 720, h: 1440, lamp: true, hour: null, depth: -4.5, eye: { side: -1.3, ahead: -15, up: -4 }, look: { side: 0.5, ahead: -4, up: -1.8 }, shade: shadeTall, loop },
  breach: { w: 960, h: 600, lamp: false, hour: null, at: 2.7, fixed: { eye: [27, 2.2, 8], look: [0, 4.2, 3] } },
  dusk: { w: 960, h: 600, lamp: false, hour: 18.6, at: 3.6, fixed: { eye: [27, 2.2, 8], look: [0, 4.2, 3] } },
  grow: { w: 960, h: 600, lamp: true, hour: null, depth: -4.5, eye: { side: 7, ahead: 13, up: -1.5 }, look: { side: 0, ahead: 1.5, up: 0.2 } },
  tail: { w: 960, h: 600, lamp: true, hour: null, depth: -4.5, eye: { side: 7, ahead: -14, up: -2.5 }, look: { side: 0, ahead: -3.2, up: 0 } },
  // 捕食：放一群沙丁鱼，鲸鱼张着嘴冲进鱼群时
  feed: { w: 960, h: 600, lamp: true, hour: null, depth: -4.5, hunt: true },
  // 鱼群里面，从侧面看，鱼都向右游。eye、look 相对鱼群中心：side = 远离镜头一侧，ahead = 鱼头方向（画面右边）；
  // clear = 离镜头多近的鱼不画（米），tilt = 鱼身侧倾（弧度，侧面迎着水面的光）；seconds = 循环的长度
  sardines: { w: 800, h: 500, lamp: true, hour: null, depth: -5, fov: 50, school: { clear: 0.27, tilt: -0.1 },
    eye: { side: -0.8, ahead: 0.1, up: 0.05 }, look: { side: 3.2, ahead: 0.3, up: 0 }, loop: { seconds: 3.6, delay: 6, fade: 14, quality: 70 } },
};
