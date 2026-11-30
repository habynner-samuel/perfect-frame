// Frame API: importa videos do YouTube com yt-dlp e extrai fotos com FFmpeg.
//
// Roda separada do Next.js (no seu computador para testes ou numa VM Linux).
// O Next.js chama esta API com um token (Authorization: Bearer) para criar
// tarefas, consultar e pedir a exportacao. O navegador recebe a previa e os
// PNGs direto daqui, por URLs assinadas (HMAC com o mesmo token) que vencem
// em poucos minutos. O token nunca vai para o navegador.
//
// Iniciar: npm run frame:api   (variaveis em .env.example)

import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { nativeScan } from "./native-scan.mjs";

const env = process.env;
const host = env.FRAME_API_HOST || "127.0.0.1";
const port = Number(env.FRAME_API_PORT || 8787);
const token = env.FRAME_API_TOKEN;
const allowedOrigins = new Set((env.FRAME_API_ALLOWED_ORIGINS || "http://localhost:3000").split(",").map((s) => s.trim()).filter(Boolean));
const jsRuntime = env.YT_DLP_JS_RUNTIME || "node";

const LIMITS = {
  maxDuration: Number(env.FRAME_API_MAX_DURATION || 4 * 3600), // segundos
  maxFilesize: env.FRAME_API_MAX_FILESIZE || "1G",
  maxJobs: Number(env.FRAME_API_MAX_JOBS || (env.FRAME_LOCAL_APP === "1" ? 64 : 8)),
  maxFrames: Number(env.FRAME_API_MAX_FRAMES || 30),
  // A previa local e lida por faixas durante toda a analise do video.
  jobTtl: Number(env.FRAME_API_JOB_TTL_MIN || (env.FRAME_LOCAL_APP === "1" ? 480 : 60)) * 60 * 1000,
  downloadTimeout: 15 * 60 * 1000,
  frameTimeout: 30 * 1000,
  maxUpload: Number(env.FRAME_API_MAX_UPLOAD || 6 * 1024 * 1024 * 1024),
};

if (!token || token.length < 24) {
  throw new Error("Defina FRAME_API_TOKEN com pelo menos 24 caracteres (o mesmo no Next.js).");
}

// yt-dlp: executavel (YT_DLP_PATH) ou o modulo Python (python -m yt_dlp)
const ytdlp = env.YT_DLP_PATH
  ? { bin: env.YT_DLP_PATH, pre: [] }
  : { bin: env.PYTHON || (process.platform === "win32" ? "python" : "python3"), pre: ["-m", "yt_dlp"] };
let ffmpeg = env.FFMPEG_PATH || "ffmpeg";

const jobs = new Map();
let active = 0;
const MAX_ACTIVE = Number(env.FRAME_API_MAX_ACTIVE || 1);
const LOCAL_CACHE = env.FRAME_LOCAL_APP === "1" ? (env.FRAME_API_CACHE_DIR || join(tmpdir(), "frame-do-pregador-cache")) : null;
const CACHE_AGE = 7 * 24 * 60 * 60 * 1000;
const CACHE_BYTES = 2 * 1024 * 1024 * 1024;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// Autenticacao

function safeEqual(a, b) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function authorized(request) {
  return safeEqual(request.headers.authorization || "", "Bearer " + token);
}

/** Assinatura das URLs de midia: HMAC-SHA256(token, "GET\npath\nexp"). */
function sign(path, exp) {
  return createHmac("sha256", token).update(`GET\n${path}\n${exp}`).digest("base64url");
}

function validSignature(path, query) {
  const exp = Number(query.get("exp"));
  const sig = query.get("sig") || "";
  if (!Number.isFinite(exp) || exp < Date.now() / 1000) return false;
  return safeEqual(sig, sign(path, exp));
}

// ---------------------------------------------------------------------------
// Utilidades HTTP

function corsHeaders(request) {
  const origin = request.headers.origin;
  return {
    ...(origin && allowedOrigins.has(origin) ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : {}),
    "Access-Control-Expose-Headers": "Content-Length, Content-Range",
    // o site usa COEP require-corp: a midia precisa permitir uso entre origens
    "Cross-Origin-Resource-Policy": "cross-origin",
  };
}

function json(response, status, data, extra = {}) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extra });
  response.end(JSON.stringify(data));
}

async function readJson(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16384) throw new HttpError(413, "Corpo da requisição muito grande.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Envie um JSON válido.");
  }
}

