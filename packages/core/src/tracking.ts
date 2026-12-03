import type { Logger } from './logger';
import type { PositionQueue, TrackMeta } from './queue';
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
  /** `at` = hora do toque em Iniciar (ISO). Idempotente no servidor. */
  startTracking(sessionId: string, at?: string): Promise<unknown>;
  /** `at` = hora do toque em Finalizar (ISO). Idempotente no servidor. */
  finish(sessionId: string, at?: string): Promise<unknown>;
}

export type TrackerState = 'idle' | 'permission_denied' | 'tracking' | 'finished' | 'error';

/** Resposta do servidor quando a participação já foi encerrada (ex.: criador encerrou para todos). */
const ENDED_BY_SERVER = /not tracking/;
const msg = (e: unknown) => (e instanceof Error ? e.message : String((e as { message?: string })?.message ?? e));

/** Falha de rede (sem internet, Wi-Fi sem acesso, tempo esgotado) — diferente de recusa do servidor. */
export function isNetworkError(e: unknown) {
  return /network|fetch|timed? ?out|abort|offline|internet|ECONN|ENOTFOUND|EAI_AGAIN|socket|Load failed/i.test(msg(e));
}

/** Erro de "sem internet" lançado pelo tracker (a UI mostra a mensagem certa). */
export class OfflineError extends Error {
  constructor(what: string) {
    super(`offline: ${what}`);
    this.name = 'OfflineError';
  }
}

/** Em 2º plano por horas os logs só sairiam ao fechar: envia junto com as posições a cada 10 min. */
const LOG_FLUSH_EVERY_MS = 10 * 60_000;

/**
 * Fluxo único de monitoramento, igual para evento oficial e corrida privada.
 * A UI mostra a explicação de uso da localização ANTES de chamar start().
 *
 * Largada/chegada com rede ruim:
 * - Iniciar sem internet: o GPS começa a gravar na hora; o início (com a hora do toque) vai ao servidor
 *   quando a conexão voltar, antes das posições.
 * - Finalizar: desliga o GPS na hora, guarda a hora do toque, envia o que falta e só então avisa o servidor.
 *   Sem internet: lança OfflineError e mantém tudo para tentar de novo.
 */
