import { useCallback, useEffect, useRef, useState } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { Alert, Checkpoint, LiveParticipant, Session } from '@mb/core';
import { api, logger, supabase } from '@/lib/services';
import { useAppActive } from './useAppActive';

const MIN_RELOAD_GAP_MS = 10_000;
const cacheKey = (id: string) => `mb.session.${id}`;
const POLL_MS = 30_000;
const SLOW_POLL_MS = 120_000;

/**
 * Dados da sessão + atualização ao vivo. Em 2º plano desliga Realtime e polling.
 *
 * Escala (evento com centenas de corredores): cada envio de posição muda uma linha de `participants`.
 * - `live: 'realtime'` (organização): recebe essas mudanças, recarregando no máximo a cada 10 s.
 * - padrão (corredor): NÃO assina `participants` — 300 pessoas × várias mudanças/s estourariam o
 *   limite do Realtime e a bateria. Posições dos outros vêm por polling (30 s); sessão e alertas a
 *   cada 2 min ou na hora quando chega um alerta (Realtime só de `alerts`, que é raro).
 */
export function useLiveSession(id: string, opts: { live?: 'realtime' | 'poll' } = {}) {
  const realtime = opts.live === 'realtime';
  const active = useAppActive();
  const [session, setSession] = useState<Session | null>(null);
  const [participants, setParticipants] = useState<LiveParticipant[]>([]);
  const [checkpoints, setCheckpoints] = useState<Checkpoint[]>([]);
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const last = useRef({ live: 0, full: 0 });
  const status = useRef<string | undefined>(undefined);

  const loadLive = useCallback(async () => {
    last.current.live = Date.now();
    try {
      setParticipants(await api.live(id));
    } catch (e) {
      void logger.error('api.live_session', e, { session_id: id });
    }
  }, [id]);

  const reload = useCallback(async () => {
    clearTimeout(timer.current);
    timer.current = undefined;
    last.current = { live: Date.now(), full: Date.now() };
    try {
      const [s, p, a] = await Promise.all([api.session(id), api.live(id), api.alerts(id)]);
      status.current = s?.status;
      setSession(s);
      setParticipants(p);
      setAlerts(a);
      void AsyncStorage.mergeItem(cacheKey(id), JSON.stringify({ session: s, participants: p })).catch(() => undefined);
    } catch (e) {
      void logger.error('api.live_session', e, { session_id: id });
    }
  }, [id]);

  // Sem internet (largada lotada, área sem sinal): mostra a última versão guardada no aparelho.
  useEffect(() => {
    void AsyncStorage.getItem(cacheKey(id)).then((v) => {
      if (!v) return;
      const c = JSON.parse(v) as { session: Session | null; participants: LiveParticipant[]; checkpoints?: Checkpoint[] };
      setSession((cur) => cur ?? c.session);
      setParticipants((cur) => (cur.length ? cur : c.participants));
      if (c.checkpoints) setCheckpoints((cur) => (cur.length ? cur : c.checkpoints!));
    }).catch(() => undefined);
    void api.checkpoints(id).then((cps) => {
      setCheckpoints(cps);
      void AsyncStorage.mergeItem(cacheKey(id), JSON.stringify({ checkpoints: cps })).catch(() => undefined);
    }).catch(() => undefined);
  }, [id]);

  useEffect(() => {
    if (!active) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reload só altera estado após await (carga inicial / volta do 2º plano)
    void reload();
    const ch = api.subscribe(`session:${id}`, realtime ? ['participants', 'alerts'] : ['alerts'], (change) => {
      if (timer.current) return; // já agendada
      // Alerta novo chega rápido; posições respeitam o intervalo mínimo.
      const gap = change.table === 'alerts' ? 1000 : Math.max(1000, last.current.live + MIN_RELOAD_GAP_MS - Date.now());
      timer.current = setTimeout(reload, gap);
    }, `session_id=eq.${id}`);
    const poll = setInterval(() => {
      const t = Date.now();
      // Antes da largada a pessoa espera o "Iniciar" da organização: sessão a cada 30 s.
      const slow = status.current === 'live' ? SLOW_POLL_MS : POLL_MS;
      if (t - last.current.full >= slow - 1000) void reload();
      else if (t - last.current.live >= POLL_MS - 1000) void loadLive();
    }, POLL_MS);
    return () => {
      clearInterval(poll);
      clearTimeout(timer.current);
      timer.current = undefined;
      void supabase.removeChannel(ch);
    };
  }, [id, reload, loadLive, active, realtime]);

  const reloadCheckpoints = useCallback(() => api.checkpoints(id).then(setCheckpoints), [id]);
  return { session, participants, checkpoints, alerts, reload, reloadCheckpoints };
}
