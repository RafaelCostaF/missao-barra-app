-- Alertas não vazam para outros participantes.
-- Antes: qualquer participante do evento oficial lia (e recebia pelo Realtime) os alertas de todos,
-- com coordenadas — "Fulano sem sinal / pediu ajuda" chegava a centenas de desconhecidos.
-- Agora: o próprio, a organização (can_manage) e, só em corrida privada, os amigos da corrida.
drop policy alerts_read on alerts;
create policy alerts_read on alerts for select to authenticated using (
  user_id = auth.uid()
  or can_manage(session_id)
  or (session_kind_of(session_id) = 'private' and is_participant(session_id))
);

-- "Sem sinal" também para quem iniciou e nunca enviou posição (GPS sem fix, permissão revogada):
-- last_at nulo nunca disparava o alerta. Usa a hora em que a pessoa iniciou o percurso.
create or replace function flag_lost_signals(p_after interval default '10 minutes') returns int
language sql security definer set search_path = public as $$
  with ins as (
    insert into alerts (session_id, user_id, type, lat, lng)
    select p.session_id, p.user_id, 'signal_lost', p.last_lat, p.last_lng
    from participants p join sessions s on s.id = p.session_id
    where s.kind = 'official' and s.status = 'live' and p.status = 'tracking'
      and coalesce(p.last_at, (select max(e.at) from participant_events e
                               where e.session_id = p.session_id and e.user_id = p.user_id and e.event = 'tracking')) < now() - p_after
      and not exists (select 1 from alerts a where a.session_id = p.session_id and a.user_id = p.user_id
                      and a.type = 'signal_lost' and a.resolved_at is null)
    returning 1)
  select count(*)::int from ins
$$;
revoke execute on function flag_lost_signals from public, anon, authenticated;
