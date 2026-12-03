import { useEffect, useState } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { api } from '@/lib/services';

const KEY = 'mb.me';

/** Id do usuário logado. Guardado no aparelho: sem internet (largada lotada) a tela ainda sabe quem é você. */
export function useMe() {
  const [me, setMe] = useState('');
  useEffect(() => {
    let alive = true;
    void AsyncStorage.getItem(KEY).then((v) => alive && v && setMe((cur) => cur || v));
    void api.me().then((id) => {
      if (!alive) return;
      setMe(id);
      void AsyncStorage.setItem(KEY, id);
    }).catch(() => undefined);
    return () => { alive = false; };
  }, []);
  return me;
}
