$ErrorActionPreference = 'Stop'

function Assert-SafeNodeEnvironment {
    $forbidden = @(
        'NODE_OPTIONS', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_DEBUG', 'NODE_PATH',
        'NODE_EXTRA_CA_CERTS', 'NODE_USE_ENV_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY',
        'ALL_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR'
    )
    foreach ($name in $forbidden) {
        if (-not [string]::IsNullOrEmpty([Environment]::GetEnvironmentVariable($name))) {
            throw "Unsafe ambient Node/network variable $name is set. Clear it in this PowerShell process before entering any secret."
        }
    }
}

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
Assert-SafeNodeEnvironment
$legacySecretDir = Join-Path $project 'secrets'
if (Test-Path -LiteralPath $legacySecretDir) {
    $legacyEntries = @(Get-ChildItem -LiteralPath $legacySecretDir -Force -ErrorAction Stop)
    if ($legacyEntries.Count -gt 0) {
        throw 'Legacy in-repository state exists in .\secrets. Audit and migrate it before any password is requested.'
    }
}
$node = Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe'
if (-not (Test-Path -LiteralPath $node)) {
    $command = Get-Command node -ErrorAction SilentlyContinue
    if ($null -eq $command) { throw 'Node.js 22 or newer was not found.' }
    $node = $command.Source
}
if (-not (Test-Path -LiteralPath (Join-Path $project 'node_modules\ethers\package.json'))) {
    throw 'Dependencies are not installed. Run .\setup.ps1 before entering any secret.'
}
Push-Location $project
try {
    $runtimeJson = & $node -e "const p=require('./node_modules/ethers/package.json');process.stdout.write(JSON.stringify({node:process.versions.node,ethers:p.version}))"
    if ($LASTEXITCODE -ne 0) { throw 'Could not validate the local Node.js/ethers runtime.' }
} finally {
    Pop-Location
}
$runtime = $runtimeJson | ConvertFrom-Json
if ([int]($runtime.node.Split('.')[0]) -lt 22) { throw "Node.js 22 or newer is required; found $($runtime.node)." }
if ($runtime.ethers -cne '6.17.0') { throw "Expected ethers 6.17.0; found $($runtime.ethers). Run .\setup.ps1." }
Push-Location $project
try {
    $phrase = & $node 'src\print-confirmation.mjs'
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($phrase)) {
        throw 'Could not load the locked execution plan confirmation phrase.'
    }
} finally {
    Pop-Location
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
if ($LASTEXITCODE -ne 0) { throw 'Could not verify the private state directory ACL; no password requested.' }
Assert-PrivateAcl $secretDir
$keystore = Join-Path $secretDir 'tapeout-wallet.json'
if (-not (Test-Path -LiteralPath $keystore -PathType Leaf)) { throw 'Encrypted keystore is missing.' }
$keystoreInfo = Get-Item -LiteralPath $keystore -Force
if (($keystoreInfo.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw 'The keystore must not be a symlink or other reparse point.'
}
& icacls.exe $keystore /inheritance:r /grant:r "${account}:(F)" | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not verify the keystore ACL; no password requested.' }
Assert-PrivateAcl $keystore

$lockPath = Join-Path $secretDir 'broadcast.lock'
Initialize-PrivateFile $lockPath $account
try {
    $broadcastLock = [IO.File]::Open(
        $lockPath,
        [IO.FileMode]::Open,
        [IO.FileAccess]::ReadWrite,
        [IO.FileShare]::None
    )
} catch [IO.IOException] {
    throw 'Another preview/broadcast process already holds the exclusive lock. No transaction sent.'
}

try {
    $lockBytes = [Text.Encoding]::UTF8.GetBytes("pid=$PID started=$([DateTime]::UtcNow.ToString('o'))`n")
    $broadcastLock.SetLength(0)
    $broadcastLock.Write($lockBytes, 0, $lockBytes.Length)
    $broadcastLock.Flush($true)

    $journal = Join-Path $secretDir 'tapeout-journal.jsonl'
    Assert-ExistingPrivateFile $journal $account
    $oldLockGuard = $env:TAPEOUT_EXCLUSIVE_LOCK_HELD
    $env:TAPEOUT_EXCLUSIVE_LOCK_HELD = '1'

Push-Location $project
try {
    & $node 'src\preview.mjs'
    if ($LASTEXITCODE -eq 3) {
        Write-Host 'Nothing remains to broadcast; no password requested.' -ForegroundColor Green
        return
    }
    if ($LASTEXITCODE -ne 0) { throw 'Preview is blocked. No password requested and no transaction sent.' }
} finally {
    Pop-Location
}

Write-Host ''
Write-Host 'IRREVERSIBLE: TapeOut copy 1 permanently burns exactly 1 NAND + 9 LATCH from the TapeOut parts contract.' -ForegroundColor Red
Write-Host 'The protocol is currently upgradeable (Factory.isSealed=false).' -ForegroundColor Red
Write-Host 'This release permits one copy only: commit + tapeout, at most two signed transactions.' -ForegroundColor Yellow
Write-Host 'Copies 2-4 remain disabled until copy 1 is verified and you test it.' -ForegroundColor Yellow
$confirmation = Read-Host "Type exactly: $phrase"
if ($confirmation -cne $phrase) { throw 'Confirmation did not match. No transaction sent.' }

$passwordSecure = Read-Host 'Keystore password (hidden)' -AsSecureString
$passwordPtr = [IntPtr]::Zero
$oldOutputEncoding = $OutputEncoding
try {
    $passwordPtr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($passwordSecure)
    $passwordPlain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($passwordPtr)
    if (-not $passwordPlain) { throw 'Keystore password is empty.' }
    if ($passwordPlain -notmatch '^[\x20-\x7E]+$') { throw 'Keystore password must be printable ASCII.' }
    $OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    Push-Location $project
    try {
        "$passwordPlain`n" | & $node 'src\broadcast.mjs' '--confirm' $phrase
        if ($LASTEXITCODE -ne 0) { throw 'Broadcast stopped. Read the exact error and journal before retrying.' }
    } finally {
        Pop-Location
    }
} finally {
    $OutputEncoding = $oldOutputEncoding
    if ($passwordPtr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($passwordPtr) }
    $passwordPlain = $null
}
} finally {
    $env:TAPEOUT_EXCLUSIVE_LOCK_HELD = $oldLockGuard
    if ($null -ne $broadcastLock) { $broadcastLock.Dispose() }
}
