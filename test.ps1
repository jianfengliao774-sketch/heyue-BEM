$ErrorActionPreference = 'Stop'

$project = $PSScriptRoot
$node = Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe'
if (-not (Test-Path -LiteralPath $node)) {
    $command = Get-Command node -ErrorAction SilentlyContinue
    if ($null -eq $command) { throw 'Node.js 22 or newer was not found.' }
    $node = $command.Source
}
if (-not (Test-Path -LiteralPath (Join-Path $project 'node_modules\ethers\package.json'))) {
    throw 'Dependencies are not installed. Run .\setup.ps1 first.'
}

Push-Location $project
try {
    & $node --test
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
    Pop-Location
}
