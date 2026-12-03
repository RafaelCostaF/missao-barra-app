import { describe, expect, it } from 'vitest';
import {
  averagePaceS, createRunStats, etaTo, lineToPoints, pathAhead, routeStatus, snapRoute, fmtClock, fmtPace, nearbyRunners, racePosition, routeEtas, routeProgress,
  type Checkpoint, type Fix, type LiveParticipant,
} from '../src';

const T0 = Date.parse('2026-11-08T05:00:00Z');
const LAT = -12.957, LNG = -38.3537;
const west = (m: number) => LNG - m / 108_500; // ~metros para oeste na latitude de Salvador
/** Corrida reta para oeste: `paceS` s/km, um fix a cada `every` s. */
function run(paceS: number, seconds: number, every = 20, startS = 0): Fix[] {
  const out: Fix[] = [];
  for (let s = startS; s <= startS + seconds; s += every)
    out.push({ lat: LAT, lng: west((s / paceS) * 1000), accuracy: 6, recordedAt: new Date(T0 + s * 1000).toISOString() });
  return out;
}
const cps: Checkpoint[] = [0, 10, 20].map((km, i) => ({ id: String(i), session_id: 's', name: ['Farol', 'Jardim de Alah', 'Barra'][i], km, lat: LAT, lng: west(km * 1000), kind: i ? (i === 2 ? 'finish' : 'stop') : 'start' }));

describe('métricas do corredor', () => {
  it('pace atual, médio em movimento, velocidade e parciais por km', () => {
    const st = createRunStats();
    st.add(run(360, 1500)); // 6:00/km por 25 min ≈ 4,17 km
    const s = st.snapshot(T0 + 1500 * 1000);
    expect(s.distanceM).toBeGreaterThan(4100);
    expect(s.distanceM).toBeLessThan(4250);
    expect(fmtPace(s.currentPaceS)).toMatch(/^(5:5\d|6:0\d)$/);
    expect(Math.round(s.speedKmh!)).toBe(10);
    expect(s.splits).toHaveLength(4);
    s.splits.forEach((x) => expect(Math.abs(x - 360)).toBeLessThan(15));
  });
  it('parado ou sem sinal: sem pace atual; parada não conta como tempo em movimento', () => {
    const st = createRunStats();
    st.add(run(360, 600));
    const stopped = Array.from({ length: 10 }, (_, i) => ({ ...run(360, 0, 20, 600)[0], recordedAt: new Date(T0 + (620 + i * 20) * 1000).toISOString() }));
    st.add(stopped);
    const s = st.snapshot(T0 + 800 * 1000);
    expect(s.currentPaceS).toBeNull();
    expect(Math.abs(s.movingS - 600)).toBeLessThan(25);
    expect(st.snapshot(T0 + 3600 * 1000).currentPaceS).toBeNull(); // sinal antigo
  });
  it('ignora fixes imprecisos', () => {
    const st = createRunStats();
    st.add(run(360, 300).map((f, i) => (i % 2 ? { ...f, lng: f.lng + 0.01, accuracy: 80 } : f)));
    expect(st.snapshot(T0 + 300_000).distanceM).toBeLessThan(900);
    expect(st.snapshot(T0 + 300_000).lastAccuracyM).toBe(80); // qualidade do GPS agora (última leitura)
  });
  it('formatos', () => {
    expect(fmtPace(342)).toBe('5:42');
    expect(fmtPace(null)).toBe('—');
    expect(fmtClock(3909)).toBe('1:05:09');
    expect(fmtClock(2530)).toBe('42:10');
    expect(fmtPace(averagePaceS(new Date(T0).toISOString(), 5000, T0 + 30 * 60_000))).toBe('6:00');
  });
});

describe('percurso e estimativas', () => {
  it('converte a posição no km oficial e estima chegada no pace atual', () => {
    const p = routeProgress({ lat: LAT + 0.0005, lng: west(4200) }, cps)!;
    expect(p.km).toBeCloseTo(4.2, 1);
    expect(p.offRouteM).toBeLessThan(80);
    const { next, finish } = routeEtas(cps, 4.2, 360, T0);
    expect(next).toMatchObject({ name: 'Jardim de Alah', remainingM: 5800 });
    expect(Math.round(next!.etaS!)).toBe(2088); // 5,8 km × 6:00
    expect(finish!.remainingM).toBe(15800);
    expect(new Date(finish!.at!).getTime()).toBe(T0 + 15.8 * 360 * 1000);
    expect(routeEtas(cps, 20, 360).finish).toBeNull();
    expect(etaTo(cps[1], 4.2, null).etaS).toBeNull();
  });
});