async function sendFile(request, response, file, contentType, extra) {
  const info = await stat(file).catch(() => null);
  if (!info) throw new HttpError(404, "Arquivo ainda indisponível.");
  const headers = { "Content-Type": contentType, "Accept-Ranges": "bytes", "Cache-Control": "private, max-age=600", ...extra };
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range || "");
  if (range && (range[1] || range[2])) {
    const start = range[1] ? Number(range[1]) : Math.max(0, info.size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), info.size - 1) : info.size - 1;
    if (start > end || start >= info.size) {
      response.writeHead(416, { ...headers, "Content-Range": `bytes */${info.size}` });
      return response.end();
    }
    response.writeHead(206, { ...headers, "Content-Length": end - start + 1, "Content-Range": `bytes ${start}-${end}/${info.size}` });
    return pipeline(createReadStream(file, { start, end }), response);
  }
  response.writeHead(200, { ...headers, "Content-Length": info.size });
  return pipeline(createReadStream(file), response);
}

// ---------------------------------------------------------------------------
// Link do YouTube -> URL canonica

function videoIdFrom(value) {
  if (typeof value !== "string") throw new HttpError(400, "Informe um link do YouTube.");
  let url;
  try { url = new URL(value.trim()); } catch { throw new HttpError(400, "Esse link não é válido. Copie o endereço do vídeo no YouTube."); }
  if (!["https:", "http:"].includes(url.protocol)) throw new HttpError(400, "Esse link não é válido.");
  const hostName = url.hostname.replace(/^(www|m|music)\./, "");
  const parts = url.pathname.split("/").filter(Boolean);
  let id = null;
  if (hostName === "youtu.be") id = parts[0];
  else if (hostName === "youtube.com" || hostName === "youtube-nocookie.com") {
    if (url.pathname === "/watch") id = url.searchParams.get("v");
    else if (["live", "shorts", "embed", "v"].includes(parts[0])) id = parts[1];
  }
  if (!/^[\w-]{11}$/.test(id ?? "")) throw new HttpError(400, "Esse link não aponta para um vídeo do YouTube.");
  return id;
}

// ---------------------------------------------------------------------------
// Processos externos (sem shell: argumentos vao direto ao processo)

function run(bin, args, timeout) {
  return new Promise((resolve, reject) => {
    // UTF-8 na saida do Python: no Windows ele usaria outra codificacao e o
    // titulo chegaria com acentos quebrados
    const child = spawn(bin, args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
    });
    let out = "", diag = "";
    let expired = false;
    const timer = setTimeout(() => { expired = true; child.kill("SIGKILL"); }, timeout);
    child.stdout.on("data", (c) => { out = (out + c).slice(-8000); });
    child.stderr.on("data", (c) => { diag = (diag + c).slice(-6000); });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(new Error(error.code === "ENOENT" ? `Programa não encontrado: ${bin}` : "Falha ao iniciar a ferramenta de vídeo."));
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && !expired) return resolve(out);
      if (diag) console.error(`[frame-api] ${bin} saiu com ${code}:\n${diag.split("\n").slice(-8).join("\n")}`);
      if (expired) return reject(new Error("O processamento passou do tempo limite."));
      reject(new Error(friendly(diag)));
    });
  });
}

function friendly(diag) {
  if (/confirm.*not a bot|Sign in to confirm/i.test(diag)) return "O YouTube pediu confirmação de que não é robô neste servidor. Tente mais tarde ou use o upload.";
  if (/HTTP Error 403/i.test(diag)) return "O YouTube recusou o download neste servidor. Tente mais tarde ou use o upload.";
  if (/is live|live event|does not pass filter.*is_live/i.test(diag)) return "Essa transmissão ainda está ao vivo. Espere terminar e tente de novo.";
  if (/does not pass filter.*duration/i.test(diag)) return `O vídeo é longo demais (máximo de ${Math.round(LIMITS.maxDuration / 3600)} h).`;
  if (/larger than max-filesize|File is larger/i.test(diag)) return "O vídeo é grande demais para importar.";
  if (/Private video|members-only|confirm your age|age-restricted/i.test(diag)) return "Esse vídeo é privado ou tem restrição de idade. Use o upload do arquivo.";
  if (/Video unavailable|This video is unavailable|removed/i.test(diag)) return "Esse vídeo não está disponível no YouTube.";
  if (/Requested format is not available/i.test(diag)) return "Não há uma versão MP4 desse vídeo. Use o upload do arquivo.";
  return "Não deu para baixar esse vídeo. Confira o link ou use o upload.";
}

