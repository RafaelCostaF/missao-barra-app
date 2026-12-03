import { useEffect, useState } from 'react';
import { AppState } from 'react-native';

/**
 * true com o app na tela. Em 2º plano (tela bloqueada no bolso) o Android mantém o JS rodando
 * pelo serviço de localização: relógios, bússola e recargas da tela devem parar para poupar bateria.
 */
export function useAppActive() {
  const [active, setActive] = useState(AppState.currentState !== 'background');
  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => setActive(s === 'active'));
    return () => sub.remove();
  }, []);
  return active;
}
