// 영상 소스: 실제 카메라, 또는 카메라 없이 동작을 확인하는 데모 장면.
// 둘 다 { el, width, height, torchSupported, setTorch(on), tick?(), stop() } 모양을 따른다.

export class SourceError extends Error {
  constructor(code, cause) { super(code); this.code = code; this.cause = cause; }
}

export async function openCamera({ facing = 'environment' } = {}) {
  if (!window.isSecureContext) throw new SourceError('insecure');
  if (!navigator.mediaDevices?.getUserMedia) throw new SourceError('unsupported');
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: facing }, width: { ideal: 1280 }, height: { ideal: 720 } },
    });
  } catch (e) {
    const map = {
      NotAllowedError: 'denied', SecurityError: 'denied',
      NotFoundError: 'nocamera', OverconstrainedError: 'nocamera',
      NotReadableError: 'busy', AbortError: 'busy',
    };
    throw new SourceError(map[e?.name] || 'unknown', e);
  }
  const video = document.createElement('video');
  video.playsInline = true;
  video.muted = true;
  video.srcObject = stream;
  await video.play();
  if (!video.videoWidth) await new Promise((r) => video.addEventListener('loadedmetadata', r, { once: true }));

  const track = stream.getVideoTracks()[0];
  const caps = track.getCapabilities?.() || {};
  const torchSupported = !!caps.torch;

  return {
    kind: 'camera',
    facing,
    el: video,
    get width() { return video.videoWidth; },
    get height() { return video.videoHeight; },
    torchSupported,
    async setTorch(on) {
      if (!torchSupported) return false;
      try { await track.applyConstraints({ advanced: [{ torch: on }] }); return true; }
      catch { return false; }
    },
    stop() { stream.getTracks().forEach((t) => t.stop()); },
  };
}

// ---- 데모 장면 ----
// 반사 모드: 화장실 벽. 화재감지기 안의 작은 렌즈는 손전등을 켤 때만 반짝이고,
// 천장 조명(큼)·크롬 수건걸이(가늘고 긺)·작은 표시등(손전등과 무관하게 켜짐)은 걸러져야 한다.
// 적외선 모드: 어두운 방. 보랏빛 IR 점은 잡히고 초록 전원 LED는 걸러져야 한다.
export function openDemo({ mode = 'reflect' } = {}) {
  const c = document.createElement('canvas');
  c.width = 480; c.height = 800;
  const ctx = c.getContext('2d');
  const t0 = performance.now();
  let torch = false;
  return {
    kind: 'demo',
    el: c,
    get width() { return c.width; },
    get height() { return c.height; },
    torchSupported: mode === 'reflect',
    async setTorch(on) { torch = on; return true; },
    // aspect: 화면 가로/세로 비율. 장면을 화면 비율에 맞춰 그려 잘리지 않게 한다.
    tick(aspect = 0.6) {
      const H = 800, W = Math.round(Math.min(1400, Math.max(360, H * aspect)));
      if (c.width !== W) c.width = W;
      const t = (performance.now() - t0) / 1000;
      if (mode === 'reflect') drawReflectScene(ctx, W, H, t, torch);
      else drawIrScene(ctx, W, H, t);
    },
    stop() {},
  };
}

function disc(ctx, x, y, r, color) {
  ctx.fillStyle = color;
  ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
}

// 장면 좌표는 화면 크기에 대한 비율(0~1)로 두고, 천천히 흔들어 손으로 훑는 느낌을 낸다.
function camera(W, H, t) {
  const ox = Math.sin(t * 0.3) * W * 0.06, oy = Math.cos(t * 0.23) * H * 0.025;
  return (fx, fy) => [fx * W + ox, fy * H + oy];
}

function drawReflectScene(ctx, W, H, t, torch) {
  const P = camera(W, H, t);
  const u = Math.min(W, H) / 480; // 크기 단위
  const base = torch ? 110 : 55;
  ctx.fillStyle = `rgb(${base},${base + 4},${base + 8})`;
  ctx.fillRect(0, 0, W, H);
  // 타일 줄눈
  const [gx, gy] = P(0, 0), step = 90 * u;
  ctx.strokeStyle = 'rgba(0,0,0,0.25)'; ctx.lineWidth = 2;
  for (let x = ((gx % step) + step) % step; x < W; x += step) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke(); }
  for (let y = ((gy % step) + step) % step; y < H; y += step) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke(); }
  if (torch) {
    const g = ctx.createRadialGradient(W / 2, H / 2, 20, W / 2, H / 2, Math.max(W, H) * 0.6);
    g.addColorStop(0, 'rgba(255,255,240,0.25)'); g.addColorStop(1, 'rgba(0,0,0,0.35)');
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
  }
  // 천장 조명 (크다 → 제외)
  let [x, y] = P(0.3, 0.08);
  ctx.fillStyle = '#fffef5';
  ctx.beginPath(); ctx.ellipse(x, y, 70 * u, 22 * u, 0, 0, Math.PI * 2); ctx.fill();
  // 크롬 수건걸이 (가늘고 긴 반사 → 제외)
  [x, y] = P(0.25, 0.78);
  ctx.fillStyle = `rgb(${base + 40},${base + 40},${base + 45})`;
  ctx.fillRect(x, y, 260 * u, 12 * u);
  if (torch) { ctx.fillStyle = '#ffffff'; ctx.fillRect(x + 10 * u, y + 3 * u, 240 * u, 2 * u); }
  // 나사 머리 (밝기 부족 → 제외)
  const screw = torch ? 160 : 80;
  for (const [fx, fy] of [[0.15, 0.55], [0.3, 0.55], [0.15, 0.65], [0.3, 0.65]]) {
    [x, y] = P(fx, fy); disc(ctx, x, y, 6 * u, `rgb(${screw},${screw},${screw})`);
  }
  // 작은 표시등 (손전등과 무관하게 켜짐 → 깜빡임 확인에서 제외)
  [x, y] = P(0.78, 0.5); disc(ctx, x, y, 3.5 * u, '#fffbe8');
  // 화재감지기 + 숨은 렌즈
  const body = torch ? 140 : 70;
  [x, y] = P(0.55, 0.28);
  disc(ctx, x, y, 36 * u, `rgb(${body},${body},${body - 4})`);
  disc(ctx, x, y, 7 * u, '#0b0b10');
  if (torch) {
    disc(ctx, x, y, 4.5 * u, 'rgba(255,255,255,0.35)');
    disc(ctx, x, y, 2.8 * u, '#ffffff');
  }
}

function drawIrScene(ctx, W, H, t) {
  const P = camera(W, H, t);
  const u = Math.min(W, H) / 480;
  ctx.fillStyle = 'rgb(14,13,18)';
  ctx.fillRect(0, 0, W, H);
  // 희미한 물체 윤곽
  ctx.fillStyle = 'rgb(26,25,32)';
  let [x, y] = P(0.35, 0.2); ctx.fillRect(x, y, 170 * u, 130 * u);
  [x, y] = P(0.1, 0.6); ctx.fillRect(x, y, 230 * u, 100 * u);
  // 보랏빛 IR (잡혀야 함)
  [x, y] = P(0.55, 0.28);
  disc(ctx, x, y, 11 * u, 'rgba(170,110,210,0.35)');
  disc(ctx, x, y, 4.5 * u, 'rgb(225,180,245)');
  // 초록 전원 LED (걸러져야 함)
  [x, y] = P(0.3, 0.66); disc(ctx, x, y, 4 * u, 'rgb(60,235,90)');
}
