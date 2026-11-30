"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import JSZip from "jszip";
import { ImportView, type ImportHandle } from "@/components/Home";
import { ResultsView } from "@/components/Results";
import { Accent, Shell, StepHero } from "@/components/Shell";
import { Button, Icon } from "@/components/ui";
import { getAnalyzer, getScanPool } from "@/lib/analyzer-client";
import { groupPeople } from "@/lib/people";
import {
  cropPng, download, fullPng, makePreviews, makeThumbs, recoverFaces, runScan, selectBest, timeLabel,
  type ScanProgress,
} from "@/lib/pipeline";
import { saveScan, deleteScan, listScans, loadScan, type ScanSummary } from "@/lib/storage";
import type { EngineInfo, Person, Pick, ScanData, ScanSettings } from "@/lib/types";
import { fileKey, VideoSource, type VideoInput } from "@/lib/video";
import { exportFrames, fetchPreview, fetchScan, importAvailable, importPreview, uploadForScan, videoIdOf, type ImportJob, type NativeScan } from "@/lib/frame-import";

type Phase = "inicio" | "varredura" | "resultado";
type Notice = { kind: "error" | "info"; text: string } | null;
type Resume = { file: VideoInput; saved: ScanData; displayName?: string } | null;

/** Varredura rapida: um quadro a cada 2 s (o refinamento olha os vizinhos). */
const SCAN_EVERY = 2;

const VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv|ogv)$/i;

function etaLabel(s: number | null) {
  if (s == null) return "calculando...";
  if (s < 60) return "menos de 1 min";
  const m = Math.round(s / 60);
  return m >= 60 ? `cerca de ${Math.floor(m / 60)} h ${m % 60} min` : `cerca de ${m} min`;
}

function supportProblem(): string | null {
  if (typeof window === "undefined") return null;
  const ok =
    typeof Worker !== "undefined" &&
    typeof OffscreenCanvas !== "undefined" &&
    typeof createImageBitmap !== "undefined" &&
    typeof indexedDB !== "undefined" &&
    typeof WebAssembly !== "undefined";
  return ok ? null : "Seu navegador não é compatível. Use o Google Chrome ou o Microsoft Edge atualizado, no computador.";
}

