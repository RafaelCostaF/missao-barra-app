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

export const supabase = createClient(url, anonKey, {
  auth: { storage: AsyncStorage, autoRefreshToken: true, persistSession: true, detectSessionInUrl: false },
});
export const api = createApi(supabase);

/** Campos anexados a todo log; sessionId/pseudoUser são preenchidos em tempo de execução. */
export const logContext: { session_id?: string; pseudo_user?: string } = {};

export const logger = createLogger({
  endpoint: `${url}/functions/v1/log-ingest`,
  getAuthToken: async () => (await supabase.auth.getSession()).data.session?.access_token ?? null,
  storage: AsyncStorage,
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
  api: { startTracking: api.startTracking, finish: api.finish },
  queue,
  logger,
});
