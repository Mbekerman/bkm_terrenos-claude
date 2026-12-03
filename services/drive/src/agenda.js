// Google Agenda: o evento da reunião na agenda de quem marcou, com o convite aos participantes
// e, na online, o link do Meet (pedido do Moises, 3/dez/2026).
//
// O serviço entra na agenda da pessoa pela delegação do domínio: a conta de serviço do Cloud
// Run assina (sem chave guardada, pela API IAM Credentials) um pedido em nome do e-mail de quem
// marcou, só com o escopo calendar.events, e troca por um token. O administrador do Google
// Workspace autoriza isso uma vez (Admin › Segurança › Controle de acesso e dados › Controles de
// API › Delegação em todo o domínio), com o id da conta de serviço e esse escopo.

export const ESCOPO_AGENDA = 'https://www.googleapis.com/auth/calendar.events';
const API = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const META = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default';
const FUSO = 'America/Sao_Paulo';

export class ErroAgenda extends Error { constructor(status, code, msg) { super(msg); this.status = status; this.code = code; } }

async function meta(caminho) {
  const r = await fetch(`${META}/${caminho}`, { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(10_000) })
    .catch(() => { throw new ErroAgenda(503, 'SEM_CONTA', 'O serviço não conseguiu a credencial do Google.'); });
  if (!r.ok) throw new ErroAgenda(503, 'SEM_CONTA', 'O serviço não conseguiu a credencial do Google.');
  return r;
}

