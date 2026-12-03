-- =====================================================================
-- Reuniões no Google Agenda pelo serviço do Cloud Run (pedido do Moises, 3/dez/2026)
--
-- A fila do Agenda (app.reuniao_agenda, migration 0016) existia, mas ninguém a esvaziava: o
-- evento nunca chegava ao Google e o link do Meet nunca era gerado. Quem esvazia agora é o
-- serviço terrenos-drive (services/drive, rota /drive/agenda), chamado pela ficha logo depois
-- de gravar a reunião, com o login de quem edita (o mesmo jeito das pastas do Drive). O serviço
-- entra na agenda de quem marcou pela delegação do domínio (conta de serviço autorizada no
-- Admin do Google só com o escopo calendar.events), cria, atualiza ou cancela o evento,
-- convida os participantes com e-mail e, na reunião online, gera o Meet.
--
-- Duas funções, as duas só para quem edita o terreno:
--   app.agenda_pedido(reuniao)     o que o serviço precisa para montar o evento
--   app.agenda_registrar(reuniao…) o que o Google respondeu (repassa a app.agenda_confirmar)
--                                  e, com Meet, põe o link na reunião quando ela não tem um
-- Feito para rodar também no SQL Editor do Supabase (idempotente).
-- =====================================================================

create or replace function app.agenda_pedido(p_reuniao uuid)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare r app.reunioes; a app.reuniao_agenda; t app.terrenos; v_org text;
begin
  select * into r from app.reunioes where id = p_reuniao;
  if not found then raise exception 'Reunião não encontrada' using errcode = 'P0002'; end if;
  perform app.exigir_editor(r.empresa_id);
  if not app.ve_terreno(r.terreno_id) then raise exception 'Reunião não encontrada' using errcode = 'P0002'; end if;
  select * into a from app.reuniao_agenda where reuniao_id = p_reuniao;
  if not found or a.situacao = 'sincronizada' then return null; end if;   -- nada na fila
  select * into t from app.terrenos where id = r.terreno_id;
  select lower(u.email) into v_org from app.usuarios u where u.user_id = a.organizador_id;
  return jsonb_build_object(
    'reuniao_id', r.id, 'acao', a.acao, 'situacao', a.situacao, 'evento_id', a.evento_id, 'meet_link', a.meet_link,
    'organizador', v_org,
    'inicio', r.inicio, 'duracao_min', coalesce(r.duracao_min, 60), 'modalidade', r.modalidade, 'local', r.local,
    'endereco', r.endereco, 'pauta', r.pauta, 'link', r.link, 'gerar_meet', r.gerar_meet,
    'terreno', jsonb_build_object('codigo', t.codigo, 'nome', t.nome, 'logradouro', t.logradouro, 'numero', t.numero, 'bairro', t.bairro),
    'convidados', coalesce((select jsonb_agg(jsonb_build_object('email', c.email, 'nome', c.nome) order by c.nome)
                              from (select distinct on (v.email) v.email, v.nome from app.v_reuniao_convidados v
                                     where v.reuniao_id = r.id and v.email is not null
                                       and v.email is distinct from v_org) c), '[]'));
end $$;

create or replace function app.agenda_registrar(p_reuniao uuid, p_evento_id text, p_evento_link text default null,
                                                p_meet_link text default null, p_erro text default null)
returns void
language plpgsql security definer set search_path = ''
as $$
declare r app.reunioes;
begin
  select * into r from app.reunioes where id = p_reuniao;
  if not found then raise exception 'Reunião não encontrada' using errcode = 'P0002'; end if;
  perform app.exigir_editor(r.empresa_id);
  if not app.ve_terreno(r.terreno_id) then raise exception 'Reunião não encontrada' using errcode = 'P0002'; end if;
  if p_evento_id is not null and (p_evento_id !~ '^[A-Za-z0-9_-]+$' or length(p_evento_id) not between 5 and 1024) then
    raise exception 'Id de evento do Google inválido' using errcode = '22023';
  end if;
  if p_evento_link is not null and p_evento_link !~ '^https://(www\.)?google\.com/calendar/\S+$' and p_evento_link !~ '^https://calendar\.google\.com/\S+$' then
    raise exception 'Link do evento inválido' using errcode = '22023';
  end if;
  if p_meet_link is not null and p_meet_link !~ '^https://meet\.google\.com/[a-z0-9-]+$' then
    raise exception 'Link do Meet inválido' using errcode = '22023';
  end if;
  perform app.agenda_confirmar(p_reuniao, p_evento_id, p_evento_link, p_meet_link, left(p_erro, 500));
  -- o link do Meet passa a ser o link da reunião (o botão "Entrar na reunião" da ficha)
  if p_meet_link is not null and nullif(btrim(coalesce(p_erro, '')), '') is null and r.link is null and r.modalidade = 'online' then
    perform set_config('app.agenda_sync', 'on', true);
    update app.reunioes set link = p_meet_link where id = p_reuniao;
    perform set_config('app.agenda_sync', 'off', true);
  end if;
end $$;

revoke execute on function app.agenda_pedido(uuid), app.agenda_registrar(uuid, text, text, text, text) from public, anon, authenticated;
grant execute on function app.agenda_pedido(uuid), app.agenda_registrar(uuid, text, text, text, text) to authenticated;
