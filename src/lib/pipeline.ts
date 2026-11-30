// Etapas do processo: varredura do video, miniaturas, selecao e exportacao.
import type { AnalyzerClient } from "./analyzer-client";
import { cosine } from "./geometry";
import { baseScore, crop45, expressionScore, frontalScore, personStats } from "./scoring";
import { saveScan } from "./storage";
import type { FaceRecord, FrameResult, Person, Pick, ScanData } from "./types";
import type { VideoSource } from "./video";

export interface ScanProgress {
  done: number;
  total: number;
  videoSeconds: number;
  etaSeconds: number | null;
  facesFound: number;
}

const SAVE_EVERY_VIDEO_SECONDS = 30;

/** Percorre o video pegando um frame a cada intervalo. */
export async function runScan(
  src: VideoSource,
  analyzers: AnalyzerClient[],
  data: ScanData,
  onProgress: (p: ScanProgress) => void,
  signal: AbortSignal,
  preview?: HTMLCanvasElement | null
): Promise<ScanData> {
  const pctx = preview?.getContext("2d") ?? null;
  const total = data.totalFrames;
  const startIndex = data.nextIndex;
  const started = performance.now();
  let lastSavedT = startIndex * data.interval;
  let faces = data.frames.reduce((s, f) => s + f.faces.length, 0);

  // Uma "faixa" por worker, cada uma com seu proprio leitor de video: a faixa w
  // analisa os frames w, w+n, w+2n... Os resultados entram na ordem do video.
  const n = analyzers.length;
  const sources: VideoSource[] = [src];
  if (n > 1) {
    const opened = await Promise.allSettled(Array.from({ length: n - 1 }, () => src.clone()));
    if (opened.every((result) => result.status === "fulfilled")) {
      sources.push(...opened.map((result) => (result as PromiseFulfilledResult<VideoSource>).value));
    } else {
      for (const result of opened) if (result.status === "fulfilled") result.value.dispose();
      // Sem todos os leitores extras, as faixas dividem o mesmo video.
    }
  }
  const results = new Map<number, FrameResult>();
  let next = startIndex;
  const flush = async () => {
    while (results.has(next)) {
      const r = results.get(next)!;
      results.delete(next);
      data.frames.push(r);
      faces += r.faces.length;
      next++;
      data.nextIndex = next;
      const processed = next - startIndex;
      const elapsed = (performance.now() - started) / 1000;
      const rate = processed > 0 ? elapsed / processed : 0;
      onProgress({
        done: next,
        total,
        videoSeconds: Math.min(src.duration, r.t + data.interval),
        etaSeconds: processed >= 3 * n ? rate * (total - next) : null,
        facesFound: faces,
      });
      if (r.t - lastSavedT >= SAVE_EVERY_VIDEO_SECONDS) {
        lastSavedT = r.t;
        await saveScan(data);
      }
    }
  };

  // se nao deu para abrir leitores extras, as faixas se revezam no mesmo video
  const shared = sources.length < n;
  let chain: Promise<unknown> = Promise.resolve();
  const lock = <T,>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
  };

  const lane = async (w: number) => {
    const reader = shared ? src : sources[w];
    for (let i = startIndex + w; i < total; i += n) {
      if (signal.aborted) return;
      const t = i * data.interval;
      const bitmap = shared ? await lock(() => reader.grab(t)) : await reader.grab(t);
      // previa ao vivo: desenha o proprio frame que vai ser analisado
      if (w === 0 && pctx && preview) pctx.drawImage(bitmap, 0, 0, preview.width, preview.height);
      if (signal.aborted) { bitmap.close(); return; }
      results.set(i, await analyzers[w].analyze(t, bitmap));
      await flush();
    }
  };
  try {
    await Promise.all(Array.from({ length: n }, (_, w) => lane(w)));
    await flush();
  } finally {
    for (const s of sources) if (s !== src) s.dispose();
  }

  data.done = data.nextIndex >= total;
  await saveScan(data);
  return data;
}

/** Segunda passada apenas quando a varredura comum nao formou pessoa alguma.
 * Usa o detector detalhado em amostras espalhadas pelo video, preservando os
 * resultados ja encontrados e sem alterar o intervalo escolhido pelo usuario. */
