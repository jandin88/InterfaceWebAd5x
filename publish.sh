#!/usr/bin/env bash
set -euo pipefail

version=${1-}
mode=${2-}
if [[ ! $version =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ || ( -n $mode && $mode != --publish-only ) || $# -gt 2 ]]; then
    printf 'Uso: bash ./publish.sh VERSAO [--publish-only]\n' >&2
    exit 2
fi

project_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
env_file="$project_dir/.env"
declare -A settings=()
setting_pattern='^[[:space:]]*(AD5X_IMAGE_REPOSITORY|AD5X_DEPLOY_HOST|AD5X_DEPLOY_USER)[[:space:]]*=[[:space:]]*([^#]*)'
if [[ -r $env_file ]]; then
    while IFS= read -r line || [[ -n $line ]]; do
        line=${line#$'\xef\xbb\xbf'}
        if [[ $line =~ $setting_pattern ]]; then
            key=${BASH_REMATCH[1]}
            value=${BASH_REMATCH[2]}
            value=${value%"${value##*[![:space:]]}"}
            if [[ $value == \"*\" || $value == \'*\' ]]; then value=${value:1:-1}; fi
            settings[$key]=$value
        fi
    done < "$env_file"
fi

repository=${settings[AD5X_IMAGE_REPOSITORY]-}
debian_host=${settings[AD5X_DEPLOY_HOST]-}
debian_user=${settings[AD5X_DEPLOY_USER]-}
if [[ ! $repository =~ ^[a-z0-9][a-z0-9_-]*/[a-z0-9][a-z0-9._-]*$ ]]; then
    printf 'Preencha AD5X_IMAGE_REPOSITORY no .env no formato conta/repositorio.\n' >&2
    exit 1
fi
if [[ -n $debian_host && $mode != --publish-only ]]; then
    if [[ ! $debian_host =~ ^[A-Za-z0-9][A-Za-z0-9.:-]*$ ]]; then
        printf 'Confira o valor de AD5X_DEPLOY_HOST no .env.\n' >&2
        exit 1
    fi
    if [[ -n $debian_user && ! $debian_user =~ ^[A-Za-z_][A-Za-z0-9_.-]*$ ]]; then
        printf 'Confira o valor de AD5X_DEPLOY_USER no .env.\n' >&2
        exit 1
    fi
fi

image="$repository:$version"
printf 'Gerando a imagem Docker...\n'
if ! docker build --quiet --tag "$image" "$project_dir" >/dev/null 2>&1; then
    printf 'Falha ao gerar a imagem Docker.\n' >&2
    exit 1
fi
printf 'Publicando no Docker Hub...\n'
if ! docker push --quiet "$image" >/dev/null 2>&1; then
    printf 'Falha ao publicar a imagem no Docker Hub.\n' >&2
    exit 1
fi
printf 'Imagem publicada.\n'

if [[ -n $debian_host && $mode != --publish-only ]]; then
    encoded_script=$(tr -d '\r' < "$project_dir/deploy.sh" | base64 | tr -d '\r\n')
    remote_command="printf %s $encoded_script | base64 -d | bash -s -- $image"
    ssh_args=(-t)
    if [[ -n $debian_user ]]; then ssh_args+=(-l "$debian_user"); fi
    if ! ssh "${ssh_args[@]}" "$debian_host" "$remote_command"; then
        printf 'A imagem foi publicada, mas a atualização do Debian falhou.\n' >&2
        exit 1
    fi
fi