/** Baixa um MP4 de ate `height` linhas, de preferencia H.264 sem audio. */
async function download(job, height, file) {
  const fmt = [
    `bv*[height<=${height}][ext=mp4][vcodec^=avc1]`,
    `bv*[height<=${height}][ext=mp4]`,
    `b[height<=${height}][ext=mp4]`,
  ].join("/");
  const out = await run(ytdlp.bin, [
    ...ytdlp.pre,
    "--ignore-config", "--no-playlist", "--no-progress", "--no-warnings", "--no-mtime", "--encoding", "utf-8",
    "--js-runtimes", jsRuntime,
    "--match-filter", `!is_live & duration <= ${LIMITS.maxDuration}`,
    "--max-filesize", LIMITS.maxFilesize,
    "--socket-timeout", "20", "--retries", "3",
    "-f", fmt,
    "--no-simulate", "--print", "after_move:INFO\t%(duration)s\t%(width)s\t%(height)s\t%(title)s",
    "-o", file,
    "--", `https://www.youtube.com/watch?v=${job.videoId}`,
  ], LIMITS.downloadTimeout);
  const line = out.split(/\r?\n/).find((l) => l.startsWith("INFO\t"));
  if (!(await stat(file).catch(() => null))?.size) throw new Error("Nenhum MP4 encontrado para essa qualidade.");
  const [, duration, width, height2, title] = (line || "").split("\t");
  return { duration: Number(duration) || 0, width: Number(width) || 0, height: Number(height2) || 0, title: title || "" };
}

/** Reutiliza MP4s completos entre tarefas locais; metadados so sao gravados
 * depois do download bem-sucedido, para nunca servir um arquivo parcial. */
async function cachedDownload(job, height, temporaryFile) {
  if (!LOCAL_CACHE) return { file: temporaryFile, info: await download(job, height, temporaryFile) };
  await mkdir(LOCAL_CACHE, { recursive: true });
  const base = `${job.videoId}-${height}`;
  const metaPath = join(LOCAL_CACHE, `${base}.json`);
  try {
    const meta = JSON.parse(await readFile(metaPath, "utf8"));
    if (meta.created > Date.now() - CACHE_AGE &&
        typeof meta.name === "string" &&
        new RegExp(`^${base}-[0-9a-f-]{36}\\.mp4$`).test(meta.name) &&
        Number.isFinite(meta.bytes) && meta.bytes > 0 &&
        Number.isFinite(meta.info?.width) && Number.isFinite(meta.info?.height) &&
        (await stat(join(LOCAL_CACHE, meta.name))).size === meta.bytes) {
      const file = join(LOCAL_CACHE, meta.name);
      const now = new Date();
      await utimes(file, now, now);
      console.info(`[frame-api] cache ${base}`);
      return { file, info: meta.info };
    }
  } catch { /* cache ausente ou incompleto */ }
  const name = `${base}-${randomUUID()}.mp4`;
  const file = join(LOCAL_CACHE, name);
  try {
    const info = await download(job, height, file);
    const bytes = (await stat(file)).size;
    await writeFile(metaPath, JSON.stringify({ name, bytes, created: Date.now(), info }), "utf8");
    void sweepCache(file).catch((error) => console.error("[frame-api] cache:", error));
    return { file, info };
  } catch (error) {
    await rm(file, { force: true }).catch(() => {});
    await rm(`${file}.part`, { force: true }).catch(() => {});
    throw error;
  }
}

async function sweepCache(protectedFile) {
  if (!LOCAL_CACHE) return;
  const inUse = new Set([...jobs.values()].flatMap((j) => [j.previewFile, j.highFile].filter(Boolean)));
  if (protectedFile) inUse.add(protectedFile);
  const files = (await readdir(LOCAL_CACHE)).filter((name) => name.endsWith(".mp4"));
  const entries = await Promise.all(files.map(async (name) => {
    const file = join(LOCAL_CACHE, name);
    const info = await stat(file).catch(() => null);
    return info ? { file, info } : null;
  }));
  const ordered = entries.filter(Boolean).sort((a, b) => a.info.mtimeMs - b.info.mtimeMs);
  let total = ordered.reduce((sum, entry) => sum + entry.info.size, 0);
  for (const entry of ordered) {
    if (inUse.has(entry.file)) continue;
    if (entry.info.mtimeMs >= Date.now() - CACHE_AGE && total <= CACHE_BYTES) continue;
    await rm(entry.file, { force: true });
    total -= entry.info.size;
  }
}