export function createTracker(deps: { location: LocationProvider; api: TrackingApi; queue: PositionQueue; logger: Logger; now?: () => number }) {
  const { location, api, queue, logger } = deps;
  const now = deps.now ?? (() => Date.now());
  const iso = () => new Date(now()).toISOString();
  let state: TrackerState = 'idle';
  let logsFlushedAt = now();
  /** Sessão finalizada neste aparelho: a tela ainda pode mostrar "em percurso" até recarregar. */
  let finishedId: string | null = null;
  /** Motivo da última recusa do servidor ao iniciar (ex.: "session is not live", "profile incomplete"). */
  let startError: string | null = null;
  let starting: Promise<TrackerState> | null = null;
  let finishing: Promise<void> | null = null;
  /** Métricas do corredor (pace, parciais) calculadas no aparelho a partir dos mesmos fixes enviados. */
  const stats = createRunStats();
  const listeners = new Set<(s: TrackerState) => void>();
  const set = (s: TrackerState) => {
    state = s;
    listeners.forEach((l) => l(s));
  };

  /** Início ainda não confirmado pelo servidor: tenta enviar. true = confirmado (ou nada a confirmar). */
  async function confirmStart(): Promise<boolean> {
    const sessionId = await queue.activeSession();
    if (!sessionId) return false;
    const meta = await queue.meta();
    if (meta.startConfirmed !== false) return true;
    try {
      await logger.timed('api.start_tracking', () => api.startTracking(sessionId, meta.startedAt), { session_id: sessionId, delayed: true });
      await queue.setMeta({ startConfirmed: true });
      await logger.info('session.start_confirmed', { session_id: sessionId });
      return true;
    } catch (e) {
      if (isNetworkError(e)) return false;
      // Recusado (evento encerrado/não iniciado, cadastro incompleto): para tudo e explica na tela.
      startError = msg(e);
      await logger.warn('session.start_rejected', { session_id: sessionId, reason: startError });
      await location.stop().catch(() => undefined);
      await queue.reset(null);
      set('error');
      return false;
    }
  }

  async function doStart(sessionId: string): Promise<TrackerState> {
    if ((await location.requestPermission()) !== 'granted') {
      await logger.warn('gps.permission_denied', { session_id: sessionId });
      set('permission_denied');
      return state;
    }
    startError = null;
    const previous = await queue.activeSession();
    if (previous && previous !== sessionId) await logger.warn('session.start_replaces_other', { session_id: sessionId, previous, unsent: (await queue.state()).pending });
    const startedAt = iso();
    await queue.reset(sessionId);
    await queue.setMeta({ startedAt, startConfirmed: false });
    try {
      await logger.timed('api.start_tracking', () => api.startTracking(sessionId, startedAt), { session_id: sessionId });
      await queue.setMeta({ startConfirmed: true });
    } catch (e) {
      if (!isNetworkError(e)) {
        startError = msg(e);
        await queue.reset(null);
        set('error');
        return state;
      }
      // Largada lotada / sem sinal: grava já e confirma depois.
      await logger.warn('session.start_offline', { session_id: sessionId });
    }
    try {
      stats.reset();
      finishedId = null;
      await location.start();
      await logger.info('session.start', { session_id: sessionId });
      set('tracking');
    } catch (e) {
      await logger.error('session.start_failed', e);
      await location.stop().catch(() => undefined);
      startError = 'gps';
      set('error');
    }
    return state;
  }

  async function doFinish(sessionIdHint?: string) {
    const sessionId = (await queue.activeSession()) ?? sessionIdHint ?? null;
    finishedId = sessionId;
    await location.stop();
    if (!sessionId) return set('finished');
    if (!(await queue.activeSession())) {
      // App reaberto sem fila: o servidor diz "em percurso".
      await queue.reset(sessionId);
      await queue.setMeta({ startConfirmed: true });
    }
    const meta = await queue.meta();
    if (!meta.finishedAt) await queue.setMeta({ finishedAt: iso() }); // hora do 1º toque, mesmo se reenviar depois
    const finishedAt = (await queue.meta()).finishedAt!;

    if (!(await confirmStart())) {
      if (!(await queue.activeSession())) return set('finished'); // início recusado: nada no servidor
      throw new OfflineError('start');
    }
    await queue.flush(true);
    const q = await queue.state();
    // Posições que não saíram por falta de rede: finalizar agora faria o servidor recusá-las depois.
    if (q.pending && q.lastError && !ENDED_BY_SERVER.test(q.lastError)) throw new OfflineError('positions');
    try {
      await logger.timed('api.finish', () => api.finish(sessionId, finishedAt), { session_id: sessionId });
    } catch (e) {
      if (isNetworkError(e)) throw new OfflineError('finish');
      if (!ENDED_BY_SERVER.test(msg(e))) throw e;
    }
    const { pending } = await queue.state();
    await logger.info('session.end', { session_id: sessionId, unsent: pending });
    await queue.reset(null);
    await logger.flush();
    set('finished');
  }

  return {
    get state() {
      return state;
    },
    /** Motivo da última recusa ao iniciar (para a tela explicar). */
    get startError() {
      return startError;
    },
    stats,
    subscribe(fn: (s: TrackerState) => void) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },

    /** Percurso gravado neste aparelho (mesmo antes do servidor confirmar). */
    async local(): Promise<{ sessionId: string | null } & TrackMeta> {
      return { sessionId: await queue.activeSession(), ...(await queue.meta()) };
    },

    /** Toque duplo / repetido em Iniciar não inicia duas vezes. */
    start(sessionId: string) {
      starting ??= doStart(sessionId).finally(() => (starting = null));
      return starting;
    },

    /**
     * O servidor (ou o próprio aparelho, se iniciou offline) diz que a pessoa está em percurso, mas o app
     * foi reaberto (fechado pelo SO, celular reiniciado, recarga): religa o GPS sem perder a fila.
     */
    async resume(sessionId: string) {
      if (finishedId === sessionId || starting || finishing) return state;
      try {
        const active = await queue.activeSession();
        if (active && active !== sessionId) return state; // outro percurso ativo neste aparelho
        if (!active) {
          await queue.reset(sessionId);
          await queue.setMeta({ startConfirmed: true });
        }
        if ((await queue.meta()).finishedAt) return state; // finalizou aqui, falta só avisar o servidor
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
        void confirmStart();
      } catch (e) {
        await logger.error('session.resume_failed', e, { session_id: sessionId });
      }
      return state;
    },

    /** Chamado pela task de localização; também funciona com o app em 2º plano. */
    async onFixes(fixes: Fix[]) {
      if (!(await queue.activeSession())) return;
      if ((await queue.meta()).finishedAt) return; // lote atrasado do SO depois de Finalizar
      stats.add(fixes);
      await queue.add(fixes);
      if (!(await confirmStart())) return; // offline na largada: guarda e espera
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
    async sync() {
      return (await confirmStart()) && queue.flush(true);
    },

    async onLocationError(err: unknown) {
      await logger.error('gps.error', err);
    },

    async onConnectivity(online: boolean) {
      await logger.info(online ? 'net.online' : 'net.offline');
      if (!online) return;
      // Finalizou sem internet: termina sozinho quando a rede volta (sem depender de novo toque).
      if ((await queue.meta()).finishedAt) {
        await this.finish().catch((e) => logger.warn('session.finish_retry_failed', { reason: msg(e) }));
        return;
      }
      if (await confirmStart()) await queue.flush(true);
      await logger.flush();
    },

    /** Finaliza; toque repetido reaproveita a mesma tentativa. Sem internet: OfflineError (tentar de novo). */
    finish(sessionIdHint?: string) {
      finishing ??= doFinish(sessionIdHint).finally(() => (finishing = null));
      return finishing;
    },
  };
}

export type Tracker = ReturnType<typeof createTracker>;
