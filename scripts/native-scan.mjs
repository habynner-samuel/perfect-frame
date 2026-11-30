// Varredura nativa (Node + FFmpeg + ONNX Runtime): muito mais rapida que a do
// navegador. O FFmpeg decodifica o video ja reduzido e entrega os quadros
// crus; o YuNet acha os rostos e os 5 pontos; o SFace gera a impressao digital.
// A saida tem o mesmo formato da varredura do navegador (FrameResult[]), entao
// o agrupamento de pessoas e a escolha das fotos continuam iguais.
import { spawn } from "node:child_process";
import { cpus } from "node:os";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import * as ort from "onnxruntime-node";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

const here = dirname(fileURLToPath(import.meta.url));
// Modelos: no projeto ficam em public/models; no app instalado, em app/public/models
const MODELS = [
  process.env.FRAME_MODELS_DIR,
  join(here, "..", "public", "models"),
  join(here, "..", "app", "public", "models"),
].find((d) => d && existsSync(join(d, "face_detection_yunet_2023mar.onnx"))) || join(here, "..", "public", "models");
const IN = 640; // entrada do YuNet (640x640)
const STRIDES = [8, 16, 32];
const SCORE_MIN = 0.6;
const NMS_IOU = 0.3;

// Template ArcFace/SFace (112x112): olhos, nariz, cantos da boca
const TEMPLATE = [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]];

let sessions = null;
async function getSessions(threads = 2) {
  if (!sessions) {
    const opts = { intraOpNumThreads: threads, graphOptimizationLevel: "all", logSeverityLevel: 3 };
    sessions = Promise.all([
      ort.InferenceSession.create(join(MODELS, "face_detection_yunet_2023mar.onnx"), opts),
      ort.InferenceSession.create(join(MODELS, "face_recognition_sface_2021dec.onnx"), opts),
    ]).then(([det, rec]) => ({ det, rec }));
  }
  return sessions;
}

/** Duracao e tamanho do video, pelo cabecalho que o FFmpeg imprime. */
function probe(ffmpeg, file) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, ["-hide_banner", "-i", file], { windowsHide: true });
    let err = "";
    p.stderr.on("data", (c) => (err += c));
    p.on("error", reject);
    p.on("close", () => {
      const d = /Duration: (\d+):(\d+):([\d.]+)/.exec(err);
      const s = /Stream #.*Video:.*?(\d{2,5})x(\d{2,5})/.exec(err);
      if (!d || !s) return reject(new Error("Não deu para ler o vídeo."));
      resolve({ duration: +d[1] * 3600 + +d[2] * 60 + +d[3], width: +s[1], height: +s[2] });
    });
  });
}

/**
 * Le quadros crus (RGB) do FFmpeg, um por vez, com o instante de cada um.
 * mode "keyframes": so os quadros-chave (o FFmpeg nem decodifica os outros,
 * por isso e muito mais rapido); o instante vem do filtro showinfo.
 * mode "fps": um quadro a cada `every` segundos (decodifica tudo).
 */
async function* frames(ffmpeg, file, w, h, { mode, every, start = 0, length = 0 }) {
  const keyframes = mode === "keyframes";
  const args = [
    "-nostdin", "-hide_banner", "-loglevel", keyframes ? "info" : "error",
    ...(keyframes ? ["-skip_frame", "nokey", "-copyts"] : []),
    ...(start > 0 ? ["-ss", start.toFixed(3)] : []),
    ...(length > 0 ? ["-t", length.toFixed(3)] : []),
    "-i", file,
    "-vf", keyframes ? `scale=${w}:${h}:flags=bilinear,showinfo` : `fps=1/${every},scale=${w}:${h}:flags=bilinear`,
    ...(keyframes ? ["-fps_mode", "vfr"] : []),
    "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
  ];
  const p = spawn(ffmpeg, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  // instantes dos quadros-chave, na ordem em que saem
  const times = [];
  let waiting = null;
  let errText = "";
  p.stderr.setEncoding("utf8");
  p.stderr.on("data", (chunk) => {
    errText = (errText + chunk).slice(-4000);
    if (!keyframes) return;
    for (const m of chunk.matchAll(/pts_time:\s*([\d.]+)/g)) times.push(Number(m[1]));
    if (waiting) { waiting(); waiting = null; }
  });
  const stderrDone = new Promise((r) => p.stderr.on("end", r));
  const timeOf = async (index) => {
    if (!keyframes) return start + index * every;
    while (times.length <= index) {
      const more = new Promise((r) => { waiting = r; });
      const ended = await Promise.race([more.then(() => false), stderrDone.then(() => true)]);
      if (ended && times.length <= index) return null;
    }
    return times[index];
  };
  const size = w * h * 3;
  let buf = Buffer.alloc(0);
  let index = 0;
  try {
    for await (const chunk of p.stdout) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      while (buf.length >= size) {
        const t = await timeOf(index);
        if (t === null) return;
        yield { index: index++, t, rgb: buf.subarray(0, size) };
        buf = buf.subarray(size);
      }
    }
  } finally {
    p.kill("SIGKILL");
  }
}

