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

test('트래커: 조명으로 판명된 점은 숨기고 반사로 확인된 점은 표시', () => {
  const t = new SpotTracker();
  t.update([{ x: 10, y: 10, r: 2, peak: 255 }, { x: 200, y: 100, r: 2, peak: 255 }], W);
  t.update([{ x: 10, y: 10, r: 2, peak: 255 }, { x: 200, y: 100, r: 2, peak: 255 }], W);
  const [a, b] = t.tracks;
  t.applyVerification([{ id: a.id, reflective: true }, { id: b.id, reflective: false }]);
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
