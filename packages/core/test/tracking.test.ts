import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger, createPositionQueue, createTracker, memoryStore, type Fix, type LogEntry, type PermissionResult } from '../src';
import { walk } from './gps-sim';

/** Monta o fluxo completo com GPS, rede e servidor simulados. */
function setup(opts: { permission?: PermissionResult; minIntervalMs?: number } = {}) {
  let online = true;
  let clock = 0;
  const server = { fixes: [] as Fix[], distance: 0, tracking: new Set<string>(), finished: new Set<string>(), live: true, startedAt: new Map<string, string>(), finishedAt: new Map<string, string>() };
  const logs: LogEntry[] = [];
  const offline = () => Promise.reject(new TypeError('Network request failed'));

  const logger = createLogger({
    endpoint: 'https://x/functions/v1/log-ingest',
    getAuthToken: async () => 'jwt',
    storage: memoryStore(),
    context: () => ({ app_version: '1.0.0', os: 'android 15' }),
    fetchImpl: (async (_url: string, init: RequestInit) => {
      if (!online) return offline();
      logs.push(...JSON.parse(init.body as string));
      return { ok: true } as Response;
    }) as typeof fetch,
  });
  const push = vi.fn(async (sessionId: string, fixes: Fix[], d: number) => {
    if (!online) return offline();
    if (!server.tracking.has(sessionId)) throw new Error('not tracking');
    server.fixes.push(...fixes);
    server.distance += d;
  });
  const queue = createPositionQueue(memoryStore(), push, logger, () => clock, { minIntervalMs: opts.minIntervalMs });
  const location = { requestPermission: vi.fn(async () => opts.permission ?? 'granted'), start: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
  const api = {
    startTracking: vi.fn(async (id: string, at?: string) => {
      if (!online) return offline();
      if (!server.live) throw new Error('session is not live');
      server.tracking.add(id);
      if (at && !server.startedAt.has(id)) server.startedAt.set(id, at);
    }),
    finish: vi.fn(async (id: string, at?: string) => {
      if (!online) return offline();
      if (at && !server.finishedAt.has(id)) server.finishedAt.set(id, at);
      server.tracking.delete(id);
      server.finished.add(id);
    }),
  };
  const tracker = createTracker({ location, api, queue, logger, now: () => clock });
  return {
    tracker, queue, logger, location, api, server, logs, push,
    setOnline: (v: boolean) => (online = v),
    advance: (ms: number) => (clock += ms),
  };
}

describe('rastreamento', () => {
  let t: ReturnType<typeof setup>;
  beforeEach(() => (t = setup()));

  it('percurso de 1 h: envia tudo e calcula a distância com precisão', async () => {
    await t.tracker.start('ev1');
    expect(t.tracker.state).toBe('tracking');
    const fixes = walk({ seconds: 3600, everyS: 20, noiseM: 3 });
    for (const f of fixes) await t.tracker.onFixes([f]);
    expect(t.server.fixes).toHaveLength(fixes.length);
    // 1,4 m/s × 3600 s = 5040 m; ruído de GPS adiciona pouco.
    expect(t.server.distance).toBeGreaterThan(4900);
    expect(t.server.distance).toBeLessThan(5400);
  });

  it('descarta fixes imprecisos (ex.: sob prédios/túnel)', async () => {
    await t.tracker.start('ev1');
    const fixes = walk({ seconds: 1800, badEvery: 5 });
    for (const f of fixes) await t.tracker.onFixes([f]);
    expect(t.server.fixes.every((f) => f.accuracy <= 100)).toBe(true);
    expect(t.server.distance).toBeLessThan(1.4 * 1800 * 1.1);
  });

  it('sem internet: acumula, faz backoff e reenvia tudo ao reconectar', async () => {
    await t.tracker.start('ev1');
    const fixes = walk({ seconds: 600, everyS: 20 });
    await t.tracker.onFixes(fixes.slice(0, 5));
    t.setOnline(false);
    for (const f of fixes.slice(5, 20)) {
      await t.tracker.onFixes([f]);
      t.advance(20_000);
    }
    expect((await t.queue.state()).pending).toBe(15);
    const callsOffline = t.push.mock.calls.length;
    await t.tracker.onFixes(fixes.slice(20, 21)); // dentro do backoff: não tenta de novo
    expect(t.push.mock.calls.length).toBe(callsOffline);

    t.setOnline(true);
    await t.tracker.onConnectivity(true);
    expect((await t.queue.state()).pending).toBe(0);
    expect(t.server.fixes).toHaveLength(21);
    const events = t.logs.map((l) => l.event);
    expect(events).toEqual(expect.arrayContaining(['positions.queued', 'net.online', 'positions.push']));
    const failed = t.logs.find((l) => l.event === 'positions.push' && l.level === 'error');
    expect(failed).toMatchObject({ app_version: '1.0.0', error: 'TypeError: Network request failed' });
    expect(failed?.meta).toMatchObject({ ok: false, count: expect.any(Number) });
  });

  it('não registra coordenadas nos logs técnicos', async () => {
    await t.tracker.start('ev1');
    await t.tracker.onFixes(walk({ seconds: 60 }));
    await t.tracker.finish();
    expect(JSON.stringify(t.logs)).not.toMatch(/-12\.9|-38\.3/);
  });

  it('finalizar: para o GPS, envia o restante e para de aceitar posições', async () => {
    await t.tracker.start('ev1');
    await t.tracker.onFixes(walk({ seconds: 60 }));
    await t.tracker.finish();
    expect(t.location.stop).toHaveBeenCalled();
    expect(t.server.finished.has('ev1')).toBe(true);
    expect(t.tracker.state).toBe('finished');
    const before = t.server.fixes.length;
    await t.tracker.onFixes(walk({ seconds: 60 })); // task atrasada do SO
    expect(t.server.fixes).toHaveLength(before);
    expect(t.logs.map((l) => l.event)).toContain('session.end');
  });

  it('evento não iniciado/encerrado: recusa, não liga o GPS e guarda o motivo', async () => {
    t.server.live = false;
    expect(await t.tracker.start('ev1')).toBe('error');
    expect(t.location.start).not.toHaveBeenCalled();
    expect(t.tracker.startError).toMatch(/not live/);
    expect(await t.queue.activeSession()).toBeNull();
  });
});

describe('largada com rede ruim', () => {
  it('sem internet: grava já; ao voltar a rede confirma o início com a hora do toque, depois as posições', async () => {
    const t = setup();
    t.advance(1_000_000);
    t.setOnline(false);
    expect(await t.tracker.start('ev')).toBe('tracking');
    expect(t.location.start).toHaveBeenCalled();
    const tapped = new Date(1_000_000).toISOString();
    const fixes = walk({ seconds: 300, everyS: 20 });
    for (const f of fixes) { await t.tracker.onFixes([f]); t.advance(20_000); }
    expect(t.server.fixes).toHaveLength(0);
    expect((await t.tracker.local()).startConfirmed).toBe(false);
    t.setOnline(true);
    await t.tracker.onConnectivity(true);
    expect(t.server.startedAt.get('ev')).toBe(tapped); // hora do toque, não a do envio
    expect(t.server.fixes).toHaveLength(fixes.length);
  });

  it('iniciou offline e o evento foi encerrado antes de conectar: para o GPS e explica', async () => {
    const t = setup();
    t.setOnline(false);
    await t.tracker.start('ev');
    t.server.live = false;
    t.setOnline(true);
    await t.tracker.onFixes(walk({ seconds: 20 }));
    expect(t.tracker.state).toBe('error');
    expect(t.tracker.startError).toMatch(/not live/);
    expect(t.location.stop).toHaveBeenCalled();
    expect(await t.queue.activeSession()).toBeNull();
  });

  it('toque duplo em Iniciar: uma só largada', async () => {
    const t = setup();
    await Promise.all([t.tracker.start('ev'), t.tracker.start('ev')]);
    expect(t.api.startTracking).toHaveBeenCalledTimes(1);
    expect(t.location.start).toHaveBeenCalledTimes(1);
  });

  it('iniciou e finalizou sem internet: tudo chega depois, na ordem certa e com as horas dos toques', async () => {
    const t = setup();
    t.setOnline(false);
    await t.tracker.start('ev');
    await t.tracker.onFixes(walk({ seconds: 60, everyS: 20 }));
    t.advance(60_000);
    await expect(t.tracker.finish()).rejects.toThrow(/offline/);
    const tappedEnd = new Date(60_000).toISOString();
    t.advance(600_000); // 10 min depois, com sinal
    t.setOnline(true);
    await t.tracker.finish();
    expect(t.server.startedAt.get('ev')).toBe(new Date(0).toISOString());
    expect(t.server.finishedAt.get('ev')).toBe(tappedEnd);
    expect(t.server.fixes.length).toBeGreaterThan(0);
  });
});

describe('chegada', () => {
  it('finalizou sem internet: conclui sozinho quando a rede volta', async () => {
    const t = setup();
    await t.tracker.start('ev');
    t.setOnline(false);
    await expect(t.tracker.finish()).rejects.toThrow(/offline/);
    t.setOnline(true);
    await t.tracker.onConnectivity(true);
    expect(t.server.finished.has('ev')).toBe(true);
    expect(t.tracker.state).toBe('finished');
  });

  it('toque duplo em Finalizar: um só aviso ao servidor', async () => {
    const t = setup();
    await t.tracker.start('ev');
    await Promise.all([t.tracker.finish(), t.tracker.finish()]);
    expect(t.api.finish).toHaveBeenCalledTimes(1);
  });

  it('posições atrasadas do SO depois de Finalizar (mesmo sem internet) são ignoradas', async () => {
    const t = setup();
    await t.tracker.start('ev');
    await t.tracker.onFixes(walk({ seconds: 20 }));
    t.setOnline(false);
    await expect(t.tracker.finish()).rejects.toThrow(/offline/);
    const pending = (await t.queue.state()).pending;
    await t.tracker.onFixes(walk({ seconds: 60 })); // entregues pelo Android depois do toque
    expect((await t.queue.state()).pending).toBe(pending);
  });

  it('não finaliza com posições presas na fila (o servidor recusaria depois)', async () => {
    const t = setup();
    await t.tracker.start('ev');
    t.setOnline(false);
    await t.tracker.onFixes(walk({ seconds: 60, everyS: 20 }));
    await expect(t.tracker.finish()).rejects.toThrow(/offline/);
    expect(t.server.finished.has('ev')).toBe(false);
  });
});

describe('permissão de localização', () => {
  it('negada: não inicia nada e registra o motivo', async () => {
    const t = setup({ permission: 'denied' });
    expect(await t.tracker.start('ev1')).toBe('permission_denied');
    expect(t.api.startTracking).not.toHaveBeenCalled();
    expect(t.location.start).not.toHaveBeenCalled();
    await t.logger.flush();
    expect(t.logs[0]).toMatchObject({ level: 'warn', event: 'gps.permission_denied' });
  });
});

describe('encerrado pelo servidor', () => {
  it('desliga o GPS quando o servidor recusa por participação encerrada', async () => {
    const t = setup();
    await t.tracker.start('race');
    t.server.tracking.delete('race'); // criador encerrou para todos
    await t.tracker.onFixes(walk({ seconds: 20 }));
    expect(t.tracker.state).toBe('finished');
    expect(t.location.stop).toHaveBeenCalled();
    expect(await t.queue.activeSession()).toBeNull();
    expect(t.logs.map((l) => l.event)).toContain('session.ended_by_server');
  });

  it('erro de rede NÃO desliga o GPS', async () => {
    const t = setup();
    await t.tracker.start('ev');
    t.setOnline(false);
    await t.tracker.onFixes(walk({ seconds: 20 }));
    expect(t.tracker.state).toBe('tracking');
    expect(t.location.stop).not.toHaveBeenCalled();
  });
});

describe('bateria (prova de 10 h)', () => {
  it('agrupa envios: no máximo 1 por intervalo, sem perder nenhum fix', async () => {
    const t = setup({ minIntervalMs: 55_000 });
    await t.tracker.start('ev');
    // 10 h correndo/caminhando com um fix a cada 7 s (iOS entrega por distância).
    const fixes = walk({ seconds: 10 * 3600, everyS: 7, noiseM: 3 });
    for (const f of fixes) {
      await t.tracker.onFixes([f]);
      t.advance(7_000);
    }
    await t.tracker.finish();
    expect(t.server.fixes).toHaveLength(fixes.length);
    // Sem agrupar seriam ~5100 envios; 1×/min, ~600.
    expect(t.push.mock.calls.length).toBeLessThanOrEqual(10 * 3600 / 56 + 2);
    // Logs saíram durante o percurso (a cada ~10 min), não só no fim.
    expect(t.logs.filter((l) => l.event === 'positions.push').length).toBeGreaterThan(550);
  });

  it('o primeiro fix vai na hora e sync() envia sem esperar o intervalo', async () => {
    const t = setup({ minIntervalMs: 30_000 });
    await t.tracker.start('ev');
    const fixes = walk({ seconds: 60, everyS: 5 });
    await t.tracker.onFixes([fixes[0]]);
    expect(t.server.fixes).toHaveLength(1); // equipe vê a pessoa assim que ela começa
    t.advance(5_000);
    await t.tracker.onFixes([fixes[1]]);
    expect(t.server.fixes).toHaveLength(1); // aguardando o próximo lote
    await t.tracker.sync(); // ex.: antes de acionar emergência
    expect(t.server.fixes).toHaveLength(2);
  });
});

describe('reabrir o app durante o percurso', () => {
  it('religa o GPS sem apagar a fila nem perguntar permissão', async () => {
    const t = setup();
    await t.tracker.start('ev');
    t.setOnline(false);
    await t.tracker.onFixes(walk({ seconds: 60 }));
    const pending = (await t.queue.state()).pending;
    expect(pending).toBeGreaterThan(0);
    // App reaberto: tracker novo (memória zerada), GPS parado pelo SO, mesma fila persistida.
    const tracker2 = createTracker({ location: t.location, api: t.api, queue: t.queue, logger: t.logger });
    t.location.start.mockClear();
    t.location.requestPermission.mockClear();
    expect(await tracker2.resume('ev')).toBe('tracking');
    expect(t.location.start).toHaveBeenCalledTimes(1);
    expect(t.location.requestPermission).not.toHaveBeenCalled();
    expect((await t.queue.state()).pending).toBe(pending);
  });

  it('não religa durante/após finalizar (tela ainda mostra em percurso)', async () => {
    const t = setup();
    await t.tracker.start('ev');
    await t.tracker.finish();
    t.location.start.mockClear();
    await t.tracker.resume('ev');
    expect(t.location.start).not.toHaveBeenCalled();
    expect(await t.queue.activeSession()).toBeNull();
  });

  it('não liga de novo se o GPS já está rodando', async () => {
    const t = setup();
    const location = { ...t.location, isRunning: vi.fn(async () => true) };
    const tracker = createTracker({ location, api: t.api, queue: t.queue, logger: t.logger });
    await t.queue.reset('ev');
    t.location.start.mockClear();
    await tracker.resume('ev');
    expect(t.location.start).not.toHaveBeenCalled();
  });

  it('sem permissão: não tenta ligar (o SO recusaria) e registra', async () => {
    const t = setup();
    const location = { ...t.location, hasPermission: vi.fn(async () => false) };
    const tracker = createTracker({ location, api: t.api, queue: t.queue, logger: t.logger });
    await tracker.resume('ev');
    expect(t.location.start).not.toHaveBeenCalled();
    await t.logger.flush();
    expect(t.logs.map((l) => l.event)).toContain('gps.resume_no_permission');
  });
});

describe('finalizar sem internet', () => {
  it('não perde posições e dá para finalizar de novo quando a rede volta', async () => {
    const t = setup();
    await t.tracker.start('ev');
    await t.tracker.onFixes(walk({ seconds: 20 }));
    t.setOnline(false);
    await t.tracker.onFixes(walk({ seconds: 60, everyS: 20 }).slice(1));
    const pending = (await t.queue.state()).pending;
    await expect(t.tracker.finish()).rejects.toThrow();
    expect(t.location.stop).toHaveBeenCalled(); // GPS desligado mesmo assim
    expect((await t.queue.state()).pending).toBe(pending); // nada perdido
    t.setOnline(true);
    await t.tracker.finish();
    expect(t.server.finished.has('ev')).toBe(true);
    expect((await t.queue.state()).pending).toBe(0);
    expect(t.tracker.state).toBe('finished');
  });

  it('app reaberto (fila vazia) com servidor em percurso: finalizar avisa o servidor', async () => {
    const t = setup();
    await t.tracker.start('ev');
    await t.queue.reset(null); // memória/fila perdidas
    const fresh = createTracker({ location: t.location, api: t.api, queue: t.queue, logger: t.logger });
    await fresh.finish('ev');
    expect(t.server.finished.has('ev')).toBe(true);
  });
});
