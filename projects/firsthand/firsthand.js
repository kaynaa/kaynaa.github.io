// FirstHand demo: pose -> tracker -> raised-hand rule -> hand crop -> gesture CNN -> request queue.
// Everything runs in the browser with onnxruntime-web; nothing is uploaded.

const ORT_VERSION = '1.31.1';
const ORT_CDN = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/`;
const FILES = {
  config: 'firsthand_config.json',
  pose: 'yolov8n-pose.onnx',
  cnn: 'gesture_cnn.onnx',
};

// Pipeline settings (from the project spec / firsthand_config.json)
const POSE_SIZE = 640;
const POSE_CONF = 0.4;
const NMS_IOU = 0.5;
const CNN_SIZE = 128;
const MIN_INTERVAL_MS = 100;  // at most ~10 inferences per second
const TRACK_IOU = 0.3;        // minimum IoU to match a detection to an existing track
const TRACK_TTL = 1.0;        // s an unmatched track stays alive
const VOTE_WINDOW = 5;        // predictions in the majority vote
const HOLD_TO_REQUEST = 0.5;  // s a hand must stay up before it becomes a request
const DOWN_TO_REMOVE = 2.0;   // s a hand must stay down before its entry leaves the queue
const DOWN_GRACE = 0.4;     // s of missed frames tolerated before a hand counts as lowered

let CLASS_NAMES = ['all_fingers', 'one_finger', 'others', 'two_finger'];
let REQUEST_TYPES = { one_finger: 'Question', two_finger: 'Washroom', all_fingers: 'General request', others: null };
let KP_CONF = 0.3;
let ARMS = [[5, 7, 9], [6, 8, 10]];

const TYPE_COLOR = { one_finger: '#3f6fb5', two_finger: '#2f8a6a', all_fingers: '#7a5aa8', others: '#8b857d' };
const SKELETON = [[5, 7], [7, 9], [6, 8], [8, 10], [5, 6], [5, 11], [6, 12], [11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [0, 1], [0, 2], [1, 3], [2, 4]];

// ───────── DOM ─────────
const $ = (id) => document.getElementById(id);
const video = $('video'), overlay = $('overlay'), stage = $('stage');
const startBtn = $('startBtn'), stopBtn = $('stopBtn');
const statusEl = $('status'), fpsEl = $('fps'), backendEl = $('backend');
const loadingEl = $('loading'), loadingText = $('loadingText'), loadingBar = $('loadingBar');
const queueEl = $('queue'), queueEmpty = $('queueEmpty'), queueCount = $('queueCount');
const logEl = $('log'), logEmpty = $('logEmpty');
const privacyNote = $('privacyNote');
const sourceInputs = [...document.querySelectorAll('input[name="source"]')];
const DEMO_SRC = video.getAttribute('src');

const octx = overlay.getContext('2d');
const frameCanvas = document.createElement('canvas');
const fctx = frameCanvas.getContext('2d', { willReadFrequently: true });
const lbCanvas = Object.assign(document.createElement('canvas'), { width: POSE_SIZE, height: POSE_SIZE });
const lbCtx = lbCanvas.getContext('2d', { willReadFrequently: true });
const cropCanvas = Object.assign(document.createElement('canvas'), { width: CNN_SIZE, height: CNN_SIZE });
const cropCtx = cropCanvas.getContext('2d', { willReadFrequently: true });

// ───────── State ─────────
let mode = 'demo';
let running = false;
let busy = false;
let stream = null;
let ort = null, poseSession = null, cnnSession = null, cnnBatchOK = true;
let modelsPromise = null;
let frameHandle = null, lastRunAt = 0;
let generation = 0;          // bumps on reset so late results from an old frame are dropped
let cameraStart = 0;
let lastClock = -Infinity;
let fpsTimes = [], lastMs = 0;
let tracks = [], nextId = 1;
const queue = new Map();     // key `${personId}${side}` -> entry
let log = [];
let lastDraw = null;

// ───────── Utilities ─────────
const fmtTime = (t) => {
  const m = Math.floor(t / 60), s = t - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, '0')}`;
};
const typeLabel = (cls) => REQUEST_TYPES[cls] || 'Unrecognized gesture';
const isRequest = (cls) => !!REQUEST_TYPES[cls];
const sideName = (side) => (side === 0 ? 'left arm' : 'right arm');

function setStatus(text, isError = false) {
  statusEl.textContent = text;
  statusEl.classList.toggle('is-error', isError);
}

