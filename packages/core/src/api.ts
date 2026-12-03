import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';
import type { ParticipantSummary } from './audit';
import type { Contact } from './people';
import type { PersonRow } from './directory';
import type { StravaAccount, StravaActivity } from './strava';
import type { Change } from './notifications';
import type { AlertType, Checkpoint, Fix, Session, SessionStatus } from './types';

export interface LiveParticipant {
  session_id: string;
  user_id: string;
  display_name: string;
  status: string;
  sharing: boolean;
  distance_m: number;
  last_at: string | null;
  last_lat: number | null;
  last_lng: number | null;
  battery?: number | null;
  /** Hora do toque em Iniciar / Finalizar (0016). */
  started_at?: string | null;
  finished_at?: string | null;
}

export interface Alert {
  id: string;
  session_id: string;
  user_id: string;
  type: AlertType;
  lat: number | null;
  lng: number | null;
  created_at: string;
  resolved_at: string | null;
}

export interface HelpMessage { id: number; user_id: string; sender_id: string | null; body: string; created_at: string }

export interface LogFilters {
  from?: string;
  to?: string;
  level?: string;
  event?: string;
  sessionId?: string;
  appVersion?: string;
  limit?: number;
}

/** Lança o erro do Supabase em vez de devolvê-lo (o logger registra a falha). */
function ok<R extends { data: unknown; error: unknown }>(r: R): NonNullable<R['data']> {
  if (r.error) throw r.error;
  return r.data as NonNullable<R['data']>;
}

/** Acesso a dados compartilhado por app e painel. As regras de permissão ficam no banco (RLS). */
let channelSeq = 0;

