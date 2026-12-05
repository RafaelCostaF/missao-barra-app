// Mapa do percurso guardado no celular (Android/MapLibre): na largada lotada ou em trecho sem sinal o mapa
// continua aparecendo. Tamanho pequeno: os blocos do OpenFreeMap vão até o zoom 14 (acima disso o mapa
// amplia os mesmos dados), então um percurso de ~20 km com margem dá poucos MB.
import type { OfflinePack } from '@maplibre/maplibre-react-native';
import { logger } from '@/lib/services';
import { usesMapLibre } from './index';
import { MAP_STYLE } from './style';

const MARGIN_DEG = 0.015; // ~1,5 km em volta do percurso
const KEEP = 3; // percursos guardados no máximo (os mais recentes)

type Meta = { name?: string; key?: string; at?: number };

export async function prefetchRouteArea(sessionId: string, points: { lat: number; lng: number }[]) {
  if (!usesMapLibre || !points.length) return;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { OfflineManager } = require('@maplibre/maplibre-react-native') as typeof import('@maplibre/maplibre-react-native');
    const lats = points.map((p) => p.lat), lngs = points.map((p) => p.lng);
    const bounds: [number, number, number, number] = [
      Math.min(...lngs) - MARGIN_DEG, Math.min(...lats) - MARGIN_DEG, Math.max(...lngs) + MARGIN_DEG, Math.max(...lats) + MARGIN_DEG,
    ];
    const name = `route-${sessionId}`;
    const key = `${MAP_STYLE}|${bounds.map((v) => v.toFixed(3)).join(',')}`;
    const packs = await OfflineManager.getPacks();
    const meta = (p: OfflinePack) => p.metadata as Meta;
    const same = packs.find((p) => meta(p).name === name);
    if (same && meta(same).key === key) {
      const st = await same.status();
      if (st.state !== 'complete') await same.resume();
      return;
    }
    if (same) await OfflineManager.deletePack(same.id); // percurso mudou
    // Só os mais recentes ficam guardados.
    const others = packs.filter((p) => meta(p).name?.startsWith('route-') && p !== same)
      .sort((a, b) => (meta(b).at ?? 0) - (meta(a).at ?? 0));
    for (const old of others.slice(KEEP - 1)) await OfflineManager.deletePack(old.id).catch(() => undefined);
    await OfflineManager.createPack(
      { mapStyle: MAP_STYLE, bounds, minZoom: 10, maxZoom: 14, metadata: { name, key, at: Date.now() } },
      () => undefined,
      (_pack, err) => void logger.warn('map.offline_error', { session_id: sessionId, message: String(err?.message ?? err) }),
    );
    await logger.info('map.offline_start', { session_id: sessionId });
  } catch (e) {
    await logger.warn('map.offline_failed', { session_id: sessionId, message: String((e as Error)?.message ?? e) });
  }
}
