-- Largada e chegada confiáveis (problemas mais comuns em prova real).
-- 1. Hora de início/fim = quando a pessoa TOCOU no botão (enviada pelo app), não quando o servidor recebeu:
--    na largada/chegada lotada a rede demora e o reenvio pode vir minutos depois.
-- 2. start_tracking / finish_tracking idempotentes: resposta perdida + reenvio não dá erro nem muda a hora.
-- 3. "Finalizar" por engano: a própria pessoa pode retomar enquanto o evento está ao vivo (mantém início e distância).
-- 4. Finalizado pela organização/encerramento (esqueceu de finalizar): finish_auto; o relatório usa a passagem
--    pela chegada, se houver, em vez da hora em que o evento foi encerrado.
-- 5. Relatório: passagens pelos pontos em ordem (percurso circular: a chegada não é registrada na largada).
-- 6. Relógio do celular adiantado/atrasado não trava envios nem deixa o "último ponto" no futuro.

alter table participants
  add column started_at timestamptz,
  add column finished_at timestamptz,
  add column finish_auto boolean not null default false;

create or replace function participants_guard() returns trigger language plpgsql security definer set search_path = public as $$
declare s sessions;
begin
  select * into s from sessions where id = new.session_id;
  if auth.uid() is not null and auth.uid() <> new.user_id and new.status in ('accepted', 'declined', 'tracking')
     and (tg_op = 'INSERT' or old.status is distinct from new.status) then
    if not (tg_op = 'INSERT' and new.status = 'accepted' and new.user_id = s.owner_id) then
      raise exception 'only the participant can change to %', new.status;
    end if;
  end if;
  if new.status = 'tracking' and s.status <> 'live' then
    raise exception 'session is not live';
  end if;
  -- Retomar depois de finalizar é permitido (finalizou por engano) enquanto ao vivo.
  if new.status = 'tracking' and (tg_op = 'INSERT' or old.status not in ('accepted', 'tracking', 'finished')) then
    raise exception 'must accept before tracking';
  end if;
  if new.status = 'tracking' and s.kind = 'official' and (tg_op = 'INSERT' or old.status <> 'tracking')
     and not profile_complete(new.user_id) then
    raise exception 'profile incomplete';
  end if;
  if new.status in ('finished', 'declined', 'invited') then
    new.sharing := false;
  end if;
  if tg_op = 'UPDATE' and current_setting('mb.push', true) is distinct from 'on' then
    if auth.uid() is not null
       and (new.last_lat, new.last_lng, new.last_at, new.distance_m, new.battery, new.started_at, new.finished_at, new.finish_auto)
           is distinct from (old.last_lat, old.last_lng, old.last_at, old.distance_m, old.battery, old.started_at, old.finished_at, old.finish_auto) then
      raise exception 'position fields are server-managed';
    end if;
    -- Finalizado sem finish_tracking (organização, encerramento do evento, update direto): hora estimada.
    if new.status = 'finished' and old.status is distinct from 'finished' then
      new.finished_at := coalesce(old.last_at, now());
      new.finish_auto := true;
    end if;
  end if;
  return new;
end $$;

create function start_tracking(p_session uuid, p_at timestamptz default null) returns timestamptz
language plpgsql security definer set search_path = public as $$
declare p participants; v_at timestamptz;
begin
  select * into p from participants where session_id = p_session and user_id = auth.uid() for update;
  if not found then raise exception 'participation not found'; end if;
  if p.status = 'tracking' then return coalesce(p.started_at, now()); end if; -- reenvio
  -- Hora do toque (offline até 12 h antes); nunca no futuro.
  v_at := least(greatest(coalesce(p_at, now()), now() - interval '12 hours'), now());
  update participants set status = 'tracking', sharing = true where session_id = p_session and user_id = auth.uid();
  perform set_config('mb.push', 'on', true);
  update participants set started_at = coalesce(p.started_at, v_at), finished_at = null, finish_auto = false
  where session_id = p_session and user_id = auth.uid();
  perform set_config('mb.push', 'off', true);
  return coalesce(p.started_at, v_at);
end $$;

