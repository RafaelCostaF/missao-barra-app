-- Envio de posições idempotente (rede móvel ruim na prova).
-- Se o servidor gravou o lote mas a resposta se perdeu, o app reenvia o mesmo lote (às vezes com
-- fixes novos no fim). Antes: posições duplicadas e distância contada duas vezes.
-- Agora: só entram fixes mais novos que o último recebido; a distância do cliente vale quando o lote
-- é todo novo; se parte já tinha chegado, a distância dos novos é calculada aqui (haversine,
-- só fixes com precisão ≤ 30 m, como no app).

create or replace function haversine_m(lat1 float8, lng1 float8, lat2 float8, lng2 float8) returns float8
language sql immutable as $$
  select 2 * 6371000 * asin(sqrt(
    power(sin(radians(lat2 - lat1) / 2), 2) +
    cos(radians(lat1)) * cos(radians(lat2)) * power(sin(radians(lng2 - lng1) / 2), 2)))
$$;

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
    select (x->>'lat')::float8 lat, (x->>'lng')::float8 lng, (x->>'accuracy')::real acc, (x->>'recordedAt')::timestamptz at
    from jsonb_array_elements(p_fixes) x
    where (x->>'recordedAt')::timestamptz > coalesce(p.last_at, '-infinity')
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
  if n_new = 0 then
    -- Lote repetido: nada novo, só atualiza a bateria.
    update participants set battery = coalesce(p_battery, battery) where session_id = p_session and user_id = auth.uid();
  else
    update participants set last_lat = newest.lat, last_lng = newest.lng, last_at = newest.at,
      distance_m = distance_m + case when n_new = n_total then greatest(p_distance_m, 0) else dist end,
      battery = coalesce(p_battery, battery)
    where session_id = p_session and user_id = auth.uid();
  end if;
  perform set_config('mb.push', 'off', true);
end $$;