/**
 * Varredura nativa (FFmpeg + ONNX Runtime): acha os rostos do video inteiro em
 * segundos. Grava o resultado em scan.json para o navegador baixar.
 */
async function scanJob(job, file, every) {
  job.state = "scanning";
  job.scanProgress = { done: 0, total: 0 };
  const started = Date.now();
  const result = await nativeScan(ffmpeg, file, {
    every,
    onProgress: (done, total) => { job.scanProgress = { done, total }; },
  });
  job.scanFile = join(job.folder, "scan.json");
  await writeFile(job.scanFile, JSON.stringify(result), "utf8");
  job.duration = job.duration || result.duration;
  job.scanSeconds = Math.round((Date.now() - started) / 100) / 10;
  console.info(`[frame-api] varredura ${job.id}: ${result.frames.length} quadros em ${job.scanSeconds} s`);
}

/** Endereco direto do video em alta (o FFmpeg busca so os trechos que precisa). */
async function streamUrl(job) {
  if (job.stream && job.stream.until > Date.now()) return job.stream;
  const out = await run(ytdlp.bin, [
    ...ytdlp.pre,
    "--ignore-config", "--no-playlist", "--no-warnings", "--encoding", "utf-8",
    "--js-runtimes", jsRuntime,
    "-f", "bv*[height<=1080][ext=mp4][vcodec^=avc1]/bv*[height<=1080][ext=mp4]/b[height<=1080][ext=mp4]",
    "--print", "%(width)s\t%(height)s\t%(url)s",
    "--", `https://www.youtube.com/watch?v=${job.videoId}`,
  ], 60_000);
  const line = out.split(/\r?\n/).find((l) => /^\d+\t\d+\thttps?:/.test(l));
  if (!line) throw new Error("Endereço do vídeo em alta qualidade não encontrado.");
  const [width, height, url] = line.split("\t");
  job.stream = { url, width: Number(width), height: Number(height), until: Date.now() + 60 * 60 * 1000 };
  return job.stream;
}

/** Extrai um PNG por instante, varios ao mesmo tempo. */
async function extractFrames(job, input, timestamps, parallel) {
  const frames = new Array(timestamps.length);
  let nextFrame = 0;
  const extract = async () => {
    for (;;) {
      const index = nextFrame++;
      if (index >= timestamps.length) return;
      const time = timestamps[index];
      const out = join(job.folder, `${index}.png`);
      await rm(out, { force: true });
      await run(ffmpeg, [
        "-nostdin", "-hide_banner", "-loglevel", "error",
        "-ss", time.toFixed(3), "-i", input,
        "-map", "0:v:0", "-frames:v", "1", "-update", "1", out,
      ], LIMITS.frameTimeout * 2);
      if (!(await stat(out).catch(() => null))?.size) throw new Error(`Não há frame no instante ${time.toFixed(2)} s.`);
      frames[index] = { index, time };
    }
  };
  const extracted = await Promise.allSettled(Array.from({ length: Math.min(parallel, timestamps.length) }, extract));
  const failed = extracted.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
  return frames;
}

function launch(job, state, success, work) {
  if (active >= MAX_ACTIVE) throw new HttpError(429, "O servidor já está processando outro vídeo. Tente de novo em instantes.");
  active++;
  job.state = state;
  job.error = undefined;
  void Promise.resolve().then(work).then(() => { job.state = success; }).catch((error) => {
    job.state = "failed";
    job.error = error.message;
  }).finally(() => {
    job.expires = Date.now() + LIMITS.jobTtl;
    active--;
  });
}

