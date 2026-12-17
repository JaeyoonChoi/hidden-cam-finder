import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findSpots, findIrSpots, verifyReflection, SpotTracker, meanLuma } from '../detector.js';

const W = 320, H = 240;
function frame(bg = [40, 40, 45]) {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < data.length; i += 4) { data[i] = bg[0]; data[i + 1] = bg[1]; data[i + 2] = bg[2]; data[i + 3] = 255; }
  return { data, width: W, height: H };
}
function disc(f, cx, cy, r, c) {
  for (let y = Math.floor(cy - r); y <= Math.ceil(cy + r); y++)
    for (let x = Math.floor(cx - r); x <= Math.ceil(cx + r); x++) {
      if (x < 0 || y < 0 || x >= W || y >= H || Math.hypot(x - cx, y - cy) > r) continue;
      const i = (y * W + x) * 4; f.data[i] = c[0]; f.data[i + 1] = c[1]; f.data[i + 2] = c[2];
    }
  return f;
}
function rect(f, x0, y0, x1, y1, c) {
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const i = (y * W + x) * 4; f.data[i] = c[0]; f.data[i + 1] = c[1]; f.data[i + 2] = c[2];
  }
  return f;
}
const WHITE = [255, 255, 255];

test('어두운 벽의 작은 반사점을 찾는다', () => {
  const spots = findSpots(disc(frame(), 100, 80, 1.5, WHITE));
  assert.equal(spots.length, 1);
  assert.ok(Math.abs(spots[0].x - 100) < 1 && Math.abs(spots[0].y - 80) < 1);
});

test('아무것도 없는 화면에서는 찾지 않는다', () => {
  assert.equal(findSpots(frame()).length, 0);
  assert.equal(findSpots(frame([250, 250, 250])).length, 0);
});

test('큰 밝은 영역(조명·창문)은 제외한다', () => {
  assert.equal(findSpots(rect(frame(), 50, 50, 110, 100, WHITE)).length, 0);
});

test('가늘고 긴 반사(크롬 모서리)는 제외한다', () => {
  assert.equal(findSpots(rect(frame(), 50, 50, 70, 51, WHITE)).length, 0);
});

test('밝은 배경 위 점은 대비가 낮아 제외한다', () => {
  assert.equal(findSpots(disc(frame([200, 200, 200]), 100, 80, 1.5, WHITE)).length, 0);
});

test('손전등을 끄면 사라지는 점만 반사로 확인한다', () => {
  const on = disc(disc(frame(), 100, 80, 1.5, WHITE), 200, 150, 1.5, WHITE);
  const spots = findSpots(on).map((s, i) => ({ ...s, id: i }));
  assert.equal(spots.length, 2);
  // 손전등 끔: 100,80 반사점은 사라지고 200,150 LED는 남는다. 손떨림으로 2px 이동.
  const off = disc(frame([20, 20, 22]), 202, 151, 1.5, [240, 240, 240]);
  const res = verifyReflection(spots, off);
  const lens = res.find((r) => r.x < 150), led = res.find((r) => r.x > 150);
  assert.equal(lens.reflective, true);
  assert.equal(led.reflective, false);
});

test('트래커: 계속 남는 점만 의심 지점이 되고, 사라지면 지운다', () => {
  const t = new SpotTracker({ suspectHits: 4, maxMisses: 2 });
  let newly = [];
  for (let k = 0; k < 4; k++) newly = newly.concat(t.update([{ x: 100 + k * 3, y: 80, r: 2, peak: 255 }], W));
  assert.equal(newly.length, 1, '이동하며 4프레임 연속 → 의심');
  assert.equal(t.tracks.length, 1);
  t.update([{ x: 300, y: 10, r: 2, peak: 255 }], W); // 한 프레임만 튄 반짝임
  for (let k = 0; k < 3; k++) t.update([], W);
  assert.equal(t.tracks.length, 0);
});

test('트래커: 조명은 숨기고, 서로 다른 시점에 2번 통과한 점만 확정', () => {
  const t = new SpotTracker();
  t.update([{ x: 10, y: 10, r: 2, peak: 255 }, { x: 200, y: 100, r: 2, peak: 255 }], W);
  t.update([{ x: 10, y: 10, r: 2, peak: 255 }, { x: 200, y: 100, r: 2, peak: 255 }], W);
  const [a, b] = t.tracks;
  t.applyVerification([{ id: a.id, reflective: true }, { id: b.id, reflective: false }], 0);
  assert.equal(a.verified, false, '한 번 통과로는 확정하지 않는다');
  t.applyVerification([{ id: a.id, reflective: true }], 500);
  assert.equal(a.passes, 1, '간격이 짧으면 같은 통과로 친다');
  t.applyVerification([{ id: a.id, reflective: true }], 1500);
  const vis = t.visible();
  assert.deepEqual(vis.map((v) => v.id), [a.id]);
  assert.equal(vis[0].verified, true);
});

test('적외선 모드: 보랏빛 점은 찾고 초록 LED는 거른다', () => {
  const f = frame([10, 10, 12]);
  disc(f, 60, 60, 2, [210, 150, 230]);  // 보랏빛 IR
  disc(f, 200, 60, 2, [40, 230, 60]);   // 초록 표시등
  const spots = findIrSpots(f);
  assert.equal(spots.length, 1);
  assert.equal(spots[0].purple, true);
  assert.ok(meanLuma(f) < 20);
});

function blob(f, cx, cy, sigma, bg = 40) {
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const d2 = (x - cx) ** 2 + (y - cy) ** 2;
    if (d2 > (sigma * 5) ** 2) continue;
    const v = Math.min(255, bg + 215 * Math.exp(-d2 / (2 * sigma * sigma)) + (d2 === 0 ? 10 : 0));
    const i = (y * W + x) * 4; f.data[i] = f.data[i + 1] = f.data[i + 2] = v;
  }
  return f;
}

test('빛이 번지는 광택 반사는 제외하고, 테두리가 끊기는 렌즈 반사는 남긴다', () => {
  const f = frame();
  blob(f, 80, 80, 3);           // 병·금속의 번지는 하이라이트
  disc(f, 220, 150, 1.5, WHITE); // 렌즈 반사
  const spots = findSpots(f);
  assert.equal(spots.length, 1);
  assert.ok(spots[0].x > 200);
  assert.ok(spots[0].falloff > 0.8);
});

test('길쭉한 반사(곡면 하이라이트)는 제외한다', () => {
  assert.equal(findSpots(rect(frame(), 100, 100, 103, 101, WHITE)).length, 0);
});

test('트래커: 한 번 통과했어도 이후 확인에 실패하면 제외', () => {
  const t = new SpotTracker();
  t.update([{ x: 50, y: 50, r: 2, peak: 255 }], W);
  t.update([{ x: 50, y: 50, r: 2, peak: 255 }], W);
  t.update([{ x: 50, y: 50, r: 2, peak: 255 }], W);
  const [a] = t.tracks;
  assert.deepEqual(t.needsVerification(0).map((x) => x.id), [a.id]);
  t.applyVerification([{ id: a.id, reflective: true }], 0);
  assert.equal(t.needsVerification(500).length, 0, '간격 전에는 다시 확인하지 않는다');
  t.applyVerification([{ id: a.id, reflective: false }], 1500);
  assert.equal(a.rejected, true);
  assert.equal(t.visible().length, 0);
});