create function finish_tracking(p_session uuid, p_at timestamptz default null) returns timestamptz
language plpgsql security definer set search_path = public as $$
declare p participants; v_at timestamptz;
begin
  select * into p from participants where session_id = p_session and user_id = auth.uid() for update;
  if not found then raise exception 'participation not found'; end if;
  if p.status = 'finished' then return p.finished_at; end if; -- reenvio / já encerrado pela organização
  if p.status <> 'tracking' then raise exception 'not tracking'; end if;
  v_at := least(coalesce(p_at, now()), now());
  v_at := greatest(v_at, coalesce(p.started_at, v_at));
  perform set_config('mb.push', 'on', true);
  update participants set status = 'finished', finished_at = v_at, finish_auto = false
  where session_id = p_session and user_id = auth.uid();
  perform set_config('mb.push', 'off', true);
  return v_at;
end $$;

revoke execute on function start_tracking, finish_tracking from public, anon;
grant execute on function start_tracking, finish_tracking to authenticated;

-- Envio idempotente sem depender da ordem nem do relógio do celular:
-- - repetido = mesmo recorded_at já gravado para a pessoa (índice session/user/recorded_at);
-- - last_at nunca vai para o futuro (relógio adiantado) nem volta no tempo (lote atrasado chega depois):
--   com last_at no futuro o "sem sinal" nunca apareceria; com o filtro "> last_at" da 0013, um relógio
--   adiantado e depois corrigido recusava todas as posições seguintes.
create or replace function push_positions(p_session uuid, p_fixes jsonb, p_distance_m double precision, p_battery smallint default null)
returns void language plpgsql security definer set search_path = public as $$
declare
  p participants;
  f record;
  n_total int := jsonb_array_length(p_fixes);
  n_new int := 0;
  dist float8 := 0;
  prev_lat float8;
  prev_lng float8;
  newest record;
begin
  if n_total = 0 then return; end if;
  select * into p from participants where session_id = p_session and user_id = auth.uid() and status = 'tracking' for update;
  if not found then raise exception 'not tracking'; end if;
  prev_lat := p.last_lat;
  prev_lng := p.last_lng;

  for f in
    select distinct on ((x->>'recordedAt')::timestamptz)
      (x->>'lat')::float8 lat, (x->>'lng')::float8 lng, (x->>'accuracy')::real acc, (x->>'recordedAt')::timestamptz at
    from jsonb_array_elements(p_fixes) x
    where not exists (select 1 from positions q where q.session_id = p_session and q.user_id = auth.uid()
                      and q.recorded_at = (x->>'recordedAt')::timestamptz)
    order by (x->>'recordedAt')::timestamptz
  loop
    insert into positions (session_id, user_id, lat, lng, accuracy, recorded_at) values (p_session, auth.uid(), f.lat, f.lng, f.acc, f.at);
    n_new := n_new + 1;
    if f.acc <= 30 then
      if prev_lat is not null then dist := dist + haversine_m(prev_lat, prev_lng, f.lat, f.lng); end if;
      prev_lat := f.lat;
      prev_lng := f.lng;
    end if;
    newest := f;
  end loop;

  perform set_config('mb.push', 'on', true);
  if n_new = 0 or least(newest.at, now()) <= coalesce(p.last_at, '-infinity') then
    -- Nada novo (lote repetido) ou só posições antigas atrasadas: guarda a trilha, não move o "último ponto".
    update participants set battery = coalesce(p_battery, battery),
      distance_m = distance_m + case when n_new = 0 then 0 when n_new = n_total then greatest(p_distance_m, 0) else dist end
    where session_id = p_session and user_id = auth.uid();
  else
    update participants set last_lat = newest.lat, last_lng = newest.lng, last_at = least(newest.at, now()),
      distance_m = distance_m + case when n_new = n_total then greatest(p_distance_m, 0) else dist end,
      battery = coalesce(p_battery, battery)
    where session_id = p_session and user_id = auth.uid();
  end if;
  perform set_config('mb.push', 'off', true);
end $$;

-- Início/fim visíveis no app (tempo do corredor) sem depender da linha do tempo.
create or replace view live_participants as
select p.session_id, p.user_id, pr.display_name, p.status, p.sharing, p.distance_m, p.last_at,
  case when show then p.last_lat end as last_lat,
  case when show then p.last_lng end as last_lng,
  p.battery,
  p.started_at,
  p.finished_at
from participants p
join profiles pr on pr.id = p.user_id
join sessions s on s.id = p.session_id
cross join lateral (select
  p.user_id = auth.uid()
  or (p.status = 'tracking' and p.sharing)
  or (s.kind = 'official' and is_admin()) as show) v