export default function Page() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const previewRef = useRef<HTMLCanvasElement>(null);
  const srcRef = useRef<VideoSource | null>(null);
  const scanRef = useRef<ScanData | null>(null);
  const scanAbort = useRef<AbortController | null>(null);
  const selAbort = useRef<AbortController | null>(null);
  const videoLock = useRef<Promise<unknown>>(Promise.resolve());
  const fpsRef = useRef(30);
  const importRef = useRef<ImportHandle>(null);
  /** video do YouTube em analise: as fotos saem da versao alta */
  const ytRef = useRef<{ jobId: string; title: string } | null>(null);
  /** fotos em alta ja recebidas da API, por instante (segundos) */
  const hqCache = useRef(new Map<number, HTMLCanvasElement>());
  /** busca das fotos em alta ja em andamento (comeca sozinha apos a selecao) */
  const hqPending = useRef<Promise<void> | null>(null);
  const dlAbort = useRef<AbortController | null>(null);

  const [phase, setPhase] = useState<Phase>("inicio");
  const [settings, setSettings] = useState<ScanSettings>({ interval: 1, count: 12, minGap: 6 });
  const [notice, setNotice] = useState<Notice>(null);
  const [resume, setResume] = useState<Resume>(null);
  const [fileName, setFileName] = useState("");
  const [status, setStatus] = useState("Preparando");
  const [progress, setProgress] = useState<ScanProgress | null>(null);
  const [engine, setEngine] = useState<EngineInfo | null>(null);
  const [people, setPeople] = useState<Person[]>([]);
  const [selected, setSelected] = useState(0);
  const [picks, setPicks] = useState<Pick[]>([]);
  const [selecting, setSelecting] = useState<{ done: number; total: number; label: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [recents, setRecents] = useState<ScanSummary[]>([]);
  const [ytAvailable, setYtAvailable] = useState(false);
  const [dl, setDl] = useState<{ loaded: number; total: number } | null>(null);
  /** analise rapida (app local): em que etapa esta, para a lista de etapas na tela */
  const [fast, setFast] = useState<{ kind: "youtube" | "upload"; stage: "download" | "upload" | "scan" | "people" } | null>(null);
  const refreshRecents = useCallback(() => { listScans().then(setRecents); }, []);

  useEffect(() => {
    const p = supportProblem();
    if (p) setNotice({ kind: "error", text: p });
    // Prepara tambem os leitores de varredura enquanto a pessoa escolhe o
    // arquivo (ou enquanto a previa do YouTube e baixada).
    refreshRecents();
    // Com o app local (analise rapida nativa), o navegador so refina as fotos:
    // carrega 2 leitores em vez de 3, sem disputar o processador com a varredura.
    importAvailable().then((available) => {
      setYtAvailable(available);
      if (p) return;
      getScanPool(undefined, available ? 2 : undefined).ready.then(([main]) => setEngine(main)).catch(() => {
        getAnalyzer().ready.then(setEngine).catch(() => {});
      });
    });
  }, [refreshRecents]);

  /** Garante que so uma tarefa usa o video por vez. */
  const withVideo = useCallback(<T,>(fn: () => Promise<T>): Promise<T> => {
    const run = videoLock.current.catch(() => {}).then(fn);
    videoLock.current = run.catch(() => {});
    return run;
  }, []);

  /** tempos das fotos ja mostradas por pessoa, para "buscar outras" nao repetir */
  const shownRef = useRef(new Map<number, number[]>());

  const reset = useCallback(() => {
    shownRef.current.clear();
    setFast(null);
    dlAbort.current?.abort();
    setDl(null);
    ytRef.current = null;
    hqCache.current.clear();
    scanAbort.current?.abort();
    selAbort.current?.abort();
    srcRef.current?.dispose();
    srcRef.current = null;
    scanRef.current = null;
    setPeople([]);
    setPicks([]);
    setSelecting(null);
    setProgress(null);
    setPhase("inicio");
    refreshRecents();
  }, [refreshRecents]);

  const choosePerson = useCallback(
    async (index: number, list: Person[], more = false) => {
      const src = srcRef.current, scan = scanRef.current;
      if (!src || !scan || !list[index]) return;
      const exclude = more ? shownRef.current.get(index) ?? [] : [];
      setNotice(null);
      selAbort.current?.abort();
      const ctrl = new AbortController();
      selAbort.current = ctrl;
      setSelected(index);
      setPicks([]);
      setSelecting({ done: 0, total: 0, label: "Escolhendo as melhores fotos" });
      const { client, ready } = getAnalyzer();
      try {
        // com a varredura nativa, os modelos do navegador terminam de carregar aqui
        await ready;
        let refiners = [client];
        try {
          const pool = getScanPool();
          await pool.ready;
          refiners = pool.clients.slice(0, 2);
        } catch { /* refinamento sequencial continua disponivel */ }
        const result = await withVideo(async () => {
          if (ctrl.signal.aborted) throw new DOMException("cancelado", "AbortError");
          const label = more ? "Procurando outras fotos" : "Escolhendo as melhores fotos";
          const res = await selectBest(
            src, refiners, scan, list[index], settings.count, settings.minGap, fpsRef.current,
            (p) => !ctrl.signal.aborted && setSelecting({ ...p, label }),
            ctrl.signal,
            exclude
          );
          if (!ctrl.signal.aborted) setSelecting({ done: res.length, total: res.length, label: "Preparando as imagens" });
          await makePreviews(src, res);
          return res;
        });
        if (!ctrl.signal.aborted) {
          shownRef.current.set(index, [...exclude, ...result.map((p) => p.t)]);
          setPicks(result);
          setSelecting(null);
          prefetchHq(result.map((p) => p.t));
          if (more && !result.length) {
            setNotice({
              kind: "info",
              text: "Não sobraram fotos diferentes dessa pessoa. Diminua a distância mínima ou refaça a seleção para ver as melhores de novo.",
            });
          }
        }
      } catch (e) {
        if ((e as DOMException)?.name === "AbortError") return;
        setSelecting(null);
        setNotice({ kind: "error", text: "Algo deu errado ao escolher as fotos. Recarregue a página e tente de novo." });
      }
    },
    [settings.count, settings.minGap, withVideo]
  );

  const startScan = useCallback(
    async (file: VideoInput, saved: ScanData | null, displayName?: string, native?: NativeScan) => {
      setResume(null);
      setNotice(null);
      const video = videoRef.current!;
      let src: VideoSource;
      try {
        srcRef.current?.dispose();
        src = await VideoSource.open(file, video);
        srcRef.current = src;
      } catch {
        setNotice({
          kind: "error",
          text: "Formato de vídeo não suportado. Converta para MP4 (H.264) e tente de novo. Um conversor gratuito como o HandBrake resolve.",
        });
        return;
      }

      setFileName(displayName ?? file.name);
      setDl(null);
      setPhase("varredura");
      setProgress(null);
      setStatus("Preparando a análise");
      window.scrollTo({ top: 0, behavior: "smooth" });

      const { client, ready } = getAnalyzer((m) => setStatus(m));
      // workers extras para analisar em paralelo; se algum falhar, segue so com o principal
      let scanners = [client];
      if (!native && !saved?.done) {
        try {
          setEngine(await ready);
        } catch {
          setPhase("inicio");
          setNotice({ kind: "error", text: "Não foi possível carregar os modelos de análise. Confira sua internet e recarregue a página." });
          return;
        }
        try {
          const pool = getScanPool((m) => setStatus(m));
          await pool.ready;
          scanners = pool.clients;
        } catch {
          scanners = [client];
        }
      }

      const interval = native?.interval ?? saved?.interval ?? settings.interval;
      const totalFrames = Math.floor(Math.max(0, src.duration - 0.05) / interval) + 1;
      const data: ScanData = saved ?? {
        key: fileKey(file),
        fileName: displayName ?? file.name,
        interval,
        duration: src.duration,
        width: src.width,
        height: src.height,
        nextIndex: native ? native.frames.length : 0,
        totalFrames: native ? native.frames.length : totalFrames,
        frames: native ? native.frames : [],
        done: Boolean(native),
        updatedAt: Date.now(),
      };
      scanRef.current = data;
      if (native) void saveScan(data);

      const ctrl = new AbortController();
      scanAbort.current = ctrl;
      try {
        if (!data.done) {
          setStatus("Procurando rostos no vídeo");
          const pv = previewRef.current;
          if (pv) {
            pv.width = 960;
            pv.height = Math.round((src.height / src.width) * 960);
          }
          await withVideo(() => runScan(src, scanners, data, setProgress, ctrl.signal, pv));
        }
        if (!native && !ctrl.signal.aborted && !groupPeople(data.frames).length) {
          setStatus("Tentando detecção ampliada de rostos");
          await withVideo(() => recoverFaces(src, client, data, (done, total) => {
            if (done === 0 || done === total || done % 4 === 0) {
              setStatus(`Tentando detecção ampliada de rostos · ${done}/${total}`);
            }
          }, ctrl.signal));
        }
      } catch {
        if (!ctrl.signal.aborted) {
          setPhase("inicio");
          setNotice({ kind: "error", text: "A leitura do vídeo parou no meio. Escolha o vídeo de novo para continuar de onde parou." });
          return;
        }
      }
      if (ctrl.signal.aborted) return;

      setStatus("Separando as pessoas");
      if (native) setFast((f) => (f ? { ...f, stage: "people" } : f));
      await new Promise((r) => setTimeout(r, 30));
      const found = groupPeople(data.frames);
      if (!found.length) {
        const detected = data.frames.reduce((sum, frame) => sum + frame.faces.length, 0);
        reset();
        setNotice({
          kind: "error",
          text: detected
            ? "Encontramos alguns rostos, mas nenhum apareceu com frequência suficiente para identificar uma pessoa com confiança. Tente o arquivo original em melhor qualidade."
            : "A detecção ampliada também não encontrou rostos neste vídeo. Tente o arquivo original em melhor qualidade ou um trecho em que o pregador apareça maior.",
        });
        return;
      }
      setStatus("Montando as miniaturas");
      await withVideo(async () => {
        await makeThumbs(src, found);
        fpsRef.current = await src.estimateFps();
      });
      setPeople(found);
      refreshRecents();
      setPhase("resultado");
      window.scrollTo({ top: 0 });
      choosePerson(0, found);
    },
    [settings.interval, withVideo, reset, choosePerson]
  );

  /** Mostra o andamento da tarefa da Frame API (baixar e varrer). */
  const showJob = (j: ImportJob) => {
    if (j.title && j.kind !== "upload") setFileName(j.title);
    if (j.state === "downloading") {
      setStatus("Baixando o vídeo do YouTube");
      setProgress(null);
    }
    if (j.state === "scanning") {
      setDl(null);
      setFast((f) => (f ? { ...f, stage: "scan" } : f));
      const done = j.scanProgress?.done ?? 0, total = j.scanProgress?.total ?? 0;
      setStatus("Procurando rostos no vídeo");
      if (total) setProgress({ done, total, videoSeconds: (done / total) * (j.duration ?? 0), etaSeconds: null, facesFound: 0 });
    }
  };

  /** Busca as fotos em alta assim que a selecao termina (o download fica instantaneo). */
  const prefetchHq = (times: number[]) => {
    const yt = ytRef.current;
    if (!yt) return;
    const wanted = [...new Set(times)].filter((t) => !hqCache.current.has(t)).slice(0, 30);
    if (!wanted.length) return;
    const run = exportFrames(yt.jobId, wanted, () => {})
      .then(({ frames }) => { for (const [t, c] of frames) hqCache.current.set(t, c); })
      .catch((e) => console.warn("[alta] busca antecipada falhou:", e))
      .finally(() => { if (hqPending.current === run) hqPending.current = null; });
    hqPending.current = run;
  };

  const onFile = useCallback(
    async (file: VideoInput, displayName?: string, native?: NativeScan) => {
      setNotice(null);
      if (!displayName) ytRef.current = null;
      if (!file.type.startsWith("video/") && !VIDEO_EXT.test(file.name)) {
        setNotice({ kind: "error", text: "Esse arquivo não é um vídeo. Escolha um arquivo MP4, MOV ou WebM." });
        return;
      }
      if (native) {
        startScan(file, null, displayName, native);
        return;
      }
      const saved = await loadScan(fileKey(file));
      if (saved && saved.frames.length > 0) {
        setResume({ file, saved, displayName });
        return;
      }
      // App no computador: a varredura rapida (nativa) faz em segundos o que o
      // navegador levaria minutos. Se falhar, o navegador assume.
      if (ytAvailable && file instanceof File) {
        const ctrl = new AbortController();
        dlAbort.current = ctrl;
        setFileName(file.name);
        setProgress(null);
        setDl(null);
        setPhase("varredura");
        setFast({ kind: "upload", stage: "upload" });
        setStatus("Abrindo o vídeo");
        try {
          const job = await uploadForScan(file, SCAN_EVERY, (j) => showJob(j), ctrl.signal);
          const scan = await fetchScan(job);
          if (ctrl.signal.aborted) return;
          console.info(`[rapida] ${scan.frames.length} quadros em ${job.scanSeconds ?? "?"} s`);
          startScan(file, null, undefined, scan);
          return;
        } catch (e) {
          if (ctrl.signal.aborted || (e as DOMException)?.name === "AbortError") return;
          console.warn("[rapida] indisponivel, analisando no navegador:", e);
          setFast(null);
        }
      }
      startScan(file, null, displayName);
    },
    [startScan, ytAvailable]
  );

  /**
   * Link do YouTube: a Frame API baixa a versao leve (ate 360p); o navegador
   * recebe o MP4 direto dela e segue o mesmo fluxo do upload.
   */
  const onYouTube = useCallback(
    async (link: string) => {
      setNotice(null);
      const ctrl = new AbortController();
      dlAbort.current = ctrl;
      setFileName("Vídeo do YouTube");
      setProgress(null);
      setDl({ loaded: 0, total: 0 });
      setStatus("Preparando a importação");
      setFast({ kind: "youtube", stage: "download" });
      setPhase("varredura");
      window.scrollTo({ top: 0, behavior: "smooth" });
      const t0 = performance.now();
      try {
        const job = await importPreview(link, (j) => showJob(j), ctrl.signal, SCAN_EVERY);
        if (ctrl.signal.aborted) return;
        setStatus("Abrindo a prévia");
        const file = fetchPreview(job, videoIdOf(link) ?? job.id);
        const scan = job.scanUrl ? await fetchScan(job).catch(() => undefined) : undefined;
        console.info(`[import] prévia pronta em ${((performance.now() - t0) / 1000).toFixed(1)} s`);
        const title = job.title || "Vídeo do YouTube";
        ytRef.current = { jobId: job.id, title };
        hqCache.current.clear();
        setDl(null);
        await onFile(file, title, scan);
      } catch (e) {
        if (ctrl.signal.aborted || (e as DOMException)?.name === "AbortError") return;
        setDl(null);
        setPhase("inicio");
        setNotice({ kind: "error", text: (e as Error).message || "Não deu para importar esse vídeo. Use o upload do arquivo." });
      }
    },
    [onFile]
  );

  const onRecent = (r: ScanSummary) => {
    reset();
    setNotice({
      kind: "info",
      text: `Para abrir "${r.fileName}", escolha o mesmo arquivo de novo. A análise salva ${r.done ? "abre na hora" : "continua de onde parou"}.`,
    });
    setTimeout(() => importRef.current?.openPicker(), 50);
  };

  const cancelScan = () => {
    setFast(null);
    if (dl) {
      dlAbort.current?.abort();
      setDl(null);
      setPhase("inicio");
      return;
    }
    scanAbort.current?.abort();
    srcRef.current?.dispose();
    srcRef.current = null;
    setPhase("inicio");
    refreshRecents();
    setNotice({
      kind: "info",
      text: "Análise pausada. O progresso ficou salvo: escolha o mesmo vídeo de novo para continuar de onde parou.",
    });
  };

  const baseName = (p: Pick) => `pregador_${timeLabel(p.t)}`;

  /**
   * Frame para baixar. Vindo do YouTube, as fotos saem da versao alta: na
   * primeira vez, um unico pedido exporta todas as fotos da lista (a API baixa
   * ate 1080p uma vez e extrai os PNGs com FFmpeg). Vindo de arquivo, sai do
   * proprio arquivo.
   */
  const frameFor = async (p: Pick): Promise<HTMLCanvasElement> => {
    const yt = ytRef.current;
    if (!yt) return srcRef.current!.canvasAt(p.t);
    if (hqPending.current) {
      setNotice({ kind: "info", text: "Terminando de buscar as fotos em alta qualidade..." });
      await hqPending.current;
      setNotice(null);
    }
    const hit = hqCache.current.get(p.t);
    if (hit) return hit;
    const wanted = [...new Set([...picks.map((x) => x.t), p.t])].filter((t) => !hqCache.current.has(t)).slice(0, 30);
    if (!wanted.includes(p.t)) wanted[wanted.length - 1] = p.t;
    setNotice({ kind: "info", text: `Buscando ${wanted.length} fotos em alta qualidade...` });
    const t0 = performance.now();
    const { frames, source } = await exportFrames(yt.jobId, wanted, (j) => {
      if (j.state === "exporting") setNotice({ kind: "info", text: `Preparando ${wanted.length} fotos em alta qualidade no servidor...` });
    });
    console.info(`[import] ${frames.size} fotos exportadas em ${((performance.now() - t0) / 1000).toFixed(1)} s`);
    for (const [t, c] of frames) hqCache.current.set(t, c);
    const h = source?.height ?? 0;
    setNotice({
      kind: "info",
      text: h >= 1080 ? `Fotos em ${h}p.` : `Fotos em ${h}p, a maior resolução disponível desse vídeo (até 1080p).`,
    });
    const c = hqCache.current.get(p.t);
    if (!c) throw new Error("A foto em alta não chegou. Tente de novo.");
    return c;
  };

  const failDownload = (e: unknown) =>
    setNotice({ kind: "error", text: (e as Error)?.message || "Não deu para baixar essa foto. Tente de novo." });

  const onFull = (p: Pick) =>
    withVideo(async () => {
      setBusy("full");
      try { download(await fullPng(await frameFor(p)), `${baseName(p)}.png`); }
      catch (e) { failDownload(e); }
      finally { setBusy(null); }
    });

  const onCrop = (p: Pick) =>
    withVideo(async () => {
      setBusy("crop");
      try { download(await cropPng(await frameFor(p), p), `${baseName(p)}_4x5.png`); }
      catch (e) { failDownload(e); }
      finally { setBusy(null); }
    });

  const onZip = () =>
    withVideo(async () => {
      setBusy("zip");
      try {
        const zip = new JSZip();
        const full = zip.folder("frame-inteiro")!;
        const crop = zip.folder("recorte-4x5")!;
        for (const p of picks) {
          const frame = await frameFor(p);
          full.file(`${baseName(p)}.png`, await fullPng(frame));
          crop.file(`${baseName(p)}_4x5.png`, await cropPng(frame, p));
        }
        const blob = await zip.generateAsync({ type: "blob", compression: "STORE" });
        const stem = fileName.replace(/\.[^.]+$/, "").replace(/[^\w\- ]+/g, "").trim().slice(0, 60) || "pregacao";
        download(blob, `frames_${stem}.zip`);
      } catch {
        setNotice({ kind: "error", text: "Não deu para montar o zip. Baixe as fotos uma a uma ou tente de novo." });
      } finally {
        setBusy(null);
      }
    });

  const pct = dl ? (dl.total ? (dl.loaded / dl.total) * 100 : 0) : progress ? (progress.done / progress.total) * 100 : 0;
  const durMin = srcRef.current ? srcRef.current.duration / 60 : 0;

  const etaText = progress?.etaSeconds != null ? etaLabel(progress.etaSeconds).replace("cerca de ", "") : "calculando";

  return (
    <>
      <Shell recents={recents} onRecent={onRecent} onHome={reset} showRecents={phase === "inicio"}>
        {phase === "inicio" && (
          <ImportView ref={importRef} onFile={(f) => onFile(f)} notice={notice} settings={settings} onSettings={setSettings} onYouTube={ytAvailable ? onYouTube : undefined} />
        )}

        {/* ANALISE: fica montada para o canvas da previa existir durante a varredura */}
        <div className={phase === "varredura" ? "" : "hidden"}>
          <StepHero
            step={1}
            title={<>Analisando <Accent>o vídeo</Accent></>}
            subtitle={
              fast
                ? "Leva cerca de 30 segundos. Pode deixar esta aba aberta."
                : <>Pode deixar rodando. Faltam <strong className="font-semibold text-ink">{etaText}</strong>. O progresso é salvo sozinho.</>
            }
            actions={
              <Button variant="outline" onClick={cancelScan}>
                {fast ? "Cancelar" : "Pausar análise"}
              </Button>
            }
          />

          {fast ? (
            <ol className="mt-10 max-w-[560px] space-y-3" aria-live="polite">
              {(fast.kind === "youtube"
                ? [["download", "Baixando o vídeo do YouTube"], ["scan", "Procurando o pregador no vídeo"], ["people", "Separando as pessoas e escolhendo as fotos"]]
                : [["upload", "Abrindo o arquivo"], ["scan", "Procurando o pregador no vídeo"], ["people", "Separando as pessoas e escolhendo as fotos"]]
              ).map(([key, label], i, all) => {
                const current = all.findIndex(([k]) => k === fast.stage);
                const state = i < current ? "done" : i === current ? "now" : "next";
                return (
                  <li key={key} className="flex items-center gap-4 rounded-[14px] bg-surface p-4 shadow-[var(--shadow-card)]">
                    <span
                      className={`grid h-8 w-8 shrink-0 place-items-center rounded-full text-[14px] font-semibold ${
                        state === "done" ? "bg-blue text-white" : state === "now" ? "border-2 border-blue text-blue" : "border border-hairline text-ink-3"
                      }`}
                    >
                      {state === "done" ? <Icon name="check" className="h-4 w-4" /> : i + 1}
                    </span>
                    <span className={`flex-1 text-[17px] ${state === "next" ? "text-ink-3" : "text-ink"}`}>{label}</span>
                    {state === "now" && key === "scan" && progress && (
                      <span className="text-[15px] font-semibold tabular-nums text-blue">{Math.floor(pct)}%</span>
                    )}
                    {state === "now" && !(key === "scan" && progress) && (
                      <span className="h-4 w-4 animate-spin rounded-full border-2 border-blue border-t-transparent" aria-hidden />
                    )}
                  </li>
                );
              })}
            </ol>
          ) : (
            <>
          <div className="mt-10 flex flex-wrap items-end gap-x-10 gap-y-4">
            <p className="title text-[96px] tabular-nums text-ink" aria-live="polite">{Math.floor(pct)}%</p>
            <dl className="mb-3 grid grid-cols-3 gap-x-8 text-[14px]">
              <div>
                <dt className="text-ink-2">Minutos</dt>
                <dd className="text-[17px] font-semibold tabular-nums">{Math.floor((progress?.videoSeconds ?? 0) / 60)} de {Math.ceil(durMin)}</dd>
              </div>
              <div>
                <dt className="text-ink-2">Rostos</dt>
                <dd className="text-[17px] font-semibold tabular-nums">{progress?.facesFound ?? 0}</dd>
              </div>
              <div>
                <dt className="text-ink-2">Usando</dt>
                <dd className="text-[17px] font-semibold">{engine ? (engine.landmarker === "GPU" ? "Placa de vídeo" : "Processador") : "..."}</dd>
              </div>
            </dl>
          </div>
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-fill">
            <div className="h-full rounded-full bg-blue transition-[width] duration-300" style={{ width: `${Math.max(1, pct)}%` }} />
          </div>
          <p className="mt-2 truncate text-[13px] text-ink-2">{status} · {fileName}</p>
            </>
          )}
          {fast && <p className="mt-4 truncate text-[13px] text-ink-2">{fileName}</p>}

          <div className={`${fast ? "hidden" : "grid"} mt-8 aspect-video w-full max-w-[880px] place-items-center overflow-hidden rounded-[18px] bg-ink shadow-[var(--shadow-card)]`}>
            <canvas ref={previewRef} className="max-h-full max-w-full" aria-label="Quadro sendo analisado" />
          </div>
        </div>

        {phase === "resultado" && (
          <>
            {notice && (
              <div role="alert" className="mt-6 rounded-[12px] bg-[#e8f2fd] px-5 py-4 text-[15px] text-ink">{notice.text}</div>
            )}
            <ResultsView
              people={people}
              selected={selected}
              onSelect={(i) => i !== selected && choosePerson(i, people)}
              picks={picks}
              selecting={selecting}
              busy={busy}
              onFull={onFull}
              onCrop={onCrop}
              onZip={onZip}
              onMore={() => choosePerson(selected, people, true)}
              onRedo={() => choosePerson(selected, people)}
              settings={settings}
              onSettings={setSettings}
            />
          </>
        )}
      </Shell>

      {/* O video fica sempre oculto: com ele visivel, o Chrome as vezes entrega
          o quadro anterior logo depois de um seek. */}
      <video ref={videoRef} className="hidden" muted playsInline aria-hidden />

      {/* RETOMAR: dialogo no estilo de alerta do macOS */}
      {resume && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-labelledby="retomar-titulo">
          <div className="rise w-full max-w-[420px] rounded-[18px] bg-surface p-7 shadow-[0_20px_60px_rgba(0,0,0,0.25)]">
            <h2 id="retomar-titulo" className="headline text-[24px]">
              {resume.saved.done ? "Esse vídeo já foi analisado." : "Continuar a análise?"}
            </h2>
            <p className="mt-2 text-[17px] text-ink-2">
              {resume.saved.done
                ? "Dá para abrir o resultado salvo na hora, ou analisar tudo de novo."
                : `A análise parou em ${Math.floor((resume.saved.nextIndex / resume.saved.totalFrames) * 100)}%. Dá para continuar de onde parou.`}
            </p>
            <div className="mt-7 flex flex-col gap-2">
              <Button onClick={() => startScan(resume.file, resume.saved, resume.displayName)}>
                {resume.saved.done ? "Abrir resultado" : "Continuar"}
              </Button>
              <Button
                variant="outline"
                onClick={async () => {
                  const f = resume.file;
                  await deleteScan(resume.saved.key);
                  startScan(f, null, resume.displayName);
                }}
              >
                Começar do zero
              </Button>
              <Button variant="quiet" onClick={() => setResume(null)}>Cancelar</Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