describe('a partir de onde a pessoa está (nunca do ponto zero)', () => {
  it('começando no meio do percurso: km e próximo ponto pela posição', () => {
    const r = routeStatus({ lat: LAT, lng: west(12_300) }, cps, 360, T0);
    expect(r.onRoute).toBe(true);
    expect(r.kmNow).toBeCloseTo(12.3, 1);
    expect(r.next).toMatchObject({ name: 'Barra' });
    expect(r.next!.remainingM).toBeCloseTo(7700, -2);
    expect(r.next!.straight).toBeUndefined();
  });
  it('fora do percurso: próximo é o ponto mais perto, em linha reta; chegada soma o resto do percurso', () => {
    // ~1,1 km ao norte do km 9,5 → o ponto mais perto é o Jardim de Alah (km 10).
    const r = routeStatus({ lat: LAT + 0.01, lng: west(9_500) }, cps, 360, T0);
    expect(r.onRoute).toBe(false);
    expect(r.kmNow).toBeNull();
    expect(r.next).toMatchObject({ name: 'Jardim de Alah', straight: true });
    expect(r.next!.remainingM).toBeGreaterThan(1000);
    expect(r.next!.remainingM).toBeLessThan(1300);
    expect(r.finish!.remainingM).toBeCloseTo(r.next!.remainingM + 10_000, 0);
    expect(r.next!.etaS).toBeCloseTo((r.next!.remainingM / 1000) * 360, 0);
  });
  it('sem posição ou sem percurso: não inventa', () => {
    expect(routeStatus(null, cps, 360).next).toBeNull();
    expect(routeStatus({ lat: LAT, lng: LNG }, [], 360).next).toBeNull();
  });
});

describe('quem está perto', () => {
  const now = T0;
  const p = (id: string, m: number, extra: Partial<LiveParticipant> = {}): LiveParticipant => ({
    session_id: 's', user_id: id, display_name: id, status: 'tracking', sharing: true, distance_m: m,
    last_at: new Date(now - 30_000).toISOString(), last_lat: LAT, last_lng: west(m), ...extra,
  });
  it('lista os próximos com à frente/atrás pelo percurso, ignorando sem sinal e longe', () => {
    const others = [p('bia', 4500), p('caio', 3950), p('duda', 9000), p('edu', 4300, { last_at: new Date(now - 10 * 60_000).toISOString() })];
    const near = nearbyRunners({ lat: LAT, lng: west(4200) }, 4.2, others, cps, 2000, now);
    expect(near.map((n) => n.name)).toEqual(['caio', 'bia']);
    expect(near[0].aheadM).toBeCloseTo(-250, -1);
    expect(near[1].aheadM).toBeCloseTo(300, -1);
  });
  it('posição na prova e distância para quem está à frente', () => {
    const field = [p('eu', 4200), p('bia', 4500), p('caio', 3900), p('zé', 100, { status: 'accepted' })];
    expect(racePosition('eu', field)).toEqual({ position: 2, total: 3, ahead: { name: 'bia', gapM: 300 } });
    expect(racePosition('bia', field)!.ahead).toBeNull();
  });
});

