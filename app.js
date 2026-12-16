import { findSpots, findIrSpots, verifyReflection, SpotTracker, meanLuma } from './detector.js';
import { openCamera, openDemo } from './sources.js';

const $ = (s) => document.querySelector(s);
const AW = 320;                 // 분석용 프레임 너비
const ANALYZE_MS = 70;          // 분석 주기 (~14fps)
const VERIFY_EVERY_MS = 1800;   // 손전등 깜빡임 확인 주기
const CAP_KEY = 'hcf.captures';
const GUIDE_KEY = 'hcf.guideSeen';

const view = $('#view');
const vctx = view.getContext('2d');
const ana = document.createElement('canvas');
const actx = ana.getContext('2d', { willReadFrequently: true });

const S = {
  mode: 'reflect', demo: false, facing: 'environment',
  source: null, tracker: null, running: false, raf: 0,
  torchOn: false, verifying: false, lastAnalyze: 0, lastVerify: 0,
  alerted: new Set(), crop: null, dark: 0,
};

// ---------- 화면 전환 ----------
function show(id) {
  for (const s of document.querySelectorAll('.screen')) s.hidden = s.id !== id;
}

document.addEventListener('click', (e) => {
  const open = e.target.closest('[data-open]');
  if (open) { openSheet(open.dataset.open); return; }
  const start = e.target.closest('[data-start]');
  if (start) startScan(start.dataset.start, { demo: false });
});

function openSheet(id) {
  if (id === 'captures') renderCaptures();
  const d = document.getElementById(id);
  if (!d.open) d.showModal();
}

$('#demoBtn').onclick = () => startScan('reflect', { demo: true });
$('#demoIrBtn').onclick = () => startScan('ir', { demo: true });
$('#errDemoBtn').onclick = () => startScan(S.mode, { demo: true });
$('#errHomeBtn').onclick = goHome;
$('#retryBtn').onclick = () => startScan(S.mode, { demo: false });
$('#backBtn').onclick = goHome;
$('#torchBtn').onclick = async () => {
  if (S.verifying) return;
  S.torchOn = (await S.source.setTorch(!S.torchOn)) ? !S.torchOn : S.torchOn;
  updateTopbar();
};
$('#flipBtn').onclick = () => {
  S.facing = S.facing === 'user' ? 'environment' : 'user';
  startScan(S.mode, { demo: false, keepFacing: true });
};

function goHome() {
  stopScan();
  updateCapCount();
  show('home');
}

// ---------- 스캔 시작/종료 ----------
async function startScan(mode, { demo, keepFacing = false }) {
  stopScan();
  S.mode = mode;
  S.demo = demo;
  if (!keepFacing) S.facing = mode === 'ir' ? 'user' : 'environment';
  show('scan');
  $('#loading').hidden = false;
  $('#alert').hidden = true;
  $('#modeTitle').textContent = mode === 'reflect' ? '반사 스캔' : '적외선 스캔';
  $('#demoTag').hidden = !demo;
  setStatus('준비 중', '');
  try {
    S.source = demo ? openDemo({ mode }) : await openCamera({ facing: S.facing });
  } catch (e) {
    showError(e.code || 'unknown');
    return;
  }
  S.tracker = new SpotTracker();
  S.alerted = new Set();
  S.lastVerify = performance.now();
  S.torchOn = false;
  if (mode === 'reflect' && S.source.torchSupported) S.torchOn = await S.source.setTorch(true);
  updateTopbar();
  $('#loading').hidden = true;
  S.running = true;
  S.raf = requestAnimationFrame(loop);
  if (!localStorage.getItem(GUIDE_KEY)) { localStorage.setItem(GUIDE_KEY, '1'); openSheet('guide'); }
}

function stopScan() {
  S.running = false;
  cancelAnimationFrame(S.raf);
  if (S.source) { S.source.setTorch(false); S.source.stop(); }
  S.source = null;
  S.verifying = false;
}

const ERRORS = {
  insecure: ['보안 연결이 필요해요', '카메라는 https 주소에서만 켤 수 있어요. https로 시작하는 주소로 다시 열어 주세요.'],
  unsupported: ['카메라를 지원하지 않는 브라우저예요', '최신 Chrome(안드로이드)이나 Safari(아이폰)로 열어 주세요.'],
  denied: ['카메라 권한이 꺼져 있어요', '주소창 옆 설정(자물쇠·aA 아이콘)에서 카메라를 허용한 뒤 다시 시도해 주세요.'],
  nocamera: ['카메라를 찾지 못했어요', '이 기기에서 쓸 수 있는 카메라가 없어요.'],
  busy: ['카메라를 다른 앱이 쓰고 있어요', '영상통화·카메라 앱을 닫고 다시 시도해 주세요.'],
  unknown: ['카메라를 켤 수 없어요', '잠시 뒤 다시 시도해 주세요.'],
};

