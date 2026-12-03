-- =====================================================================
-- Volta do Google Agenda para o sistema, ao abrir a ficha (pedido do Moises, 3/dez/2026;
-- sem busca periódica e sem chave do banco no serviço: decisão do Moises no mesmo dia)
--
-- Quando quem edita abre a aba Comercial, a ficha chama o serviço terrenos-drive
-- (POST /drive/agenda/conferir), que lê no Google cada evento das reuniões agendadas do terreno,
-- na agenda de quem marcou, e traz de volta com o login de quem abriu:
--   remarcada ou com outra duração   → muda a data e a duração da reunião
--   apagada ou cancelada no Google   → a reunião fica Cancelada (nunca é apagada)
--   aceite, recusa, talvez           → a resposta de cada convidado
-- Convidado incluído direto no Google não entra. Reunião com mudança da ficha ainda na fila
-- (pendente ou erro) não é conferida: vale a versão da ficha. A mudança entra nos Logs como
-- atualização automática, sem voltar para a fila (app.agenda_sync).
-- Feito para rodar também no SQL Editor do Supabase (idempotente).
-- =====================================================================

-- O que conferir no Google: as reuniões agendadas do terreno já sincronizadas (só quem edita)
create or replace function app.agenda_conferir_terreno(p_terreno uuid)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare v_emp uuid; r jsonb;
begin
  select empresa_id into v_emp from app.terrenos where id = p_terreno;
  if v_emp is null then raise exception 'Terreno não encontrado' using errcode = 'P0002'; end if;
  perform app.exigir_editor(v_emp);
  if not app.ve_terreno(p_terreno) then raise exception 'Terreno não encontrado' using errcode = 'P0002'; end if;
  select coalesce(jsonb_agg(jsonb_build_object(
           'reuniao_id', x.id, 'evento_id', a.evento_id, 'organizador', lower(u.email),
           'inicio', x.inicio, 'duracao_min', coalesce(x.duracao_min, 60),
           'convidados', coalesce((select jsonb_agg(jsonb_build_object('email', c.email, 'resposta', c.resposta))
                                     from app.v_reuniao_convidados c where c.reuniao_id = x.id and c.email is not null), '[]'))
         order by x.inicio), '[]')
    into r
    from app.reunioes x
    join app.reuniao_agenda a on a.reuniao_id = x.id
    join app.usuarios u on u.user_id = a.organizador_id
   where x.terreno_id = p_terreno and x.na_agenda and x.status = 'agendada'
     and a.situacao = 'sincronizada' and a.evento_id is not null
     and x.inicio > now() - interval '1 day';
  return r;
end $$;

-- O que o Google disse (só quem edita; só reunião sincronizada: mudança da ficha na fila vale mais)
create or replace function app.agenda_trazer(p_reuniao uuid, p_inicio timestamptz default null, p_duracao_min int default null,
                                             p_cancelado boolean default false, p_respostas jsonb default '[]')
returns void
language plpgsql security definer set search_path = ''
as $$
declare r app.reunioes; a app.reuniao_agenda; x jsonb; v_auto text := current_setting('app.automatico', true);
begin
  select * into r from app.reunioes where id = p_reuniao;
  if not found then raise exception 'Reunião não encontrada' using errcode = 'P0002'; end if;
  perform app.exigir_editor(r.empresa_id);
  if not app.ve_terreno(r.terreno_id) then raise exception 'Reunião não encontrada' using errcode = 'P0002'; end if;
  select * into a from app.reuniao_agenda where reuniao_id = p_reuniao;
  if a.situacao is distinct from 'sincronizada' or a.evento_id is null or r.status <> 'agendada' then return; end if;
  if p_duracao_min is not null and p_duracao_min not between 1 and 1440 then raise exception 'Duração inválida' using errcode = '22023'; end if;
  perform set_config('app.automatico', '1', true);
  if p_cancelado or p_inicio is not null or p_duracao_min is not null then
    perform app.agenda_evento_mudou(p_reuniao, p_inicio, p_duracao_min, coalesce(p_cancelado, false));
  end if;
  for x in select * from jsonb_array_elements(coalesce(p_respostas, '[]')) loop
    perform app.agenda_resposta(p_reuniao, x->>'email', x->>'resposta');
  end loop;
  perform set_config('app.automatico', coalesce(v_auto, ''), true);
end $$;

revoke execute on function app.agenda_conferir_terreno(uuid), app.agenda_trazer(uuid, timestamptz, int, boolean, jsonb) from public, anon, authenticated;
grant execute on function app.agenda_conferir_terreno(uuid), app.agenda_trazer(uuid, timestamptz, int, boolean, jsonb) to authenticated;