describe('percurso pelas ruas (caminho real)', () => {
  // Caminho em "L": 2 km para oeste e depois 2 km para o norte. Pontos de apoio: início (0), canto (2), fim (4).
  const north = (m: number) => LAT + m / 110_574;
  const path = [{ lat: LAT, lng: LNG }, { lat: LAT, lng: west(2000) }, { lat: north(2000), lng: west(2000) }];
  const L = [{ km: 0, lat: LAT, lng: LNG }, { km: 2, lat: LAT, lng: west(2000) }, { km: 4, lat: north(2000), lng: west(2000) }]
    .map((c, i) => ({ ...c, id: String(i), session_id: 's', name: `P${i}`, kind: 'stop' as const }));

  it('na rua certa da curva fica no percurso; a linha reta entre pontos não daria isso', async () => {
    const onStreet = { lat: north(1000), lng: west(2000) }; // metade da subida
    const viaPath = routeProgress(onStreet, L, path)!;
    expect(viaPath.offRouteM).toBeLessThan(20);
    expect(viaPath.km).toBeCloseTo(3, 1);
    // Na rua, no canto da curva: pela reta início→fim parece 1,3 km fora; pelo caminho real está na rua.
    const corner = { lat: north(30), lng: west(1990) };
    expect(routeProgress(corner, [L[0], L[2]])!.offRouteM).toBeGreaterThan(1000);
    expect(routeProgress(corner, [L[0], L[2]], path)!.offRouteM).toBeLessThan(40);
  });
  it('caminho à frente começa onde a pessoa está e segue até o fim', () => {
    const st = routeStatus({ lat: LAT, lng: west(1000) }, L, 360, T0, path);
    expect(st.kmNow).toBeCloseTo(1, 1);
    const ahead = pathAhead(path, st.along!);
    expect(ahead[0].lng).toBeCloseTo(west(1000), 4);
    expect(ahead.at(-1)).toEqual(path.at(-1));
    expect(ahead).toHaveLength(3);
  });
  it('snapRoute usa o roteador a pé e devolve GeoJSON; erro do serviço vira exceção', async () => {
    const ok = (async () => new Response(JSON.stringify({ code: 'Ok', routes: [{ geometry: { type: 'LineString', coordinates: [[-38.1, -12.9], [-38.2, -12.95]] } }] }))) as unknown as typeof fetch;
    expect(await snapRoute([path[0], path[2]], ok)).toEqual({ type: 'LineString', coordinates: [[-38.1, -12.9], [-38.2, -12.95]] });
    const bad = (async () => new Response(JSON.stringify({ code: 'NoRoute' }), { status: 400 })) as unknown as typeof fetch;
    await expect(snapRoute([path[0], path[2]], bad)).rejects.toThrow(/NoRoute/);
    expect(lineToPoints({ type: 'LineString', coordinates: [[-38.1, -12.9], [-38.2, -12.95]] })).toEqual([{ lat: -12.9, lng: -38.1 }, { lat: -12.95, lng: -38.2 }]);
  });
});

describe('percurso de ida e volta / circular (largada = chegada)', () => {
  // Farol → retorno a 5 km → volta ao Farol: o mesmo lugar é km 2 na ida e km 8 na volta.
  const out: Checkpoint[] = [
    { id: 'a', session_id: 's', name: 'Largada', km: 0, lat: LAT, lng: west(0), kind: 'start' },
    { id: 'b', session_id: 's', name: 'Retorno', km: 5, lat: LAT, lng: west(5000), kind: 'stop' },
    { id: 'c', session_id: 's', name: 'Chegada', km: 10, lat: LAT, lng: west(0), kind: 'finish' },
  ];
  const path = [{ lat: LAT, lng: west(0) }, { lat: LAT, lng: west(5000) }, { lat: LAT + 0.00003, lng: west(0) }];
  const at2km = { lat: LAT, lng: west(2000) };

  it('na volta, a dica de km percorrido coloca a pessoa no km 8 (não no 2 da ida)', () => {
    expect(routeProgress(at2km, out, path, 2.1)!.km).toBeCloseTo(2, 0);
    expect(routeProgress(at2km, out, path, 7.9)!.km).toBeCloseTo(8, 0);
  });

  it('na largada mostra o 1º ponto; perto do fim mostra a chegada', () => {
    const start = routeStatus({ lat: LAT, lng: west(30) }, out, 360, T0, path, 0.03);
    expect(start.next?.name).toBe('Retorno');
    const end = routeStatus({ lat: LAT, lng: west(300) }, out, 360, T0, path, 9.7);
    expect(end.next?.name).toBe('Chegada');
    expect(end.next!.remainingM).toBeLessThan(400);
  });

  it('sem dica, comportamento antigo (o mais perto)', () => {
    expect(routeProgress(at2km, out, path)!.km).toBeCloseTo(2, 0);
  });
});
