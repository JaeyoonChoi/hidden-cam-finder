// 프레임(ImageData 형태: {data, width, height})에서 숨은 카메라로 의심되는 지점을 찾는 순수 로직.
// 브라우저와 Node 양쪽에서 쓴다. DOM에 의존하지 않는다.

export const REFLECT_OPTS = {
  minLuma: 235,         // 이 밝기 이상인 픽셀만 후보 (0~255)
  minArea: 1,
  maxAreaRatio: 0.0004, // 프레임 면적 대비 최대 크기. 이보다 크면 조명·창문·넓은 광택으로 본다
  maxAspect: 1.8,       // 렌즈 반사는 둥글다. 길쭉한 반사(병·크롬 곡면) 제외
  minContrast: 110,     // 점 최고 밝기 - 주변 고리 평균 밝기
  minFalloff: 0.55,     // 테두리가 얼마나 칼같이 끊기는지(1=완전히 끊김). 광택 반사는 빛이 번져 낮다
  ringPad: 3,
  ringWidth: 3,
};

export const IR_OPTS = {
  ...REFLECT_OPTS,
  minLuma: 150,
  minContrast: 70,
  maxAreaRatio: 0.0015,
  maxAspect: 2.5,
  minFalloff: 0,        // 적외선 LED는 원래 빛이 번져 보인다
};

export function lumaMap({ data, width, height }) {
  const n = width * height;
  const L = new Float32Array(n);
  for (let p = 0, i = 0; p < n; p++, i += 4) {
    L[p] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  }
  return L;
}

export function meanLuma(frame) {
  const L = lumaMap(frame);
  let s = 0;
  for (let i = 0; i < L.length; i++) s += L[i];
  return s / L.length;
}

// 작고, 아주 밝고, 주변보다 확 튀는 점을 찾는다.
export function findSpots(frame, opts = {}) {
  const o = { ...REFLECT_OPTS, ...opts };
  const { width: w, height: h, data } = frame;
  const L = lumaMap(frame);
  const seen = new Uint8Array(w * h);
  const maxArea = Math.max(4, Math.round(w * h * o.maxAreaRatio));
  const stack = new Int32Array(w * h);
  const spots = [];

  for (let start = 0; start < w * h; start++) {
    if (seen[start] || L[start] < o.minLuma) continue;
    // 8방향 flood fill
    let sp = 0;
    stack[sp++] = start;
    seen[start] = 1;
    let area = 0, sx = 0, sy = 0, sr = 0, sg = 0, sb = 0, peak = 0;
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    while (sp > 0) {
      const p = stack[--sp];
      const x = p % w, y = (p - x) / w;
      area++;
      sx += x; sy += y;
      const i = p * 4;
      sr += data[i]; sg += data[i + 1]; sb += data[i + 2];
      if (L[p] > peak) peak = L[p];
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          const q = ny * w + nx;
          if (!seen[q] && L[q] >= o.minLuma) { seen[q] = 1; stack[sp++] = q; }
        }
      }
    }
    if (area < o.minArea || area > maxArea) continue;
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    if (Math.max(bw, bh) / Math.min(bw, bh) > o.maxAspect) continue;

    const ring = ringMean(L, w, h, x0, y0, x1, y1, o.ringPad, o.ringWidth);
    const contrast = peak - ring;
    if (contrast < o.minContrast) continue;
    const fo = falloff(L, w, h, sx / area, sy / area, Math.sqrt(area / Math.PI) + 0.5, peak);
    if (fo < o.minFalloff) continue;

    spots.push({
      x: sx / area,
      y: sy / area,
      r: Math.max(bw, bh) / 2 + 1,
      area,
      peak,
      contrast,
      falloff: fo,
      color: { r: sr / area, g: sg / area, b: sb / area },
    });
  }
  return spots;
}

// 점 바로 바깥(안쪽 고리)이 이미 배경만큼 어두우면 1에 가깝다.
// 광택 반사는 점 주변으로 빛이 번져 안쪽 고리가 밝게 남아 값이 낮다.
export function falloff(L, w, h, cx, cy, rr, peak) {
  let si = 0, ni = 0, so = 0, no = 0;
  const R = Math.ceil(rr + 7);
  const x0 = Math.max(0, Math.floor(cx - R)), x1 = Math.min(w - 1, Math.ceil(cx + R));
  const y0 = Math.max(0, Math.floor(cy - R)), y1 = Math.min(h - 1, Math.ceil(cy + R));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const d = Math.hypot(x - cx, y - cy);
      if (d > rr && d <= rr + 2) { si += L[y * w + x]; ni++; }
      else if (d > rr + 4 && d <= rr + 7) { so += L[y * w + x]; no++; }
    }
  }
  if (!ni || !no) return 0;
  return (peak - si / ni) / Math.max(1, peak - so / no);
}

function ringMean(L, w, h, x0, y0, x1, y1, pad, width) {
  let s = 0, n = 0;
  const ox0 = x0 - pad - width, oy0 = y0 - pad - width;
  const ox1 = x1 + pad + width, oy1 = y1 + pad + width;
  for (let y = Math.max(0, oy0); y <= Math.min(h - 1, oy1); y++) {
    for (let x = Math.max(0, ox0); x <= Math.min(w - 1, ox1); x++) {
      const inner = x >= x0 - pad && x <= x1 + pad && y >= y0 - pad && y <= y1 + pad;
      if (inner) continue;
      s += L[y * w + x]; n++;
    }
  }
  return n ? s / n : 0;
}

