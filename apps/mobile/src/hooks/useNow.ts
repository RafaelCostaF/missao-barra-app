import { useEffect, useState } from 'react';
import { useAppActive } from './useAppActive';

/** Relógio que atualiza o estado "sinal desatualizado" sem depender de novos dados. Para em 2º plano. */
export function useNow(everyMs = 15_000) {
  const active = useAppActive();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- ao voltar do 2º plano, atualiza na hora
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs, active]);
  return now;
}
