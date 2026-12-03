// Serviço das pastas do Drive do BKM Terrenos (Cloud Run, serviço terrenos-drive).
//
// Para cada terreno, uma pasta dentro de cada pasta da pasta-mãe (DRIVE_PASTA_RAIZ, hoje
// "DI › 01) Novos Negócios"), com o nome de src/nome.js. O front chama por /drive no mesmo
// endereço do sistema (o Caddy repassa para cá) com o login do Supabase de quem edita; o
// serviço lê o terreno e grava o id das pastas com esse mesmo login (app.drive_terreno,
// app.registrar_pasta_drive: só quem edita). O Drive é usado com a conta de serviço do
// próprio Cloud Run. Nunca apaga nem move pasta; só cria e renomeia.
//
//   GET  /drive/saude
//   POST /drive/sincronizar { terreno_id }  → cria as que faltam e renomeia as desatualizadas
//   POST /drive/agenda { reuniao_id, origem? } → leva a reunião ao Google Agenda (src/agenda.js)
//   POST /drive/agenda/conferir { terreno_id } → traz do Google remarcação, cancelamento e respostas
//
// Depois de cada sincronização, de 10 em 10 minutos no máximo, confere se algum terreno que
// a pessoa edita está sem pasta em alguma pasta-modelo (terreno antigo, pasta-modelo nova) e
// cria em segundo plano.

import http from 'node:http';
import { nomePasta } from './nome.js';
import { pastasModelo, ler, acharPorTerreno, criar, renomear, ErroDrive } from './drive.js';
import { aplicar, lerEvento, comparar, ErroAgenda } from './agenda.js';

const SUPABASE_URL = (process.env.SUPABASE_URL ?? '').replace(/\/$/, '');
const SUPABASE_KEY = process.env.SUPABASE_KEY ?? '';
const RAIZ = process.env.DRIVE_PASTA_RAIZ ?? '';

class ErroPedido extends Error { constructor(status, code, msg) { super(msg); this.status = status; this.code = code; } }

async function rest(token, caminho, init = {}) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${caminho}`, {
    ...init,
    headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${token}`, 'Accept-Profile': 'app', 'Content-Profile': 'app', 'Content-Type': 'application/json', ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(20_000),
  }).catch(() => { throw new ErroPedido(503, 'BANCO_FORA', 'O serviço do Drive não conseguiu falar com o banco.'); });
  const txt = await r.text();
  const corpo = txt ? JSON.parse(txt) : null;
  if (!r.ok) throw new ErroPedido(r.status === 401 ? 401 : r.status === 403 ? 403 : 400, 'BANCO', corpo?.message ?? `Banco respondeu ${r.status}`);
  return corpo;
}

/** confere o login no Supabase antes de qualquer coisa (o banco confere de novo em cada função) */
async function conferirLogin(token) {
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) })
    .catch(() => { throw new ErroPedido(503, 'BANCO_FORA', 'O serviço do Drive não conseguiu falar com o banco.'); });
  if (!r.ok) throw new ErroPedido(401, 'SEM_LOGIN', 'Entre no sistema.');
  const u = await r.json().catch(() => null);
  if (!u?.id) throw new ErroPedido(401, 'SEM_LOGIN', 'Entre no sistema.');
}

const ehId = (x) => /^[0-9a-f-]{36}$/i.test(String(x ?? ''));

// pastas-modelo guardadas por 1 minuto (uma listagem a cada sincronização seria à toa)
let modelo = null;
async function modelos() {
  if (modelo && Date.now() - modelo.em < 60_000) return modelo.l;
  modelo = { l: await pastasModelo(RAIZ), em: Date.now() };
  return modelo.l;
}

// um terreno por vez (dois pedidos juntos do mesmo terreno não criam pasta dobrada)
const travas = new Map();
function travado(id, f) {
  const antes = travas.get(id) ?? Promise.resolve();
  const p = antes.catch(() => {}).then(f);
  travas.set(id, p);
  p.finally(() => { if (travas.get(id) === p) travas.delete(id); }).catch(() => {});
  return p;
}

