-- "Sinal perdido" se resolve sozinho quando a posição volta ou a pessoa finaliza.
-- Numa prova longa (túneis, áreas sem cobertura) os alertas abertos se acumulavam e escondiam
-- os pedidos reais. resolved_by fica nulo = resolvido pelo sistema. Ajuda/emergência não mudam.
create function participants_resolve_signal_lost() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.last_at is distinct from old.last_at or (new.status = 'finished' and old.status is distinct from new.status) then
    update alerts set resolved_at = now()
    where session_id = new.session_id and user_id = new.user_id and type = 'signal_lost' and resolved_at is null;
  end if;
  return new;
end $$;
create trigger participants_resolve_signal_lost after update of last_at, status on participants
  for each row execute function participants_resolve_signal_lost();
