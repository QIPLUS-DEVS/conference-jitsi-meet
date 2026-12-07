# QIPLUS on Coolify

GitHub Actions builds and publishes the QIPLUS web interface to GitHub
Container Registry (GHCR). Coolify only pulls that ready-made image and runs it
with the official Jitsi signalling and media services.

## Deploy

1. Push to `master` and wait for the **Publish QIPLUS web image** GitHub Actions
   workflow to finish successfully.
2. If the GHCR package is private, configure GHCR as a Docker registry in
   Coolify with a GitHub token that has the `read:packages` permission. Making
   the package public also works for a public meeting service.
3. Create an application from this Git repository and select **Docker Compose**.
4. Set the base directory to `/` and the Compose location to `docker-compose.yml`.
5. Assign `https://meet.qiplus.com.br` to the `jitsi-web` service. Coolify must
   expose its internal port `80`. Coolify then creates
   `SERVICE_URL_JITSI_WEB`; do not create it manually in the environment UI.
6. Copy the values from `.env.example` into Coolify's environment variables,
replacing every placeholder with a distinct secret.
7. Set `JVB_ADVERTISE_IPS` to the server's public IPv4 address.
8. Keep `JITSI_IMAGE_VERSION` equal for all four services; update it only after
   validating the release in homologation.
9. Deploy and open the domain. Subsequent redeploys pull the latest published
   QIPLUS image and do not run a frontend build on the server.

Do not enable Coolify auto-deploy directly from Git while this workflow is
building the image: it can deploy before GHCR receives the new `latest` tag.
Redeploy after the GitHub Actions workflow finishes, or configure a Coolify
deployment webhook as a later CI step.

The Coolify proxy terminates HTTPS. Do not enable Let's Encrypt or HTTPS inside
the `jitsi-web` container.

## Network and firewall

Open the following inbound ports on the server:

- `80/tcp` and `443/tcp` for the Coolify proxy;
- `10000/udp` for WebRTC media from the Jitsi Videobridge.

The Compose stack intentionally defines no custom Docker network: Coolify
creates one and service names such as `prosody` resolve inside it.

## Authentication

The default configuration requires a JWT. The QIPLUS backend must sign a
short-lived token with `JWT_APP_SECRET`, using the configured issuer and
audience. At minimum it should carry the user's name and moderator permission.

Set `ENABLE_GUESTS=1` only if unauthenticated guests are a deliberate product
rule. Even then, keep room creation restricted by issuing JWTs only from the
QIPLUS backend.

## Gravações e transcrições

Homologue a captura em uma instância separada do Conference, com a Agenda,
o Checkout e o Firebase do mesmo ambiente. A Agenda emite o JWT com o UID
autenticado e reserva a sala para o evento. O Checkout autoriza a captura,
reserva a cota e emite a URL restrita ao arquivo. O Firebase contabiliza o
tamanho real do objeto e publica o arquivo em Documentos.

1. Publique as regras, os índices e as funções de Documentos do Firebase antes
   do Checkout. Inclua `documentsStorageOnFinalize`, `documentsStorageOnDelete`,
   `documentsPendingUploadsSweep` e `conferenceMediaSweep`. Confirme que o
   `FIREBASE_STORAGE_BUCKET` do Checkout aponta para o bucket dos triggers.
2. Publique os backends da Agenda e do Checkout. Gere um token exclusivo da
   integração e configure `CONFERENCE_MEDIA_SERVICE_TOKEN` no Checkout e no
   Conference. Use a URL HTTPS do Checkout do ambiente em
   `CONFERENCE_MEDIA_API_URL`. O importador roda dentro da rede do Compose.
3. No Compose do Conference, selecione o perfil `media` e defina
   `ENABLE_RECORDING=1` e `ENABLE_TRANSCRIPTIONS=1`. Passe as quatro senhas
   XMPP do Jibri e do Jigasi definidas no exemplo de ambiente. Mantenha
   `CONFERENCE_MAX_CAPTURE_MINUTES` no Checkout alinhado a
   `JIBRI_USAGE_TIMEOUT` no Conference. Ajuste a quantidade de capturas
   simultâneas à capacidade dos contêineres.