where p.user_id = auth.uid() or is_participant(p.session_id) or can_manage(p.session_id);

/**
 * Passagens pelos pontos de apoio EM ORDEM: cada ponto só conta depois do anterior. Se a pessoa estava
 * perto do ponto no momento da passagem anterior (largada = chegada, ida e volta), exige antes sair a > 300 m.
 */
create function _passages(p_session uuid, p_user uuid, p_from timestamptz) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c record; t timestamptz := coalesce(p_from, '-infinity'); t_lat float8; t_lng float8; v_at timestamptz; v_lat float8; v_lng float8; out jsonb := '[]';
begin
  for c in select name, km, lat, lng from checkpoints where session_id = p_session order by km loop
    if t_lat is not null and _dist_m(t_lat, t_lng, c.lat, c.lng) <= 300 then
      select min(recorded_at) into t from positions
      where session_id = p_session and user_id = p_user and recorded_at > t and _dist_m(lat, lng, c.lat, c.lng) > 300;
      if t is null then exit; end if;
    end if;
    select recorded_at, lat, lng into v_at, v_lat, v_lng from positions
    where session_id = p_session and user_id = p_user and recorded_at >= t and _dist_m(lat, lng, c.lat, c.lng) <= 150
    order by recorded_at limit 1;
    if v_at is not null then
      out := out || jsonb_build_array(jsonb_build_object('name', c.name, 'km', c.km, 'at', v_at,
        'elapsed_s', case when p_from is null then null else extract(epoch from v_at - p_from)::int end));
      t := v_at; t_lat := v_lat; t_lng := v_lng;
    end if;
  end loop;
  return out;
end $$;

create or replace function _session_report(p_session uuid) returns setof participant_summaries
language sql stable security definer set search_path = public as $$
  with pos as (
    select user_id, recorded_at,
      extract(epoch from recorded_at - lag(recorded_at) over (partition by user_id order by recorded_at)) as gap
    from positions where session_id = p_session
  ), agg as (
    select user_id, min(recorded_at) as first_at, max(recorded_at) as last_at, count(*)::int as n, max(gap)::int as max_gap
    from pos group by user_id
  ), fin as (
    select user_id, max(at) as at from participant_events where session_id = p_session and event = 'finished' group by user_id
  ), al as (
    select user_id,
      count(*) filter (where type = 'help')::int as help,
      count(*) filter (where type = 'emergency')::int as emergency,
      count(*) filter (where type = 'signal_lost')::int as lost
    from alerts where session_id = p_session group by user_id
  ), lastcp as (
    select max(km) as km from checkpoints where session_id = p_session
  ), base as (
    select p.*, pr.display_name, agg.first_at, agg.last_at as pos_last, agg.n, agg.max_gap, fin.at as fin_at,
      coalesce(p.started_at, agg.first_at) as t0,
      coalesce(al.help, 0) help, coalesce(al.emergency, 0) emergency, coalesce(al.lost, 0) lost
    from participants p
    join profiles pr on pr.id = p.user_id
    left join agg on agg.user_id = p.user_id
    left join fin on fin.user_id = p.user_id
    left join al on al.user_id = p.user_id
    where p.session_id = p_session and p.status in ('tracking', 'finished')
  ), withp as (
    select b.*, _passages(p_session, b.user_id, b.t0) as passages from base b
  ), ends as (
    select w.*,
      case
        when w.status = 'finished' and not w.finish_auto then coalesce(w.finished_at, w.fin_at)
        -- Esqueceu de finalizar: passagem pela chegada, se houver.
        when w.status = 'finished' then coalesce(
          (select (x->>'at')::timestamptz from jsonb_array_elements(w.passages) x, lastcp where (x->>'km')::float8 = lastcp.km limit 1),
          w.finished_at, w.fin_at, w.pos_last)
        else coalesce(w.fin_at, w.pos_last)
      end as t1
    from withp w
  )
  select e.session_id, e.user_id, e.display_name, e.status::text,
    e.t0, e.t1, extract(epoch from e.t1 - e.t0)::int,
    e.distance_m, coalesce(e.n, 0), e.max_gap,
    e.help, e.emergency, e.lost,
    e.passages,
    now()
  from ends e
$$;
revoke execute on function _session_report, _passages from public, anon, authenticated;
