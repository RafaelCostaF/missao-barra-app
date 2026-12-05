import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Animated, Easing, Linking, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import Ionicons from '@expo/vector-icons/Ionicons';
import { router, Stack, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { getSignalState, lineToPoints, OfflineError, profileMissing, type LiveParticipant, type TrackerState } from '@mb/core';
import * as Location from 'expo-location';
import { useMe } from '@/hooks/useMe';
import { prefetchRouteArea } from '@/lib/maps/offline';
import { Body, Button, FadeIn, Screen, StatusDot } from '@/components/ui';
import { c, font, radius, shadow } from '@/theme';
import { LiveMap } from '@/components/LiveMap';
import { RunPanel } from '@/components/RunPanel';
import { RunnerView } from '@/components/RunnerView';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useLiveSession } from '@/hooks/useLiveSession';
import { useNow } from '@/hooks/useNow';
import { useKeepAwake } from 'expo-keep-awake';
import { backgroundSupported, hasBackgroundPermission } from '@/lib/location';
import { api, logContext, logger, tracker } from '@/lib/services';

/** Tela única de monitoramento: evento oficial e corrida privada só diferem nos botões disponíveis. */
export default function SessionScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { session, participants, checkpoints, alerts, reload } = useLiveSession(id);
  const now = useNow(5_000); // métricas do corredor atualizam a cada 5 s
  const me = useMe();
  const [local, setLocal] = useState<Awaited<ReturnType<typeof tracker.local>>>({ sessionId: null });
  const [consent, setConsent] = useState(false);
  const [trackerState, setTrackerState] = useState<TrackerState>(tracker.state);
  const [busy, setBusy] = useState(false);
  const [missing, setMissing] = useState<string[]>([]);
  const [showMap, setShowMap] = useState<boolean | null>(null);
  const [holdHint, setHoldHint] = useState(false);

  // Percurso gravado NESTE aparelho (pode estar à frente do servidor quando falta internet).
  useEffect(() => void tracker.local().then(setLocal), [trackerState, now]);
  // Ao voltar do Perfil, o lembrete some sem recarregar a tela.
  useFocusEffect(useCallback(() => void api.myContact().then((ct) => setMissing(profileMissing(ct))).catch(() => undefined), []));
  useEffect(() => tracker.subscribe(setTrackerState), []);
  useEffect(() => {
    logContext.session_id = id;
    return () => void (logContext.session_id = undefined);
  }, [id]);

  const here = local.sessionId === id;
  const pendingFinish = here && !!local.finishedAt; // finalizou aqui, falta avisar o servidor (sem internet)
  const localTracking = here && !local.finishedAt;
  // Reaberto durante o percurso (app fechado pelo SO, reinício, recarga): religa o GPS deste aparelho.
  const serverTracking = participants.some((p) => p.user_id === me && p.status === 'tracking');
  useEffect(() => {
    if ((serverTracking || localTracking) && !pendingFinish) void tracker.resume(id);
  }, [serverTracking, localTracking, pendingFinish, id]);
  // Finalização pendente: tenta concluir ao abrir a tela (a rede também dispara sozinha).
  useEffect(() => {
    if (pendingFinish) void tracker.finish(id).then(() => reload()).catch(() => undefined);
  }, [pendingFinish, id, reload]);

  // Guarda o mapa da região do percurso no celular (Android) antes da largada: funciona sem sinal depois.
  // Chave = cantos do percurso (barato a cada render; muda só se o percurso mudar).
  const routePts = session && ['published', 'live'].includes(session.status) && checkpoints.length
    ? [...checkpoints.map((cp) => ({ lat: cp.lat, lng: cp.lng })), ...(session.route?.coordinates ?? []).map(([lng, lat]) => ({ lat, lng }))] : [];
  const routeKey = routePts.length
    ? [Math.min(...routePts.map((p) => p.lat)), Math.min(...routePts.map((p) => p.lng)), Math.max(...routePts.map((p) => p.lat)), Math.max(...routePts.map((p) => p.lng))].map((v) => v.toFixed(3)).join(',') : '';
  useEffect(() => {
    if (!routeKey) return;
    const [s, w, n, e] = routeKey.split(',').map(Number);
    void prefetchRouteArea(id, [{ lat: s, lng: w }, { lat: n, lng: e }]);
  }, [routeKey, id]);

  if (!session) return <Screen><Body muted>Carregando percurso…</Body></Screen>;

  const mine = participants.find((p) => p.user_id === me);
  const official = session.kind === 'official';
  const isOwner = session.owner_id === me;
  const signal = mine ? getSignalState(mine as never, now) : 'not_started';
  const tracking = !pendingFinish && (mine?.status === 'tracking' || (localTracking && trackerState === 'tracking'));
  // Iniciou sem internet: o servidor ainda não sabe; a tela usa os dados do aparelho.
  const meRow: LiveParticipant = mine?.status === 'tracking' ? mine : {
    session_id: id, user_id: me, display_name: mine?.display_name ?? 'Você', sharing: true, distance_m: mine?.distance_m ?? 0,
    last_at: null, last_lat: null, last_lng: null, ...mine, status: 'tracking', started_at: local.startedAt ?? mine?.started_at,
  };
  const others = participants.filter((p) => p.user_id !== me && ['accepted', 'tracking', 'finished'].includes(p.status));
  const openAlerts = alerts.filter((a) => !a.resolved_at);
  // Mapa geral aberto por padrão fora do percurso (correndo, o painel mostra o mapa de corredor).
  const mapOpen = showMap ?? true;
  // Caminho real pelas ruas (gerado ao salvar o percurso); sem ele, linha reta entre os pontos.
  const path = lineToPoints(session.route);

  /** Executa e recarrega; devolve false (e avisa) se falhou. */
  async function act(name: string, fn: () => Promise<unknown>, onError?: (e: unknown) => void) {
    setBusy(true);
    try {
      await logger.timed(name, fn, { session_id: id });
      await reload();
      return true;
    } catch (e) {
      if (onError) onError(e);
      else Alert.alert('Algo deu errado', 'Tente de novo. Se continuar, avise a organização.');
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function start() {
    // Já em outro percurso neste celular (ex.: tocou no evento errado): um de cada vez.
    const cur = await tracker.local();
    if (cur.sessionId && cur.sessionId !== id) {
      Alert.alert('Você já está em outro percurso', 'Finalize o percurso atual antes de iniciar este.', [
        { text: 'Ok', style: 'cancel' },
        { text: 'Abrir percurso atual', onPress: () => router.push(`/session/${cur.sessionId}`) },
      ]);
      return;
    }
    // Localização do aparelho desligada (modo avião, economia, desligou sem querer).
    if (Platform.OS !== 'web' && !(await Location.hasServicesEnabledAsync().catch(() => true))) {
      if (Platform.OS === 'android') await Location.enableNetworkProviderAsync().catch(() => undefined); // abre o pedido do sistema
      if (!(await Location.hasServicesEnabledAsync().catch(() => true))) {
        Alert.alert('Localização desligada', 'Ligue a Localização (GPS) do celular para iniciar o percurso.');
        return;
      }
    }
    setBusy(true);
    if (official && !mine) await logger.timed('api.join_event', () => api.joinEvent(id)).catch(() => undefined);
    const result = await tracker.start(id);
    setBusy(false);
    if (result === 'permission_denied')
      Alert.alert('Localização negada', 'Sem permissão de localização não é possível acompanhar seu percurso. Ative nas configurações do aparelho.');
    if (result === 'error') {
      const why = tracker.startError ?? '';
      if (/not live/.test(why)) Alert.alert('Percurso fechado', 'A organização ainda não abriu (ou já encerrou) este percurso.');
      else if (/profile incomplete/.test(why)) Alert.alert('Cadastro incompleto', 'Complete foto e celular no seu cadastro para participar.', [{ text: 'Completar cadastro', onPress: () => router.push('/cadastro') }]);
      else if (why === 'gps') Alert.alert('GPS indisponível', 'Não foi possível ligar a localização. Confira se a Localização está ligada e tente de novo.');
      else Alert.alert('Não foi possível iniciar', 'Tente novamente. Se continuar, avise a organização.');
    }
    if (result === 'tracking' && (await tracker.local()).startConfirmed === false)
      Alert.alert('Sem internet agora', 'Seu percurso já está sendo gravado. O início (com o horário de agora) vai para a organização assim que a conexão voltar.');
    // Uma vez, só se faltar: sem "Sempre", o envio pausa com a tela bloqueada (no Expo Go não se aplica).
    if (result === 'tracking' && backgroundSupported && !(await hasBackgroundPermission()))
      Alert.alert('Localização com a tela bloqueada', 'Para continuar enviando sua localização com a tela bloqueada, permita "Sempre" nos Ajustes do celular.');
    void reload();
  }

  /** Envia antes as posições que aguardam o próximo lote: a equipe recebe onde a pessoa está agora. */
  async function raiseWithPosition(type: 'help' | 'emergency') {
    await tracker.sync().catch(() => false);
    return api.raiseAlert(id, type);
  }

  function confirmAlert(type: 'help' | 'emergency') {
    const text = type === 'emergency'
      ? 'A equipe de apoio receberá sua última localização. Em risco de vida, ligue 192 (SAMU) ou 193.'
      : official ? 'A equipe de apoio receberá seu pedido e sua última localização.' : 'Seus amigos na corrida serão avisados.';
    Alert.alert(type === 'emergency' ? 'Acionar EMERGÊNCIA?' : 'Pedir ajuda?', text, [
      { text: 'Cancelar', style: 'cancel' },
      { text: 'Confirmar', style: 'destructive', onPress: () => act(`alert.${type}`, () => raiseWithPosition(type)) },
    ]);
  }

  // Emergência: segurar 1 s substitui a caixa de confirmação (mais rápido e sem toque acidental).
  async function raiseEmergency() {
    setHoldHint(false);
    // Sem internet o pedido não chega: oferece ligar direto (ligação funciona sem dados).
    if (!(await act('alert.emergency', () => raiseWithPosition('emergency'), () => Alert.alert(
      'Emergência NÃO enviada',
      'Sem conexão com a internet. Ligue agora para o socorro:',
      [
        { text: 'SAMU 192', style: 'destructive', onPress: () => void Linking.openURL('tel:192') },
        { text: 'Bombeiros 193', onPress: () => void Linking.openURL('tel:193') },
        { text: 'Tentar de novo', onPress: () => void raiseEmergency() },
      ],
    )))) return;
    Alert.alert('Emergência enviada', 'A equipe de apoio recebeu seu pedido e sua última localização. Em risco de vida, ligue 192 (SAMU) ou 193.', [
      { text: 'Ok' },
      // Segurou sem querer: cancela na hora (a organização vê "atendimento encerrado pelo participante").
      { text: 'Foi engano, cancelar', style: 'destructive', onPress: () => void act('help.close', () => api.closeHelp(id, me)) },
    ]);
  }

  const offlineFinish = (e: unknown) => Alert.alert(
    e instanceof OfflineError ? 'Finalizado neste celular' : 'Algo deu errado',
    e instanceof OfflineError
      ? 'Sem internet agora. O GPS foi desligado e o horário de chegada ficou guardado. Enviamos para a organização sozinhos quando a conexão voltar.'
      : 'Tente de novo. Se continuar, avise a organização.',
  );
  function finish() {
    Alert.alert('Finalizar participação?', 'Use só quando terminar o percurso (ou desistir). Sua localização deixará de ser compartilhada.', [
      { text: 'Continuar correndo', style: 'cancel' },
      { text: 'Finalizar', onPress: () => act('session.finish', () => tracker.finish(id), offlineFinish) },
    ]);
  }

  /** Finalizou por engano: volta ao percurso mantendo início e distância (só com o percurso aberto). */
  function resumeAfterFinish() {
    Alert.alert('Retomar o percurso?', 'Seu tempo continua contando desde o início.', [
      { text: 'Cancelar', style: 'cancel' },
      { text: 'Retomar', onPress: () => void start() },
    ]);
  }

  // Só em corrida entre amigos. Evento oficial: pedidos vão só à organização (o banco também não entrega).
  const otherAlerts = openAlerts.filter((a) => !official && a.user_id !== me && (a.type === 'help' || a.type === 'emergency'))
    .map((a) => `${participants.find((p) => p.user_id === a.user_id)?.display_name ?? 'Alguém'} ${a.type === 'emergency' ? 'acionou emergência' : 'pediu ajuda'} às ${new Date(a.created_at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`);

  // Cabeçalho: "Percurso" com o nome do evento como subtítulo; o selo de sinal explica o monitoramento.
  const header = (
      <Stack.Screen options={{
        headerTitle: () => (
          <View style={{ alignItems: Platform.OS === 'ios' ? 'center' : 'flex-start', maxWidth: 240 }}>
            <Text style={st.hTitle}>Percurso</Text>
            <Text style={[st.hSub, { textAlign: Platform.OS === 'ios' ? 'center' : 'left' }]} numberOfLines={1}>{session.name}</Text>
          </View>
        ),
        headerRight: () => (mine ? <StatusDot state={signal} who={official ? 'a organização' : 'quem está nesta corrida com você'} /> : null),
      }} />
  );

  // Correndo: mapa em tela cheia com o essencial por cima; botões de ação fixos embaixo.
  if (tracking) {
    return (
      <SafeAreaView edges={['bottom']} style={{ flex: 1, backgroundColor: c.white }}>
        {header}
        {!backgroundSupported && <KeepAwake />}
        <RunnerView sessionId={id} me={meRow} participants={participants} checkpoints={checkpoints} now={now} route={session.route} onFinish={finish}
          notices={local.startConfirmed === false ? ['Sem internet: seu percurso está sendo gravado e vai para a organização quando a conexão voltar.', ...otherAlerts] : otherAlerts} />
        <View style={st.actionBar}>
          {/* Lado a lado: ocupa uma faixa só. Emergência maior e vermelha, dispara segurando 1 s. */}
          <View style={{ flexDirection: 'row', gap: 8 }}>
            {official && (
              <View style={{ flex: 1.4 }}>
                <HoldButton label="Emergência" hint="Segure 1 s para acionar" onHold={raiseEmergency} onTap={() => setHoldHint(true)} />
              </View>
            )}
            {/* Evento oficial: ajuda vira conversa com a organização. Corrida entre amigos: avisa os amigos. */}
            <BarButton icon={official ? 'chatbubbles-outline' : 'hand-left-outline'} label="Ajuda" onPress={() => {
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              if (official) router.push(`/help/${id}`);
              else confirmAlert('help');
            }} />
            <BarButton icon="stop-circle-outline" label="Finalizar" busy={busy} onPress={finish} />
          </View>
          {holdHint && official && <Text style={st.holdHint}>Segure o botão por 1 segundo para acionar a emergência.</Text>}
        </View>
      </SafeAreaView>
    );
  }

  return (
    <Screen>
      {header}
      <ScrollView contentContainerStyle={{ gap: 12, paddingBottom: 24 }} showsVerticalScrollIndicator={false}>

        {pendingFinish && (
          <View style={st.card}>
            <Body>Você finalizou às {new Date(local.finishedAt!).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}. Falta enviar para a organização (sem internet agora) — enviamos sozinhos quando a conexão voltar.</Body>
            <Button icon="cloud-upload-outline" label="Enviar agora" busy={busy} onPress={() => act('session.finish', () => tracker.finish(id), offlineFinish)} />
          </View>
        )}
        {mine?.status === 'finished' && session.status === 'live' && !pendingFinish && (
          <Button variant="secondary" icon="play-outline" label="Finalizei por engano — retomar" busy={busy} onPress={resumeAfterFinish} />
        )}
        {mine?.status === 'finished' && <RunPanel sessionId={id} me={mine} participants={participants} now={now} />}
        {mine?.status === 'finished' && (
          <FadeIn><Button icon="share-social-outline" haptic="light" label="Compartilhar corrida" onPress={() => router.push(`/share/${id}`)} /></FadeIn>
        )}

        {/* Antes/depois de correr: mapa geral do percurso. */}
        {!tracking && (
        <Pressable onPress={() => setShowMap((v) => !v)} style={st.mapToggle} accessibilityRole="button" accessibilityState={{ expanded: mapOpen }}>
          <Ionicons name={mapOpen ? 'chevron-up' : 'map-outline'} size={16} color={c.charcoal} />
          <Text style={st.mapToggleText}>{mapOpen ? 'Esconder mapa' : 'Ver mapa'}</Text>
        </Pressable>
        )}
        {!tracking && mapOpen && (
          <FadeIn>
            <View style={st.map}>
              <LiveMap participants={participants} checkpoints={checkpoints} now={now} path={path} />
            </View>
          </FadeIn>
        )}

        {trackerState === 'finished' && mine?.status === 'finished' && <Notice icon="checkmark-circle-outline" tone="ok" text="Participação finalizada. Sua localização não está mais sendo compartilhada." />}
        {/* Só pedidos de ajuda/emergência de outras pessoas ("sem sinal" não é pedido de ajuda). */}
        {otherAlerts.map((t) => <Notice key={t} icon="alert-circle-outline" tone="danger" text={t} />)}
        {!official && others.length > 0 && <Body muted small>Na corrida: {others.map((o) => o.display_name).join(', ')}</Body>}

        {/* Criador da corrida privada controla início/fim para todos. */}
        {!official && isOwner && session.status === 'draft' && <Button icon="flag-outline" haptic="light" label="Iniciar corrida para todos" busy={busy} onPress={() => act('race.go_live', () => api.setStatus(id, 'live'))} />}

        {/* Evento oficial exige foto + celular verificado (o banco também bloqueia). */}
        {missing.length > 0 && !tracking && official && (
          <>
            <Notice icon="person-circle-outline" tone="danger" text={`Para participar, complete seu cadastro: falta ${missing.join(' e ')}.`} />
            <Button icon="person-circle-outline" label="Completar cadastro" onPress={() => router.push('/cadastro')} />
          </>
        )}
        {!(missing.length > 0 && official) && !tracking && !pendingFinish && mine?.status !== 'finished' && session.status === 'live' && (
          consent ? (
            <FadeIn><Button icon="navigate" haptic="light" label={official ? 'Iniciar percurso' : 'Entrar na corrida'} busy={busy} onPress={start} /></FadeIn>
          ) : (
            <FadeIn>
              <View style={st.card}>
                <Body>
                  Ao iniciar, sua localização será enviada {official ? 'à equipe de apoio da Missão Barra e aparecerá para os outros participantes do evento (para ver quem corre perto)' : 'aos amigos que aceitaram esta corrida'} a cada
                  ~1 minuto até você tocar em Finalizar. Pedidos de ajuda vão {official ? 'só para a organização' : 'para os amigos da corrida'}.
                </Body>
                <Body muted small>O app não substitui equipe médica nem garante resgate.</Body>
                <Button icon="shield-checkmark-outline" label="Entendi, quero compartilhar" onPress={() => setConsent(true)} />
              </View>
            </FadeIn>
          )
        )}
        {session.status !== 'live' && session.status !== 'ended' && !(isOwner && !official) && <Notice icon="time-outline" text="Aguardando a largada. O botão de início aparece quando o percurso for aberto." />}
        {session.status === 'ended' && <Notice icon="flag-outline" text="Esta sessão foi encerrada." />}

        {!official && isOwner && session.status === 'live' && (
          <Button variant="secondary" label="Encerrar para todos" onPress={() => act('race.end', async () => {
            if (tracking) await tracker.finish(id);
            await api.setStatus(id, 'ended');
          })} />
        )}
      </ScrollView>

    </Screen>
  );
}

function Notice({ icon, text, tone }: { icon: keyof typeof Ionicons.glyphMap; text: string; tone?: 'ok' | 'danger' }) {
  const color = tone === 'ok' ? c.ok : tone === 'danger' ? c.danger : c.inkSoft;
  return (
    <FadeIn>
      <View style={[st.notice, { borderLeftColor: color }]}>
        <Ionicons name={icon} size={18} color={color} />
        <View style={{ flex: 1 }}><Body small>{text}</Body></View>
      </View>
    </FadeIn>
  );
}

/** Botão compacto da barra de ações (ícone em cima, texto embaixo). */
function BarButton({ icon, label, onPress, busy }: { icon: keyof typeof Ionicons.glyphMap; label: string; onPress: () => void; busy?: boolean }) {
  return (
    <Pressable onPress={onPress} disabled={busy} accessibilityRole="button" accessibilityLabel={label}
      style={({ pressed }) => [st.barBtn, pressed && { opacity: 0.8 }]}>
      <Ionicons name={icon} size={20} color={c.charcoal} />
      <Text style={st.barText} numberOfLines={1}>{busy ? '…' : label.toUpperCase()}</Text>
    </Pressable>
  );
}

/** Botão que só dispara se segurado (barra enche em 1 s). Toque rápido mostra a dica. */
function HoldButton({ label, hint, onHold, onTap }: { label: string; hint: string; onHold: () => void; onTap: () => void }) {
  const fill = useState(() => new Animated.Value(0))[0];
  const fired = useRef(false);
  const start = () => {
    fired.current = false;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    Animated.timing(fill, { toValue: 1, duration: 1000, easing: Easing.linear, useNativeDriver: false }).start();
  };
  const stop = () => {
    fill.stopAnimation();
    Animated.timing(fill, { toValue: 0, duration: 150, useNativeDriver: false }).start();
  };
  return (
    <Pressable onPressIn={start} onPressOut={stop} delayLongPress={1000}
      onLongPress={() => { fired.current = true; void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning); onHold(); }}
      onPress={() => { if (!fired.current) onTap(); }}
      accessibilityRole="button" accessibilityLabel={label} accessibilityHint={hint}
      style={st.hold}>
      <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: '#8E1A13', width: fill.interpolate({ inputRange: [0, 1], outputRange: ['0%', '100%'] }) }]} />
      <Ionicons name="warning" size={20} color={c.white} />
      <Text style={st.holdText} numberOfLines={1} adjustsFontSizeToFit>{label.toUpperCase()}</Text>
      <Text style={st.holdSub}>segure 1 s</Text>
    </Pressable>
  );
}