function iou(a, b) {
  const x0 = Math.max(a.x, b.x), y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w), y1 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
  return inter / (a.w * a.h + b.w * b.h - inter || 1);
}

const HALF = IN / 2;

/**
 * Rostos com caixa e 5 pontos, em pixels de cada quadro (w x h).
 * A entrada do YuNet e 640x640; quando os quadros cabem em 640x320, vao DOIS
 * por passada (um em cima, outro embaixo): metade das chamadas ao detector.
 */
async function detectBatch(det, buf, rgbs, w, h) {
  const plane = IN * IN;
  const input = buf.input;
  const offsets = rgbs.length === 2 ? [0, HALF] : [0];
  rgbs.forEach((rgb, k) => {
    const oy = offsets[k];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = (y * w + x) * 3, o = (y + oy) * IN + x;
        input[o] = rgb[p + 2];
        input[plane + o] = rgb[p + 1];
        input[2 * plane + o] = rgb[p];
      }
    }
  });
  // se veio so um quadro numa entrada de dois, apaga a metade de baixo
  if (rgbs.length === 1 && buf.packed) {
    for (let c = 0; c < 3; c++) input.fill(0, c * plane + HALF * IN, (c + 1) * plane);
  }
  const out = await det.run({ input: new ort.Tensor("float32", input, [1, 3, IN, IN]) });
  const faces = [];
  for (const s of STRIDES) {
    const cols = IN / s, rows = IN / s;
    const cls = out[`cls_${s}`].data, obj = out[`obj_${s}`].data;
    const bbox = out[`bbox_${s}`].data, kps = out[`kps_${s}`].data;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const i = r * cols + c;
        const score = Math.sqrt(Math.min(1, Math.max(0, cls[i])) * Math.min(1, Math.max(0, obj[i])));
        if (score < SCORE_MIN) continue;
        const cx = (c + bbox[i * 4]) * s, cy = (r + bbox[i * 4 + 1]) * s;
        const bw = Math.exp(bbox[i * 4 + 2]) * s, bh = Math.exp(bbox[i * 4 + 3]) * s;
        const pts = [];
        for (let k = 0; k < 5; k++) pts.push([(c + kps[i * 10 + 2 * k]) * s, (r + kps[i * 10 + 2 * k + 1]) * s]);
        faces.push({ score, x: cx - bw / 2, y: cy - bh / 2, w: bw, h: bh, pts });
      }
    }
  }
  faces.sort((a, b) => b.score - a.score);
  const kept = [];
  for (const f of faces) if (kept.every((k) => iou(k, f) < NMS_IOU)) kept.push(f);
  // separa por quadro e volta para as coordenadas de cada um
  const minH = h * 0.04;
  return offsets.map((oy) =>
    kept
      .filter((f) => f.y >= oy - 2 && f.y + f.h <= oy + h + 2 && f.x < w && f.w > 6 && f.h >= minH)
      .map((f) => ({ ...f, y: f.y - oy, pts: f.pts.map(([x, y]) => [x, y - oy]) }))
  );
}

