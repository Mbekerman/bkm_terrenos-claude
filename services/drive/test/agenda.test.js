// Reunião no Google Agenda com o banco e o Google simulados: cria o evento com o Meet e os
// convidados, não cria de novo, atualiza, cancela e registra o erro do Google.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

const PORTA = 19000 + Math.floor(Math.random() * 1000);
Object.assign(process.env, { PORT: String(PORTA), SUPABASE_URL: 'https://banco.teste', SUPABASE_KEY: 'k', AGENDA_TOKEN_TESTE: 't' });

const RID = '22222222-2222-2222-2222-222222222222';
const fila = {
  reuniao_id: RID, acao: 'criar', situacao: 'pendente', evento_id: null, meet_link: null, organizador: 'analista@bkm.com.br',
  inicio: '2026-12-10T13:00:00Z', duracao_min: 45, modalidade: 'online', local: null, endereco: null, pauta: 'Contraproposta', link: null, gerar_meet: true,
  terreno: { codigo: 'A001', nome: 'Vila Jacuí - São Miguel', logradouro: 'Avenida São Miguel', numero: '100', bairro: 'Vila Jacuí' },
  convidados: [{ email: 'carlos@exemplo.com', nome: 'Sr. Carlos' }, { email: 'diretor@bkm.com.br', nome: 'Diretor' }],
};
let pedido = { ...fila };
const registros = [];
const eventos = new Map();
let recusar = 0;
let conferir = [];
const trazidos = [];

const real = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url);
  const resp = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json' } });
  if (u.hostname === 'banco.teste') {
    if (u.pathname === '/auth/v1/user') return init.headers?.Authorization === 'Bearer x' ? resp({ id: 'u1' }) : resp({ msg: 'invalid' }, 401);
    if (u.pathname.endsWith('/rpc/agenda_pedido')) return resp(pedido);
    if (u.pathname.endsWith('/rpc/agenda_registrar')) { registros.push(JSON.parse(init.body)); return new Response(null, { status: 204 }); }
    if (u.pathname.endsWith('/rpc/agenda_conferir_terreno')) return resp(conferir);
    if (u.pathname.endsWith('/rpc/agenda_trazer')) { trazidos.push(JSON.parse(init.body)); return new Response(null, { status: 204 }); }
    return resp({ message: 'rota' }, 404);
  }
  if (u.hostname === 'www.googleapis.com' && u.pathname.startsWith('/calendar/v3/calendars/primary/events')) {
    assert.equal(u.searchParams.get('sendUpdates') ?? 'all', 'all');
    if (recusar) { recusar--; return resp({ error: { message: 'Forbidden' } }, 403); }
    const id = decodeURIComponent(u.pathname.split('/events')[1]?.slice(1) ?? '');
    const comMeet = (b) => (b.conferenceData?.createRequest ? { ...b, hangoutLink: 'https://meet.google.com/abc-defg-hij', conferenceData: { entryPoints: [{ entryPointType: 'video', uri: 'https://meet.google.com/abc-defg-hij' }] } } : b);
    if (init.method === 'POST') {
      const b = JSON.parse(init.body);
      if (eventos.has(b.id)) return resp({ error: { message: 'duplicate' } }, 409);
      const ev = { ...comMeet(b), htmlLink: `https://www.google.com/calendar/event?eid=${b.id}`, status: 'confirmed' };
      eventos.set(b.id, ev);
      return resp(ev);
    }
    if (init.method === 'PATCH') {
      const ev = eventos.get(id);
      if (!ev) return resp({}, 404);
      Object.assign(ev, comMeet(JSON.parse(init.body)));
      return resp(ev);
    }
    if (init.method === 'DELETE') { if (!eventos.has(id)) return resp({}, 410); eventos.get(id).status = 'cancelled'; return new Response(null, { status: 204 }); }
    return eventos.has(id) ? resp(eventos.get(id)) : resp({}, 404);
  }
  return real(url, init);
};

await import('../src/servidor.js');
after(() => process.exit(0));
const pedir = (token = 'x') => real(`http://127.0.0.1:${PORTA}/drive/agenda`, {
  method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ reuniao_id: RID, origem: 'https://terrenos-web-dev-469931692112.southamerica-east1.run.app' }),
}).then(async (r) => ({ status: r.status, ...(await r.json()) }));
const ID = 'bkm' + RID.replace(/-/g, '');

test('sem login não faz nada', async () => {
  const r = await pedir('y');
  assert.equal(r.status, 401);
  assert.equal(eventos.size, 0);
});

