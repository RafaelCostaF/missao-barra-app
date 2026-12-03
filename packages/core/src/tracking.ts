import type { Logger } from './logger';
import type { PositionQueue } from './queue';
import type { Fix } from './types';
import { createRunStats } from './run';

export type PermissionResult = 'granted' | 'denied';

/** Adaptador do GPS do dispositivo (expo-location no app; simulado nos testes). */
export interface LocationProvider {
  requestPermission(): Promise<PermissionResult>;
  start(): Promise<void>; // fixes chegam por tracker.onFixes (task de 2º plano)
  stop(): Promise<void>;
  /** GPS já entregando? (após reabrir o app, o SO pode ter parado as atualizações) */
  isRunning?(): Promise<boolean>;
  /** Permissão já concedida, sem perguntar de novo. */
  hasPermission?(): Promise<boolean>;
}

export interface TrackingApi {
  startTracking(sessionId: string): Promise<void>;
  finish(sessionId: string): Promise<void>;
}

export type TrackerState = 'idle' | 'permission_denied' | 'tracking' | 'finished' | 'error';

/** Resposta do servidor quando a participação já foi encerrada (ex.: criador encerrou para todos). */
const ENDED_BY_SERVER = /not tracking/;

/**
 * Fluxo único de monitoramento, igual para evento oficial e corrida privada.
 * A UI mostra a explicação de uso da localização ANTES de chamar start().
 */
/** Em 2º plano por horas os logs só sairiam ao fechar: envia junto com as posições a cada 10 min. */
const LOG_FLUSH_EVERY_MS = 10 * 60_000;

export function createTracker(deps: { location: LocationProvider; api: TrackingApi; queue: PositionQueue; logger: Logger; now?: () => number }) {
  const { location, api, queue, logger } = deps;
  const now = deps.now ?? (() => Date.now());
  let state: TrackerState = 'idle';
  let logsFlushedAt = now();
  /** Sessão finalizada neste aparelho: a tela ainda pode mostrar "em percurso" até recarregar. */
  let finishedId: string | null = null;
  /** Métricas do corredor (pace, parciais) calculadas no aparelho a partir dos mesmos fixes enviados. */
  const stats = createRunStats();
  const listeners = new Set<(s: TrackerState) => void>();
  const set = (s: TrackerState) => {
    state = s;
    listeners.forEach((l) => l(s));
  };

  return {
    get state() {
      return state;
    },
    stats,
    subscribe(fn: (s: TrackerState) => void) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },

    async start(sessionId: string) {
      if ((await location.requestPermission()) !== 'granted') {
        await logger.warn('gps.permission_denied', { session_id: sessionId });
        set('permission_denied');
        return state;
      }
      try {
        await logger.timed('api.start_tracking', () => api.startTracking(sessionId));
        finishedId = null;
        await queue.reset(sessionId);
        stats.reset();
        await location.start();
        await logger.info('session.start', { session_id: sessionId });
        set('tracking');
      } catch (e) {
        await logger.error('session.start_failed', e);
        await location.stop().catch(() => undefined);
        set('error');
      }
      return state;
    },

    /**
     * O servidor diz que a pessoa está em percurso, mas o app foi reaberto (fechado pelo SO,
     * celular reiniciado, recarga): religa o GPS sem perder a fila. Não pergunta permissão.
     */
    async resume(sessionId: string) {
      if (finishedId === sessionId) return state; // finalizando/finalizada aqui: não religa
      try {
        if ((await queue.activeSession()) !== sessionId) await queue.reset(sessionId);
        const running = location.isRunning ? await location.isRunning() : false;
        if (!running) {
          if (location.hasPermission && !(await location.hasPermission())) {
            await logger.warn('gps.resume_no_permission', { session_id: sessionId });
            return state;
          }
          await location.start();
          await logger.info('session.resume', { session_id: sessionId });
        }
        if (state !== 'tracking') set('tracking');
      } catch (e) {
        await logger.error('session.resume_failed', e, { session_id: sessionId });
      }
      return state;
    },

    /** Chamado pela task de localização; também funciona com o app em 2º plano. */
    async onFixes(fixes: Fix[]) {
      if (!(await queue.activeSession())) return;
      stats.add(fixes);
      await queue.add(fixes);
      const sent = await queue.flush();
      if (sent && now() - logsFlushedAt >= LOG_FLUSH_EVERY_MS) {
        logsFlushedAt = now();
        void logger.flush();
      }
      // Encerrado no servidor: desliga o GPS para não gastar bateria nem tentar para sempre.
      const { lastError } = await queue.state();
      if (lastError && ENDED_BY_SERVER.test(lastError)) {
        const sessionId = await queue.activeSession();
        finishedId = sessionId;
        await location.stop();
        await logger.info('session.ended_by_server', { session_id: sessionId });
        await queue.reset(null);
        await logger.flush();
        set('finished');
      }
    },

    /** Envia já o que está na fila (ex.: antes de pedir ajuda, para a equipe ver a posição atual). */
    sync: () => queue.flush(true),

    async onLocationError(err: unknown) {
      await logger.error('gps.error', err);
    },

    async onConnectivity(online: boolean) {
      await logger.info(online ? 'net.online' : 'net.offline');
      if (online) await Promise.all([queue.flush(true), logger.flush()]);
    },

    /**
     * Finaliza a participação: para o GPS, envia o que falta e avisa o servidor.
     * `sessionId` cobre o app reaberto (fila vazia) com o servidor ainda "em percurso".
     * Sem internet: lança o erro e MANTÉM a fila (posições não se perdem e dá para tentar de novo).
     */
    async finish(sessionIdHint?: string) {
      const sessionId = (await queue.activeSession()) ?? sessionIdHint ?? null;
      finishedId = sessionId;
      await location.stop();
      if (!sessionId) return set('finished');
      if (!(await queue.activeSession())) await queue.reset(sessionId);
      await queue.flush(true);
      try {
        await logger.timed('api.finish', () => api.finish(sessionId));
      } catch (e) {
        if (!ENDED_BY_SERVER.test(e instanceof Error ? e.message : String(e))) throw e; // fila fica; tentar de novo
      }
      const { pending } = await queue.state();
      await logger.info('session.end', { session_id: sessionId, unsent: pending });
      await queue.reset(null);
      await logger.flush();
      set('finished');
    },
  };
}

export type Tracker = ReturnType<typeof createTracker>;
