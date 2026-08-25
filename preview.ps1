$ErrorActionPreference = 'Stop'

function Assert-PrivateAcl([string]$Path) {
    $currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $acl = Get-Acl -LiteralPath $Path
    if (-not $acl.AreAccessRulesProtected) { throw "ACL inheritance is still enabled on $Path" }
    foreach ($rule in $acl.Access) {
        if ($rule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow) { continue }
        try { $sid = $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value }
        catch { throw "Could not resolve ACL identity $($rule.IdentityReference) on $Path" }
        if ($sid -ne $currentSid) { throw "Unexpected read-capable ACL identity $sid on $Path" }
    }
}

function Initialize-PrivateFile([string]$Path, [string]$Account) {
    if (-not (Test-Path -LiteralPath $Path)) {
        $created = [IO.File]::Open($Path, [IO.FileMode]::CreateNew, [IO.FileAccess]::ReadWrite, [IO.FileShare]::Read)
        $created.Dispose()
    }
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "$Path must be a regular file." }
    $info = Get-Item -LiteralPath $Path -Force
    if (($info.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "$Path must not be a symlink or other reparse point."
    }
    & icacls.exe $Path /inheritance:r /grant:r "${Account}:(F)" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Could not restrict the ACL on $Path" }
    Assert-PrivateAcl $Path
}

function Assert-ExistingPrivateFile([string]$Path, [string]$Account) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "$Path is missing. Refusing to recreate persistent transaction state."
    }
    $info = Get-Item -LiteralPath $Path -Force
    if (($info.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "$Path must not be a symlink or other reparse point."
    }
    & icacls.exe $Path /inheritance:r /grant:r "${Account}:(F)" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Could not restrict the ACL on $Path" }
    Assert-PrivateAcl $Path
}

$project = $PSScriptRoot
$legacySecretDir = Join-Path $project 'secrets'
if (Test-Path -LiteralPath $legacySecretDir) {
    $legacyEntries = @(Get-ChildItem -LiteralPath $legacySecretDir -Force -ErrorAction Stop)
    if ($legacyEntries.Count -gt 0) {
        throw 'Legacy in-repository state exists in .\secrets. Audit and migrate it before previewing this operation.'
    }
}
$node = Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe'
if (-not (Test-Path -LiteralPath $node)) {
    $command = Get-Command node -ErrorAction SilentlyContinue
    if ($null -eq $command) { throw 'Node.js 22 or newer was not found.' }
    $node = $command.Source
}
if (-not (Test-Path -LiteralPath (Join-Path $project 'node_modules\ethers\package.json'))) {
    throw 'Dependencies are not installed. Run .\setup.ps1 first.'
}

if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) { throw 'LOCALAPPDATA is not available.' }
$secretDir = Join-Path $env:LOCALAPPDATA 'heyue-BEM\bsc-56'
if (-not (Test-Path -LiteralPath $secretDir -PathType Container)) { throw 'Secrets directory is missing. Create the keystore first.' }
$secretInfo = Get-Item -LiteralPath $secretDir -Force
if (($secretInfo.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw 'The private state directory must not be a symlink, junction, or other reparse point.'
}
$account = [Security.Principal.WindowsIdentity]::GetCurrent().Name
& icacls.exe $secretDir /inheritance:r /grant:r "${account}:(OI)(CI)(F)" | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not verify the private state directory ACL.' }
Assert-PrivateAcl $secretDir

$lockPath = Join-Path $secretDir 'broadcast.lock'
Initialize-PrivateFile $lockPath $account
try {
    $previewLock = [IO.File]::Open(
        $lockPath,
        [IO.FileMode]::Open,
        [IO.FileAccess]::ReadWrite,
        [IO.FileShare]::None
    )
} catch [IO.IOException] {
    throw 'Another preview/broadcast process already holds the exclusive lock.'
}

try {
    $journal = Join-Path $secretDir 'tapeout-journal.jsonl'
    Assert-ExistingPrivateFile $journal $account
    $oldLockGuard = $env:TAPEOUT_EXCLUSIVE_LOCK_HELD
    $env:TAPEOUT_EXCLUSIVE_LOCK_HELD = '1'
    Push-Location $project
    try {
        & $node 'src\preview.mjs'
        if ($LASTEXITCODE -eq 3) { return }
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    } finally {
        Pop-Location
    }
} finally {
    $env:TAPEOUT_EXCLUSIVE_LOCK_HELD = $oldLockGuard
    $previewLock.Dispose()
}
