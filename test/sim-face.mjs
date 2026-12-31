// 模拟一个人对着镜头做动作：带噪声、眨眼、说话、反应延迟，供示范录制的测试和演示模式使用。

function rng(seed) {
  let s = (seed * 2654435761) >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

export const FACE_META = new Map(Object.entries({
  EyeOpenLeft: [0, 1], EyeOpenRight: [0, 1], MouthOpen: [0, 1], MouthSmile: [0, 1],
  Brows: [0, 1], BrowLeftY: [0, 1], BrowRightY: [0, 1], VoiceVolume: [0, 1], VoiceVolumePlusMouthOpen: [0, 1],
  FaceAngleX: [-30, 30], FaceAngleY: [-30, 30], FaceAngleZ: [-90, 90],
  FacePositionX: [-15, 15], EyeLeftX: [-1, 1], EyeRightX: [-1, 1], MousePositionX: [-1, 1],
}).map(([k, [min, max]]) => [k, { min, max }]));

/** 各动作在完全做到位时把参数推到哪里 */
export const MOVES = {
  wink: { EyeOpenLeft: 0.05, EyeOpenRight: 0.62, MouthSmile: 0.5 },
  closeBoth: { EyeOpenLeft: 0.04, EyeOpenRight: 0.05 },
  surprise: { EyeOpenLeft: 1, EyeOpenRight: 1, MouthOpen: 0.85, Brows: 0.9, BrowLeftY: 0.9, BrowRightY: 0.9 },
  tilt: { FaceAngleZ: 22, FacePositionX: 4 },
  leftBrow: { BrowLeftY: 0.95, Brows: 0.7, BrowRightY: 0.55 },
  nothing: {},
};

/** 返回 at(ms) → 各参数的值；相同 seed 结果相同，须按时间递增调用。 */
export function person({ seed = 1, move = 'wink', timeline, talk = true, skip = -1, gain = 1, noise = 0.02, squint = 0 }) {
  const rand = rng(seed);
  const total = timeline.at(-1).to;
  const neutral = {
    EyeOpenLeft: 0.75 + rand() * 0.15, EyeOpenRight: 0.75 + rand() * 0.15, MouthOpen: 0.03, MouthSmile: 0.25 + rand() * 0.2,
    Brows: 0.5, BrowLeftY: 0.5, BrowRightY: 0.5, VoiceVolume: 0, FaceAngleX: rand() * 6 - 3, FaceAngleY: rand() * 6 - 3,
    FaceAngleZ: rand() * 4 - 2, FacePositionX: rand() * 2 - 1, EyeLeftX: 0, EyeRightX: 0, MousePositionX: 0.1,
  };
  const acts = timeline.filter((s) => s.kind === 'act').map((s, i) => (i === skip ? null : {
    on: s.from + 250 + rand() * 300, off: s.to - 100 + rand() * 350, gain: gain * (0.88 + rand() * 0.12),
  })).filter(Boolean);
  const inAct = (t) => acts.some((a) => t > a.on - 200 && t < a.off + 200);
  const blinks = [];
  for (let t = 600 + rand() * 1500; t < total; t += 1500 + rand() * 2500) if (!inAct(t)) blinks.push([t, t + 90 + rand() * 80]);
  const talkUntil = timeline.find((s) => s.kind === 'rest').to - 400;
  const ramp = (t, on, off) => Math.min(1, Math.max(0, (t - on) / 90)) * Math.min(1, Math.max(0, (off - t) / 90));
  return (t) => {
    const v = { ...neutral };
    if (talk && t < talkUntil) {
      v.MouthOpen = Math.max(0, 0.22 + 0.24 * Math.sin(t / 95) + 0.14 * Math.sin(t / 41));
      v.VoiceVolume = v.MouthOpen * 0.8;
      v.FaceAngleX += 5 * Math.sin(t / 900);
      v.FaceAngleZ += 3 * Math.sin(t / 1300);
      v.EyeLeftX = v.EyeRightX = 0.3 * Math.sin(t / 700);
    }
    for (const a of acts) {
      const k = ramp(t, a.on, a.off) * a.gain;
      for (const [p, to] of Object.entries(MOVES[move])) {
        const goal = p === 'EyeOpenRight' && move === 'wink' ? to - squint : to;
        v[p] += (goal - v[p]) * k;
      }
    }
    for (const [on, off] of blinks) {
      const k = ramp(t, on, off);
      v.EyeOpenLeft *= 1 - k * 0.95;
      v.EyeOpenRight *= 1 - k * 0.95;
    }
    v.VoiceVolumePlusMouthOpen = Math.min(1, v.VoiceVolume + v.MouthOpen);
    for (const p of Object.keys(v)) {
      const { min, max } = FACE_META.get(p);
      v[p] = Math.min(max, Math.max(min, v[p] + (rand() - 0.5) * noise * Math.min(30, max - min)));
    }
    return v;
  };
}

/** 直接生成一段录像，按约 30 次每秒采样。 */
export function record(opts, fps = 30) {
  const at = person(opts);
  const names = [...FACE_META.keys()];
  const index = new Map(names.map((n, i) => [`input:${n}`, i]));
  const rows = [];
  for (let t = 0; t <= opts.timeline.at(-1).to; t += 1000 / fps) {
    const v = at(t);
    rows.push({ t, v: Float32Array.from(names, (n) => v[n]) });
  }
  return { index, rows };
}