export function createApi(db: SupabaseClient) {
  const me = async () => {
    const id = (await db.auth.getUser()).data.user?.id;
    if (!id) throw new Error('not authenticated');
    return id;
  };
  /** Atualiza a própria participação; o trigger do banco valida a transição. */
  /** Função RPC inexistente no banco (migration ainda não aplicada). */
  const missingFn = (e: { code?: string; message?: string }) => e.code === 'PGRST202' || /Could not find the function/i.test(e.message ?? '');

  const updateMine = async (sessionId: string, patch: Record<string, unknown>) => {
    const rows = ok(await db.from('participants').update(patch).eq('session_id', sessionId).eq('user_id', await me()).select('status'));
    // RLS bloqueia em silêncio (0 linhas); vira erro para aparecer nos logs.
    if (!rows.length) throw new Error('participation not found');
  };

  /** Rotas da Edge Function `strava` (JWT do usuário). */
  const stravaFn = async <T,>(route: string, body: unknown = {}): Promise<T> => {
    const { data, error } = await db.functions.invoke(`strava/${route}`, { body: body as Record<string, unknown> });
    if (error) throw error;
    return data as T;
  };

  const api = {
    me,
    signUp: async (email: string, password: string, displayName: string) =>
      ok(await db.auth.signUp({ email, password, options: { data: { display_name: displayName } } })),
    signIn: async (email: string, password: string) => ok(await db.auth.signInWithPassword({ email, password })),
    signOut: () => db.auth.signOut(),
    /** Envia o link de nova senha; `redirectTo` = página do painel que define a senha (precisa estar na allowlist do Auth). */
    resetPassword: async (email: string, redirectTo: string) => ok(await db.auth.resetPasswordForEmail(email.trim(), { redirectTo })),
    /** Define a nova senha na sessão aberta pelo link do e-mail. */
    updatePassword: async (password: string) => ok(await db.auth.updateUser({ password })),
    profile: async () => ok(await db.from('profiles').select('id, display_name, role, pseudo_id').eq('id', await me()).single()),

    // ---------- sessões ----------
    publishedEvents: async () =>
      ok(await db.from('sessions').select('*').eq('kind', 'official').in('status', ['published', 'live']).order('starts_at')) as Session[],
    mySessions: async () =>
      ok(await db.from('sessions').select('*, participants!inner(status)').eq('participants.user_id', await me()).order('created_at', { ascending: false })),
    allEvents: async () => ok(await db.from('sessions').select('*').eq('kind', 'official').order('starts_at', { ascending: false })) as Session[],
    session: async (id: string) => ok(await db.from('sessions').select('*').eq('id', id).single()) as Session,
    saveEvent: async (s: Partial<Session> & { name: string }) =>
      ok(await db.from('sessions').upsert({ kind: 'official', owner_id: await me(), ...s }).select().single()) as Session,
    setStatus: async (id: string, status: SessionStatus) => ok(await db.from('sessions').update({ status }).eq('id', id)),
    deleteTestSession: async (id: string) => ok(await db.from('sessions').delete().eq('id', id).eq('is_test', true)),
    /** Guarda o caminho pelas ruas (ou null = linha reta entre os pontos). */
    saveRoute: async (sessionId: string, route: Session['route']) => ok(await db.from('sessions').update({ route }).eq('id', sessionId)),
    checkpoints: async (sessionId: string) =>
      ok(await db.from('checkpoints').select('*').eq('session_id', sessionId).order('km')) as Checkpoint[],
    /** Substitui todos os pontos de apoio do evento. */
    saveCheckpoints: async (sessionId: string, cps: Omit<Checkpoint, 'id' | 'session_id'>[]) => {
      ok(await db.from('checkpoints').delete().eq('session_id', sessionId));
      if (cps.length) ok(await db.from('checkpoints').insert(cps.map((c) => ({ ...c, session_id: sessionId }))));
    },

    // ---------- corridas privadas ----------
    createRace: async (name: string, friendIds: string[]) => {
      const owner = await me();
      const race = ok(await db.from('sessions').insert({ kind: 'private', name, owner_id: owner }).select().single()) as Session;
      ok(await db.from('participants').insert([
        { session_id: race.id, user_id: owner, status: 'accepted' },
        ...friendIds.map((user_id) => ({ session_id: race.id, user_id, status: 'invited' })),
      ]));
      return race;
    },
    respondInvite: async (sessionId: string, accept: boolean) =>
      updateMine(sessionId, { status: accept ? 'accepted' : 'declined' }),

    // ---------- participação / rastreamento ----------
    joinEvent: async (sessionId: string) =>
      ok(await db.from('participants').upsert({ session_id: sessionId, user_id: await me() }, { ignoreDuplicates: true })),
    /** Inicia (ou retoma) o percurso. `at` = hora do toque (offline: enviada depois). Idempotente. */
    startTracking: async (sessionId: string, at?: string) => {
      const r = await db.rpc('start_tracking', { p_session: sessionId, ...(at && { p_at: at }) });
      // Banco ainda sem a migration 0016: caminho antigo (hora = chegada no servidor).
      if (r.error && missingFn(r.error)) return updateMine(sessionId, { status: 'tracking', sharing: true });
      return ok(r) as string;
    },
    setSharing: async (sessionId: string, sharing: boolean) => updateMine(sessionId, { sharing }),
    /** Finaliza com a hora do toque. Idempotente (reenvio, ou já encerrado pela organização). */
    finish: async (sessionId: string, at?: string) => {
      const r = await db.rpc('finish_tracking', { p_session: sessionId, ...(at && { p_at: at }) });
      if (r.error && missingFn(r.error)) return updateMine(sessionId, { status: 'finished' });
      return ok(r) as string | null;
    },
    pushPositions: async (sessionId: string, fixes: Fix[], distanceM: number, battery?: number | null) =>
      ok(await db.rpc('push_positions', { p_session: sessionId, p_fixes: fixes, p_distance_m: distanceM, ...(battery != null && { p_battery: battery }) })),
    /** Organização finaliza a participação de alguém (desistência, celular descarregado). */
    finishFor: async (sessionId: string, userId: string) => {
      const rows = ok(await db.from('participants').update({ status: 'finished' }).eq('session_id', sessionId).eq('user_id', userId).select('status'));
      if (!rows.length) throw new Error('participation not found');
    },
    /** Status atual de todos os participantes visíveis (base do cache de avisos do painel). */
    participantStatuses: async () =>
      ok(await db.from('participants').select('session_id, user_id, status')) as { session_id: string; user_id: string; status: string }[],
    names: async (ids: string[]) =>
      ok(await db.from('profiles').select('id, display_name').in('id', ids)) as { id: string; display_name: string }[],
    live: async (sessionId: string) =>
      ok(await db.from('live_participants').select('*').eq('session_id', sessionId)) as LiveParticipant[],

    // ---------- alertas ----------
    raiseAlert: async (sessionId: string, type: Exclude<AlertType, 'signal_lost'>) =>
      ok(await db.rpc('raise_alert', { p_session: sessionId, p_type: type })) as string,
    alerts: async (sessionId: string) =>
      ok(await db.from('alerts').select('*').eq('session_id', sessionId).order('created_at', { ascending: false })) as Alert[],
    /** Alertas abertos de todas as sessões visíveis (central de alertas do painel). */
    openAlerts: async () =>
      ok(await db.from('alerts').select('*, sessions(name), profiles!alerts_user_id_fkey(display_name)').is('resolved_at', null).order('created_at', { ascending: false })) as
        (Alert & { sessions: { name: string } | null; profiles: { display_name: string } | null })[],
    resolveAlert: async (id: string) => ok(await db.from('alerts').update({ resolved_at: new Date().toISOString() }).eq('id', id)),

    // ---------- ajuda por conversa (participante ↔ organização) ----------
    /** Conversa de ajuda de um participante num evento (o próprio, ou qualquer um para a organização). */
    helpThread: async (sessionId: string, userId: string) =>
      ok(await db.from('help_messages').select('id, user_id, sender_id, body, created_at').eq('session_id', sessionId).eq('user_id', userId).order('id')) as HelpMessage[],
    /** Todas as conversas do evento (organização): base para "mensagens novas". */
    helpMessages: async (sessionId: string) =>
      ok(await db.from('help_messages').select('id, user_id, sender_id, body, created_at').eq('session_id', sessionId).order('id')) as HelpMessage[],
    /** Encerra o atendimento (ajuda/emergência) — o próprio participante ou a organização. */
    closeHelp: async (sessionId: string, userId: string) => ok(await db.rpc('close_help', { p_session: sessionId, p_user: userId })) as number,
    /** Envia; a 1ª mensagem do participante abre o pedido de ajuda (servidor). */
    sendHelp: async (sessionId: string, userId: string, body: string) =>
      ok(await db.rpc('send_help_message', { p_session: sessionId, p_user: userId, p_body: body })) as number,

    // ---------- relatório e auditoria ----------
    report: async (sessionId: string) => ok(await db.rpc('session_report', { p_session: sessionId })) as ParticipantSummary[],
    timeline: async (sessionId: string, userId: string) =>
      ok(await db.from('participant_events').select('event, actor, at').eq('session_id', sessionId).eq('user_id', userId).order('at')) as
        { event: string; actor: string | null; at: string }[],

    /** Trilha da própria pessoa na sessão (compartilhar corrida / GPX). Retida 30 dias no servidor. */
    myTrack: async (sessionId: string) =>
      ok(await db.rpc('my_track', { p_session: sessionId })) as [number, number, number | null, number][],

    // ---------- perfil e contato ----------
    myContact: async () => ok(await db.from('profile_contacts').select('*').eq('user_id', await me()).maybeSingle()) as Contact | null,
    /** Campos editáveis pelo próprio usuário. Celular em E.164 (+55…); trocar o número desfaz a verificação. */
    saveMyContact: async (c: Partial<Pick<Contact, 'phone' | 'registration_number' | 'emergency_name' | 'emergency_phone' | 'photo_path' | 'health_notes'>>) => {
      const user_id = await me();
      const { data } = await db.from('profile_contacts').select('user_id').eq('user_id', user_id).maybeSingle();
      ok(data ? await db.from('profile_contacts').update(c).eq('user_id', user_id) : await db.from('profile_contacts').insert({ ...c, user_id }));
    },
    /** Passo 1 da verificação: envia SMS com código de 6 dígitos para o celular (E.164). */
    requestPhoneCode: async (phoneE164: string) => ok(await db.auth.updateUser({ phone: phoneE164 })),
    /** Passo 2: confirma o código; o banco passa a ter o celular como verificado. */
    confirmPhoneCode: async (phoneE164: string, code: string) =>
      ok(await db.auth.verifyOtp({ phone: phoneE164, token: code.trim(), type: 'phone_change' })),
    /** Foto (JPEG já reduzida no cliente) em bucket privado: avatars/<user>/foto-<ts>.jpg. */
    uploadPhoto: async (bytes: ArrayBuffer) => {
      const path = `${await me()}/foto-${Date.now()}.jpg`;
      ok(await db.storage.from('avatars').upload(path, bytes, { contentType: 'image/jpeg', upsert: true }));
      return path;
    },
    /** URL temporária (1 h) para exibir a foto; só dono e organização conseguem gerar. */
    photoUrl: async (path: string) => ok(await db.storage.from('avatars').createSignedUrl(path, 3600)).signedUrl,
    staff: async () => ok(await db.rpc('list_staff')) as { id: string; display_name: string; email: string }[],
    setStaff: async (email: string, admin: boolean) => ok(await db.rpc('set_staff', { p_email: email, p_admin: admin })),
    /** Concede/retira organizador (só admin; registrado em role_changes). */
    setAdmin: async (userId: string, admin: boolean) => ok(await db.rpc('set_admin', { p_user: userId, p_admin: admin })),
    roleChanges: async () => ok(await db.rpc('list_role_changes')) as { at: string; user_name: string; actor_name: string | null; role: string }[],
    /** Diretório de todas as contas com contadores de participação (só admin). */
    people: async () => ok(await db.rpc('admin_people')) as PersonRow[],
    personHistory: async (userId: string) => ok(await db.rpc('admin_person_history', { p_user: userId })) as
      { session_id: string; kind: 'official' | 'private'; name: string; starts_at: string; session_status: SessionStatus; status: string; distance_m: number; is_test: boolean }[],
    contactOf: async (userId: string) => ok(await db.from('profile_contacts').select('*').eq('user_id', userId).maybeSingle()) as Contact | null,
    setDisplayName: async (name: string) => ok(await db.from('profiles').update({ display_name: name }).eq('id', await me())),
    /** Contatos dos participantes (somente organização; RLS). */
    contacts: async (userIds: string[]) =>
      userIds.length ? (ok(await db.from('profile_contacts').select('*').in('user_id', userIds)) as Contact[]) : [],

    // ---------- Strava ----------
    /** Conta Strava ligada (a própria, ou de outra pessoa se ela compartilhou). */
    stravaAccount: async (userId?: string) =>
      ok(await db.from('strava_accounts').select('*').eq('user_id', userId ?? (await me())).maybeSingle()) as StravaAccount | null,
    /** Perfis Strava de amigos que compartilharam (RLS filtra). */
    friendsStrava: async () => ok(await db.from('strava_accounts').select('user_id, athlete_id, athlete_name, profile_url').neq('user_id', await me())) as
      Pick<StravaAccount, 'user_id' | 'athlete_id' | 'athlete_name' | 'profile_url'>[],
    /** Sem API: grava o link do próprio perfil (normalizado por parseStravaProfile) e os consentimentos. */
    saveStravaLink: async (profileUrl: string, share: Partial<Pick<StravaAccount, 'share_with_org' | 'share_with_friends'>> = {}) => {
      const user_id = await me();
      const { data } = await db.from('strava_accounts').select('user_id').eq('user_id', user_id).maybeSingle();
      ok(data ? await db.from('strava_accounts').update({ profile_url: profileUrl, ...share }).eq('user_id', user_id)
        : await db.from('strava_accounts').insert({ user_id, profile_url: profileUrl, ...share }));
    },
    removeStravaLink: async () => ok(await db.from('strava_accounts').delete().eq('user_id', await me())),
    stravaActivities: async (userId?: string, limit = 30) =>
      ok(await db.from('strava_activities').select('*').eq('user_id', userId ?? (await me())).order('start_date', { ascending: false }).limit(limit)) as StravaActivity[],
    setStravaSharing: async (patch: Partial<Pick<StravaAccount, 'share_with_org' | 'share_with_friends'>>) =>
      ok(await db.from('strava_accounts').update(patch).eq('user_id', await me())),
    /** URL de login no Strava; `returnUrl` é o deep link de volta ao app. */
    stravaStart: async (returnUrl: string) => (await stravaFn<{ url: string }>('start', { returnUrl })).url,
    /** false enquanto o app do Strava não foi configurado no servidor (o app esconde a integração). */
    stravaConfigured: async () => (await stravaFn<{ configured: boolean }>('status').catch(() => ({ configured: false }))).configured,
    stravaSync: async () => (await stravaFn<{ synced: number | null }>('sync')).synced,
    stravaDisconnect: async () => void (await stravaFn('disconnect')),

    // ---------- amizades ----------
    searchPeople: async (q: string) =>
      ok(await db.from('profiles').select('id, display_name').ilike('display_name', `%${q}%`).neq('id', await me()).limit(20)),
    friendships: async () =>
      ok(await db.from('friendships').select('requester, addressee, status, req:profiles!requester(display_name), adr:profiles!addressee(display_name)')),
    requestFriend: async (userId: string) => ok(await db.from('friendships').insert({ requester: await me(), addressee: userId })),
    respondFriend: async (requester: string, accept: boolean) =>
      ok(await db.from('friendships').update({ status: accept ? 'accepted' : 'declined' }).eq('requester', requester).eq('addressee', await me())),

    // ---------- logs (admin) ----------
    logs: async (f: LogFilters = {}) => {
      let q = db.from('app_logs').select('*').order('ts', { ascending: false }).limit(f.limit ?? 500);
      if (f.from) q = q.gte('ts', f.from);
      if (f.to) q = q.lte('ts', f.to);
      if (f.level) q = q.eq('level', f.level);
      if (f.event) q = q.ilike('event', `${f.event}%`);
      if (f.sessionId) q = q.eq('session_id', f.sessionId);
      if (f.appVersion) q = q.eq('app_version', f.appVersion);
      return ok(await q);
    },

    /**
     * Mudanças ao vivo. Coordenadas não vêm pelo Realtime (coluna protegida):
     * o callback serve de gatilho para recarregar live_participants.
     */
    subscribe(name: string, tables: Change['table'][], onChange: (c: Change) => void, filter?: string): RealtimeChannel {
      // Nome único: duas telas abertas com o mesmo tópico (ex.: Percurso + Compartilhar) não podem reusar o canal já assinado.
      const ch = db.channel(`${name}#${++channelSeq}`);
      for (const table of tables)
        ch.on('postgres_changes' as never, { event: '*', schema: 'public', table, ...(filter && { filter }) }, (p: any) =>
          onChange({ table, eventType: p.eventType, new: p.new ?? {}, old: p.old ?? {} }),
        );
      return ch.subscribe();
    },
  };
  return api;
}

export type Api = ReturnType<typeof createApi>;
