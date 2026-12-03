import { useEffect } from 'react';
import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import { toNotice, type Change } from '@mb/core';
import { api, supabase } from '@/lib/services';

Notifications.setNotificationHandler({
  handleNotification: async () => ({ shouldShowBanner: true, shouldShowList: true, shouldPlaySound: true, shouldSetBadge: false }),
});

/**
 * Convites, amizades e alertas viram notificações locais (sem servidor de push no MVP).
 *
 * Bateria/dados: `participants` só com o filtro do próprio usuário. Sem filtro, cada envio de
 * posição de cada corredor do evento chegava em todos os celulares (inclusive em 2º plano).
 * Alertas de outras pessoas: só para a organização (admin) ou em corrida entre amigos; num
 * evento oficial o corredor não recebe "Fulano sem sinal" de desconhecidos.
 */
export function useNotices(userId: string | null) {
  useEffect(() => {
    if (!userId) return;
    if (Platform.OS !== 'web') void Notifications.requestPermissionsAsync().catch(() => undefined);
    const names = new Map<string, string>();
    const kinds = new Map<string, string>();
    let admin: boolean | null = null;
    void api.profile().then((p) => (admin = p.role === 'admin')).catch(() => (admin = false));

    async function relevant(change: Change) {
      if (change.table !== 'alerts' || change.new.user_id === userId) return true;
      if (admin) return true;
      const sid = change.new.session_id as string;
      if (!kinds.has(sid)) {
        const { data } = await supabase.from('sessions').select('kind').eq('id', sid).maybeSingle();
        kinds.set(sid, data?.kind ?? 'official');
      }
      return kinds.get(sid) === 'private';
    }

    async function onChange(change: Change) {
      if (!(await relevant(change))) return;
      const ids = [change.new.requester, change.new.addressee, change.new.user_id].filter(Boolean);
      const missing = ids.filter((i) => !names.has(i));
      if (missing.length) {
        const { data } = await supabase.from('profiles').select('id, display_name').in('id', missing);
        data?.forEach((p) => names.set(p.id, p.display_name));
      }
      const notice = toNotice(change, userId!, (id) => names.get(id) ?? 'Alguém');
      // Na web não há notificação local (a versão web é só prévia/vídeo).
      if (notice && Platform.OS !== 'web') await Notifications.scheduleNotificationAsync({ content: { title: notice.title, body: notice.body }, trigger: null }).catch(() => undefined);
    }

    const mine = api.subscribe(`notices-me:${userId}`, ['participants'], (c) => void onChange(c), `user_id=eq.${userId}`);
    const shared = api.subscribe(`notices:${userId}`, ['friendships', 'alerts', 'help_messages'], (c) => void onChange(c));
    return () => {
      void supabase.removeChannel(mine);
      void supabase.removeChannel(shared);
    };
  }, [userId]);
}
