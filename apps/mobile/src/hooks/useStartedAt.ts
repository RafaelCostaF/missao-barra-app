import { useEffect, useState } from 'react';
import { api } from '@/lib/services';

/** Hora em que a pessoa iniciou/finalizou o percurso (auditoria do servidor): base do tempo e do pace médio. */
export function useStartedAt(sessionId: string, userId: string, status?: string, known?: { started_at?: string | null; finished_at?: string | null }) {
  const [at, setAt] = useState<{ start: string | null; end: string | null }>({ start: null, end: null });
  useEffect(() => {
    if (!userId) return;
    void api.timeline(sessionId, userId).then((ev) => setAt({
      start: ev.find((e) => e.event === 'tracking')?.at ?? null,
      end: [...ev].reverse().find((e) => e.event === 'finished')?.at ?? null,
    })).catch(() => undefined);
  }, [sessionId, userId, status]);
  // Hora dos toques gravada pelo servidor (0016) vale mais que a hora em que o aviso chegou.
  return { start: known?.started_at ?? at.start, end: status === 'finished' ? known?.finished_at ?? at.end : null };
}
