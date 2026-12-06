# Painel Flashforge AD5X

Painel em português para acompanhar a impressão, as temperaturas, os canais IFS e os arquivos salvos na AD5X. Também permite selecionar os canais de um arquivo enviado pelo Orca, iniciar a impressão, aplicar ajustes durante o trabalho e cancelar com confirmação.

## Preparar a impressora e o arquivo de configuração

1. Na tela da AD5X, habilite o **modo LAN**. Consulte o IP atual da impressora, o número de série e o código de acesso LAN. Se a porta da API continuar indisponível após ativar o modo LAN, reinicie a impressora quando estiver ociosa. [Manual da AD5X](https://wiki.flashforge.com/resource/pictures/ad5x_picture/ad5x_introduction/ad5x_user_guide_%28cn%2Ben%29.pdf#page=17)
2. Na pasta `ad5x-dashboard`, copie `.env.example` para `.env` se ainda não tiver um arquivo. Preencha os valores reais no seu terminal. Use uma linha `CHAVE=valor`, sem espaço após o `=`.

```dotenv
AD5X_HOST=IP_DA_IMPRESSORA
AD5X_SERIAL=NUMERO_DE_SERIE
AD5X_CHECK_CODE=CODIGO_LAN
```

O `AD5X_HOST` aponta para a **impressora**. Quem executa o painel, seja o PC ou o Debian, precisa alcançar esse endereço pela porta TCP `8898`. O `.env` fica fora do Git e da imagem Docker. O servidor usa o código LAN para autenticar os comandos na AD5X.

## Rodar localmente com Node.js

Use **Node.js 22**. Abra o terminal na pasta `ad5x-dashboard`, onde estão `server.mjs` e `.env`. Não é necessário instalar pacotes npm.

### PowerShell no Windows

```powershell
if (-not (Test-Path -LiteralPath .env)) { Copy-Item .env.example .env }
notepad.exe .env
node --env-file=.env server.mjs
```

### Git Bash no Windows

```bash
test -f .env || cp .env.example .env
notepad.exe .env
node --env-file=.env server.mjs
```

Se o `.env` já estiver preenchido, execute só a última linha. Espere aparecer `Painel AD5X ouvindo na porta 8080.` e abra [localhost:8080](http://localhost:8080). O terminal precisa continuar aberto. Use **Ctrl+C** para parar. Depois de alterar o `.env`, reinicie o Node para carregar os novos valores.

## Rodar a partir do código com Docker Compose

No Windows, abra o **Docker Desktop**. No Debian, use **Docker Engine** com o plugin **Docker Compose**. [Instalação oficial no Debian](https://docs.docker.com/engine/install/debian/)

Na pasta que contém `compose.yaml`, `Dockerfile` e o `.env` configurado, rode:

```bash
docker compose up -d --build
docker compose ps
```

Se sua conta no Debian usar Docker com `sudo`, rode os mesmos comandos com esse prefixo. No computador que hospeda o painel, abra [localhost:8080](http://localhost:8080). Em outro aparelho da rede, abra `http://IP_DO_SERVIDOR:8080`. No Debian, `hostname -I` mostra os endereços do servidor.

O Compose usa `PANEL_PORT` para a porta externa e `PANEL_BIND` para o endereço de escuta. Se a porta 8080 estiver ocupada pelo Node local, pare o Node ou defina `PANEL_PORT=8081` no `.env` e rode `docker compose up -d`. Para acesso só no próprio servidor, defina `PANEL_BIND=127.0.0.1`. Quando atualizar o código-fonte, rode `docker compose up -d --build` novamente.

## Publicar no Docker Hub

Crie o repositório de destino no Docker Hub. Use um repositório **privado** se quiser restringir quem pode baixar a imagem. Com o Docker ativo, execute `docker login` na máquina que vai publicar.

### Publicação automatizada pelo Git Bash ou PowerShell

Adicione estas chaves ao `.env` local. Preencha o repositório e, se quiser atualizar o Debian no mesmo comando, preencha também o host SSH.

```dotenv
AD5X_IMAGE_REPOSITORY=conta/ad5x-dashboard
AD5X_DEPLOY_HOST=
AD5X_DEPLOY_USER=
```

`AD5X_DEPLOY_USER` pode ficar em branco se o usuário já estiver definido na configuração do SSH. O Docker e o SSH usam a autenticação configurada em cada máquina.

No **Git Bash**, rode:

```bash
bash ./publish.sh 1.4
```

No **PowerShell**, rode:

```powershell
.\publish.ps1 1.4
```

Com `AD5X_DEPLOY_HOST` vazio, os scripts só publicam. Para só publicar com o host preenchido, use `bash ./publish.sh 1.4 --publish-only` no Git Bash ou `.\publish.ps1 1.4 -PublishOnly` no PowerShell.

A atualização automática usa o contêiner `ad5x-dashboard` e o arquivo `~/program/serverAD5X/ad5x-dashboard.env` no Debian. Ela baixa a imagem antes de parar o painel atual e restaura o contêiner anterior se a nova versão falhar ao iniciar ou não responder em `/healthz`.

### Publicação manual

Na pasta `ad5x-dashboard`, substitua `conta` pelo namespace do repositório:

```bash
docker build -t conta/ad5x-dashboard:1.4 .
docker push conta/ad5x-dashboard:1.4
```

Reutilizar uma tag atualiza a imagem apontada por ela quando o registro permite. Um contêiner que já está rodando continua com a imagem anterior até ser recriado. Prefira tags diferentes para identificar cada versão.

## Rodar no Debian a partir da imagem publicada

O servidor precisa do Docker Engine e do arquivo de configuração da impressora. Se a imagem for privada, faça login no terminal do Debian:

```bash
sudo docker login
```

Se aparecer um código de ativação, abra o endereço indicado no navegador do Windows ou do celular e confirme por lá. Se a CLI pedir usuário e senha, use `sudo docker login -u CONTA` e informe um token do Docker Hub no campo de senha. [Login no Docker Hub](https://docs.docker.com/reference/cli/docker/login/)

Na primeira instalação, crie o arquivo de configuração do contêiner no caminho usado pela atualização automática:

```bash
mkdir -p ~/program/serverAD5X
cd ~/program/serverAD5X
nano ad5x-dashboard.env
chmod 600 ad5x-dashboard.env
```

Preencha no arquivo as três chaves da seção de configuração (`AD5X_HOST`, `AD5X_SERIAL` e `AD5X_CHECK_CODE`). Depois baixe e execute a imagem:

```bash
sudo docker pull conta/ad5x-dashboard:1.4
sudo docker run -d --name ad5x-dashboard --restart unless-stopped --env-file ./ad5x-dashboard.env -v ad5x-dashboard-data:/app/data -p 8080:8080 conta/ad5x-dashboard:1.4
sudo docker ps --filter name=ad5x-dashboard
```

Abra `http://IP_DO_DEBIAN:8080` no navegador. O IP no navegador é o do Debian. O IP no `AD5X_HOST` é o da AD5X. Se precisar mudar a porta externa no `docker run`, ajuste o primeiro número de `-p`, por exemplo `-p 8081:8080`.

O painel é acessível sem login e quem o acessa pode iniciar, ajustar ou cancelar uma impressão. Mantenha-o em uma rede de confiança. Para publicar a porta somente no próprio host com `docker run`, use `-p 127.0.0.1:8080:8080`.

### Atualizar manualmente uma instalação existente

Baixe a nova imagem antes de substituir o contêiner. Execute na pasta que contém `ad5x-dashboard.env`:

```bash
sudo docker pull conta/ad5x-dashboard:1.5
sudo docker rm -f ad5x-dashboard
sudo docker run -d --name ad5x-dashboard --restart unless-stopped --env-file ./ad5x-dashboard.env -v ad5x-dashboard-data:/app/data -p 8080:8080 conta/ad5x-dashboard:1.5
```

Se mudar valores em `ad5x-dashboard.env`, recrie o contêiner com a mesma tag que já usa. Para conferir a tag do contêiner atual:

```bash
sudo docker inspect --format '{{.Config.Image}}' ad5x-dashboard
```

## Verificar, consultar logs e parar

- No painel, clique em **Testar conexão** para verificar a configuração, o acesso pela rede e a resposta da AD5X. O teste não mostra credenciais.
- No servidor, `curl -i http://localhost:8080/healthz` verifica se o painel está rodando. `curl -i http://localhost:8080/api/status` verifica a leitura da impressora. Use a porta externa configurada, caso tenha alterado a 8080.
- Com **Docker Compose**, use `docker compose logs --tail=50` para consultar logs e `docker compose down` para parar.
- Com **Docker run**, use `sudo docker logs --tail=50 ad5x-dashboard` para consultar logs e `sudo docker stop ad5x-dashboard` para parar. Para iniciar o mesmo contêiner depois, use `sudo docker start ad5x-dashboard`.
- Para executar os testes com uma impressora simulada, rode `node --test server.test.mjs` na pasta do projeto.

Se receber `503`, confira se as três chaves da impressora estão preenchidas. Se receber `502`, use **Testar conexão** para distinguir erro de rede de credenciais recusadas. Quando o IP da impressora mudar, atualize `AD5X_HOST` e reinicie o Node ou recrie o contêiner.

## Iniciar um arquivo enviado pelo Orca

1. Fatie com o perfil da AD5X e escolha **Enviar / Upload** no Orca.
2. No painel, clique em **Atualizar agora** e abra **Selecionar canais** no arquivo enviado. O botão depende dos dados de filamento retornados pela impressora.
3. Selecione um canal IFS carregado e compatível para cada filamento. Confira a mesa e clique em **Iniciar impressão**.

## Fila, acompanhamento e estoque

- **Fila de impressão.** Em **Selecionar canais**, use **Adicionar à fila** para guardar o arquivo e preparar a impressão depois. A fila permite subir, descer e retirar itens. O painel só envia o arquivo após você selecionar os canais e clicar em **Iniciar impressão**. Ao retirar um item da fila, o arquivo segue na impressora.
- **Verificação antes de imprimir.** O painel verifica o estado da AD5X, os materiais, as cores dos canais escolhidos e a quantidade de canais disponíveis. Se os pesos estiverem cadastrados, compara o saldo estimado com o consumo informado no arquivo. O aviso de estoque ajuda a conferir a bobina antes de iniciar.
- **Pausar e retomar.** Os botões aparecem conforme o estado do trabalho. Após enviar um comando, a confirmação do estado chega na próxima leitura da AD5X.
- **Histórico.** O servidor consulta a AD5X mesmo com a página fechada. O painel mantém até 100 trabalhos finalizados, além do trabalho atual, com progresso e linha do tempo. Se a impressora voltar a ficar pronta entre duas leituras e o fim não for observado, o painel registra **Conclusão não confirmada**.
- **Estoque por carretel.** Em **Filamentos IFS**, informe o peso líquido restante de cada canal em gramas. O valor é manual. Atualize-o depois de consumir filamento ou trocar a bobina. O painel associa a estimativa à combinação de material e cor do canal.

No Node.js, os dados ficam em `data/` na pasta de execução. Use `PANEL_DATA_DIR` para escolher outro diretório. No Docker, preserve o volume montado em `/app/data` ao recriar o contêiner. O Docker Compose e o script `deploy.sh` já montam um volume.

## Referência da comunicação com a AD5X

| Rota HTTP na porta 8898 | Uso no painel |
| --- | --- |
| `POST /detail` | Estado, temperaturas, trabalho atual e IFS |
| `POST /gcodeList` | Arquivos recentes e dados de filamento |
| `GET /getThum` e `POST /gcodeThumb` | Prévia do trabalho e miniaturas de arquivos |
| `POST /printGcode` | Início de um arquivo salvo na impressora |
| `POST /control` | Ajustes, pausa, retomada e cancelamento |

Os detalhes da API LAN vêm da documentação comunitária. [API HTTP](https://github.com/Parallel-7/flashforge-api-docs/wiki/HTTP-REST-API) · [AD5X e IFS](https://github.com/Parallel-7/flashforge-api-docs/wiki/AD5X)