export async function recoverFaces(
  src: VideoSource,
  analyzer: AnalyzerClient,
  data: ScanData,
  onProgress: (done: number, total: number) => void,
  signal: AbortSignal
): Promise<void> {
  const frames = data.frames;
  const total = Math.min(frames.length, Math.max(24, Math.min(96, Math.ceil(data.duration / 30))));
  if (!total) return;
  const indexes = [...new Set(Array.from({ length: total }, (_, i) =>
    Math.min(frames.length - 1, Math.floor(((i + 0.5) * frames.length) / total))
  ))];
  let done = 0;
  onProgress(done, indexes.length);
  for (const index of indexes) {
    if (signal.aborted) throw new DOMException("cancelado", "AbortError");
    const old = frames[index];
    if (!old.faces.length) {
      const result = await analyzer.analyze(old.t, await src.grab(old.t), { mode: "full" });
      if (result.faces.length) frames[index] = result;
    }
    done++;
    onProgress(done, indexes.length);
    if (done % 12 === 0) await saveScan(data);
  }
  await saveScan(data);
}

/** Miniatura quadrada do melhor rosto de cada pessoa. */
export async function makeThumbs(src: VideoSource, people: Person[]): Promise<void> {
  const c = document.createElement("canvas");
  c.width = c.height = 320;
  const ctx = c.getContext("2d")!;
  for (const p of people) {
    const f = p.bestFace;
    await src.seek(f.t);
    // quadrado em volta do rosto, sempre dentro do quadro (o Chrome desenha
    // errado quando o recorte de um video passa da borda)
    const side = Math.min(Math.max(f.box.w, f.box.h) * 1.7, src.width, src.height);
    const cx = f.box.x + f.box.w / 2, cy = f.box.y + f.box.h / 2 - f.box.h * 0.05;
    const sx = Math.max(0, Math.min(src.width - side, cx - side / 2));
    const sy = Math.max(0, Math.min(src.height - side, cy - side / 2));
    ctx.drawImage(src.video, sx, sy, side, side, 0, 0, 320, 320);
    p.thumb = c.toDataURL("image/jpeg", 0.85);
  }
}

export interface SelectProgress {
  done: number;
  total: number;
}

