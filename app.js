import { findSpots, findIrSpots, verifyReflection, SpotTracker, meanLuma } from './detector.js';
import { openCamera, openDemo } from './sources.js';

const $ = (s) => document.querySelector(s);
const AW = 480;                 // 분석용 프레임 너비 (작은 점의 모양을 재려면 너무 낮추지 않는다)
const ANALYZE_MS = 70;          // 분석 주기 (~14fps)
const VERIFY_EVERY_MS = 700;    // 손전등 깜빡임 확인을 시도하는 주기 (점마다 간격은 트래커가 지킨다)
const GUIDE_KEY = 'hcf.guideSeen';
const DEBUG = new URLSearchParams(location.search).has('debug');

const view = $('#view');
const vctx = view.getContext('2d');
const ana = document.createElement('canvas');
const actx = ana.getContext('2d', { willReadFrequently: true });

const S = {
  mode: 'reflect', demo: false, facing: 'environment',
  source: null, tracker: null, running: false, raf: 0,
  torchOn: false, verifying: false, lastAnalyze: 0, lastVerify: 0,
  alerted: new Set(), crop: null, dark: 0,
  irCheck: false, irSeen: false,
};
const irOkKey = (facing) => `hcf.irOk.${facing}`;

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

// ---------- 적외선 스캔 전 리모컨 테스트 ----------
function startIrCheck() {
  S.irCheck = true;
  S.irSeen = false;
  S.tracker?.reset(); // 확인 전부터 보이던 점으로 자동 통과하지 않게 한다
  $('#irCheckTitle').textContent = '먼저 이 카메라가 적외선을 보는지 확인해요';
  $('#irCheckText').textContent = 'TV·에어컨 리모컨 앞쪽 끝을 화면에 비추고 버튼을 꾹 누르세요. 깜빡이는 불빛이 보이나요?';
  $('#irAsk').hidden = false;
  $('#irFail').hidden = true;
  $('#irCheck').hidden = false;
  $('#scan').classList.add('checking');
}

function closeIrCheck() {
  S.irCheck = false;
  $('#irCheck').hidden = true;
  $('#scan').classList.remove('checking');
}

function finishIrCheck(ok) {
  if (ok) localStorage.setItem(irOkKey(S.facing), '1');
  closeIrCheck();
  S.tracker?.reset();
  S.alerted.clear();
}

$('#irYes').onclick = () => finishIrCheck(true);
$('#irNo').onclick = () => {
  $('#irCheckTitle').textContent = '이 카메라로는 적외선이 잘 안 보여요';
  $('#irCheckText').textContent = '다른 쪽 카메라로 바꿔 다시 해 보세요. 둘 다 안 보이면 이 휴대폰으로는 적외선 스캔이 어려워요. 반사 스캔을 써 주세요.';
  $('#irAsk').hidden = true;
  $('#irFail').hidden = false;
};
$('#irFlip').onclick = () => {
  S.facing = S.facing === 'user' ? 'environment' : 'user';
  startScan('ir', { demo: false, keepFacing: true });
};
$('#irToReflect').onclick = () => startScan('reflect', { demo: false });
$('#irAnyway').onclick = () => finishIrCheck(false);

function goHome() {
  stopScan();
  show('home');
}

