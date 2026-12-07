# Transcrição local após a captura

O Jigasi no Conference grava PCM temporário por participante no volume privado de transcrições, mesmo sem MP4. Só o moderador autorizado pelo fluxo normal inicia uma captura. O worker usa o ID recebido do checkout, envia blocos de até 28 segundos sem nomes ao Whisper e reconstitui o TXT por ordem de fala. A gravação continua independente no Jibri. Não há legendas ao vivo neste modo.

## Implantação

1. Publicar primeiro o checkout-backend com os sinais internos `queued` e `processing_failed` e os novos nomes. O cliente mantém a conta selecionada e o autor real. Os arquivos anteriores ficam intactos.
2. Gerar uma chave exclusiva com `openssl rand -hex 32` e salvar como segredo `WHISPER_KEY` nos dois aplicativos do Coolify. Não reutilizar o token de mídia.
3. No gravador, usar `docker-compose.recorder.yml`, `COMPOSE_PROFILES=local-transcription`, `RECORDER_PRIVATE_IP` do gravador e `CONFERENCE_PRIVATE_IP` do Conference. Permitir TCP 8091 apenas entre esses IPs privados. Sem domínio ou proxy público. O serviço verifica a origem e autentica e cifra os blocos e respostas com AES-256-GCM. Manter os relógios sincronizados. O build baixa o modelo Small multilíngue em revisão fixa. Em execução ele funciona offline.
4. Validar espaço livre nos dois servidores e o perfil do gravador antes de atualizar o Conference. Cada faixa PCM mono contínua a 48 kHz pode ocupar aproximadamente 346 MB/h no servidor principal. A captura falha se o espaço livre cair abaixo de 1 GiB ao iniciar um bloco. O tráfego da VPC entre regiões continua sujeito à cobrança da infraestrutura.
5. Sem reuniões ativas, manter `COMPOSE_PROFILES=remote-media` no Conference, definir `LOCAL_TRANSCRIPTION=1`, conferir `RECORDER_PRIVATE_IP` e publicar. As variáveis GC não são necessárias neste modo. Não há troca automática para o Google.

## Operação e validação

- Uma inferência por vez, limite de 3 GiB e 3 CPUs. Antes de cada bloco a afinidade cai para uma CPU se houver atividade do Jibri. Com menos de 1 GiB disponível no host ou carga de um minuto acima de 1,25 por CPU, o servidor pede nova tentativa. O bloco em andamento pode terminar.
- O worker grava o resultado de cada bloco antes de excluir o PCM e retoma do último resultado após reinício. A limpeza de pendências ocorre após 24 horas desde a abertura. A API mantém a reserva de Documentos durante o processamento. Uma captura sem fala não gera um TXT vazio.
- Rodar `node --test docker/conference-media/tests/local.test.mjs`. Para o teste Java, compilar a classe de captura e TrackTest com o classpath de jigasi.jar e lib/* da imagem usada e executar plus.qi.TrackTest em contêiner isolado.
- Em homologação, testar só transcrição, só vídeo, ambos, silêncio e duas capturas na mesma sala. Conferir nomes, horários, cotas, autor, troca de conta pelo webmaster e rejeição de usuário sem permissão. Medir tempo, RAM, CPU e disco com reuniões longas e múltiplos participantes.
- Para reverter, terminar as capturas e drenar a fila, restaurar as credenciais do provedor anterior e `LOCAL_TRANSCRIPTION=0` no Conference. Só depois desativar o perfil do Whisper no gravador.
