import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, pool, signUp, sys } from './helpers';

// Largada e chegada: hora do toque, reenvios, finalizar por engano, percurso circular.
let admin: string, ana: string, bia: string, caio: string, ev: string;
const LAT = -12.957, LNG = -38.3537;
const west = (m: number) => LNG - m / 108_500;
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const fixAt = (m: number, minAgo: number) => ({ lat: LAT, lng: west(m), accuracy: 5, recordedAt: ago(minAgo) });
const push = (u: string, fixes: object[], d = 0) => as(u, (q) => q(`select push_positions($1, $2, $3)`, [ev, JSON.stringify(fixes), d]));
const row = async (u: string) => (await sys(`select status, started_at, finished_at, finish_auto, distance_m from participants where session_id = $1 and user_id = $2`, [ev, u]))[0];

beforeAll(async () => {
  admin = await signUp('admin-sf', 'admin');
  ana = await signUp('ana-sf');
  bia = await signUp('bia-sf');
  caio = await signUp('caio-sf');
  [{ id: ev }] = await as(admin, (q) => q(`insert into sessions (kind, name, owner_id, status, is_test) values ('official', 'Circular', $1, 'live', true) returning id`, [admin]));
  // Circular: largada e chegada no mesmo lugar, retorno a 3 km.
  for (const [name, km, m] of [['Largada', 0, 0], ['Retorno', 3, 3000], ['Chegada', 6, 0]] as const)
    await as(admin, (q) => q(`insert into checkpoints (session_id, name, km, lat, lng) values ($1,$2,$3,$4,$5)`, [ev, name, km, LAT, west(m)]));
  for (const u of [ana, bia, caio]) await as(u, (q) => q(`insert into participants (session_id, user_id) values ($1, $2)`, [ev, u]));
});
afterAll(() => pool.end());

describe('largada', () => {
  it('sem internet na largada: hora do toque chega depois e vale', async () => {
    const t = await as(ana, (q) => q(`select start_tracking($1, $2) t`, [ev, ago(40)]));
    expect(Math.abs(Date.parse(t[0].t) - Date.parse(ago(40)))).toBeLessThan(2000);
    expect((await row(ana)).status).toBe('tracking');
  });

  it('reenvio (resposta perdida) não dá erro nem muda a hora', async () => {
    const before = (await row(ana)).started_at;
    await as(ana, (q) => q(`select start_tracking($1, $2)`, [ev, ago(1)]));
    expect((await row(ana)).started_at).toEqual(before);
  });

  it('hora no futuro (relógio errado) vira agora; hora absurda no passado é limitada', async () => {
    await as(bia, (q) => q(`select start_tracking($1, $2)`, [ev, new Date(Date.now() + 3600_000).toISOString()]));
    expect(Date.parse((await row(bia)).started_at)).toBeLessThanOrEqual(Date.now() + 1000);
    await as(caio, (q) => q(`select start_tracking($1, $2)`, [ev, '2020-01-01T00:00:00Z']));
    expect(Date.parse((await row(caio)).started_at)).toBeGreaterThan(Date.now() - 12.1 * 3600_000);
  });

  it('campos de início/fim não podem ser forjados por update direto', async () => {
    await expect(as(ana, (q) => q(`update participants set started_at = now() - interval '5 hours' where session_id = $1 and user_id = $2`, [ev, ana]))).rejects.toThrow(/server-managed/);
  });

  it('posição com hora no futuro (relógio adiantado) não trava os envios seguintes', async () => {
    await push(bia, [{ ...fixAt(0, 0), recordedAt: new Date(Date.now() + 3600_000).toISOString() }]);
    await new Promise((r) => setTimeout(r, 20));
    await push(bia, [fixAt(50, 0)]);
    const [{ n }] = await sys(`select count(*)::int n from positions where session_id = $1 and user_id = $2`, [ev, bia]);
    expect(n).toBe(2);
  });
});

describe('chegada', () => {
  it('finalizar com a hora do toque; reenvio é idempotente', async () => {
    // Ana: largada (40 min atrás), retorno, volta à chegada (5 min atrás).
    await push(ana, [fixAt(0, 39), fixAt(1500, 25), fixAt(3000, 20), fixAt(1500, 12), fixAt(0, 5)], 6000);
    const t = await as(ana, (q) => q(`select finish_tracking($1, $2) t`, [ev, ago(4)]));
    await as(ana, (q) => q(`select finish_tracking($1, $2)`, [ev, ago(0)])); // reenvio minutos depois
    const r = await row(ana);
    expect(r).toMatchObject({ status: 'finished', finish_auto: false });
    expect(r.finished_at).toEqual(new Date(t[0].t));
    expect(Math.abs(Date.parse(r.finished_at) - Date.parse(ago(4)))).toBeLessThan(2000);
  });

  it('relatório no circular: chegada registrada na volta, não na largada', async () => {
    const rows = await as(admin, (q) => q(`select * from session_report($1)`, [ev]));
    const a = rows.find((x) => x.user_id === ana)!;
    expect(a.passages.map((p: any) => [p.name, Math.round(p.elapsed_s / 60)])).toEqual([['Largada', 1], ['Retorno', 20], ['Chegada', 35]]);
    expect(Math.round(a.duration_s / 60)).toBe(36); // toque em iniciar → toque em finalizar
  });

  it('finalizou por engano: retoma mantendo início e distância', async () => {
    const before = await row(ana);
    await as(ana, (q) => q(`select start_tracking($1)`, [ev]));
    const r = await row(ana);
    expect(r).toMatchObject({ status: 'tracking', finished_at: null, distance_m: before.distance_m });
    expect(r.started_at).toEqual(before.started_at);
    await as(ana, (q) => q(`select finish_tracking($1)`, [ev]));
  });

  it('esqueceu de finalizar: encerramento do evento usa a passagem pela chegada', async () => {
    // Caio passou na chegada há 10 min e continuou com o app ligado.
    await push(caio, [fixAt(0, 30), fixAt(3000, 20), fixAt(0, 10), fixAt(2000, 1)], 8000);
    await as(admin, (q) => q(`update sessions set status = 'ended' where id = $1`, [ev]));
    expect((await row(caio)).finish_auto).toBe(true);
    const [c] = await as(admin, (q) => q(`select finished_at from session_report($1) where user_id = $2`, [ev, caio]));
    expect(Math.abs(Date.parse(c.finished_at) - Date.parse(ago(10)))).toBeLessThan(5000);
  });

  it('não retoma com o evento encerrado', async () => {
    await expect(as(ana, (q) => q(`select start_tracking($1)`, [ev]))).rejects.toThrow(/not live/);
  });
});