// token de cada pessoa, guardado até 1 minuto antes de vencer
const tokens = new Map();
export async function tokenDe(email) {
  if (process.env.AGENDA_TOKEN_TESTE) return process.env.AGENDA_TOKEN_TESTE;
  const t = tokens.get(email);
  if (t && t.vence > Date.now() + 60_000) return t.valor;
  const conta = (await (await meta('email')).text()).trim();
  const proprio = (await (await meta('token')).json()).access_token;
  const agora = Math.floor(Date.now() / 1000);
  const corpo = { iss: conta, sub: email, scope: ESCOPO_AGENDA, aud: 'https://oauth2.googleapis.com/token', iat: agora, exp: agora + 3600 };
  const s = await fetch(`https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(conta)}:signJwt`, {
    method: 'POST', headers: { Authorization: `Bearer ${proprio}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ payload: JSON.stringify(corpo) }), signal: AbortSignal.timeout(15_000),
  }).catch(() => { throw new ErroAgenda(503, 'SEM_CONTA', 'O serviço não conseguiu a credencial do Google.'); });
  if (!s.ok) throw new ErroAgenda(502, 'SEM_ASSINATURA', 'A conta do serviço não pode assinar em nome das pessoas (falta a permissão "Criador de token da conta de serviço").');
  const { signedJwt } = await s.json();
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: signedJwt }), signal: AbortSignal.timeout(15_000),
  }).catch(() => { throw new ErroAgenda(503, 'GOOGLE_FORA', 'O Google não respondeu.'); });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    if (j?.error === 'unauthorized_client') throw new ErroAgenda(502, 'SEM_DELEGACAO', 'O Google Workspace ainda não autorizou o sistema a criar eventos na agenda das pessoas.');
    throw new ErroAgenda(502, 'SEM_TOKEN', `O Google recusou a entrada na agenda de ${email}.`);
  }
  tokens.set(email, { valor: j.access_token, vence: Date.now() + (j.expires_in ?? 3600) * 1000 });
  return j.access_token;
}

async function chamar(email, caminho, init = {}) {
  const r = await fetch(`${API}${caminho}`, {
    ...init,
    headers: { Authorization: `Bearer ${await tokenDe(email)}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(30_000),
  }).catch(() => { throw new ErroAgenda(503, 'GOOGLE_FORA', 'O Google Agenda não respondeu.'); });
  if (r.status === 204) return {};
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}

/** id do evento escolhido pelo sistema (base32hex: 0-9 e a-v), para nunca criar o mesmo evento duas vezes */
export const idEvento = (reuniaoId) => 'bkm' + String(reuniaoId).replace(/-/g, '').toLowerCase();

const LOCAIS = { bkm: 'Escritório da BKM' };
export function montarEvento(p, origem) {
  const ini = new Date(p.inicio), fim = new Date(+ini + (p.duracao_min ?? 60) * 60_000);
  const t = p.terreno ?? {};
  const titulo = `Reunião · ${[t.codigo, t.nome].filter(Boolean).join(' · ')}`;
  const endT = [t.logradouro && `${t.logradouro}${t.numero ? ', ' + t.numero : ''}`, t.bairro].filter(Boolean).join(' · ');
  const desc = [
    p.pauta && `Pauta:\n${p.pauta}`,
    `Terreno: ${[t.codigo, t.nome].filter(Boolean).join(' · ')}${endT ? '\n' + endT : ''}`,
    origem && t.codigo && `Ficha no BKM Terrenos: ${origem}/terrenos/${encodeURIComponent(t.codigo)}/comercial`,
  ].filter(Boolean).join('\n\n');
  const local = p.modalidade === 'presencial' ? (p.local === 'externo' ? p.endereco || 'Local externo' : LOCAIS.bkm) : (p.gerar_meet ? null : p.link);
  const ev = {
    summary: titulo.slice(0, 250),
    description: desc.slice(0, 8000),
    start: { dateTime: ini.toISOString(), timeZone: FUSO },
    end: { dateTime: fim.toISOString(), timeZone: FUSO },
    attendees: (p.convidados ?? []).map((c) => ({ email: c.email, ...(c.nome ? { displayName: c.nome } : {}) })),
    guestsCanModify: false,
    extendedProperties: { private: { bkm_reuniao: p.reuniao_id } },
    location: local ?? '',
  };
  if (p.gerar_meet && !p.meet_link) {
    ev.conferenceData = { createRequest: { requestId: `${p.reuniao_id}-${Date.now()}`, conferenceSolutionKey: { type: 'hangoutsMeet' } } };
  }
  return ev;
}

const meetDe = (j) => j?.hangoutLink ?? j?.conferenceData?.entryPoints?.find((e) => e.entryPointType === 'video')?.uri ?? null;

function falha(status, j) {
  const m = j?.error?.message ?? '';
  if (status === 401 || status === 403) return new ErroAgenda(502, 'AGENDA_SEM_ACESSO', `O Google Agenda recusou (${status}${m ? ': ' + m : ''}).`);
  return new ErroAgenda(502, 'AGENDA', `O Google Agenda respondeu ${status}${m ? ': ' + m : ''}.`);
}

/**
 * Leva ao Google o que a fila pede (criar, atualizar, cancelar ou remover).
 * Devolve { evento_id, evento_link, meet_link } ou lança ErroAgenda.
 */
export async function aplicar(p, origem) {
  const email = p.organizador;
  if (!email) throw new ErroAgenda(422, 'SEM_ORGANIZADOR', 'Quem marcou a reunião não tem e-mail no sistema.');
  const id = p.evento_id ?? idEvento(p.reuniao_id);
  const q = 'conferenceDataVersion=1&sendUpdates=all';
  if (p.acao === 'cancelar' || p.acao === 'remover') {
    if (!p.evento_id) return { evento_id: null, evento_link: null, meet_link: null };
    const r = await chamar(email, `/${encodeURIComponent(id)}?sendUpdates=all`, { method: 'DELETE' });
    if (r.status && ![200, 204, 404, 410].includes(r.status)) throw falha(r.status, r.j);
    return { evento_id: id, evento_link: null, meet_link: null };
  }
  const ev = montarEvento(p, origem);
  let r;
  if (p.acao === 'criar') {
    r = await chamar(email, `?${q}`, { method: 'POST', body: JSON.stringify({ id, ...ev }) });
    if (r.status === 409) r = await chamar(email, `/${encodeURIComponent(id)}?${q}`, { method: 'PATCH', body: JSON.stringify({ ...ev, status: 'confirmed' }) });
  } else {
    r = await chamar(email, `/${encodeURIComponent(id)}?${q}`, { method: 'PATCH', body: JSON.stringify(ev) });
    if (r.status === 404 || r.status === 410) r = await chamar(email, `?${q}`, { method: 'POST', body: JSON.stringify({ id, ...ev }) });
  }
  if (r.status < 200 || r.status >= 300) throw falha(r.status, r.j);
  let j = r.j;
  // o Meet às vezes fica "pendente" por um instante: lê o evento de novo
  for (let i = 0; i < 3 && p.gerar_meet && !meetDe(j) && j?.conferenceData?.createRequest?.status?.statusCode === 'pending'; i++) {
    await new Promise((ok) => setTimeout(ok, 1000));
    const g = await chamar(email, `/${encodeURIComponent(id)}`);
    if (g.status === 200) j = g.j;
  }
  const meet = meetDe(j);
  return { evento_id: j.id ?? id, evento_link: j.htmlLink ?? null, meet_link: meet && /^https:\/\/meet\.google\.com\/[a-z0-9-]+$/.test(meet) ? meet : null };
}

// ---------------------------------------------------------------------
// Volta do Google (ao abrir a ficha): o evento como está na agenda do organizador.
// ---------------------------------------------------------------------
const RESPOSTAS = { accepted: 'aceito', declined: 'recusado', tentative: 'talvez', needsAction: 'sem_resposta' };

/** o evento na agenda da pessoa; apagado de vez (404/410) volta nulo, e conta como cancelado */
export async function lerEvento(email, id) {
  const r = await chamar(email, `/${encodeURIComponent(id)}?fields=${encodeURIComponent('id,status,start,end,attendees(email,responseStatus)')}`);
  if (r.status === 404 || r.status === 410) return null;
  if (r.status !== 200) throw falha(r.status, r.j);
  return r.j;
}

/**
 * Compara o evento do Google com a reunião do sistema e diz o que trazer de volta:
 * { mudou: { inicio, duracao_min, cancelado } | null, respostas: [{ email, resposta }] }
 */
export function comparar(reuniao, ev) {
  const out = { mudou: null, respostas: [] };
  if (ev.status === 'cancelled') { out.mudou = { inicio: null, duracao_min: null, cancelado: true }; return out; }
  const ini = ev.start?.dateTime, fim = ev.end?.dateTime;
  if (ini && fim) {
    const a = new Date(ini), b = new Date(fim), dur = Math.round((b - a) / 60_000);
    if (+a !== +new Date(reuniao.inicio) || (dur > 0 && dur !== reuniao.duracao_min)) {
      out.mudou = { inicio: a.toISOString(), duracao_min: dur > 0 ? dur : null, cancelado: false };
    }
  }
  const nossas = new Map((reuniao.convidados ?? []).map((c) => [String(c.email).toLowerCase(), c.resposta]));
  for (const at of ev.attendees ?? []) {
    const e = String(at.email ?? '').toLowerCase(), r = RESPOSTAS[at.responseStatus];
    if (r && nossas.has(e) && nossas.get(e) !== r) out.respostas.push({ email: e, resposta: r });
  }
  return out;
}
