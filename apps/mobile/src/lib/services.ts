// Instâncias únicas do app. Também carregado pela task de GPS em 2º plano (sem UI).
import 'react-native-url-polyfill/auto';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createClient } from '@supabase/supabase-js';
import Constants from 'expo-constants';
import * as Battery from 'expo-battery';
import * as Device from 'expo-device';
import { Platform } from 'react-native';
import { createApi, createLogger, createPositionQueue, createTracker } from '@mb/core';
import { adaptToBattery, expoLocation } from './location';

const url = process.env.EXPO_PUBLIC_SUPABASE_URL!;
const anonKey = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY!;

/**
 * Toda requisição com prazo. Sinal fraco / Wi-Fi sem internet podem deixar uma requisição pendurada
 * para sempre: a fila de posições parava de enviar e "Finalizar" girava sem fim. Upload de foto tem mais prazo.
 */
export function fetchWithTimeout(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const ms = String(input).includes('/storage/') ? 120_000 : 30_000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  init.signal?.addEventListener?.('abort', () => ctrl.abort());
  return fetch(input, { ...init, signal: ctrl.signal })
    .catch((e) => {
      throw ctrl.signal.aborted ? new TypeError(`Network request timed out after ${ms / 1000}s`) : e;
    })
    .finally(() => clearTimeout(timer));
}

export const supabase = createClient(url, anonKey, {
  auth: { storage: AsyncStorage, autoRefreshToken: true, persistSession: true, detectSessionInUrl: false },
  global: { fetch: fetchWithTimeout },
});
export const api = createApi(supabase);

/** Campos anexados a todo log; sessionId/pseudoUser são preenchidos em tempo de execução. */
export const logContext: { session_id?: string; pseudo_user?: string } = {};

export const logger = createLogger({
  endpoint: `${url}/functions/v1/log-ingest`,
  getAuthToken: async () => (await supabase.auth.getSession()).data.session?.access_token ?? null,
  storage: AsyncStorage,
  fetchImpl: fetchWithTimeout,
  context: () => ({
    ...logContext,
    app_version: Constants.expoConfig?.version,
    os: `${Platform.OS} ${Platform.Version}`,
    device: Device.modelName ?? undefined,
  }),
});

/**
 * Bateria em % (null se o aparelho não informa): a organização vê quem pode ficar sem sinal.
 * Também ajusta o GPS para o modo econômico quando está acabando.
 */
async function batteryPct() {
  const [level, state] = await Promise.all([
    Battery.getBatteryLevelAsync().catch(() => -1),
    Battery.getBatteryStateAsync().catch(() => Battery.BatteryState.UNKNOWN),
  ]);
  const pct = level < 0 ? null : Math.round(level * 100);
  const charging = state === Battery.BatteryState.CHARGING || state === Battery.BatteryState.FULL;
  void adaptToBattery(pct, charging).catch((e) => logger.error('gps.power_mode', e));
  return pct;
}

/**
 * Envia 1×/min (bateria: cada envio acorda o rádio). A equipe considera "sem sinal" após 3 min.
 * 55 s em vez de 60: o Android entrega a cada ~60 s e um envio "adiantado" por 1 s não pode esperar mais um ciclo.
 */
const SEND_EVERY_MS = 55_000;

export const queue = createPositionQueue(
  AsyncStorage,
  async (s, f, d) => api.pushPositions(s, f, d, await batteryPct()),
  logger,
  undefined,
  { minIntervalMs: SEND_EVERY_MS },
);
export const tracker = createTracker({
  location: expoLocation,
  api: {
    // Iniciou offline sem ter entrado no evento (inscrição também precisava de rede): entra e inicia.
    async startTracking(sessionId: string, at?: string) {
      try {
        return await api.startTracking(sessionId, at);
      } catch (e) {
        if (!/participation not found/.test((e as Error).message)) throw e;
        await api.joinEvent(sessionId);
        return api.startTracking(sessionId, at);
      }
    },
    finish: api.finish,
  },
  queue,
  logger,
});
