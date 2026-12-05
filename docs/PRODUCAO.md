# Produção — checklist para prova real

## Antes do build (uma vez)
1. **Banco na nuvem**: aplicar migrations pendentes (0012 `my_track`, 0013 envio idempotente, 0014 privacidade dos alertas, 0015 "sem sinal" fecha sozinho, 0016 largada/chegada com hora do toque):
   `npx supabase@2.121.0 db push` (no seu terminal). O app funciona com ou sem 0013; com ela, lote reenviado não duplica distância.
2. **Mapas (gratuitos, sem chave)**: iPhone usa Apple Maps; Android usa MapLibre + OpenStreetMap (OpenFreeMap).
   O mapa do Android só aparece no app instalado (APK/loja) — no Expo Go o Android mostra a lista. Testar mapas no Android com
   `npx eas-cli build -p android --profile preview`. Ao abrir um evento publicado/ao vivo, o Android guarda o mapa da região
   do percurso no celular (poucos MB) e ele funciona sem sinal. Trocar de provedor de mapa = mudar a URL em
   `apps/mobile/src/lib/maps/style.ts`.
3. **Contas de loja**: Apple Developer (US$ 99/ano) e Google Play Console (US$ 25, uma vez).

## Build e envio (em `apps/mobile`)
- Teste interno Android (APK): `npx eas-cli build -p android --profile preview`
- Lojas: `npx eas-cli build -p all --profile production` → `npx eas-cli submit -p ios` / `-p android`
- Atualização sem loja (só JS): `npx eas-cli update --channel production --environment production --message "…"`
- Variáveis já criadas no EAS `production`: `EXPO_PUBLIC_SUPABASE_URL`, `EXPO_PUBLIC_SUPABASE_ANON_KEY`.

### Lojas: pontos de revisão
- **Apple**: localização "Sempre" — justificar no App Review: "acompanhamento de segurança de participantes durante eventos de corrida/caminhada; para quando a pessoa finaliza". Gravar vídeo curto do fluxo (consentimento → percurso → finalizar).
- **Google Play**: formulário de *localização em segundo plano* + vídeo do mesmo fluxo; declarar *serviço em primeiro plano de localização*.
- Política de privacidade pública (URL) é obrigatória nas duas lojas.

## Bateria (prova de ~10 h)
O app já faz:
- GPS ~10 m de precisão, 1 ponto a cada 20 s (Android) / 10 m (iOS); quem para continua visível.
- Envio agrupado: 1×/min (antes: 1 por ponto). Ajuda/emergência enviam a posição na hora. "Sem sinal" no painel após 3 min; alerta após 10 min.
- Bateria ≤ 20% (fora da tomada): modo econômico automático (1 ponto/min, precisão ~100 m; no Android a troca acontece quando o app é aberto); volta com ≥ 30%.
- Tela bloqueada: sem recargas da tela, bússola, relógio nem renovação de login em segundo plano.
- Corredores não recebem pelo Realtime as posições de todo mundo (só a organização); outros corredores por consulta a cada 30 s.
- Alertas (ajuda, emergência, sem sinal) chegam só à organização; em corrida entre amigos, aos amigos.
- Finalizar sem internet: GPS desliga, posições ficam guardadas, tocar Finalizar de novo com sinal.
- Emergência sem internet: o app oferece ligar 192/193.
- Reabrir o app durante o percurso religa o GPS sozinho.

Orientar participantes (briefing/WhatsApp):
- Celular com **100%** na largada; levar power bank em provas > 6 h.
- Permitir localização **"Sempre"** (iOS) / **"Permitir o tempo todo"** (Android).
- **Android Samsung/Xiaomi/Motorola**: Configurações → Apps → Missão Barra → Bateria → **Sem restrições**.
- Tela **bloqueada** no bolso (tela ligada é o maior gasto). Não fechar o app à força.
- Modo economia de energia do sistema pode atrasar envios; o app continua gravando e envia depois.

## Largada, chegada e erros de uso (já tratados no app)
- **Sem internet na largada**: o percurso começa a gravar na hora; o início (com o horário do toque) vai quando a conexão voltar. Tela do evento abre offline (dados guardados no celular).
- **Sem internet na chegada**: GPS desliga, horário guardado; envia sozinho quando a rede volta (ou "Enviar agora").
- **Toque duplo** em Iniciar/Finalizar: conta uma vez. Reenvio por rede ruim não muda horários nem duplica distância.
- **Finalizou por engano**: botão "Finalizei por engano — retomar" enquanto o percurso estiver aberto (tempo continua do início).
- **Emergência sem querer**: "Foi engano, cancelar" logo após enviar.
- **Esqueceu de finalizar**: aviso "Chegou!" perto da chegada; se a organização encerrar, o relatório usa a passagem pela chegada.
- **Percurso circular / ida e volta**: posição e passagens pelos pontos na ordem certa.
- **GPS desligado** ao iniciar: o app pede para ligar; GPS calado há 5 min com o app aberto: aviso na tela.
- **Outro percurso já ativo**, **sair da conta no meio do percurso**: bloqueados com explicação.
- **Relógio do celular errado**: horários limitados pelo servidor; não trava envios.
- **Rede pendurada** (sinal fraco, Wi-Fi sem internet): toda requisição tem prazo (30 s) e entra na fila.
- **Organização**: encerrar o evento no app pede duas confirmações e mostra quantos ainda estão no percurso.

## Dia da prova
- Ensaio de campo antes (spec §7): 2–3 aparelhos (iPhone + Android barato), percurso completo.
- Painel aberto em notebook com carregador; conferir "Sem sinal" e alertas.
- Encerrar o evento no painel ao final (para o GPS de quem esqueceu de finalizar).