async function sincronizar(token, terrenoId) {
  return travado(terrenoId, async () => {
    const t = await rest(token, 'rpc/drive_terreno', { method: 'POST', body: JSON.stringify({ p_terreno: terrenoId }) });
    if (t.excluido) return { nome: null, criadas: 0, renomeadas: 0 };
    const nome = nomePasta(t);
    let criadas = 0, renomeadas = 0;
    for (const m of await modelos()) {
      const salva = t.pastas.find((p) => p.pasta_mae_id === m.id);
      let pasta = null;
      if (salva) {
        const f = await ler(salva.pasta_id);
        if (f && !f.trashed && (f.parents ?? []).includes(m.id)) pasta = f;
      }
      if (!pasta) pasta = await acharPorTerreno(m.id, t.id);
      if (!pasta) { pasta = await criar(m.id, nome, t.id, t.codigo); criadas++; }
      else if (pasta.name !== nome) { pasta = await renomear(pasta.id, nome); renomeadas++; }
      if (!salva || salva.pasta_id !== pasta.id || salva.nome !== pasta.name) {
        await rest(token, 'rpc/registrar_pasta_drive', { method: 'POST', body: JSON.stringify({ p_terreno: t.id, p_pasta_mae: m.id, p_pasta_mae_nome: m.name, p_pasta: pasta.id, p_nome: pasta.name }) });
      }
    }
    return { nome, criadas, renomeadas };
  });
}

// terrenos sem pasta em alguma pasta-modelo (antigos, ou pasta-modelo nova no Drive)
let ultimaVarredura = 0, varrendo = false;
async function varrer(token) {
  if (varrendo || Date.now() - ultimaVarredura < 600_000) return;
  varrendo = true; ultimaVarredura = Date.now();
  try {
    const ms = (await modelos()).map((m) => m.id);
    const ts = await rest(token, 'terrenos?select=id&excluido_em=is.null&limit=5000');
    const ps = await rest(token, 'terreno_pastas_drive?select=terreno_id,pasta_mae_id&limit=50000');
    const tem = new Set(ps.map((p) => p.terreno_id + '|' + p.pasta_mae_id));
    const faltam = ts.filter((t) => ms.some((m) => !tem.has(t.id + '|' + m))).slice(0, 300);
    for (const t of faltam) {
      try { await sincronizar(token, t.id); }
      catch (e) { console.warn(`drive varredura erro ${e?.code ?? e?.name ?? 'Erro'}`); if (e?.status === 401) break; }
    }
  } catch (e) { console.warn(`drive varredura erro ${e?.code ?? e?.name ?? 'Erro'}`); }
  finally { varrendo = false; }
}

// Reunião no Google Agenda: lê o que a fila pede, aplica no Google e grava a resposta (ou o erro)
// com o login de quem pediu (app.agenda_pedido, app.agenda_registrar: só quem edita o terreno).
const ORIGENS = /^https:\/\/terrenos-web(-dev)?-\d+\.southamerica-east1\.run\.app$/;
async function agenda(token, reuniaoId, origem) {
  return travado('agenda:' + reuniaoId, async () => {
    const p = await rest(token, 'rpc/agenda_pedido', { method: 'POST', body: JSON.stringify({ p_reuniao: reuniaoId }) });
    if (!p) return { situacao: 'sincronizada' };
    try {
      const r = await aplicar(p, ORIGENS.test(origem ?? '') ? origem : null);
      await rest(token, 'rpc/agenda_registrar', { method: 'POST', body: JSON.stringify({ p_reuniao: reuniaoId, p_evento_id: r.evento_id, p_evento_link: r.evento_link, p_meet_link: r.meet_link }) });
      return { situacao: 'sincronizada', acao: p.acao, meet_link: r.meet_link };
    } catch (e) {
      if (!(e instanceof ErroAgenda)) throw e;
      await rest(token, 'rpc/agenda_registrar', { method: 'POST', body: JSON.stringify({ p_reuniao: reuniaoId, p_evento_id: null, p_erro: e.message }) }).catch(() => {});
      throw e;
    }
  });
}