/** Similaridade (escala+rotacao+translacao) dos 5 pontos para o template. */
function similarity(src, dst) {
  let sx = 0, sy = 0, dx = 0, dy = 0;
  for (let i = 0; i < 5; i++) { sx += src[i][0]; sy += src[i][1]; dx += dst[i][0]; dy += dst[i][1]; }
  sx /= 5; sy /= 5; dx /= 5; dy /= 5;
  let n1 = 0, n2 = 0, den = 0;
  for (let i = 0; i < 5; i++) {
    const px = src[i][0] - sx, py = src[i][1] - sy, qx = dst[i][0] - dx, qy = dst[i][1] - dy;
    n1 += px * qx + py * qy; n2 += px * qy - py * qx; den += px * px + py * py;
  }
  const a = n1 / (den || 1), b = n2 / (den || 1);
  return [a, b, dx - (a * sx - b * sy), dy - (b * sx + a * sy)];
}

/** Recorte alinhado 112x112 (bilinear), ja no formato do SFace: RGB 0-255 NCHW. */
function aligned(rgb, w, h, pts) {
  const [a, b, tx, ty] = similarity(pts, TEMPLATE);
  // inversa de [a -b; b a] + t
  const det = a * a + b * b || 1;
  const ia = a / det, ib = -b / det;
  const plane = 112 * 112;
  const out = new Float32Array(3 * plane);
  for (let v = 0; v < 112; v++) {
    for (let u = 0; u < 112; u++) {
      const X = u - tx, Y = v - ty;
      const x = ia * X - ib * Y, y = ib * X + ia * Y;
      const x0 = Math.floor(x), y0 = Math.floor(y);
      if (x0 < 0 || y0 < 0 || x0 + 1 >= w || y0 + 1 >= h) continue;
      const fx = x - x0, fy = y - y0;
      const o = v * 112 + u;
      for (let ch = 0; ch < 3; ch++) {
        const p00 = rgb[(y0 * w + x0) * 3 + ch], p10 = rgb[(y0 * w + x0 + 1) * 3 + ch];
        const p01 = rgb[((y0 + 1) * w + x0) * 3 + ch], p11 = rgb[((y0 + 1) * w + x0 + 1) * 3 + ch];
        out[ch * plane + o] = (p00 * (1 - fx) + p10 * fx) * (1 - fy) + (p01 * (1 - fx) + p11 * fx) * fy;
      }
    }
  }
  return out;
}

/** Nitidez (variancia do Laplaciano) e luz no recorte do rosto. */
function measure(rgb, w, h, f) {
  const x0 = Math.max(1, Math.floor(f.x)), y0 = Math.max(1, Math.floor(f.y));
  const x1 = Math.min(w - 2, Math.ceil(f.x + f.w)), y1 = Math.min(h - 2, Math.ceil(f.y + f.h));
  const g = (x, y) => { const p = (y * w + x) * 3; return 0.299 * rgb[p] + 0.587 * rgb[p + 1] + 0.114 * rgb[p + 2]; };
  let sum = 0, sum2 = 0, n = 0, lum = 0, clip = 0, cnt = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const c = g(x, y);
      const lap = g(x - 1, y) + g(x + 1, y) + g(x, y - 1) + g(x, y + 1) - 4 * c;
      sum += lap; sum2 += lap * lap; n++;
      lum += c; cnt++; if (c >= 245) clip++;
    }
  }
  const mean = n ? sum / n : 0;
  const avg = cnt ? lum / cnt / 255 : 0;
  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  return {
    sharpness: n ? sum2 / n - mean * mean : 0,
    light: clamp01(1 - Math.abs(avg - 0.52) / 0.45) * clamp01(1 - (cnt ? clip / cnt : 0) * 4),
  };
}

/** Giro e inclinacao aproximados pelos 5 pontos (graus). */
function headPose(pts) {
  const [le, re, nose, lm, rm] = pts;
  const eyeMid = [(le[0] + re[0]) / 2, (le[1] + re[1]) / 2];
  const mouthMid = [(lm[0] + rm[0]) / 2, (lm[1] + rm[1]) / 2];
  const eyeDist = Math.hypot(re[0] - le[0], re[1] - le[1]) || 1;
  const roll = (Math.atan2(re[1] - le[1], re[0] - le[0]) * 180) / Math.PI;
  // nariz deslocado em relacao ao meio dos olhos: perfil
  const yaw = Math.max(-60, Math.min(60, ((nose[0] - eyeMid[0]) / eyeDist) * 90));
  // nariz perto da boca: cabeca baixa; perto dos olhos: cabeca erguida
  const ratio = (nose[1] - eyeMid[1]) / ((mouthMid[1] - eyeMid[1]) || 1);
  const pitch = Math.max(-45, Math.min(45, (ratio - 0.55) * 90));
  return { yaw, pitch, roll };
}