function iou(a, b) {
  const x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[2], b[2]), y2 = Math.min(a[3], b[3]);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const ua = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter;
  return ua > 0 ? inter / ua : 0;
}

function softmax(row) {
  const m = Math.max(...row);
  const e = row.map((v) => Math.exp(v - m));
  const s = e.reduce((a, b) => a + b, 0);
  return e.map((v) => v / s);
}

async function fetchBytes(url, onProgress) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not load ${url} (HTTP ${res.status})`);
  const total = Number(res.headers.get('content-length')) || 0;
  if (!res.body || !res.body.getReader) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    onProgress(got, total);
  }
  const out = new Uint8Array(got);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

// ───────── Config + results table ─────────
async function loadConfig() {
  const res = await fetch(FILES.config);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const cfg = await res.json();
  if (Array.isArray(cfg.class_names)) CLASS_NAMES = cfg.class_names;
  if (cfg.request_types) REQUEST_TYPES = cfg.request_types;
  if (cfg.raise_rule) {
    if (typeof cfg.raise_rule.kp_conf === 'number') KP_CONF = cfg.raise_rule.kp_conf;
    if (Array.isArray(cfg.raise_rule.arms)) ARMS = cfg.raise_rule.arms;
  }
  return cfg;
}

function renderResults(cfg) {
  const body = $('resultsBody');
  const r = cfg && cfg.results;
  if (!r) { body.innerHTML = '<tr><td colspan="3">Results unavailable.</td></tr>'; return; }
  const rows = [
    ['baseline', 'Baseline'],
    ['cnn', 'CNN (from scratch)'],
    ['cnn_aug', 'CNN + video-like augmentation'],
    ['resnet18', 'ResNet18'],
  ];
  const a = r.hagrid_test || {}, b = r.classroom_video_untouched || {};
  const best = (col) => Math.max(...rows.map(([k]) => (typeof col[k] === 'number' ? col[k] : -1)));
  const ba = best(a), bb = best(b);
  const cell = (v, top) => (typeof v === 'number'
    ? `<td class="num${v === top ? ' best' : ''}">${(v * 100).toFixed(1)}%</td>`
    : '<td class="num">–</td>');
  body.innerHTML = rows.map(([k, name]) => `<tr><th scope="row">${name}</th>${cell(a[k], ba)}${cell(b[k], bb)}</tr>`).join('');
}

const configReady = loadConfig()
  .then((cfg) => { renderResults(cfg); return cfg; })
  .catch((err) => {
    console.warn('FirstHand: config not loaded, using built-in defaults.', err);
    $('resultsBody').innerHTML = '<tr><td colspan="3">Results could not be loaded.</td></tr>';
    return null;
  });

// ───────── Model loading (lazy) ─────────
function showLoading(text, frac) {
  loadingEl.hidden = false;
  loadingText.textContent = text;
  if (frac == null) loadingBar.removeAttribute('value');
  else loadingBar.value = Math.min(1, frac);
}

async function createSession(bytes, label) {
  if (navigator.gpu) {
    try {
      const s = await ort.InferenceSession.create(bytes, { executionProviders: ['webgpu'], graphOptimizationLevel: 'all' });
      return { session: s, backend: 'WebGPU' };
    } catch (err) {
      console.info(`FirstHand: WebGPU unavailable for ${label}, falling back to WASM.`, err && err.message);
    }
  }
  const s = await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
  return { session: s, backend: 'WASM' };
}

function loadModels() {
  if (modelsPromise) return modelsPromise;
  modelsPromise = (async () => {
    await configReady;
    showLoading('Loading the runtime…', null);
    try {
      ort = await import(`${ORT_CDN}ort.webgpu.min.mjs`);
    } catch (err) {
      throw new Error('Could not load onnxruntime-web from the CDN. Check your connection and try again.');
    }
    ort.env.wasm.wasmPaths = ORT_CDN;
    ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
    ort.env.logLevel = 'error';

    const sizes = { pose: 13.5, cnn: 1.6 };
    const totalMB = sizes.pose + sizes.cnn;
    const poseBytes = await fetchBytes(FILES.pose, (got) =>
      showLoading(`Loading pose model… ${(got / 1e6).toFixed(1)} / ${sizes.pose} MB`, got / 1e6 / totalMB));
    const cnnBytes = await fetchBytes(FILES.cnn, (got) =>
      showLoading(`Loading gesture model… ${(got / 1e6).toFixed(1)} / ${sizes.cnn} MB`, (sizes.pose + got / 1e6) / totalMB));

    showLoading('Preparing the models…', null);
    const pose = await createSession(poseBytes, 'pose model');
    const cnn = await createSession(cnnBytes, 'gesture model');
    poseSession = pose.session;
    cnnSession = cnn.session;
    backendEl.textContent = pose.backend === cnn.backend ? pose.backend : `pose ${pose.backend} · CNN ${cnn.backend}`;
    loadingEl.hidden = true;
  })();
  modelsPromise.catch(() => { modelsPromise = null; loadingEl.hidden = true; });
  return modelsPromise;
}

// ───────── Pose model ─────────
const poseInput = new Float32Array(3 * POSE_SIZE * POSE_SIZE);

function letterbox(W, H) {
  const r = Math.min(POSE_SIZE / W, POSE_SIZE / H);
  const nw = Math.round(W * r), nh = Math.round(H * r);
  const left = Math.round((POSE_SIZE - nw) / 2 - 0.1), top = Math.round((POSE_SIZE - nh) / 2 - 0.1);
  lbCtx.fillStyle = 'rgb(114,114,114)';
  lbCtx.fillRect(0, 0, POSE_SIZE, POSE_SIZE);
  lbCtx.drawImage(frameCanvas, 0, 0, W, H, left, top, nw, nh);
  const px = lbCtx.getImageData(0, 0, POSE_SIZE, POSE_SIZE).data;
  const n = POSE_SIZE * POSE_SIZE;
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    poseInput[i] = px[j] / 255;
    poseInput[i + n] = px[j + 1] / 255;
    poseInput[i + 2 * n] = px[j + 2] / 255;
  }
  return { r, left, top };
}

async function detectPeople(W, H) {
  const { r, left, top } = letterbox(W, H);
  const feeds = { [poseSession.inputNames[0]]: new ort.Tensor('float32', poseInput, [1, 3, POSE_SIZE, POSE_SIZE]) };
  const out = (await poseSession.run(feeds))[poseSession.outputNames[0]];
  const d = out.data, C = out.dims[1], A = out.dims[2];
  const nk = Math.floor((C - 5) / 3);
  const cands = [];
  for (let i = 0; i < A; i++) {
    const score = d[4 * A + i];
    if (score < POSE_CONF) continue;
    const cx = d[i], cy = d[A + i], w = d[2 * A + i], h = d[3 * A + i];
    cands.push({ i, score, box: [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2] });
  }
  cands.sort((a, b) => b.score - a.score);
  const kept = [];
  for (const c of cands) if (kept.every((k) => iou(k.box, c.box) < NMS_IOU)) kept.push(c);

  const ux = (x) => Math.min(W, Math.max(0, (x - left) / r));
  const uy = (y) => Math.min(H, Math.max(0, (y - top) / r));
  return kept.map(({ i, score, box }) => {
    const kps = [];
    for (let k = 0; k < nk; k++) {
      const base = (5 + 3 * k) * A + i;
      kps.push([(d[base] - left) / r, (d[base + A] - top) / r, d[base + 2 * A]]);
    }
    return { score, box: [ux(box[0]), uy(box[1]), ux(box[2]), uy(box[3])], kps };
  });
}

// ───────── Tracker ─────────
function newArm() { return { raisedSince: null, lastRaisedAt: -Infinity, hist: [], cls: null, conf: 0, crop: null, raised: false }; }

function updateTracks(dets, t) {
  const pairs = [];
  tracks.forEach((tr, ti) => dets.forEach((d, di) => {
    const v = iou(tr.box, d.box);
    if (v >= TRACK_IOU) pairs.push([v, ti, di]);
  }));
  pairs.sort((a, b) => b[0] - a[0]);
  const usedT = new Set(), usedD = new Set();
  for (const [, ti, di] of pairs) {
    if (usedT.has(ti) || usedD.has(di)) continue;
    usedT.add(ti); usedD.add(di);
    Object.assign(tracks[ti], { box: dets[di].box, kps: dets[di].kps, lastSeen: t });
  }
  dets.forEach((d, di) => {
    if (!usedD.has(di)) tracks.push({ id: nextId++, box: d.box, kps: d.kps, lastSeen: t, arms: [newArm(), newArm()] });
  });
  tracks = tracks.filter((tr) => t - tr.lastSeen <= TRACK_TTL);
}

// ───────── Raised hands + crops ─────────
function handCrop(kps, side, W, H) {
  const [si, ei, wi] = ARMS[side];
  const S = kps[si], E = kps[ei], Wr = kps[wi];
  if (!S || !E || !Wr) return null;
  if (S[2] < KP_CONF || E[2] < KP_CONF || Wr[2] < KP_CONF) return null;
  if (!(Wr[1] < S[1])) return null; // wrist must be above the shoulder (y grows downward)
  const dx = Wr[0] - E[0], dy = Wr[1] - E[1];
  const len = Math.hypot(dx, dy);
  const ux = len > 0 ? dx / len : 0, uy = len > 0 ? dy / len : -1;
  const ls = kps[ARMS[0][0]], rs = kps[ARMS[1][0]];
  const shoulderW = ls[2] >= KP_CONF && rs[2] >= KP_CONF ? Math.hypot(ls[0] - rs[0], ls[1] - rs[1]) : 0;
  const s = Math.max(1.2 * len, 0.7 * shoulderW, 24);
  const cx = Wr[0] + 0.4 * s * ux, cy = Wr[1] + 0.4 * s * uy;
  const x1 = Math.max(0, cx - s / 2), y1 = Math.max(0, cy - s / 2);
  const x2 = Math.min(W, cx + s / 2), y2 = Math.min(H, cy + s / 2);
  if (x2 - x1 < 2 || y2 - y1 < 2) return null;
  return [x1, y1, x2, y2];
}

async function classifyCrops(crops) {
  const S = CNN_SIZE * CNN_SIZE;
  const fill = (box, out, offset) => {
    cropCtx.drawImage(frameCanvas, box[0], box[1], box[2] - box[0], box[3] - box[1], 0, 0, CNN_SIZE, CNN_SIZE);
    const px = cropCtx.getImageData(0, 0, CNN_SIZE, CNN_SIZE).data;
    for (let i = 0, j = 0; i < S; i++, j += 4) {
      out[offset + i] = px[j] / 255;
      out[offset + i + S] = px[j + 1] / 255;
      out[offset + i + 2 * S] = px[j + 2] / 255;
    }
  };
  const runOn = async (boxes) => {
    const data = new Float32Array(boxes.length * 3 * S);
    boxes.forEach((b, k) => fill(b, data, k * 3 * S));
    const feeds = { [cnnSession.inputNames[0]]: new ort.Tensor('float32', data, [boxes.length, 3, CNN_SIZE, CNN_SIZE]) };
    const out = (await cnnSession.run(feeds))[cnnSession.outputNames[0]];
    const K = out.dims[out.dims.length - 1];
    const rows = [];
    for (let k = 0; k < boxes.length; k++) rows.push(softmax(Array.from(out.data.subarray(k * K, (k + 1) * K))));
    return rows;
  };
  if (cnnBatchOK && crops.length > 1) {
    try { return await runOn(crops); } catch (err) {
      cnnBatchOK = false; // model has a fixed batch of 1: run crops one at a time from now on
      console.info('FirstHand: gesture model does not take batches, running crops one by one.');
    }
  }
  const rows = [];
  for (const c of crops) rows.push((await runOn([c]))[0]);
  return rows;
}

// Majority vote over the last few predictions. The current label is kept on a tie,
// so the label only changes when another class has strictly more votes.
function vote(hist, current) {
  const counts = new Map();
  for (const p of hist) {
    const c = counts.get(p.cls) || { n: 0, conf: 0 };
    c.n++; c.conf += p.conf;
    counts.set(p.cls, c);
  }
  let best = current && counts.has(current) ? { cls: current, ...counts.get(current) } : null;
  for (const [cls, c] of counts) {
    if (!best || c.n > best.n) best = { cls, ...c };
  }
  return { cls: best.cls, conf: best.conf / best.n };
}

// ───────── Queue + log ─────────
function addLog(t, personId, side, event, cls = null, conf = null) {
  log.push({ t, personId, side, event, cls, conf });
  const li = document.createElement('li');
  const who = personId != null ? `<b>Person ${personId}</b> ` : '';
  const what = cls ? ` – ${typeLabel(cls)} (${conf.toFixed(2)})` : '';
  li.innerHTML = `<time>${fmtTime(t)}</time><span class="${personId == null ? 'note' : ''}">${who}${event}${what}</span>`;
  logEl.prepend(li);
  while (logEl.children.length > 400) logEl.lastElementChild.remove();
  logEmpty.hidden = true;
}

function updateQueue(t) {
  for (const tr of tracks) {
    tr.arms.forEach((arm, side) => {
      const key = `${tr.id}:${side}`;
      let entry = queue.get(key);
      if (arm.raised && arm.cls) {
        if (entry) {
          if (entry.down) { entry.down = false; addLog(t, tr.id, side, 'raised hand again', arm.cls, arm.conf); }
          else if (entry.cls !== arm.cls) addLog(t, tr.id, side, 'changed gesture', arm.cls, arm.conf);
          Object.assign(entry, { cls: arm.cls, conf: arm.conf, lastRaisedAt: t });
        } else if (t - arm.raisedSince >= HOLD_TO_REQUEST) {
          entry = { key, personId: tr.id, side, cls: arm.cls, conf: arm.conf, raisedAt: arm.raisedSince, lastRaisedAt: t, down: false };
          queue.set(key, entry);
          addLog(t, tr.id, side, 'raised hand', arm.cls, arm.conf);
        }
      }
    });
  }
  for (const [key, e] of queue) {
    const downFor = t - e.lastRaisedAt;
    if (downFor > DOWN_TO_REMOVE) {
      queue.delete(key);
      addLog(t, e.personId, e.side, 'left the queue');
    } else if (downFor > DOWN_GRACE && !e.down) {
      e.down = true;
      addLog(t, e.personId, e.side, 'lowered hand');
    }
  }
  renderQueue(t);
}

function renderQueue(t) {
  const entries = [...queue.values()].sort((a, b) => a.raisedAt - b.raisedAt);
  const requests = entries.filter((e) => isRequest(e.cls));
  const others = entries.filter((e) => !isRequest(e.cls));
  const item = (e, pos) => {
    const state = e.down ? 'hand down' : `waiting ${Math.max(0, t - e.raisedAt).toFixed(0)} s`;
    return `<li class="${pos ? '' : 'is-other'}${e.down ? ' is-down' : ''}">
      <span class="pos">${pos ? pos : '–'}</span>
      <span><span class="who">Person ${e.personId}</span><span class="sub">${sideName(e.side)} · raised ${fmtTime(e.raisedAt)} · ${state}</span></span>
      <span class="fh-chip" style="--c:${TYPE_COLOR[e.cls] || TYPE_COLOR.others}">${typeLabel(e.cls)} ${e.conf.toFixed(2)}</span></li>`;
  };
  queueEl.innerHTML = requests.map((e, i) => item(e, i + 1)).join('') + others.map((e) => item(e, 0)).join('');
  queueEmpty.hidden = entries.length > 0;
  const n = requests.length;
  const text = `${n} waiting`;
  if (queueCount.textContent !== text) queueCount.textContent = text;
}

function resetState(note) {
  generation++;
  tracks = [];
  nextId = 1;
  queue.clear();
  renderQueue(0);
  lastDraw = null;
  clearOverlay();
  if (note) addLog(note.t, null, null, note.text);
}

// ───────── Overlay ─────────
function sizeOverlay() {
  const rect = overlay.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(rect.width * dpr), h = Math.round(rect.height * dpr);
  if (overlay.width !== w || overlay.height !== h) { overlay.width = w; overlay.height = h; }
}

function clearOverlay() { octx.clearRect(0, 0, overlay.width, overlay.height); }

function drawOverlay(state) {
  sizeOverlay();
  clearOverlay();
  if (!state) return;
  const { W, H, people } = state;
  // the video is letterboxed inside the stage with object-fit: contain
  const k = Math.min(overlay.width / W, overlay.height / H);
  const ox = (overlay.width - W * k) / 2, oy = (overlay.height - H * k) / 2;
  const X = (x) => ox + x * k, Y = (y) => oy + y * k;
  const dpr = window.devicePixelRatio || 1;
  const fs = Math.max(12, Math.round(13 * dpr * Math.min(1.4, Math.max(0.8, overlay.width / (900 * dpr)))));
  octx.font = `500 ${fs}px "Red Hat Text", system-ui, sans-serif`;
  octx.lineJoin = 'round';

  const tag = (text, x, y, bg) => {
    const pad = fs * 0.35, tw = octx.measureText(text).width, th = fs * 1.35;
    const tx = Math.min(Math.max(0, x), overlay.width - tw - 2 * pad);
    const ty = y - th < 0 ? y : y - th;
    octx.fillStyle = bg;
    octx.fillRect(tx, ty, tw + 2 * pad, th);
    octx.fillStyle = '#fff';
    octx.textBaseline = 'middle';
    octx.fillText(text, tx + pad, ty + th / 2 + 0.5);
  };

  for (const p of people) {
    // skeleton
    octx.lineWidth = 2 * dpr;
    octx.strokeStyle = 'rgba(246, 239, 226, 0.85)';
    octx.beginPath();
    for (const [a, b] of SKELETON) {
      const A = p.kps[a], B = p.kps[b];
      if (!A || !B || A[2] < KP_CONF || B[2] < KP_CONF) continue;
      octx.moveTo(X(A[0]), Y(A[1]));
      octx.lineTo(X(B[0]), Y(B[1]));
    }
    octx.stroke();
    octx.fillStyle = 'rgba(246, 239, 226, 0.95)';
    for (const kp of p.kps) {
      if (kp[2] < KP_CONF) continue;
      octx.beginPath();
      octx.arc(X(kp[0]), Y(kp[1]), 2.5 * dpr, 0, Math.PI * 2);
      octx.fill();
    }
    // person box
    const [x1, y1, x2, y2] = p.box;
    octx.lineWidth = 1.5 * dpr;
    octx.strokeStyle = 'rgba(35, 28, 23, 0.9)';
    octx.strokeRect(X(x1), Y(y1), (x2 - x1) * k, (y2 - y1) * k);
    octx.strokeStyle = 'rgba(246, 239, 226, 0.9)';
    octx.setLineDash([5 * dpr, 4 * dpr]);
    octx.strokeRect(X(x1), Y(y1), (x2 - x1) * k, (y2 - y1) * k);
    octx.setLineDash([]);
    tag(`Person ${p.id}`, X(x1), Y(y1), 'rgba(35, 28, 23, 0.85)');
  }
  // hand crops on top
  for (const p of people) {
    for (const h of p.hands) {
      const [x1, y1, x2, y2] = h.crop;
      const color = h.cls ? (TYPE_COLOR[h.cls] || TYPE_COLOR.others) : TYPE_COLOR.others;
      octx.lineWidth = 3 * dpr;
      octx.strokeStyle = color;
      if (!h.queued) octx.setLineDash([6 * dpr, 4 * dpr]);
      octx.strokeRect(X(x1), Y(y1), (x2 - x1) * k, (y2 - y1) * k);
      octx.setLineDash([]);
      if (h.cls) tag(`${typeLabel(h.cls)} ${h.conf.toFixed(2)}`, X(x1), Y(y1), color);
    }
  }
}

// ───────── Per-frame pipeline ─────────
function clockNow(meta) {
  if (mode === 'camera') return (performance.now() - cameraStart) / 1000;
  return meta && typeof meta.mediaTime === 'number' ? meta.mediaTime : video.currentTime;
}

async function processFrame(meta) {
  const started = performance.now();
  const W = video.videoWidth, H = video.videoHeight;
  if (!W || !H) return;
  const t = clockNow(meta);
  if (t < lastClock - 0.25) resetState({ t, text: mode === 'demo' ? 'Video restarted, queue reset' : 'Clock reset' });
  lastClock = t;
  const gen = generation;

  if (frameCanvas.width !== W || frameCanvas.height !== H) { frameCanvas.width = W; frameCanvas.height = H; }
  fctx.drawImage(video, 0, 0, W, H);

  const dets = await detectPeople(W, H);
  if (gen !== generation) return;
  updateTracks(dets, t);

  // raised-hand rule for each arm of each person seen in this frame
  const pending = [];
  for (const tr of tracks) {
    tr.arms.forEach((arm, side) => {
      const crop = tr.lastSeen === t ? handCrop(tr.kps, side, W, H) : null;
      if (crop) {
        if (arm.raisedSince === null || t - arm.lastRaisedAt > DOWN_GRACE) { arm.raisedSince = t; arm.hist = []; arm.cls = null; }
        arm.lastRaisedAt = t;
        arm.raised = true;
        arm.crop = crop;
        pending.push({ arm, crop });
      } else {
        arm.raised = arm.raised && t - arm.lastRaisedAt <= DOWN_GRACE && tr.lastSeen !== t;
        if (t - arm.lastRaisedAt > DOWN_GRACE) { arm.raisedSince = null; arm.hist = []; arm.cls = null; }
        if (!arm.raised) arm.crop = null;
      }
    });
  }

  if (pending.length) {
    const probs = await classifyCrops(pending.map((p) => p.crop));
    if (gen !== generation) return;
    pending.forEach(({ arm }, i) => {
      const pr = probs[i];
      let bi = 0;
      for (let c = 1; c < pr.length; c++) if (pr[c] > pr[bi]) bi = c;
      arm.hist.push({ cls: CLASS_NAMES[bi] || 'others', conf: pr[bi], at: t });
      if (arm.hist.length > VOTE_WINDOW) arm.hist.shift();
      const v = vote(arm.hist, arm.cls);
      arm.cls = v.cls;
      arm.conf = v.conf;
    });
  }

  updateQueue(t);

  lastDraw = {
    W, H,
    people: tracks.filter((tr) => tr.lastSeen === t).map((tr) => ({
      id: tr.id, box: tr.box, kps: tr.kps,
      hands: tr.arms.map((arm, side) => ({ arm, side })).filter(({ arm }) => arm.raised && arm.crop && tr.lastSeen === t)
        .map(({ arm, side }) => ({ crop: arm.crop, cls: arm.cls, conf: arm.conf, queued: queue.has(`${tr.id}:${side}`) })),
    })),
  };
  drawOverlay(lastDraw);

  const now = performance.now();
  fpsTimes.push(now);
  while (fpsTimes.length && now - fpsTimes[0] > 2000) fpsTimes.shift();
  lastMs = lastMs ? 0.8 * lastMs + 0.2 * (now - started) : now - started;
  if (fpsTimes.length > 1) fpsEl.textContent = `${((fpsTimes.length - 1) / ((now - fpsTimes[0]) / 1000)).toFixed(1)} fps · ${Math.round(lastMs)} ms/frame`;
}

// ───────── Frame loop ─────────
const hasRVFC = 'requestVideoFrameCallback' in HTMLVideoElement.prototype;

function scheduleFrame() {
  if (!running) return;
  frameHandle = hasRVFC ? video.requestVideoFrameCallback(onFrame) : requestAnimationFrame((now) => onFrame(now, null));
}

function cancelFrame() {
  if (frameHandle == null) return;
  if (hasRVFC) video.cancelVideoFrameCallback(frameHandle); else cancelAnimationFrame(frameHandle);
  frameHandle = null;
}

function onFrame(now, meta) {
  scheduleFrame();
  if (busy || now - lastRunAt < MIN_INTERVAL_MS || video.readyState < 2 || video.paused) return;
  lastRunAt = now;
  busy = true;
  processFrame(meta)
    .catch((err) => {
      console.error('FirstHand: inference failed', err);
      stop();
      setStatus(`Inference failed: ${err.message || err}`, true);
    })
    .finally(() => { busy = false; });
}

// ───────── Start / stop ─────────
function cameraError(err) {
  const name = err && err.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'Camera permission was denied. Allow camera access in your browser settings, or use the demo video.';
  if (name === 'NotFoundError' || name === 'OverconstrainedError' || name === 'DevicesNotFoundError') return 'No camera was found on this device. You can still use the demo video.';
  if (name === 'NotReadableError' || name === 'AbortError') return 'The camera is busy or could not start. Close other apps using it and try again.';
  return `Could not start the camera${err && err.message ? `: ${err.message}` : '.'}`;
}

function setRunningUI(on) {
  startBtn.disabled = on;
  stopBtn.disabled = !on;
  sourceInputs.forEach((i) => { i.disabled = on && mode === 'camera'; });
}

async function start() {
  if (running) return;
  startBtn.disabled = true;
  sourceInputs.forEach((i) => { i.disabled = true; });
  try {
    if (mode === 'camera') {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw Object.assign(new Error('This browser cannot open the camera here (it needs HTTPS and a recent browser).'), { name: 'Unsupported' });
      }
      setStatus('Waiting for camera permission…');
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' }, audio: false });
      } catch (err) {
        throw Object.assign(new Error(cameraError(err)), { handled: true });
      }
    }
    setStatus('Loading models…');
    await loadModels();
    if (mode === 'camera' && !stream) return; // stopped while loading

    resetState();
    lastClock = -Infinity;
    fpsTimes = [];
    fpsEl.textContent = '– fps';

    if (mode === 'camera') {
      video.removeAttribute('src');
      video.controls = false;
      video.srcObject = stream;
      cameraStart = performance.now();
      addLog(0, null, null, 'Camera started');
    } else {
      addLog(video.currentTime, null, null, 'Demo started');
    }
    running = true;
    setRunningUI(true);
    await video.play();
    setStatus(mode === 'camera' ? 'Watching your camera.' : 'Watching the demo video.');
    scheduleFrame();
  } catch (err) {
    console.warn('FirstHand:', err);
    stopStream();
    running = false;
    setRunningUI(false);
    sourceInputs.forEach((i) => { i.disabled = false; });
    if (mode === 'camera') restoreDemoSource();
    setStatus(err.handled || err.name === 'Unsupported' ? err.message : `Could not start: ${err.message || err}`, true);
  }
}

function stopStream() {
  if (stream) stream.getTracks().forEach((tr) => tr.stop());
  stream = null;
}

function restoreDemoSource() {
  if (video.srcObject) video.srcObject = null;
  if (video.getAttribute('src') !== DEMO_SRC) { video.src = DEMO_SRC; video.load(); }
  video.controls = true;
}

function stop() {
  const wasRunning = running;
  running = false;
  cancelFrame();
  video.pause();
  if (mode === 'camera') {
    stopStream();
    restoreDemoSource();
  }
  setRunningUI(false);
  sourceInputs.forEach((i) => { i.disabled = false; });
  clearOverlay();
  lastDraw = null;
  if (wasRunning) {
    addLog(mode === 'camera' ? (performance.now() - cameraStart) / 1000 : video.currentTime, null, null, mode === 'camera' ? 'Camera stopped' : 'Demo stopped');
    setStatus(mode === 'camera' ? 'Camera stopped. Nothing was recorded.' : 'Stopped.');
  }
}

function setMode(next) {
  if (next === mode) return;
  stop();
  mode = next;
  privacyNote.hidden = mode !== 'camera';
  startBtn.textContent = mode === 'camera' ? 'Start camera' : 'Start demo';
  if (mode === 'demo') restoreDemoSource();
  else { video.pause(); video.controls = false; }
  setStatus(mode === 'camera' ? 'Press Start camera when you’re ready. The camera stays off until then.' : 'Press Start to watch the demo video.');
}

// ───────── Events ─────────
startBtn.addEventListener('click', start);
stopBtn.addEventListener('click', stop);
sourceInputs.forEach((i) => i.addEventListener('change', () => { if (i.checked) setMode(i.value); }));

// native video controls: pressing play on the demo starts the pipeline too
video.addEventListener('play', () => { if (!running && mode === 'demo' && !startBtn.disabled) { video.pause(); start(); } });
video.addEventListener('pause', () => { if (running && mode === 'demo') setStatus('Paused. Press play to continue.'); });
video.addEventListener('playing', () => { if (running) setStatus(mode === 'camera' ? 'Watching your camera.' : 'Watching the demo video.'); });
video.addEventListener('seeking', () => {
  if (running && mode === 'demo' && Math.abs(video.currentTime - lastClock) > 0.3) {
    const looped = video.currentTime < 0.5 && lastClock > (video.duration || Infinity) - 1;
    resetState({ t: video.currentTime, text: looped ? 'Video looped, queue reset' : `Jumped to ${fmtTime(video.currentTime)}, queue reset` });
    lastClock = video.currentTime;
  }
});

new ResizeObserver(() => drawOverlay(lastDraw)).observe(stage);
video.addEventListener('loadedmetadata', () => {
  if (video.videoWidth && video.videoHeight) stage.style.aspectRatio = `${video.videoWidth} / ${video.videoHeight}`;
});

$('clearLog').addEventListener('click', () => {
  log = [];
  logEl.innerHTML = '';
  logEmpty.hidden = false;
});

$('downloadLog').addEventListener('click', () => {
  const esc = (v) => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const rows = [['time', 'seconds', 'person_id', 'arm', 'event', 'request_type', 'confidence']];
  for (const e of log) {
    rows.push([fmtTime(e.t), e.t.toFixed(2), e.personId ?? '', e.side == null ? '' : sideName(e.side), e.event,
      e.cls ? typeLabel(e.cls) : '', e.conf == null ? '' : e.conf.toFixed(3)]);
  }
  const blob = new Blob([rows.map((r) => r.map(esc).join(',')).join('\n') + '\n'], { type: 'text/csv' });
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `firsthand-log-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

window.addEventListener('pagehide', () => stopStream());

// for testing from the console
window.__firsthand = { get ms() { return lastMs; }, get tracks() { return tracks; }, get queue() { return queue; }, get log() { return log; } };