// ---------- 스캔 시작/종료 ----------
async function startScan(mode, { demo, keepFacing = false }) {
  stopScan();
  S.mode = mode;
  S.demo = demo;
  if (!keepFacing) S.facing = mode === 'ir' ? 'user' : 'environment';
  show('scan');
  closeIrCheck();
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
  if (mode === 'ir' && !demo && !localStorage.getItem(irOkKey(S.facing))) startIrCheck();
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

  const vis = S.tracker.visible().filter(shown);
  $('#count').textContent = vis.length;
  const checking = canVerify() && S.tracker.tracks.some((t) => !t.rejected && !t.verified && t.hits >= 3);

  if (S.mode === 'ir') {
    S.dark = meanLuma(frame);
    setStatus('스캔 중', S.dark > 70
      ? '너무 밝아요. 불을 끄면 적외선 빛이 더 잘 보여요'
      : '천천히 둘러보세요. 보랏빛 점을 찾고 있어요');
  } else if (!S.source.torchSupported) {
    setStatus('스캔 중', '이 기기에서는 손전등을 켤 수 없어요. 다른 휴대폰 불빛을 옆에서 비춰 주세요');
  } else if (!S.torchOn) {
    setStatus('스캔 중', '손전등을 켜야 렌즈 반사를 찾을 수 있어요');
  } else if (checking) {
    setStatus('스캔 중', '반짝이는 점을 확인하고 있어요. 그대로 비춰 주세요');
  } else {
    setStatus('스캔 중', '벽을 천천히 훑어 주세요');
  }

  if (S.irCheck) {
    // 리모컨 불빛이 잡히면 이 카메라는 적외선을 볼 수 있다고 보고 자동으로 넘어간다.
    if (!S.irSeen && S.tracker.tracks.some((t) => t.hits >= 4)) {
      S.irSeen = true;
      $('#irCheckTitle').textContent = '불빛이 잡혔어요';
      $('#irCheckText').textContent = '이 카메라는 적외선을 볼 수 있어요. 이제 불을 끄고 천천히 둘러보세요.';
      $('#irAsk').hidden = true;
      $('#irFail').hidden = true;
      setTimeout(() => { if (S.irCheck) finishIrCheck(true); }, 1800);
    }
    return; // 확인 중에는 리모컨 불빛으로 경고를 띄우지 않는다
  }

  for (const t of vis) {
    if (!S.alerted.has(t.id)) raiseAlert(t);
  }

  if (canVerify() && ts - S.lastVerify >= VERIFY_EVERY_MS) {
    const pending = S.tracker.needsVerification(performance.now());
    if (pending.length) verifyBlink(pending);
  }
}

// 화면에 표시·집계할 점인지.
// 손전등 깜빡임 확인을 쓸 수 있으면 확인을 두 번 통과한 점만, 아니면 계속 보이는 점까지 보여 준다.
function shown(t) {
  if (S.mode === 'ir') return t.suspect;
  if (canVerify()) return t.verified;
  return t.suspect;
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
    S.tracker.applyVerification(verifyReflection(targets, off), performance.now());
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
  for (const t of S.tracker.visible().filter(shown)) {
    const strong = isStrong(t);
    const r = Math.max(t.r * k * 2.2, (strong ? 22 : 18) * dpr) * (strong ? pulse : 1);
    vctx.lineWidth = (strong ? 4 : 3) * dpr;
    vctx.strokeStyle = strong ? '#ff3b30' : '#ff9f0a';
    vctx.beginPath();
    vctx.arc(t.x * k, t.y * k, r, 0, Math.PI * 2);
    vctx.stroke();
  }
  if (DEBUG) drawDebug(k, dpr);
}

// ?debug: 모든 후보와 판정 근거(통과 횟수 p, 번짐 f, 제외 x)를 작게 표시한다. 현장 조정용.
function drawDebug(k, dpr) {
  vctx.font = `${11 * dpr}px monospace`;
  for (const t of S.tracker.tracks) {
    vctx.strokeStyle = t.rejected ? '#888' : '#0af';
    vctx.lineWidth = dpr;
    vctx.beginPath();
    vctx.arc(t.x * k, t.y * k, 10 * dpr, 0, Math.PI * 2);
    vctx.stroke();
    vctx.fillStyle = '#0ff';
    vctx.fillText(`${t.rejected ? 'x ' : ''}p${t.passes} f${(t.falloff ?? 0).toFixed(2)} h${t.hits}`, t.x * k + 12 * dpr, t.y * k);
  }
}

function labelFor(t) {
  if (t.verified) return '렌즈 같은 반사';
  if (S.mode === 'ir') return t.purple ? '적외선 빛' : '밝은 점';
  return '계속 보이는 밝은 점';
}

let alertTimer = 0;
function raiseAlert(t) {
  S.alerted.add(t.id);
  navigator.vibrate?.(isStrong(t) ? [200, 100, 200] : 120);
  $('#alertText').textContent = `${labelFor(t)} · 가까이 가서 구멍이나 렌즈가 있는지 직접 보세요.`;
  $('#alert').hidden = false;
  clearTimeout(alertTimer);
  alertTimer = setTimeout(() => { $('#alert').hidden = true; }, 6000);
}

// 예전 버전이 자동 캡처해 기기에 남긴 화장실 사진을 지운다.
localStorage.removeItem('hcf.captures');

document.addEventListener('visibilitychange', () => {
  if (document.hidden && S.running && !DEBUG) goHome(); // 백그라운드로 가면 카메라·손전등을 끈다
});

show('home');

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

// 자동 검증용 훅 (?debug)
if (DEBUG) { window.__hcf = S; window.__hcfIrCheck = startIrCheck; }