/** Mesmo rosto do quadro anterior: centro perto e tamanho parecido. */
function spotDistance(a, b) {
  const d = Math.hypot(a.x + a.w / 2 - (b.x + b.w / 2), a.y + a.h / 2 - (b.y + b.h / 2)) / Math.max(a.w, b.w);
  const r = a.w / b.w;
  return r > 0.7 && r < 1.43 ? d : Infinity;
}

/**
 * Analisa uma faixa do video (roda dentro de um worker thread, com sessoes
 * proprias do ONNX Runtime: em paralelo de verdade).
 */
async function scanLane({ ffmpeg, file, mode, every, w, h, info, start, length, threads }, emit) {
  const { det, rec } = await getSessions(threads);
  const kx = info.width / w, ky = info.height / h;
  const packed = h <= HALF;
  const buf = { input: new Float32Array(3 * IN * IN), packed };
  // mesmo rosto no mesmo lugar do quadro anterior: reaproveita a impressao
  // digital (o SFace e a parte mais cara). Recalcula a cada 6 quadros.
  let prev = [];
  const process = async (items) => {
    const found = await detectBatch(det, buf, items.map((it) => it.rgb), w, h);
    for (let k = 0; k < items.length; k++) {
      const { rgb } = items[k];
      const t = Math.round(items[k].t * 1000) / 1000;
      const faces = [];
      const cur = [];
      for (const f of found[k]) {
        let embedding = null, age = 0;
        // o mais perto que ainda faz sentido ser a mesma pessoa (andou pouco)
        let match = null, best = 0.9;
        for (const p of prev) {
          if (p.age >= 6 || p.used) continue;
          const d = spotDistance(p.f, f);
          if (d < best) { best = d; match = p; }
        }
        if (match) match.used = true;
        if (match) {
          embedding = match.embedding;
          age = match.age + 1;
        } else {
          const crop = aligned(rgb, w, h, f.pts);
          const r = await rec.run({ [rec.inputNames[0]]: new ort.Tensor("float32", crop, [1, 3, 112, 112]) });
          const v = r[rec.outputNames[0]].data;
          let s = 0;
          for (let i = 0; i < v.length; i++) s += v[i] * v[i];
          const norm = Math.sqrt(s) || 1;
          embedding = Array.from(v, (x) => x / norm);
        }
        cur.push({ f, embedding, age });
        const { sharpness, light } = measure(rgb, w, h, f);
        const pose = headPose(f.pts);
        const box = { x: f.x * kx, y: f.y * ky, w: f.w * kx, h: f.h * ky };
        const cx = (box.x + box.w / 2) / info.width - 0.5, cy = (box.y + box.h / 2) / info.height - 0.5;
        faces.push({
          t,
          box,
          area: (box.w * box.h) / (info.width * info.height),
          centerDist: Math.min(1, Math.hypot(cx, cy) / Math.hypot(0.5, 0.5)),
          sharpness,
          light,
          ...pose,
          confidence: f.score,
          expression: { eyeBlinkLeft: 0, eyeBlinkRight: 0, jawOpen: 0, mouthFunnel: 0, mouthPucker: 0, mouthRollLower: 0, mouthSmileLeft: 0, mouthSmileRight: 0 },
          expressionMeasured: false,
          embedding,
        });
      }
      prev = cur;
      emit({ t, frame: { t, width: info.width, height: info.height, faces } });
    }
  };
  let pending = null;
  for await (const { index, t, rgb } of frames(ffmpeg, file, w, h, { mode, every, start, length })) {
    // a faixa comeca no quadro-chave anterior: o que for de outra faixa fica fora
    if (t < start - 0.001 || (length > 0 && t >= start + length - 0.001)) continue;
    const item = { index, t, rgb: Buffer.from(rgb) };
    if (!packed) { await process([item]); continue; }
    if (!pending) { pending = item; continue; }
    await process([pending, item]);
    pending = null;
  }
  if (pending) await process([pending]);
}

