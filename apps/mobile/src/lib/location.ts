import Constants, { ExecutionEnvironment } from 'expo-constants';
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import { AppState, Platform } from 'react-native';
import { toFix, type Fix, type LocationProvider } from '@mb/core';

/** Expo Go não suporta localização em 2º plano: usa GPS em 1º plano (app aberto). */
export const backgroundSupported = Platform.OS !== 'web' && Constants.executionEnvironment !== ExecutionEnvironment.StoreClient;

let handlers: { onFixes: (f: Fix[]) => Promise<void>; onError: (e: unknown) => Promise<void>; onPowerMode?: (low: boolean) => Promise<void> } | null = null;
let foregroundWatch: Location.LocationSubscription | null = null;

export const LOCATION_TASK = 'mb-location';

/**
 * Ajustes de bateria para provas de até ~10 h. O envio à rede é agrupado na fila (services.ts).
 * Android: 1 fix a cada 20 s por tempo (sem filtro de distância: quem PARA — hidratação, lesão —
 * continua aparecendo, em vez de virar "sem sinal"); o SO agrupa entregas a cada 60 s.
 * iOS ignora o intervalo de tempo e entrega por distância: 10 m mantém quem está parado visível
 * pelo ruído normal do GPS sem acordar o app a cada segundo.
 * Precisão "High" = ~10 m (não "Highest"/"BestForNavigation", que gastam bem mais).
 */
const ios = Platform.OS === 'ios';
const OPTIONS: Location.LocationTaskOptions = {
  accuracy: Location.Accuracy.High,
  timeInterval: 20_000,
  distanceInterval: ios ? 10 : 0,
  deferredUpdatesInterval: 60_000,
  activityType: Location.ActivityType.Fitness,
  pausesUpdatesAutomatically: false,
  showsBackgroundLocationIndicator: true,
  foregroundService: {
    notificationTitle: 'Missão Barra — localização ativa',
    notificationBody: 'Sua localização está sendo compartilhada. Finalize o percurso para parar.',
    notificationColor: '#C93C05',
  },
};

/** Bateria baixa (≤ 20%): menos fixes e precisão menor; ainda dá para achar a pessoa no percurso. */
const LOW_POWER: Location.LocationTaskOptions = {
  ...OPTIONS,
  accuracy: Location.Accuracy.Balanced,
  // 1 fix/min, entregue junto com o envio de 1×/min: posição no servidor fica < 3 min ("sem sinal").
  timeInterval: 60_000,
  distanceInterval: ios ? 25 : 0,
  deferredUpdatesInterval: 60_000,
};

/** Modo desejado (pela bateria) e o que está de fato aplicado no GPS. */
let wantLow = false;
let appliedLow = false;
const options = () => (wantLow ? LOW_POWER : OPTIONS);

async function startUpdates() {
  const low = wantLow;
  const o = options();
  if (backgroundSupported) await Location.startLocationUpdatesAsync(LOCATION_TASK, o);
  else {
    foregroundWatch?.remove();
    foregroundWatch = await Location.watchPositionAsync(
      { accuracy: o.accuracy, timeInterval: o.timeInterval, distanceInterval: o.distanceInterval },
      (l) => void handlers?.onFixes([toFix(l)]),
      (reason) => void handlers?.onError(new Error(reason)),
    );
  }
  appliedLow = low;
}

async function isRunning() {
  return backgroundSupported ? Location.hasStartedLocationUpdatesAsync(LOCATION_TASK).catch(() => false) : foregroundWatch !== null;
}

/**
 * Aplica o modo desejado se ainda não está aplicado. O Android NÃO deixa reiniciar o serviço de
 * localização com o app em 2º plano (ForegroundServiceStartNotAllowedException): lá a troca fica
 * pendente até o app voltar à tela (bootstrap chama isto no AppState "active"). iOS troca na hora.
 */
export async function applyPowerMode() {
  if (wantLow === appliedLow) return;
  if (Platform.OS === 'android' && AppState.currentState !== 'active') return;
  if (!(await isRunning())) return;
  await startUpdates();
  await handlers?.onPowerMode?.(appliedLow);
}

/**
 * Chamado a cada envio com a bateria atual. Entra no modo econômico com ≤ 20% (fora da tomada)
 * e só volta com ≥ 30% (evita ficar alternando).
 */
export async function adaptToBattery(pct: number | null, charging: boolean) {
  if (pct === null) return;
  wantLow = charging ? false : wantLow ? pct < 30 : pct <= 20;
  await applyPowerMode();
}

export const expoLocation: LocationProvider = {
  async requestPermission() {
    const fg = await Location.requestForegroundPermissionsAsync();
    if (fg.status !== 'granted') return 'denied';
    // Sem "Sempre", o rastreio só funciona com o app aberto; seguimos e a UI avisa.
    if (backgroundSupported) await Location.requestBackgroundPermissionsAsync().catch(() => undefined);
    return 'granted';
  },
  start: startUpdates,
  isRunning,
  async hasPermission() {
    return (await Location.getForegroundPermissionsAsync()).status === 'granted';
  },
  async stop() {
    foregroundWatch?.remove();
    foregroundWatch = null;
    if (backgroundSupported && (await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK))) await Location.stopLocationUpdatesAsync(LOCATION_TASK);
  },
};

export async function hasBackgroundPermission() {
  return backgroundSupported && (await Location.getBackgroundPermissionsAsync()).status === 'granted';
}

/** Precisa ser definido no escopo do módulo para rodar com o app em 2º plano. */
export function defineLocationTask(onFixes: (f: Fix[]) => Promise<void>, onError: (e: unknown) => Promise<void>, onPowerMode?: (low: boolean) => Promise<void>) {
  handlers = { onFixes, onError, onPowerMode };
  if (!backgroundSupported || TaskManager.isTaskDefined(LOCATION_TASK)) return;
  TaskManager.defineTask<{ locations: Location.LocationObject[] }>(LOCATION_TASK, async ({ data, error }) => {
    if (error) return onError(error);
    await onFixes(data.locations.map(toFix));
  });
}