// Volta do Google ao abrir a ficha (decisão do Moises, 3/dez/2026: sem busca periódica e sem chave do
// banco): para cada reunião agendada do terreno já no Google, lê o evento na agenda do organizador e
// traz de volta remarcação, cancelamento e respostas (app.agenda_conferir_terreno, app.agenda_trazer:
// só quem edita o terreno; mudança da ficha ainda na fila não é conferida, vale a ficha).
async function conferir(token, terrenoId) {
  return travado('conferir:' + terrenoId, async () => {
    const lista = (await rest(token, 'rpc/agenda_conferir_terreno', { method: 'POST', body: JSON.stringify({ p_terreno: terrenoId }) })) ?? [];
    const res = { conferidas: 0, remarcadas: 0, canceladas: 0, respostas: 0, erros: 0 };
    for (const r of lista) {
      try {
        const ev = await lerEvento(r.organizador, r.evento_id);
        res.conferidas++;
        const c = comparar(r, ev ?? { status: 'cancelled' });
        if (!c.mudou && !c.respostas.length) continue;
        await rest(token, 'rpc/agenda_trazer', { method: 'POST', body: JSON.stringify({ p_reuniao: r.reuniao_id, p_inicio: c.mudou?.inicio ?? null,
          p_duracao_min: c.mudou?.duracao_min ?? null, p_cancelado: !!c.mudou?.cancelado, p_respostas: c.respostas }) });
        if (c.mudou?.cancelado) res.canceladas++; else if (c.mudou) res.remarcadas++;
        res.respostas += c.respostas.length;
      } catch (e) { res.erros++; console.warn(`agenda conferir erro ${e?.code ?? e?.name ?? 'Erro'}`); }
    }
    return res;
  });
}

function lerCorpo(req) {
  return new Promise((ok, falha) => {
    let s = '';
    req.on('data', (c) => { s += c; if (s.length > 4096) { falha(new ErroPedido(413, 'GRANDE', 'Pedido grande demais.')); req.destroy(); } });
    req.on('end', () => { try { ok(s ? JSON.parse(s) : {}); } catch { falha(new ErroPedido(400, 'PEDIDO', 'JSON inválido.')); } });
    req.on('error', falha);
  });
}

const json = (res, status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };

const servidor = http.createServer(async (req, res) => {
  const caminho = new URL(req.url ?? '/', 'http://x').pathname.replace(/^\/drive/, '');
  try {
    if (req.method === 'GET' && caminho === '/saude') return json(res, 200, { ok: true, raiz: !!RAIZ, banco: !!(SUPABASE_URL && SUPABASE_KEY) });
    if (req.method !== 'POST' || !['/sincronizar', '/agenda', '/agenda/conferir'].includes(caminho)) return json(res, 404, { code: 'ROTA', error: 'Não encontrado.' });
    if (!SUPABASE_URL || !SUPABASE_KEY) throw new ErroPedido(503, 'CONFIG', 'Serviço sem SUPABASE_URL ou SUPABASE_KEY.');
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (!token) throw new ErroPedido(401, 'SEM_LOGIN', 'Entre no sistema.');
    await conferirLogin(token);
    const corpo = await lerCorpo(req);
    if (caminho === '/agenda/conferir') {
      if (!ehId(corpo?.terreno_id)) throw new ErroPedido(400, 'PEDIDO', 'Terreno inválido.');
      return json(res, 200, await conferir(token, corpo.terreno_id));
    }
    if (caminho === '/agenda') {
      if (!ehId(corpo?.reuniao_id)) throw new ErroPedido(400, 'PEDIDO', 'Reunião inválida.');
      return json(res, 200, await agenda(token, corpo.reuniao_id, typeof corpo.origem === 'string' ? corpo.origem : null));
    }
    if (!RAIZ) throw new ErroPedido(503, 'CONFIG', 'Serviço sem DRIVE_PASTA_RAIZ.');
    if (!ehId(corpo?.terreno_id)) throw new ErroPedido(400, 'PEDIDO', 'Terreno inválido.');
    const r = await sincronizar(token, corpo.terreno_id);
    void varrer(token);
    return json(res, 200, r);
  } catch (e) {
    const conhecido = e instanceof ErroPedido || e instanceof ErroDrive || e instanceof ErroAgenda;
    // nunca registra corpo do pedido nem token
    console.warn(`${caminho.startsWith('/agenda') ? 'agenda' : 'drive'} erro ${conhecido ? e.code : e?.name ?? 'Erro'}`);
    return json(res, conhecido ? (e.status ?? 422) : 500, { code: conhecido ? e.code : 'INTERNO', error: conhecido ? e.message : 'Erro interno no serviço do Drive.' });
  }
});

servidor.requestTimeout = 120_000;
servidor.listen(Number(process.env.PORT ?? 8080), () => console.log('serviço do Drive no ar'));