function showError(code) {
  stopScan();
  const [t, m] = ERRORS[code] || ERRORS.unknown;
  $('#errTitle').textContent = t;
  $('#errMsg').textContent = m;
  show('error');
}

function updateTopbar() {
  const src = S.source;
  const tb = $('#torchBtn');
  tb.hidden = !(src && src.torchSupported && S.mode === 'reflect');
  tb.classList.toggle('on', S.torchOn);
  tb.textContent = S.torchOn ? '손전등 켬' : '손전등 끔';
  $('#flipBtn').hidden = !(src && src.kind === 'camera');
}

function setStatus(status, hint) {
  $('#status').textContent = status;
  if (hint !== undefined) $('#hint').textContent = hint;
}

// ---------- 매 프레임 ----------
function loop(ts) {
  if (!S.running) return;
  S.raf = requestAnimationFrame(loop);
  const src = S.source;
  src.tick?.(view.clientWidth / view.clientHeight);
  if (!src.width || !src.height) return;
  layout(src);
  const { sx, sy, sw, sh } = S.crop;
  vctx.drawImage(src.el, sx, sy, sw, sh, 0, 0, view.width, view.height);
  drawOverlay();
  if (!S.verifying && ts - S.lastAnalyze >= ANALYZE_MS) {
    S.lastAnalyze = ts;
    analyze(ts);
  }
}

// 화면 비율에 맞춰 영상을 cover로 잘라낸다. 분석 프레임도 같은 영역을 쓰므로 좌표가 그대로 대응한다.
function layout(src) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const cw = view.clientWidth, ch = view.clientHeight;
  const W = Math.round(cw * dpr), H = Math.round(ch * dpr);
  if (view.width !== W || view.height !== H) { view.width = W; view.height = H; }
  const va = cw / ch, sa = src.width / src.height;
  let sw = src.width, sh = src.height;
  if (sa > va) sw = sh * va; else sh = sw / va;
  S.crop = { sx: (src.width - sw) / 2, sy: (src.height - sh) / 2, sw, sh };
  const ah = Math.max(1, Math.round(AW * ch / cw));
  if (ana.width !== AW || ana.height !== ah) { ana.width = AW; ana.height = ah; }
}

function grabFrame() {
  const { sx, sy, sw, sh } = S.crop;
  actx.drawImage(S.source.el, sx, sy, sw, sh, 0, 0, ana.width, ana.height);
  return actx.getImageData(0, 0, ana.width, ana.height);
}

function analyze(ts) {
  const frame = grabFrame();
  const spots = S.mode === 'reflect' ? findSpots(frame) : findIrSpots(frame);
  S.tracker.update(spots, ana.width);

  const vis = S.tracker.visible();
  const suspects = vis.filter((t) => t.suspect || isStrong(t)).length;
  $('#count').textContent = suspects;

  if (S.mode === 'ir') {
    S.dark = meanLuma(frame);
    setStatus('스캔 중', S.dark > 70
      ? '너무 밝아요. 불을 끄면 적외선 빛이 더 잘 보여요'
      : '천천히 둘러보세요. 보랏빛 점을 찾고 있어요');
  } else if (!S.source.torchSupported) {
    setStatus('스캔 중', '이 기기에서는 손전등을 켤 수 없어요. 다른 휴대폰 불빛을 옆에서 비춰 주세요');
  } else if (!S.torchOn) {
    setStatus('스캔 중', '손전등을 켜야 렌즈 반사를 찾을 수 있어요');
  } else {
    setStatus('스캔 중', '벽을 천천히 훑어 주세요');
  }

  for (const t of vis) {
    if (t.suspect && !S.alerted.has(t.id) && (isStrong(t) || !canVerify())) raiseAlert(t);
  }

  if (canVerify() && ts - S.lastVerify >= VERIFY_EVERY_MS) {
    const pending = S.tracker.tracks.filter((t) => !t.rejected && !t.verified && t.hits >= 3 && t.misses === 0);
    if (pending.length) verifyBlink(pending);
  }
}

function canVerify() {
  return S.mode === 'reflect' && S.source?.torchSupported && S.torchOn;
}

function isStrong(t) {
  return t.verified || (S.mode === 'ir' && t.purple);
}