const st = StyleSheet.create({
  hTitle: { fontFamily: font.display, fontSize: 16, color: c.white },
  hSub: { fontFamily: font.body, fontSize: 11.5, color: c.sand },
  mapToggle: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingVertical: 10, borderRadius: radius, borderWidth: 1.5, borderColor: c.line, backgroundColor: c.surface },
  mapToggleText: { fontFamily: font.bold, fontSize: 13, color: c.charcoal, textTransform: 'uppercase', letterSpacing: 0.6 },
  actionBar: { gap: 8, paddingTop: 10, paddingHorizontal: 12, paddingBottom: 6, borderTopWidth: 1, borderTopColor: c.line, backgroundColor: c.white },
  hold: { height: 64, borderRadius: radius, backgroundColor: c.danger, overflow: 'hidden', alignItems: 'center', justifyContent: 'center', paddingHorizontal: 6, ...shadow },
  holdText: { fontFamily: font.bold, fontSize: 13, color: c.white, letterSpacing: 0.8 },
  holdSub: { fontFamily: font.body, fontSize: 10.5, color: '#FFD9D4' },
  barBtn: { flex: 1, height: 64, borderRadius: radius, borderWidth: 1.5, borderColor: c.line, backgroundColor: c.surface, alignItems: 'center', justifyContent: 'center', gap: 2 },
  barText: { fontFamily: font.bold, fontSize: 12, color: c.charcoal, letterSpacing: 0.6 },
  holdHint: { fontFamily: font.bold, fontSize: 12.5, color: c.danger, textAlign: 'center' },
  map: { height: 280, borderRadius: radius, overflow: 'hidden', borderWidth: 1, borderColor: c.line },
  card: { backgroundColor: c.surface, borderRadius: radius, padding: 16, gap: 12, borderWidth: 1, borderColor: c.line, ...shadow },
  notice: { flexDirection: 'row', gap: 10, alignItems: 'center', backgroundColor: c.surface, borderRadius: radius, padding: 12, borderLeftWidth: 3, borderWidth: 1, borderColor: c.line },
});

/** No Expo Go o GPS só funciona com o app aberto: impede a tela de apagar durante o rastreio. */
function KeepAwake() {
  useKeepAwake();
  return null;
}
