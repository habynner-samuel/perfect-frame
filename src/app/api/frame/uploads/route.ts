import { importEnabled, signedUrl } from "@/server/frame-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Link assinado para o navegador mandar o video do computador direto para a
 * analise rapida do app local (127.0.0.1). O arquivo nao passa pelo Next.
 */
export function GET() {
  if (!importEnabled()) return Response.json({ error: "Análise rápida desativada." }, { status: 404 });
  return Response.json({ url: signedUrl("/uploads") }, { headers: { "Cache-Control": "no-store" } });
}
