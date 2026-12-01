#Requires -Version 7.0
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$node = Get-Command node -CommandType Application | Select-Object -First 1
$major = & $node.Source -p 'process.versions.node.split(".")[0]'
if ($LASTEXITCODE -ne 0 -or [int]$major -lt 24) {
    throw 'Install Node.js 24 or newer and reopen this PowerShell session.'
}

$root = Join-Path $env:USERPROFILE '.gemini\config'
$configPath = Join-Path $root 'config.json'
$pluginsPath = Join-Path $root 'plugins'
$destination = Join-Path $pluginsPath 'agy-quota-handoff'
$sidecarName = 'agy-quota-handoff/handoff'

if (-not (Test-Path -LiteralPath $root -PathType Container)) {
    throw 'Open the Antigravity desktop app once before installing.'
}
if (Test-Path -LiteralPath $destination) {
    throw "The plugin directory already exists at $destination. Disable and move the existing plugin before reinstalling."
}

$configExists = [IO.File]::Exists($configPath)
$original = if ($configExists) { [IO.File]::ReadAllText($configPath) } else { '{}' }
$config = $original | ConvertFrom-Json -AsHashtable -Depth 80
if (-not $config.Contains('plugins')) { $config['plugins'] = @{} }
if (-not $config.Contains('sidecars')) { $config['sidecars'] = @{} }
$config['plugins']['agy-quota-handoff'] = @{ enabled = $true }
$config['sidecars'][$sidecarName] = @{ enabled = $true }

$identifier = [guid]::NewGuid().ToString('N')
$staging = Join-Path $pluginsPath ".agy-quota-handoff-$identifier.tmp"
$temporaryConfig = "$configPath.$identifier.tmp"
New-Item -ItemType Directory -Path $staging -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'plugin.json') -Destination $staging
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'sidecars') -Destination $staging -Recurse
$manifestPath = Join-Path $staging 'sidecars\handoff\sidecar.json'
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json -AsHashtable
$manifest['command'] = $node.Source
[IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json -Depth 10) + "`n")
[IO.File]::WriteAllText($temporaryConfig, ($config | ConvertTo-Json -Depth 80) + "`n")

[IO.Directory]::Move($staging, $destination)
try {
    if ($configExists -ne [IO.File]::Exists($configPath) -or
        ($configExists -and [IO.File]::ReadAllText($configPath) -cne $original)) {
        throw 'Antigravity updated its configuration concurrently.'
    }
    [IO.File]::Move($temporaryConfig, $configPath, $configExists)
} catch {
    [IO.Directory]::Move($destination, (Join-Path $root "agy-quota-handoff-install-$identifier"))
    if (Test-Path -LiteralPath $temporaryConfig) { Remove-Item -LiteralPath $temporaryConfig }
    throw
}
Write-Output "Installed $sidecarName. Check Antigravity > Customizations > Installed."