test('cria o evento na agenda de quem marcou, com convidados e Meet, e grava no banco', async () => {
  const r = await pedir();
  assert.equal(r.status, 200);
  assert.equal(r.meet_link, 'https://meet.google.com/abc-defg-hij');
  const ev = eventos.get(ID);
  assert.ok(ev, 'evento com o id do sistema');
  assert.deepEqual(ev.attendees.map((a) => a.email), ['carlos@exemplo.com', 'diretor@bkm.com.br']);
  assert.equal(ev.start.timeZone, 'America/Sao_Paulo');
  assert.equal(new Date(ev.end.dateTime) - new Date(ev.start.dateTime), 45 * 60_000);
  assert.match(ev.summary, /A001/);
  assert.match(ev.description, /Contraproposta/);
  assert.match(ev.description, /terrenos-web-dev-.*\/terrenos\/A001\/comercial/);
  const g = registros.at(-1);
  assert.deepEqual([g.p_evento_id, g.p_meet_link], [ID, 'https://meet.google.com/abc-defg-hij']);
  assert.match(g.p_evento_link, /^https:\/\/www\.google\.com\/calendar\//);
});

test('pedido repetido de criar não duplica o evento', async () => {
  const r = await pedir();
  assert.equal(r.status, 200);
  assert.equal(eventos.size, 1);
});

test('atualizar muda a hora e os convidados sem gerar outro Meet', async () => {
  pedido = { ...fila, acao: 'atualizar', evento_id: ID, meet_link: 'https://meet.google.com/abc-defg-hij', inicio: '2026-12-11T13:00:00Z', convidados: [fila.convidados[0]] };
  const r = await pedir();
  assert.equal(r.status, 200);
  const ev = eventos.get(ID);
  assert.equal(ev.start.dateTime, '2026-12-11T13:00:00.000Z');
  assert.equal(ev.attendees.length, 1);
});

test('recusa do Google vira erro registrado na reunião', async () => {
  recusar = 1;
  const r = await pedir();
  assert.equal(r.status, 502);
  assert.equal(r.code, 'AGENDA_SEM_ACESSO');
  assert.match(registros.at(-1).p_erro, /recusou/);
});

test('cancelar cancela o evento e avisa os convidados', async () => {
  pedido = { ...pedido, acao: 'cancelar' };
  const r = await pedir();
  assert.equal(r.status, 200);
  assert.equal(eventos.get(ID).status, 'cancelled');
});

test('fila vazia: nada a fazer', async () => {
  pedido = null;
  const n = registros.length;
  const r = await pedir();
  assert.equal(r.situacao, 'sincronizada');
  assert.equal(registros.length, n);
});

const conferirPedido = () => real(`http://127.0.0.1:${PORTA}/drive/agenda/conferir`, {
  method: 'POST', headers: { Authorization: 'Bearer x', 'Content-Type': 'application/json' }, body: JSON.stringify({ terreno_id: RID }),
}).then(async (r) => ({ status: r.status, ...(await r.json()) }));

test('ao abrir a ficha: remarcada e recusada no Google voltam ao sistema', async () => {
  eventos.set('bkmev2xxxxx', { id: 'bkmev2xxxxx', status: 'confirmed', start: { dateTime: '2026-12-15T17:00:00Z' }, end: { dateTime: '2026-12-15T18:30:00Z' },
    attendees: [{ email: 'Carlos@exemplo.com', responseStatus: 'declined' }, { email: 'diretor@bkm.com.br', responseStatus: 'accepted' }] });
  conferir = [{ reuniao_id: RID, evento_id: 'bkmev2xxxxx', organizador: 'analista@bkm.com.br', inicio: '2026-12-10T13:00:00Z', duracao_min: 45,
    convidados: [{ email: 'carlos@exemplo.com', resposta: 'sem_resposta' }, { email: 'diretor@bkm.com.br', resposta: 'aceito' }] }];
  const r = await conferirPedido();
  assert.equal(r.status, 200);
  assert.deepEqual([r.remarcadas, r.respostas], [1, 1]);
  const t = trazidos.at(-1);
  assert.equal(t.p_inicio, '2026-12-15T17:00:00.000Z');
  assert.equal(t.p_duracao_min, 90);
  assert.deepEqual(t.p_respostas, [{ email: 'carlos@exemplo.com', resposta: 'recusado' }]);
});

test('sem mudança no Google, nada é gravado', async () => {
  conferir = [{ ...conferir[0], inicio: '2026-12-15T17:00:00Z', duracao_min: 90, convidados: [{ email: 'carlos@exemplo.com', resposta: 'recusado' }] }];
  const n = trazidos.length;
  const r = await conferirPedido();
  assert.equal(r.conferidas, 1);
  assert.equal(trazidos.length, n);
});

test('apagado no Google: a reunião fica cancelada', async () => {
  eventos.delete('bkmev2xxxxx');
  const r = await conferirPedido();
  assert.equal(r.canceladas, 1);
  assert.equal(trazidos.at(-1).p_cancelado, true);
});