if (!isMainThread && workerData?.lane) {
  scanLane(workerData.lane, (m) => parentPort.postMessage(m))
    .then(() => parentPort.postMessage({ end: true }))
    .catch((e) => parentPort.postMessage({ error: String(e?.message || e) }));
}

/** Roda as faixas em worker threads e junta os quadros na ordem do video. */
async function runLanes({ ffmpeg, file, mode, every, w, h, info, nLanes, signal, onProgress }) {
  const span = info.duration / nLanes;
  const byTime = new Map();
  const reached = new Array(nLanes).fill(0);
  const workers = [];
  const jobs = Array.from({ length: nLanes }, (_, lane) => new Promise((resolve, reject) => {
    const start = lane * span;
    const wk = new Worker(fileURLToPath(import.meta.url), {
      workerData: { lane: { ffmpeg, file, mode, every, w, h, info, start, length: lane === nLanes - 1 ? 0 : span, threads: 1 } },
    });
    workers.push(wk);
    wk.on("message", (m) => {
      if (m.error) return reject(new Error(m.error));
      if (m.end) return resolve();
      byTime.set(m.t, m.frame);
      reached[lane] = Math.max(0, m.t - start);
      onProgress?.(Math.round(reached.reduce((a, b) => a + b, 0)), Math.round(info.duration));
    });
    wk.on("error", reject);
    wk.on("exit", (code) => (code === 0 ? resolve() : reject(new Error("Falha na análise do vídeo."))));
  }));
  const stop = () => workers.forEach((wk) => wk.terminate());
  signal?.addEventListener("abort", stop);
  try {
    await Promise.all(jobs);
  } finally {
    signal?.removeEventListener("abort", stop);
    stop();
  }
  if (signal?.aborted) throw new Error("cancelado");
  return [...byTime.values()].sort((a, b) => a.t - b.t);
}

/**
 * Varre o video e devolve os rostos de cada quadro.
 * Primeiro tenta so os quadros-chave (segundos). Se o video tiver poucos
 * quadros-chave (mais de 6 s entre eles), varre um quadro a cada `every` s.
 */
export async function nativeScan(ffmpeg, file, { every = 2, width = 640, lanes, onProgress, signal } = {}) {
  const info = await probe(ffmpeg, file);
  // paisagem: cabe em 640x320 (dois quadros por passada do detector)
  const scale = info.width >= info.height * 1.6
    ? Math.min(1, width / info.width, IN / info.width, HALF / info.height)
    : Math.min(1, width / info.width, IN / info.width, IN / info.height);
  const w = Math.round((info.width * scale) / 2) * 2, h = Math.round((info.height * scale) / 2) * 2;
  const cores = cpus().length;
  const nLanes = Math.max(1, Math.min(lanes ?? Math.max(1, Math.min(6, Math.floor(cores / 2))), Math.ceil(info.duration / 60)));
  const base = { ffmpeg, file, every, w, h, info, nLanes, signal, onProgress };
  let mode = "keyframes";
  let results = await runLanes({ ...base, mode });
  if (results.length < info.duration / 6) {
    mode = "fps";
    results = await runLanes({ ...base, mode });
  }
  const interval = results.length > 1 ? info.duration / results.length : every;
  return { duration: info.duration, width: info.width, height: info.height, interval, mode, frames: results };
}

// Uso direto para medir: node scripts/native-scan.mjs <ffmpeg> <video> [segundos]
if (isMainThread && process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [ffmpeg, file, every] = process.argv.slice(2);
  const t0 = Date.now();
  const out = await nativeScan(ffmpeg, file, { every: Number(every) || 2 });
  const faces = out.frames.reduce((s, f) => s + f.faces.length, 0);
  const withFace = out.frames.filter((f) => f.faces.length).length;
  console.log(`${out.frames.length} quadros, ${withFace} com rosto, ${faces} rostos em ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}
