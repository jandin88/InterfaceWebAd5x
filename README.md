# Painel Flashforge AD5X

Painel em português, com atualização automática, para consultar estado e progresso da impressão, temperaturas do bico e da mesa, canais IFS e arquivos recentes. Permite iniciar arquivos salvos na impressora com seleção de canais IFS. O número de série fica no servidor. O início de impressão exige o código LAN.

## Subir no Debian

1. Na AD5X, habilite o modo LAN nas configurações de rede. Anote o IP, o número de série e o código de acesso LAN. Se a conexão falhar após ativar o modo LAN, reinicie a impressora.
2. Copie a pasta `ad5x-dashboard` inteira para o Debian, incluindo os arquivos ocultos. Com Docker Engine e Docker Compose v2 instalados, execute na pasta copiada:

   ```bash
   cp .env.example .env
   chmod 600 .env
   nano .env
   ```

3. No `.env`, preencha `AD5X_SERIAL` e `AD5X_CHECK_CODE`. O `AD5X_HOST` é o IP da **impressora** e começa em `192.168.18.30`. Se esse for o IP do Debian, troque `AD5X_HOST` pelo IP real da AD5X.
4. Suba o painel e confira o serviço:

   ```bash
   docker compose up -d --build
   docker compose ps
   ```

5. Abra `http://IP_DO_DEBIAN:8080` no navegador. O Debian precisa alcançar a impressora em TCP `8898`. Para mudar a porta externa do painel, altere `PANEL_PORT` no `.env` e execute `docker compose up -d` novamente.

O painel escuta na rede local por padrão e é acessível sem login. Quem acessa a página pode ajustar ou cancelar uma impressão. Mantenha a porta em uma rede de confiança. Para acesso somente no Debian ou por proxy local, configure `PANEL_BIND=127.0.0.1`.

## Interfaces pesquisadas

| Interface | Uso |
| --- | --- |
| HTTP `8898`, `POST /detail` | Estado, temperaturas, trabalho atual e IFS. |
| HTTP `8898`, `POST /gcodeList` | Arquivos recentes com estimativas, quando informadas pelo firmware. |
| HTTP `8898`, `/control`, `/uploadGcode`, `/printGcode` | Comandos e gerenciamento de impressão disponíveis na API. |
| TCP `8899` | Protocolo legado de comandos de texto. |

O painel usa `/detail`, `/gcodeList`, `/getThum` e `/printGcode`. A Flashforge descreve o acesso LAN no manual da AD5X. Os detalhes da API vêm da documentação comunitária. [Manual da Flashforge](https://wiki.flashforge.com/resource/pictures/ad5x_picture/ad5x_introduction/ad5x_user_guide_%28cn%2Ben%29.pdf#page=17) · [API HTTP](https://github.com/Parallel-7/flashforge-api-docs/wiki/HTTP-REST-API) · [AD5X e IFS](https://github.com/Parallel-7/flashforge-api-docs/wiki/AD5X) · [Protocolo TCP](https://github.com/Parallel-7/flashforge-api-docs/wiki/TCP-Protocol)

## Iniciar um arquivo enviado pelo Orca

1. Fatíe com o perfil da AD5X e escolha **Enviar / Upload** no Orca.
2. No painel, clique em **Atualizar agora** e abra **Selecionar canais** no arquivo enviado. O botão depende dos dados de filamento retornados pela impressora.
3. Selecione um canal IFS carregado e compatível para cada filamento. Confira a mesa, informe o código LAN e clique em **Iniciar impressão**.

## Verificação local

Execute `node --test server.test.mjs` com Node.js 22 para validar a integração com uma impressora simulada. No Debian, `docker compose logs --tail=50` mostra os logs da aplicação. Abra o painel para verificar a conexão física com a impressora.