// 적외선 LED는 휴대폰 카메라에 보랏빛(녹색이 가장 약한) 또는 흰빛으로 찍힌다.
export function irTint({ r, g, b }) {
  return (r + b) / 2 - g;
}

export function isIrLike(spot) {
  const c = spot.color;
  const purple = irTint(c) >= 12 && c.b > 120 && c.r > 120;
  const white = c.r > 200 && c.g > 200 && c.b > 200;
  return purple || white;
}

export function findIrSpots(frame, opts = {}) {
  return findSpots(frame, { ...IR_OPTS, ...opts })
    .filter(isIrLike)
    .map((s) => ({ ...s, purple: irTint(s.color) >= 12 }));
}

// 손전등을 끈 프레임에서 같은 자리가 확 어두워졌으면 "빛을 받아 되돌려 보낸" 반사점이다.
// 원래부터 빛나는 조명·LED는 손전등을 꺼도 밝기가 남아 있다.
export function verifyReflection(points, offFrame, { minDrop = 70, searchPad = 6 } = {}) {
  const { width: w, height: h } = offFrame;
  const L = lumaMap(offFrame);
  return points.map((pt) => {
    const rad = Math.ceil(pt.r + searchPad);
    const cx = Math.round(pt.x), cy = Math.round(pt.y);
    let maxOff = 0;
    for (let y = Math.max(0, cy - rad); y <= Math.min(h - 1, cy + rad); y++) {
      for (let x = Math.max(0, cx - rad); x <= Math.min(w - 1, cx + rad); x++) {
        if (L[y * w + x] > maxOff) maxOff = L[y * w + x];
      }
    }
    const drop = pt.peak - maxOff;
    return { ...pt, maxOff, drop, reflective: drop >= minDrop };
  });
}

// 여러 프레임에 걸쳐 같은 점을 따라가며, 잠깐 튄 반짝임과 계속 남는 점을 구분한다.
export class SpotTracker {
  // needPasses: 손전등 깜빡임 확인을 몇 번 통과해야 확정하는지. passGapMs: 확인 사이 최소 간격.
  constructor({ matchDist = 0.1, suspectHits = 6, maxMisses = 5, needPasses = 2, passGapMs = 1200 } = {}) {
    this.needPasses = needPasses;
    this.passGapMs = passGapMs;
    this.matchDist = matchDist;
    this.suspectHits = suspectHits;
    this.maxMisses = maxMisses;
    this.tracks = [];
    this.nextId = 1;
  }

  // 새로 "의심 지점"이 된 트랙 목록을 돌려준다.
  update(spots, frameWidth) {
    const maxD = this.matchDist * frameWidth;
    const free = spots.slice();
    const becameSuspect = [];
    for (const t of this.tracks) {
      let bi = -1, bd = Infinity;
      for (let i = 0; i < free.length; i++) {
        const d = Math.hypot(free[i].x - t.x, free[i].y - t.y);
        if (d < bd) { bd = d; bi = i; }
      }
      if (bi >= 0 && bd <= maxD) {
        const s = free.splice(bi, 1)[0];
        Object.assign(t, { x: s.x, y: s.y, r: s.r, peak: s.peak, color: s.color, purple: !!s.purple, falloff: s.falloff });
        t.hits++;
        t.misses = 0;
        if (!t.suspect && t.hits >= this.suspectHits) {
          t.suspect = true;
          if (!t.rejected) becameSuspect.push(t);
        }
      } else {
        t.misses++;
      }
    }
    this.tracks = this.tracks.filter((t) => t.misses <= this.maxMisses);
    for (const s of free) {
      this.tracks.push({
        id: this.nextId++, x: s.x, y: s.y, r: s.r, peak: s.peak, color: s.color, purple: !!s.purple, falloff: s.falloff,
        hits: 1, misses: 0, suspect: false, verified: false, rejected: false, passes: 0, lastPassAt: -Infinity,
      });
    }
    return becameSuspect;
  }

  // 지금 손전등 깜빡임 확인이 필요한 트랙: 아직 확정·제외되지 않았고, 지난 통과 뒤 충분히 지났다.
  needsVerification(now) {
    return this.tracks.filter((t) => !t.rejected && !t.verified && t.hits >= 3 && t.misses === 0
      && now - t.lastPassAt >= this.passGapMs);
  }

  // verifyReflection 결과({id, reflective})를 반영한다.
  // 서로 다른 시점에 needPasses번 통과해야 확정하고, 한 번이라도 실패하면(손전등을 꺼도 밝음) 제외한다.
  applyVerification(results, now = Date.now()) {
    for (const r of results) {
      const t = this.tracks.find((tr) => tr.id === r.id);
      if (!t) continue;
      if (!r.reflective) { t.rejected = true; t.verified = false; continue; }
      if (now - t.lastPassAt >= this.passGapMs) { t.passes++; t.lastPassAt = now; }
      if (t.passes >= this.needPasses) t.verified = true;
    }
  }

  visible(minHits = 2) {
    return this.tracks.filter((t) => !t.rejected && t.hits >= minHits && t.misses <= 1);
  }

  reset() { this.tracks = []; }
}