4. Configure o serviço de transcrição em português no Jigasi. Para Google
   Cloud Speech-to-Text, use as variáveis `GC_*`. Em desenvolvimento, o
   Jigasi também aceita um endpoint Vosk configurado nas variáveis do exemplo.
5. Publique o frontend. Os controles **Gravar** e **Transcrever** da Agenda
   ficam disponíveis para quem pode moderar a reunião quando a integração
   está configurada. Entre pelo evento, use os controles abaixo da sala,
   encerre a captura e confira os arquivos e a cota em Documentos.

Os volumes de gravações, transcrições e recibos guardam os arquivos em
processamento entre reinícios. A exportação mantém os arquivos privados e
usa URLs de escrita de escopo limitado. O painel mostra **Aguardando espaço
em Documentos** quando falta cota para concluir o envio. O importador tenta
novamente até o prazo de limpeza do temporário.

### Jibri em servidor dedicado

Crie uma segunda aplicação Compose no Coolify com o mesmo repositório e a
mesma revisão. Use uma rede privada roteável entre os dois servidores.

1. No servidor de gravação, selecione `/docker-compose.recorder.yml`. Defina
   `CONFERENCE_PUBLIC_URL` com a origem HTTPS do Jitsi e `CONFERENCE_PRIVATE_IP`
   com o IP privado do servidor da reunião. Reutilize `JIBRI_XMPP_PASSWORD`,
   `JIBRI_RECORDER_PASSWORD`, `JITSI_IMAGE_VERSION`, `JIBRI_USAGE_TIMEOUT`,
   `CONFERENCE_MEDIA_API_URL` e `CONFERENCE_MEDIA_SERVICE_TOKEN` do Conference.
   O padrão de vídeo é 720p a 15 fps. Ajuste `JIBRI_RECORDING_FRAMERATE` se necessário.
2. No servidor da reunião, configure `CONFERENCE_PRIVATE_IP` com seu próprio
   IP privado e `RECORDER_PRIVATE_IP` com o IP privado do gravador. O proxy
   aceita conexões TCP na porta 5222 apenas desse gravador. Mantenha o Jigasi
   e as credenciais de transcrição no servidor da reunião.
3. Aguarde o fim das capturas antes da troca. Substitua o perfil `media`
   por `remote-media`, publique o Conference e confirme a saída do Jibri local.
   Publique a segunda aplicação e confira o registro do Jibri no Jicofo.
   Teste uma gravação com transcrição e confira os dois arquivos na conta
   de origem. O gravador valida a assinatura da sala e da captura e envia
   o MP4 diretamente ao Storage. Os volumes são locais a cada máquina.
4. Para voltar ao modo local, aguarde os envios, pare o Jibri remoto e
   restaure o perfil `media` no Conference. Preserve os volumes durante a troca.

## Branding and image workflow

The GitHub Actions workflow compiles this fork with the `Dockerfile` and
publishes `ghcr.io/qiplus-devs/conference-jitsi-meet:latest`. Put QIPLUS logos
and background images under `images/` and update `interface_config.js` or the
React/CSS code as needed. Push the change, wait for the image workflow, then
redeploy in Coolify. Prosody, Jicofo, and JVB remain official images.

## Local smoke test

Copy `.env.example` to `.env`, replace placeholders and IP address, then run:

```sh
docker build -t qiplus/jitsi-web:local .
QIPLUS_WEB_IMAGE=qiplus/jitsi-web QIPLUS_WEB_TAG=local docker compose up
```

For local-only testing, set `SERVICE_URL_JITSI_WEB=http://localhost` and
`JVB_ADVERTISE_IPS` to the LAN/public address reachable by test participants.
