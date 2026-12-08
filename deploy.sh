#!/usr/bin/env bash
set -euo pipefail

image=${1:?Informe a imagem com tag.}
env_file=${2:-"$HOME/program/serverAD5X/ad5x-dashboard.env"}
container=ad5x-dashboard
backup=ad5x-dashboard-previous

if [[ ! -r "$env_file" ]]; then
    printf 'Arquivo de configuração da impressora indisponível no Debian.\n' >&2
    exit 1
fi

ssh_mount=()
ssh_dir="$(dirname "$env_file")/ssh"
if [[ -d "$ssh_dir" ]]; then
    ssh_mount=(--mount "type=bind,source=$(realpath "$ssh_dir"),target=/run/ad5x-ssh,readonly")
fi

exec 9>"$(dirname "$env_file")/.ad5x-dashboard-deploy.lock"
if ! flock -n 9; then
    printf 'Já há uma atualização do painel em andamento.\n' >&2
    exit 1
fi

sudo -v
if ! sudo docker pull --quiet "$image" >/dev/null 2>&1; then
    printf 'Não foi possível baixar a imagem. Confira o acesso do Debian ao Docker Hub e a tag publicada.\n' >&2
    exit 1
fi

if sudo docker container inspect "$backup" >/dev/null 2>&1; then
    printf 'Já existe um contêiner de recuperação chamado %s. Confira seu estado antes de atualizar.\n' "$backup" >&2
    exit 1
fi

has_previous=false
if previous_running=$(sudo docker container inspect --format '{{.State.Running}}' "$container" 2>/dev/null); then
    sudo docker rename "$container" "$backup"
    if [[ "$previous_running" == true ]] && ! sudo docker stop "$backup"; then
        sudo docker rename "$backup" "$container"
        exit 1
    fi
    has_previous=true
fi

restore_previous() {
    sudo docker rm -f "$container" >/dev/null 2>&1 || true
    if [[ "$has_previous" == true ]]; then
        sudo docker rename "$backup" "$container"
        if [[ "$previous_running" == true ]]; then
            sudo docker start "$container"
        fi
        printf 'O contêiner anterior foi restaurado.\n' >&2
    fi
}

if ! sudo docker run -d --name "$container" --restart unless-stopped \
    --env-file "$env_file" -v ad5x-dashboard-data:/app/data "${ssh_mount[@]}" -p 8080:8080 "$image" >/dev/null 2>&1; then
    printf 'Não foi possível criar o novo contêiner. Confira a porta 8080 e o arquivo de configuração.\n' >&2
    restore_previous
    exit 1
fi

for attempt in {1..10}; do
    if sudo docker exec "$container" node -e \
        "fetch('http://127.0.0.1:8080/healthz', { signal: AbortSignal.timeout(1000) }).then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"; then
        if [[ "$has_previous" == true ]]; then
            sudo docker rm "$backup"
        fi
        printf 'Painel atualizado na porta 8080.\n'
        exit 0
    fi
    sleep 1
done

printf 'A nova imagem não respondeu em /healthz.\n' >&2
restore_previous
exit 1