/** Escolhe e refina os melhores frames da pessoa. */
export async function selectBest(
  src: VideoSource,
  analyzers: AnalyzerClient[],
  scan: ScanData,
  person: Person,
  count: number,
  minGap: number,
  fps: number,
  onProgress: (p: SelectProgress) => void,
  signal: AbortSignal,
  /** tempos de fotos ja mostradas, para "buscar novamente" trazer outras */
  exclude: number[] = []
): Promise<Pick[]> {
  const stats = personStats(person.faces);
  const framesByT = new Map<number, FrameResult>();
  for (const f of scan.frames) framesByT.set(f.t, f);

  const othersOf = (face: FaceRecord, frame: FrameResult | undefined) =>
    (frame?.faces ?? []).filter((o) => o !== face && !(o.box.x === face.box.x && o.box.y === face.box.y));

  // fora: perto de fotos ja mostradas, perfil, rosto minusculo ou cortado na borda
  const H0 = scan.height || src.height, W0 = scan.width || src.width;
  const usable = (f: FaceRecord) =>
    exclude.every((t) => Math.abs(t - f.t) >= minGap) &&
    Math.abs(f.yaw) <= 35 &&
    f.box.h / H0 >= 0.035 &&
    f.box.x > W0 * 0.01 && f.box.x + f.box.w < W0 * 0.99 && f.box.y > H0 * 0.01;
  let pool = person.faces.filter(usable);
  if (pool.length < count) pool = person.faces.filter((f) => exclude.every((t) => Math.abs(t - f.t) >= minGap));

  // 1. nota base e candidatos (2,5x a quantidade, com distancia minima): sobra
  //    folga para descartar quem estiver torto ou com a mao no rosto
  const ranked = pool
    .map((f) => ({ f, s: baseScore(f, othersOf(f, framesByT.get(f.t)), stats) }))
    .sort((a, b) => b.s - a.s);
  const candidates: typeof ranked = [];
  for (const r of ranked) {
    if (candidates.length >= Math.ceil(count * 2.5)) break;
    if (candidates.every((c) => Math.abs(c.f.t - r.f.t) >= minGap)) candidates.push(r);
  }

  // 2. refinamento: 5 quadros de 0,4 s antes a 0,4 s depois (a cada 0,2 s).
  //    So abre a janela quando nenhum deles serve. Antes eram ~15 quadros.
  const step = Math.max(2 / fps, 0.2);
  const k = 2;
  // Cada candidato continua passando por todos os quadros e pela mesma nota.
  // Leitores independentes permitem refinar duas janelas ao mesmo tempo sem
  // mudar quais fotos sao consideradas ou a ordem usada no desempate.
  const refined: (Pick | null)[] = new Array(candidates.length).fill(null);
  let done = 0;
  onProgress({ done, total: candidates.length });
  const readers: VideoSource[] = [src];
  if (analyzers.length > 1 && candidates.length > 1) {
    try { readers.push(await src.clone()); } catch { /* um leitor preserva o fluxo */ }
  }
  let nextCandidate = 0;
  const refine = async (lane: number) => {
    const reader = readers[lane];
    const analyzer = analyzers[lane];
    for (;;) {
    const index = nextCandidate++;
    if (index >= candidates.length) return;
    const cand = candidates[index];
    if (signal.aborted) throw new DOMException("cancelado", "AbortError");
    let bestFrame = framesByT.get(cand.f.t);
    // regiao em volta do rosto: o rosto quase nao se move em meio segundo
    const fb = cand.f.box;
    const side = Math.max(fb.w, fb.h) * 5;
    const roi = { x: fb.x + fb.w / 2 - side / 2, y: fb.y + fb.h / 2 - side / 2, w: side, h: side };
    // a varredura rapida nao mede olhos e boca: todos os frames, inclusive o
    // da propria candidata, passam pelo detector completo aqui
    const options: { face: FaceRecord; frame: FrameResult | undefined }[] = [];
    const usablePhoto = ({ face }: (typeof options)[number]) =>
      face.expressionMeasured === true &&
      Math.abs(face.yaw) <= 35 &&
      1 - Math.max(face.expression.eyeBlinkLeft, face.expression.eyeBlinkRight) >= 0.55 &&
      face.expression.jawOpen <= 0.3;
    const scanWindow = async (from: number, to: number, skipCenter = false) => {
      for (let j = from; j <= to; j++) {
        if (skipCenter && Math.abs(j) <= k) continue;
        if (signal.aborted) throw new DOMException("cancelado", "AbortError");
        const t = cand.f.t + j * step;
        if (t < 0 || t > src.duration - 0.05) continue;
        const frame = await analyzer.analyze(t, await reader.grab(t), { roi });
        let match: FaceRecord | null = null, sim = 0.4;
        for (const face of frame.faces) {
          const s = cosine(person.centroid, face.embedding);
          if (s >= sim) { sim = s; match = face; }
        }
        if (match) options.push({ face: match, frame });
      }
    };
    await scanWindow(-k, k);
    // Se o meio segundo nao tem uma foto utilizavel, so entao expanda a
    // janela. A varredura continua completa; esse custo extra e pontual.
    if (!options.some(usablePhoto)) await scanWindow(-2 * k, 2 * k, true);
    // O detector rapido nao mede olhos/boca. Se o recorte nao achou o rosto,
    // tente o quadro completo; nunca atribua expressao perfeita ao candidato
    // rapido por seus valores padrao zerados.
    if (!options.length) {
      const frame = await analyzer.analyze(cand.f.t, await reader.grab(cand.f.t), { mode: "full" });
      const match = frame.faces
        .map((face) => ({ face, sim: cosine(person.centroid, face.embedding) }))
        .filter((item) => item.sim >= 0.4)
        .sort((a, b) => b.sim - a.sim)[0];
      if (match) options.push({ face: match.face, frame });
    }
    const acceptable = options.filter(usablePhoto);
    if (!acceptable.length) {
      done++;
      onProgress({ done, total: candidates.length });
      continue;
    }
    // Como no motor original: expressao decide apenas entre os tres quadros
    // mais nitidos da janela. Um quadro borrado nao vence so por sorrir.
    const sharpRank = (o: (typeof options)[number]) =>
      o.face.sharpness * (0.5 + 0.5 * frontalScore(o.face.yaw, o.face.pitch));
    const finalists = acceptable.sort((a, b) => sharpRank(b) - sharpRank(a)).slice(0, 3);
    const maxSharp = Math.max(...finalists.map((o) => o.face.sharpness), 1e-6);
    const pickScore = (o: (typeof finalists)[number]) => {
      const sharp = o.face.sharpness / maxSharp;
      return o.face.expressionMeasured ? 0.55 * sharp + 0.45 * expressionScore(o.face.expression) : sharp;
    };
    const chosen = finalists.reduce((a, b) => (pickScore(b) > pickScore(a) ? b : a));
    const best = chosen.face;
    bestFrame = chosen.frame;

    // postura do corpo no frame escolhido
    let posture: Pick["posture"];
    try {
      posture = await analyzer.pose(await reader.grab(best.t), best.box);
    } catch {
      posture = undefined;
    }

    // outros rostos: vem da varredura (o refinamento so olha em volta do rosto)
    const b = baseScore(best, othersOf(cand.f, framesByT.get(cand.f.t)), stats);
    const hasExpression = best.expressionMeasured === true;
    const e = hasExpression ? expressionScore(best.expression) : 0;
    const p = posture?.score ?? 0;
    const W = bestFrame?.width ?? src.width, H = bestFrame?.height ?? src.height;
    let final = hasExpression && posture?.found ? 0.4 * b + 0.3 * e + 0.3 * p
      : hasExpression ? 0.55 * b + 0.45 * e
      : posture?.found ? 0.7 * b + 0.3 * p : b;
    // foto que nao serve para arte de igreja: muito torta, curvada ou com a mao no rosto
    if (posture?.found && (posture.score < 0.35 || posture.handOverFace)) final *= 0.6;
    refined[index] = {
      t: best.t,
      face: best,
      baseScore: b,
      expressionScore: e,
      postureScore: p,
      posture,
      finalScore: final,
      crop: crop45(best.box, W, H),
      frameWidth: W,
      frameHeight: H,
    };
    done++;
    onProgress({ done, total: candidates.length });
    }
  };
  try {
    const settled = await Promise.allSettled(readers.map((_, lane) => refine(lane)));
    const failed = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed) throw failed.reason;
  } finally {
    for (const reader of readers) if (reader !== src) reader.dispose();
  }

  // 3. melhores na quantidade pedida, mantendo a distancia minima
  const rankedRefined = refined.filter((p): p is Pick => p !== null)
    .sort((a, b) => b.finalScore - a.finalScore);
  const picks: Pick[] = [];
  for (const r of rankedRefined) {
    if (picks.length >= count) break;
    if (picks.every((p) => Math.abs(p.t - r.t) >= minGap)) picks.push(r);
  }
  return picks;
}

