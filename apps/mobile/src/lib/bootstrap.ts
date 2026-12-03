// Ligações globais: task de GPS, rede, erros não tratados e flush de logs.
import { AppState } from 'react-native';
import * as Network from 'expo-network';
import { applyPowerMode, defineLocationTask } from './location';
import { logger, supabase, tracker } from './services';

defineLocationTask(tracker.onFixes, tracker.onLocationError, (low) => logger.info('gps.power_mode', { low }));

let online: boolean | null = null;
Network.addNetworkStateListener((s) => {
  const now = Boolean(s.isConnected && s.isInternetReachable !== false);
  if (now !== online && online !== null) void tracker.onConnectivity(now);
  online = now;
});

// Renovação automática do login só com o app na tela (recomendação do Supabase para RN):
// em 2º plano o timer acordava o app à toa; cada requisição renova o token se expirou.
if (AppState.currentState === 'active') supabase.auth.startAutoRefresh();
AppState.addEventListener('change', (s) => {
  if (s === 'active') {
    supabase.auth.startAutoRefresh();
    void applyPowerMode().catch((e) => logger.error('gps.power_mode', e)); // troca pendente (Android)
  }
  else supabase.auth.stopAutoRefresh();
  if (s === 'background') void logger.flush();
});

const g = globalThis as unknown as { ErrorUtils?: { getGlobalHandler(): (e: unknown, fatal?: boolean) => void; setGlobalHandler(h: (e: unknown, fatal?: boolean) => void): void } };
const previous = g.ErrorUtils?.getGlobalHandler();
g.ErrorUtils?.setGlobalHandler((e, fatal) => {
  void logger.error(fatal ? 'app.crash' : 'app.error', e).finally(() => previous?.(e, fatal));
});
