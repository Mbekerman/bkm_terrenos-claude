// Reunião no Google Agenda (pedido do Moises, 3/dez/2026): depois de gravar a reunião, a ficha pede ao serviço
// services/drive (rota /drive/agenda, pelo Caddy) que leve a fila do banco ao Google: cria, atualiza ou cancela o evento
// na agenda de quem marcou, convida os participantes com e-mail e, na online, gera o Meet. O que o Google respondeu
// (ou o erro) fica gravado na reunião pelo próprio serviço.
import { supabase } from './supabase';

export interface RespAgenda { ok: boolean; meet_link?: string | null; erro?: string }

export async function levarAgenda(reuniaoId: string): Promise<RespAgenda> {
  try {
    const { data } = await supabase.auth.getSession();
    const token = data.session?.access_token;
    if (!token) return { ok: false, erro: 'Entre no sistema.' };
    const r = await fetch('/drive/agenda', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ reuniao_id: reuniaoId, origem: location.origin }), signal: AbortSignal.timeout(60_000) });
    const j = await r.json().catch(() => null);
    if (!r.ok) return { ok: false, erro: j?.error ?? (r.status === 502 || r.status === 404 ? 'O serviço do Google Agenda não está ligado neste ambiente.' : `Erro ${r.status}`) };
    return { ok: true, meet_link: j?.meet_link ?? null };
  } catch {
    return { ok: false, erro: 'O Google Agenda não respondeu.' };
  }
}

// Volta do Google ao abrir a ficha (pedido do Moises, 3/dez/2026): remarcação, cancelamento e respostas dos convidados.
// Uma vez por minuto por terreno, no máximo; nunca falha para quem chama. Devolve se algo mudou.
const ultima = new Map<string, number>();
export async function conferirAgenda(terrenoId: string): Promise<boolean> {
  if (Date.now() - (ultima.get(terrenoId) ?? 0) < 60_000) return false;
  ultima.set(terrenoId, Date.now());
  try {
    const { data } = await supabase.auth.getSession();
    const token = data.session?.access_token;
    if (!token) return false;
    const r = await fetch('/drive/agenda/conferir', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ terreno_id: terrenoId }), signal: AbortSignal.timeout(60_000) });
    if (!r.ok) return false;
    const j = await r.json().catch(() => null);
    return !!(j && (j.remarcadas || j.canceladas || j.respostas));
  } catch { return false; }
}
