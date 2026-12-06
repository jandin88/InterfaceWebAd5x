param(
    [Parameter(Mandatory, Position = 0)]
    [ValidatePattern('^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$')]
    [string]$Version,

    [string]$ImageRepository,

    [string]$DebianHost,

    [string]$DebianUser,

    [switch]$PublishOnly
)

$ErrorActionPreference = 'Stop'
$settings = @{}
$envPath = Join-Path $PSScriptRoot '.env'
if (Test-Path -LiteralPath $envPath -PathType Leaf) {
    foreach ($line in Get-Content -LiteralPath $envPath) {
        if ($line -match '^\s*(AD5X_IMAGE_REPOSITORY|AD5X_DEPLOY_HOST|AD5X_DEPLOY_USER)\s*=\s*([^#]*)') {
            $settings[$Matches[1]] = $Matches[2].Trim().Trim('"').Trim("'")
        }
    }
}

if (-not $PSBoundParameters.ContainsKey('ImageRepository')) { $ImageRepository = $settings['AD5X_IMAGE_REPOSITORY'] }
if (-not $PSBoundParameters.ContainsKey('DebianHost')) { $DebianHost = $settings['AD5X_DEPLOY_HOST'] }
if (-not $PSBoundParameters.ContainsKey('DebianUser')) { $DebianUser = $settings['AD5X_DEPLOY_USER'] }

if ($ImageRepository -cnotmatch '^[a-z0-9][a-z0-9_-]*/[a-z0-9][a-z0-9._-]*$') {
    throw 'Preencha AD5X_IMAGE_REPOSITORY no .env no formato conta/repositorio.'
}
if (-not $PublishOnly -and $DebianHost) {
    if ($DebianHost -notmatch '^[A-Za-z0-9][A-Za-z0-9.:-]*$') { throw 'Confira o valor de AD5X_DEPLOY_HOST no .env.' }
    if ($DebianUser -and $DebianUser -notmatch '^[A-Za-z_][A-Za-z0-9_.-]*$') { throw 'Confira o valor de AD5X_DEPLOY_USER no .env.' }
}

$image = "${ImageRepository}:$Version"

Write-Host 'Gerando a imagem Docker...'
docker build --quiet --tag $image $PSScriptRoot 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Falha ao gerar a imagem Docker.' }

Write-Host 'Publicando no Docker Hub...'
docker push --quiet $image 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Falha ao publicar a imagem no Docker Hub.' }
Write-Host 'Imagem publicada.'

if ($DebianHost -and -not $PublishOnly) {
    $deployPath = Join-Path $PSScriptRoot 'deploy.sh'
    $deployScript = [IO.File]::ReadAllText($deployPath).Replace("`r`n", "`n")
    $encodedScript = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($deployScript))
    # Send only the deployment script. The Debian terminal remains available for sudo.
    $remoteCommand = 'printf %s {0} | base64 -d | bash -s -- {1}' -f $encodedScript, $image
    $sshArguments = @('-t')
    if ($DebianUser) { $sshArguments += @('-l', $DebianUser) }
    ssh @sshArguments $DebianHost $remoteCommand
    if ($LASTEXITCODE -ne 0) { throw 'A imagem foi publicada, mas a atualização do Debian falhou.' }
}