// 손전등을 잠깐 껐다 켜서, 꺼졌을 때 사라지는 점(=렌즈 반사)만 남긴다.
async function verifyBlink(pending) {
  S.verifying = true;
  const src = S.source;
  setStatus('반사 확인 중…');
  const targets = pending.map((t) => ({ id: t.id, x: t.x, y: t.y, r: t.r, peak: t.peak }));
  try {
    await src.setTorch(false);
    await sleep(src.kind === 'camera' ? 350 : 120);
    if (!S.running || S.source !== src) return;
    src.tick?.(view.clientWidth / view.clientHeight);
    const off = grabFrame();
    S.tracker.applyVerification(verifyReflection(targets, off));
    await src.setTorch(true);
    await sleep(src.kind === 'camera' ? 250 : 60);
  } finally {
    if (S.source === src) {
      S.verifying = false;
      S.lastVerify = performance.now();
    }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 표시 ----------
function drawOverlay() {
  if (!S.tracker) return;
  const k = view.width / ana.width;
  const dpr = view.width / view.clientWidth;
  const pulse = 1 + 0.15 * Math.sin(performance.now() / 150);
  for (const t of S.tracker.visible()) {
    const strong = isStrong(t);
    const color = strong ? '#ff3b30' : t.suspect ? '#ff9f0a' : '#ffd60a';
    const r = Math.max(t.r * k * 2.2, (strong ? 22 : 16) * dpr) * (strong ? pulse : 1);
    vctx.lineWidth = (strong ? 4 : t.suspect ? 3 : 2) * dpr;
    vctx.strokeStyle = color;
    vctx.setLineDash(strong || t.suspect ? [] : [5 * dpr, 4 * dpr]);
    vctx.beginPath();
    vctx.arc(t.x * k, t.y * k, r, 0, Math.PI * 2);
    vctx.stroke();
  }
  vctx.setLineDash([]);
}

function labelFor(t) {
  if (t.verified) return '렌즈 반사 확인';
  if (S.mode === 'ir') return t.purple ? '적외선 빛' : '밝은 점';
  return '계속 보이는 밝은 점';
}

let alertTimer = 0;
function raiseAlert(t) {
  S.alerted.add(t.id);
  navigator.vibrate?.(isStrong(t) ? [200, 100, 200] : 120);
  $('#alertText').textContent = `${labelFor(t)} · 가까이 가서 직접 확인하세요.`;
  $('#alert').hidden = false;
  clearTimeout(alertTimer);
  alertTimer = setTimeout(() => { $('#alert').hidden = true; }, 6000);
  saveCapture(t);
}

// ---------- 캡처 기록 ----------
function loadCaptures() {
  try { return JSON.parse(localStorage.getItem(CAP_KEY)) || []; } catch { return []; }
}

function saveCapture(t) {
  const scale = Math.min(1, 480 / view.width);
  const c = document.createElement('canvas');
  c.width = Math.round(view.width * scale);
  c.height = Math.round(view.height * scale);
  c.getContext('2d').drawImage(view, 0, 0, c.width, c.height);
  const item = { at: Date.now(), mode: S.mode, demo: S.demo, label: labelFor(t), img: c.toDataURL('image/jpeg', 0.7) };
  let list = [item, ...loadCaptures()].slice(0, 12);
  while (list.length) {
    try { localStorage.setItem(CAP_KEY, JSON.stringify(list)); break; }
    catch { list = list.slice(0, -1); } // 저장 공간이 부족하면 오래된 것부터 버린다
  }
}

function renderCaptures() {
  const list = loadCaptures();
  const box = $('#capList');
  box.replaceChildren(...list.map((c) => {
    const fig = document.createElement('figure');
    const img = document.createElement('img');
    img.src = c.img; img.alt = c.label; img.loading = 'lazy';
    const cap = document.createElement('figcaption');
    cap.textContent = `${new Date(c.at).toLocaleString('ko-KR', { dateStyle: 'short', timeStyle: 'short' })} · ${c.label}${c.demo ? ' (데모)' : ''}`;
    fig.append(img, cap);
    return fig;
  }));
  $('#capEmpty').hidden = list.length > 0;
  $('#capClear').hidden = list.length === 0;
}

$('#capClear').onclick = () => {
  if (!confirm('캡처 기록을 모두 지울까요?')) return;
  localStorage.removeItem(CAP_KEY);
  renderCaptures();
  updateCapCount();
};

function updateCapCount() {
  $('#capCount').textContent = loadCaptures().length;
}

const DEBUG = new URLSearchParams(location.search).has('debug');
document.addEventListener('visibilitychange', () => {
  if (document.hidden && S.running && !DEBUG) goHome(); // 백그라운드로 가면 카메라·손전등을 끈다
});

updateCapCount();
show('home');

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

// 자동 검증용 훅 (?debug)
if (DEBUG) window.__hcf = S;
