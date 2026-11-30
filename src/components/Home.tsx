"use client";
import { forwardRef, useImperativeHandle, useRef, useState } from "react";
import type { ScanSettings } from "@/lib/types";
import { Accent, Disclosure, StepHero } from "./Shell";
import { Button, Card, Icon, Segmented, Slider } from "./ui";

export interface ImportHandle {
  openPicker: () => void;
}

/** Etapa 1: escolher o video. */
export const ImportView = forwardRef<ImportHandle, {
  onFile: (f: File) => void;
  notice: { kind: "error" | "info"; text: string } | null;
  settings: ScanSettings;
  onSettings: (s: ScanSettings) => void;
  /** so aparece quando o ajudante local do YouTube esta rodando */
  onYouTube?: (link: string) => void;
}>(function ImportView({ onFile, notice, settings, onSettings, onYouTube }, ref) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const [link, setLink] = useState("");
  const open = () => input.current?.click();
  useImperativeHandle(ref, () => ({ openPicker: open }));
  const pick = (files: FileList | null) => {
    const f = files?.[0];
    if (f) onFile(f);
  };

  return (
    <>
      <StepHero
        step={0}
        title={<>Escolha o vídeo <Accent>da pregação</Accent></>}
        subtitle={
          onYouTube
            ? "Cole o link do YouTube ou use o arquivo do computador. Em cerca de 30 segundos o pregador aparece com as melhores fotos."
            : "Use o arquivo do vídeo do culto. O site encontra o pregador e separa as fotos com a melhor pose."
        }
      />

      {notice && (
        <div
          role={notice.kind === "error" ? "alert" : "status"}
          className={`mt-8 rounded-[12px] px-5 py-4 text-[15px] ${notice.kind === "error" ? "bg-[#fff0f0] text-red" : "bg-[#e8f2fd] text-ink"}`}
        >
          {notice.text}
        </div>
      )}

      {/* Duas formas de comecar, com o mesmo peso: escolha uma */}
      <div className={`mt-10 grid gap-4 ${onYouTube ? "md:grid-cols-2" : ""}`}>
        {onYouTube && (
          <Card className="flex flex-col p-6">
            <form
              className="flex flex-1 flex-col"
              onSubmit={(e) => {
                e.preventDefault();
                if (link.trim()) onYouTube(link.trim());
              }}
            >
              <p className="kicker text-blue">Opção 1</p>
              <label htmlFor="link-youtube" className="mt-2 block text-[21px] font-semibold leading-tight">Link do YouTube</label>
              <p className="mt-1 text-[14px] text-ink-2">
                Analisa uma versão leve e baixa as fotos escolhidas em alta qualidade (até 1080p).
              </p>
              <div className="mt-auto pt-6">
                <input
                  id="link-youtube"
                  type="url"
                  inputMode="url"
                  placeholder="Cole o link aqui"
                  value={link}
                  onChange={(e) => setLink(e.target.value)}
                  className="h-11 w-full rounded-[12px] border border-hairline bg-surface px-4 text-[17px] text-ink placeholder:text-ink-3 focus:border-blue focus:outline-none"
                />
                <Button type="submit" className="mt-3 w-full" disabled={!link.trim()}>
                  Analisar o vídeo
                </Button>
              </div>
            </form>
          </Card>
        )}

        <Card className="flex flex-col p-6">
          {onYouTube && <p className="kicker text-blue">Opção 2</p>}
          <p className={`${onYouTube ? "mt-2" : ""} text-[21px] font-semibold leading-tight`}>Arquivo do computador</p>
          <p className="mt-1 text-[14px] text-ink-2">MP4, MOV ou WebM. Pode ser o culto inteiro. O vídeo não sai do seu computador.</p>
          <div
            onDragOver={(e) => { e.preventDefault(); setOver(true); }}
            onDragLeave={() => setOver(false)}
            onDrop={(e) => { e.preventDefault(); setOver(false); pick(e.dataTransfer.files); }}
            onClick={open}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && open()}
            aria-label="Área para soltar o vídeo"
            className={`mt-6 flex min-h-[120px] flex-1 cursor-pointer flex-col items-center justify-center rounded-[14px] border-2 border-dashed px-6 text-center transition-colors duration-200 ${
              over ? "border-blue bg-[#e8f2fd]" : "border-hairline hover:border-ink-3"
            }`}
          >
            <Icon name="upload" className="h-6 w-6 text-ink-3" />
            <p className="mt-2 text-[15px] font-semibold">Solte o vídeo aqui</p>
            <p className="text-[13px] text-ink-2">ou clique para escolher</p>
          </div>
        </Card>
      </div>
      <input
        ref={input}
        type="file"
        accept="video/*,.mp4,.mov,.m4v,.webm,.mkv"
        className="hidden"
        onChange={(e) => { pick(e.target.files); e.target.value = ""; }}
      />

      <div className="mt-4">
        <Disclosure title="Ajustes" hint="Opcional. Quantas fotos você quer e a distância entre elas.">
          <SettingsFields settings={settings} onSettings={onSettings} showInterval={!onYouTube} />
        </Disclosure>
      </div>

      <section className="mt-16">
        <h2 className="text-[17px] font-semibold">Como funciona</h2>
        <ol className="mt-4 grid gap-3 md:grid-cols-3">
          {[
            ["Encontra os rostos", "Olha o vídeo inteiro e acha todas as pessoas."],
            ["Marca o pregador", "Quem mais aparece em destaque já vem selecionado."],
            ["Separa as melhores", "Nítidas, de frente, eretas e de olhos abertos. Em PNG e no recorte 4:5."],
          ].map(([t, d], i) => (
            <Card key={t} className="flex gap-4 p-5">
              <span className="title text-[32px] text-blue">{i + 1}</span>
              <span>
                <span className="block text-[15px] font-semibold">{t}</span>
                <span className="mt-1 block text-[14px] text-ink-2">{d}</span>
              </span>
            </Card>
          ))}
        </ol>
      </section>
    </>
  );
});

const INTERVALS = [0.5, 1, 2, 3];

/** Campos de ajuste. `showInterval` some depois da analise (nao muda mais nada). */
export function SettingsFields({
  settings,
  onSettings,
  showInterval = true,
}: {
  settings: ScanSettings;
  onSettings: (s: ScanSettings) => void;
  showInterval?: boolean;
}) {
  return (
    <div className={`grid gap-8 ${showInterval ? "md:grid-cols-3" : "md:grid-cols-2"}`}>
      {showInterval && (
        <div>
          <Segmented
            label="Olhar um quadro a cada"
            options={INTERVALS}
            value={settings.interval}
            onChange={(interval) => onSettings({ ...settings, interval })}
            format={(v) => `${String(v).replace(".", ",")} s`}
          />
          <p className="mt-2 text-[12px] leading-[1.33] text-ink-2">Menor fica mais preciso e demora mais.</p>
        </div>
      )}
      <Slider label="Quantidade de fotos" value={settings.count} min={4} max={30} unit="fotos" onChange={(count) => onSettings({ ...settings, count })} />
      <Slider label="Distância mínima entre fotos" value={settings.minGap} min={2} max={30} unit="s" onChange={(minGap) => onSettings({ ...settings, minGap })} />
    </div>
  );
}