/** Pre-visualizacao leve (JPEG) de cada foto escolhida. */
export async function makePreviews(src: VideoSource, picks: Pick[]) {
  for (const p of picks) {
    await src.seek(p.t);
    const w = 960, h = Math.round((src.height / src.width) * w);
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    c.getContext("2d")!.drawImage(src.video, 0, 0, w, h);
    p.preview = c.toDataURL("image/jpeg", 0.86);
  }
}

function toPng(c: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) =>
    c.toBlob((b) => (b ? resolve(b) : reject(new Error("png"))), "image/png")
  );
}

/** Frame inteiro em PNG, a partir do canvas do frame. */
export function fullPng(frame: HTMLCanvasElement): Promise<Blob> {
  return toPng(frame);
}

/**
 * Recorte 4:5 em PNG. O recorte foi calculado na resolucao da analise; se o
 * frame vier em resolucao maior (versao alta do YouTube), a caixa e ampliada
 * na mesma proporcao.
 */
export function cropPng(frame: HTMLCanvasElement, p: Pick): Promise<Blob> {
  const k = frame.width / p.frameWidth;
  let h = Math.min(frame.height, Math.floor((p.crop.h * k) / 5) * 5);
  let w = (h / 5) * 4;
  if (w > frame.width) {
    w = Math.floor(frame.width / 4) * 4;
    h = (w / 4) * 5;
  }
  const cx = (p.crop.x + p.crop.w / 2) * k;
  const x = Math.round(Math.max(0, Math.min(frame.width - w, cx - w / 2)));
  const y = Math.round(Math.max(0, Math.min(frame.height - h, p.crop.y * k)));
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  c.getContext("2d")!.drawImage(frame, x, y, w, h, 0, 0, w, h);
  return toPng(c);
}

export function timeLabel(t: number) {
  const s = Math.floor(t);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const mm = String(m).padStart(2, "0"), ss = String(sec).padStart(2, "0");
  return h ? `${h}h${mm}m${ss}s` : `${mm}m${ss}s`;
}

export function clockLabel(t: number) {
  const s = Math.floor(t);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
}

export function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
