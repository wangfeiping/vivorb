// 睡眠时的小动作：一侧胸鳍微微抖动一下，或尾鳍左右微微扇动。叠加在睡姿上，whale.html 和 whale-rig.html 共用。
//
// 用法（在骨骼已经摆成睡姿之后）：
//   applyTwitch(bones, part, x, k);   // part：0 左胸鳍、1 右胸鳍、2 尾鳍；x：开始后的秒数；k：幅度系数（睡姿的程度 × twitchSize）
// bones 里每根骨头的 userData 要有 group 和 parentRestWorldQuat（父骨骼静止姿势的世界旋转）。
import * as THREE from 'three';

const deg = Math.PI / 180, smooth = THREE.MathUtils.smoothstep;
const FIN = { T: 1.8, F: 1.6, ROOT: 3.5 * deg, JOINT: 1.2 * deg, LAG: 0.35 };   // 时长（秒）、频率、鳍根和每节的角度、每节落后的相位
const TAIL = { T: 5, F: 0.5, SWING: 17 * deg, LAG: 1.3 };                       // SWING：到尾鳍处累计的角度；LAG：尾端落后的相位
// 这一次的幅度系数：每次不同（0.6–1.8 倍）；r 为 0–1 的随机数
export const twitchSize = (r) => 0.6 + 1.2 * r;
export const twitchLength = (part) => (part === 2 ? TAIL.T : FIN.T);

const AX_Y = new THREE.Vector3(0, 1, 0), AX_Z = new THREE.Vector3(0, 0, 1);
const _ax = new THREE.Vector3(), _q = new THREE.Quaternion();
function rot(bone, axis, angle) {
  _ax.copy(axis).applyQuaternion(_q.copy(bone.userData.parentRestWorldQuat).invert());
  bone.quaternion.premultiply(_q.setFromAxisAngle(_ax, angle));
}

export function applyTwitch(bones, part, x, k = 1) {
  const T = twitchLength(part);
  if (part < 0 || x <= 0 || x >= T || k <= 0) return;
  if (part === 2) {
    // 尾柄到尾鳍依次左右摆：越靠后摆得越多、越晚，幅度慢慢起、慢慢收
    const env = k * smooth(x, 0, 1.2) * (1 - smooth(x, T - 2, T));
    const tail = bones.filter((b) => b.userData.group === 'caudal'), n = tail.length;
    const weight = (i) => smooth(i / (n - 1), 0, 0.7), sum = tail.reduce((a, b, i) => a + weight(i), 0);
    tail.forEach((b, i) => rot(b, AX_Y, env * TAIL.SWING * weight(i) / sum * Math.sin(2 * Math.PI * TAIL.F * x - TAIL.LAG * i / (n - 1))));
    return;
  }
  // 胸鳍：很快地抖两三下，从鳍根传到鳍尖，逐渐停下
  const side = part === 0 ? '_L' : '_R', sg = part === 0 ? 1 : -1, env = k * smooth(x, 0, 0.25) * (1 - smooth(x, 0.5, T));
  for (const b of bones) {
    if (!b.name.endsWith(side)) continue;
    const g = b.userData.group, joint = g === 'carpus' ? 1 : g === 'digit' ? 1 + +b.name.split('_')[1] : 0;   // digit3_2_L：第 2 节
    if (joint === 0 && !b.name.startsWith('humerus')) continue;
    rot(b, AX_Z, sg * env * (joint ? FIN.JOINT : FIN.ROOT) * Math.sin(2 * Math.PI * FIN.F * x - FIN.LAG * joint));
  }
}