function publicJob(job) {
  return {
    id: job.id,
    videoId: job.videoId,
    state: job.state,
    error: job.error,
    title: job.title,
    duration: job.duration,
    preview: job.preview ? { width: job.preview.width, height: job.preview.height, bytes: job.preview.bytes } : undefined,
    kind: job.kind || "youtube",
    scanProgress: job.scanProgress,
    scanReady: Boolean(job.scanFile),
    scanSeconds: job.scanSeconds,
    source: job.source ? { width: job.source.width, height: job.source.height } : undefined,
    frames: job.frames,
    expiresAt: new Date(job.expires).toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Rotas

async function handle(request, response) {
  const u = new URL(request.url, "http://localhost");
  const pathname = u.pathname;
  const cors = corsHeaders(request);

  if (request.method === "OPTIONS") {
    response.writeHead(204, { ...cors, "Access-Control-Allow-Methods": "GET, POST", "Access-Control-Allow-Headers": "Range, Content-Type", "Access-Control-Max-Age": "600" });
    return response.end();
  }

  if (request.method === "GET" && pathname === "/health") return json(response, 200, { ok: true }, cors);

  const match = /^\/jobs\/([a-f0-9-]{36})(?:\/(preview|export|scan|frames\/(\d+)))?$/.exec(pathname);

  // Midia: URL assinada (sem token), para o navegador baixar direto
  if (request.method === "GET" && match && (match[2] === "preview" || match[2] === "scan" || match[3] !== undefined)) {
    if (!validSignature(pathname, u.searchParams)) throw new HttpError(403, "Link expirado ou inválido.");
    const job = jobs.get(match[1]);
    if (!job) throw new HttpError(404, "Tarefa não encontrada.");
    if (match[2] === "scan") {
      if (!job.scanFile) throw new HttpError(404, "Análise ainda indisponível.");
      return sendFile(request, response, job.scanFile, "application/json", cors);
    }
    if (match[2] === "preview") {
      if (!job.preview) throw new HttpError(404, "Prévia ainda indisponível.");
      return sendFile(request, response, job.previewFile, "video/mp4", cors);
    }
    const n = Number(match[3]);
    if (job.state !== "complete" || !job.frames?.[n]) throw new HttpError(404, "Foto ainda indisponível.");
    return sendFile(request, response, join(job.folder, `${n}.png`), "image/png", cors);
  }

  // Envio do video pelo navegador: link assinado (gerado pelo Next com o token)
  const signedUpload = request.method === "POST" && pathname === "/uploads" && validSignature(pathname, u.searchParams);

  // Controle: so com o token
  if (!signedUpload && !authorized(request)) throw new HttpError(401, "Credencial inválida.");

  if (request.method === "POST" && pathname === "/jobs") {
    const body = await readJson(request);
    const videoId = videoIdFrom(body?.url);
    const every = Math.min(5, Math.max(0, Number(body?.scanEvery) || 0));
    if (active >= MAX_ACTIVE || jobs.size >= LIMITS.maxJobs) throw new HttpError(429, "O servidor está ocupado. Tente de novo em instantes.");
    const id = randomUUID();
    const job = { id, videoId, expires: Date.now() + LIMITS.jobTtl };
    jobs.set(id, job);
    launch(job, "downloading", "ready", async () => {
      job.folder = await mkdtemp(join(tmpdir(), "frame-api-"));
      const { file, info } = await cachedDownload(job, 360, join(job.folder, "preview.mp4"));
      job.previewFile = file;
      job.title = info.title;
      job.duration = info.duration;
      job.preview = { width: info.width, height: info.height, bytes: (await stat(file)).size };
      if (every) await scanJob(job, file, every);
    });
    return json(response, 202, publicJob(job));
  }

  // Arquivo do computador: o app local manda o video para a varredura rapida
  if (request.method === "POST" && pathname === "/uploads") {
    const name = String(u.searchParams.get("name") || "video.mp4").slice(0, 200);
    const every = Math.min(5, Math.max(0.5, Number(u.searchParams.get("scanEvery")) || 2));
    const size = Number(request.headers["content-length"] || 0);
    if (size > LIMITS.maxUpload) throw new HttpError(413, "O vídeo é grande demais.");
    if (active >= MAX_ACTIVE || jobs.size >= LIMITS.maxJobs) throw new HttpError(429, "O servidor está ocupado. Tente de novo em instantes.");
    const id = randomUUID();
    const job = { id, videoId: null, kind: "upload", title: name, expires: Date.now() + LIMITS.jobTtl };
    job.folder = await mkdtemp(join(tmpdir(), "frame-api-"));
    const ext = (/\.(mp4|m4v|mov|webm|mkv)$/i.exec(name)?.[0] || ".mp4").toLowerCase();
    const file = join(job.folder, `upload${ext}`);
    let got = 0;
    request.on("data", (c) => {
      got += c.length;
      if (got > LIMITS.maxUpload) request.destroy(new Error("grande demais"));
    });
    await pipeline(request, createWriteStream(file));
    job.previewFile = file;
    job.preview = { width: 0, height: 0, bytes: got };
    jobs.set(id, job);
    launch(job, "scanning", "ready", async () => {
      await scanJob(job, file, every);
    });
    return json(response, 202, publicJob(job), cors);
  }

  const job = match && jobs.get(match[1]);
  if (!job) throw new HttpError(404, "Tarefa não encontrada ou expirada.");

  if (request.method === "GET" && !match[2]) return json(response, 200, publicJob(job));

  if (request.method === "POST" && match[2] === "export") {
    const timestamps = (await readJson(request))?.timestamps;
    const maxT = job.duration || LIMITS.maxDuration;
    if (!Array.isArray(timestamps) || !timestamps.length || timestamps.length > LIMITS.maxFrames) {
      throw new HttpError(400, `Envie de 1 a ${LIMITS.maxFrames} instantes em segundos.`);
    }
    if (!timestamps.every((t) => typeof t === "number" && Number.isFinite(t) && t >= 0 && t < maxT)) {
      throw new HttpError(400, `Os instantes precisam estar entre 0 e ${maxT.toFixed(1)} s.`);
    }
    if (!job.preview || ["downloading", "scanning", "exporting"].includes(job.state)) {
      throw new HttpError(409, "A prévia precisa estar pronta antes de exportar.");
    }
    launch(job, "exporting", "complete", async () => {
      job.frames = undefined;
      // arquivo enviado pelo computador: tira as fotos do proprio arquivo
      if (job.kind === "upload") {
        job.frames = await extractFrames(job, job.previewFile, timestamps, 4);
        return;
      }
      // YouTube: o FFmpeg busca so os trechos de cada foto direto da versao
      // alta, sem baixar o video inteiro. Se falhar, baixa a versao alta.
      try {
        const stream = await streamUrl(job);
        job.source = { width: stream.width, height: stream.height };
        job.frames = await extractFrames(job, stream.url, timestamps, 6);
        return;
      } catch (error) {
        console.warn("[frame-api] busca direta falhou, baixando a versao alta:", error.message);
        job.stream = undefined;
      }
      const high = job.highFile || join(job.folder, "high.mp4");
      if (!job.highFile || !(await stat(high).catch(() => null))) {
        const result = await cachedDownload(job, 1080, high);
        job.highFile = result.file;
        job.source = { width: result.info.width, height: result.info.height };
      }
      job.frames = await extractFrames(job, job.highFile || high, timestamps, 2);
    });
    return json(response, 202, publicJob(job));
  }

  throw new HttpError(404, "Recurso não encontrado.");
}

// Limpeza de tarefas vencidas (e seus arquivos)
setInterval(() => {
  for (const [id, job] of jobs) {
    if (["downloading", "scanning", "exporting"].includes(job.state) || job.expires > Date.now()) continue;
    jobs.delete(id);
    if (job.folder) void rm(job.folder, { recursive: true, force: true }).catch(console.error);
  }
}, 60_000).unref();

/** Sem FFMPEG_PATH e sem ffmpeg no PATH, tenta o do pacote imageio-ffmpeg. */
async function resolveFfmpeg() {
  if (env.FFMPEG_PATH) return;
  try {
    await run(ffmpeg, ["-version"], 10_000);
  } catch {
    try {
      const out = await run(ytdlp.bin === env.YT_DLP_PATH ? "python3" : ytdlp.bin, ["-c", "import imageio_ffmpeg;print(imageio_ffmpeg.get_ffmpeg_exe())"], 10_000);
      ffmpeg = out.trim();
    } catch {
      console.warn("[frame-api] FFmpeg não encontrado. Defina FFMPEG_PATH; a exportação vai falhar sem ele.");
    }
  }
}

/** Ao iniciar, apaga pastas de tarefas de execucoes anteriores (as tarefas
 * ficam so na memoria; depois de reiniciar, os arquivos nao servem mais). */
async function cleanLeftovers() {
  for (const name of await readdir(tmpdir()).catch(() => [])) {
    if (name.startsWith("frame-api-")) await rm(join(tmpdir(), name), { recursive: true, force: true }).catch(() => {});
  }
}

await cleanLeftovers();
await resolveFfmpeg();
createServer((request, response) => {
  void handle(request, response).catch((error) => {
    if (response.headersSent) return response.destroy();
    if (!error.status) console.error(error);
    json(response, error.status || 500, { error: error.status ? error.message : "Erro interno da API." }, corsHeaders(request));
  });
}).listen(port, host, () => console.log(`[frame-api] em http://${host}:${port} (ffmpeg: ${ffmpeg})`));
