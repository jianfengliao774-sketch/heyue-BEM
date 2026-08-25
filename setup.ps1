$ErrorActionPreference = 'Stop'

$project = $PSScriptRoot
$bundledNode = Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe'
$bundledPnpm = Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\bin\fallback\pnpm.cmd'
if (Test-Path -LiteralPath $bundledPnpm) {
    $pnpm = $bundledPnpm
} else {
    $systemPnpm = Get-Command pnpm -ErrorAction SilentlyContinue
    if ($null -eq $systemPnpm) { throw 'pnpm was not found. Install Node.js 22 and pnpm first.' }
    $pnpm = $systemPnpm.Source
}

Push-Location $project
$oldPath = $env:PATH
try {
    if (Test-Path -LiteralPath $bundledNode) {
        $env:PATH = "$(Split-Path -Parent $bundledNode);$env:PATH"
    }
    & $pnpm install --frozen-lockfile --ignore-scripts
    if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed.' }
    & $pnpm store status
    if ($LASTEXITCODE -ne 0) { throw 'pnpm reported modified package-store content.' }
} finally {
    $env:PATH = $oldPath
    Pop-Location
}
