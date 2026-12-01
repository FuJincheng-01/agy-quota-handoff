#Requires -Version 7.0
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$node = Get-Command node -CommandType Application | Select-Object -First 1
$major = & $node.Source -p 'process.versions.node.split(".")[0]'
if ($LASTEXITCODE -ne 0 -or [int]$major -lt 24) {
    throw 'Install Node.js 24 or newer and reopen this PowerShell session.'
}
$arch = [Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
$binaryHashes = @{
    x64 = '66493C96972E088B1CC0B31F8FADC8BAADBDE5734DE02C31775171C478B3B280'
    arm64 = 'D37D43978F845EDA8FE1E214474A38BB5E940766FF46649B274AC1ED72B92879'
}
if (-not $IsWindows -or -not $binaryHashes.ContainsKey($arch)) {
    throw 'This plugin requires Windows x64 or ARM64.'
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
New-Item -ItemType Directory -Path (Join-Path $staging 'backend') -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'plugin.json') -Destination $staging
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'sidecars') -Destination $staging -Recurse
$sourceBinary = Join-Path $PSScriptRoot "backend\agy-auth-win32-$arch.exe"
$sourceLicense = Join-Path $PSScriptRoot 'backend\LICENSE-agy-auth.txt'
$archive = $null
if (-not (Test-Path -LiteralPath $sourceBinary -PathType Leaf)) {
    $npm = Get-Command npm.cmd -CommandType Application | Select-Object -First 1
    & $npm.Source pack '@fikrilal/agy-auth@0.5.3' --registry=https://registry.npmjs.org --ignore-scripts --silent --pack-destination $staging
    if ($LASTEXITCODE -ne 0) { throw 'Could not download the pinned agy-auth package. Use the GitHub release ZIP for offline installation.' }
    $archive = Join-Path $staging 'fikrilal-agy-auth-0.5.3.tgz'
    $expected = '84DB417B36289D8ACB193E1ACB967BBEFDC7D83F9F94511F11DBD5FA2B2A41DDD10199CE0A590BD09607D70463E758307EC0099CCA08139617C4F1A298C98140'
    if ((Get-FileHash -LiteralPath $archive -Algorithm SHA512).Hash -ne $expected) {
        throw 'Downloaded agy-auth package failed its pinned checksum.'
    }
    & tar.exe -xf $archive -C $staging "package/npm/vendor/agy-auth-win32-$arch.exe" package/LICENSE
    if ($LASTEXITCODE -ne 0) { throw 'Could not extract the pinned agy-auth binary.' }
    $sourceBinary = Join-Path $staging "package\npm\vendor\agy-auth-win32-$arch.exe"
    $sourceLicense = Join-Path $staging 'package\LICENSE'
}
if ((Get-FileHash -LiteralPath $sourceBinary -Algorithm SHA256).Hash -ne $binaryHashes[$arch]) {
    throw 'agy-auth executable failed its pinned checksum.'
}
Copy-Item -LiteralPath $sourceBinary -Destination (Join-Path $staging 'backend\agy-auth.exe')
Copy-Item -LiteralPath $sourceLicense -Destination (Join-Path $staging 'backend\LICENSE-agy-auth.txt')
if ($archive) {
    Remove-Item -LiteralPath $archive
    $packageRoot = (Resolve-Path -LiteralPath (Join-Path $staging 'package')).Path
    if ([IO.Path]::GetDirectoryName($packageRoot) -cne (Resolve-Path -LiteralPath $staging).Path) {
        throw 'Unexpected extraction path.'
    }
    Remove-Item -LiteralPath $packageRoot -Recurse
}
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
Write-Output "Enroll accounts as described in README.md, then set enabled=true in the installed settings.json."
