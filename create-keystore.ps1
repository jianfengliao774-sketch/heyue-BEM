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

$project = $PSScriptRoot
Assert-SafeNodeEnvironment
$legacySecretDir = Join-Path $project 'secrets'
if (Test-Path -LiteralPath $legacySecretDir) {
    $legacyEntries = @(Get-ChildItem -LiteralPath $legacySecretDir -Force -ErrorAction Stop)
    if ($legacyEntries.Count -gt 0) {
        throw 'Legacy in-repository state exists in .\secrets. Audit and migrate it before creating new persistent state.'
    }
}
$entry = Join-Path $project 'src\create-keystore.mjs'
$package = Join-Path $project 'node_modules\ethers\package.json'
if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) { throw 'Local keystore entrypoint is missing.' }
if (-not (Test-Path -LiteralPath $package -PathType Leaf)) {
    throw 'Dependencies are not installed. Run .\setup.ps1 before entering any secret.'
}

if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) { throw 'LOCALAPPDATA is not available.' }
$secretDir = Join-Path $env:LOCALAPPDATA 'heyue-BEM\bsc-56'
$keystore = Join-Path $secretDir 'tapeout-wallet.json'
if (Test-Path -LiteralPath $keystore) {
    throw 'Keystore already exists. Refusing to overwrite it.'
}
if (-not (Test-Path -LiteralPath $secretDir)) {
    New-Item -ItemType Directory -Path $secretDir -Force | Out-Null
}
$secretInfo = Get-Item -LiteralPath $secretDir -Force
if (($secretInfo.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw 'The private state directory must not be a symlink, junction, or other reparse point.'
}
$account = [Security.Principal.WindowsIdentity]::GetCurrent().Name
& icacls.exe $secretDir /inheritance:r /grant:r "${account}:(OI)(CI)(F)" | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not secure the private state directory ACL; no secret was requested.' }
Assert-PrivateAcl $secretDir

$journal = Join-Path $secretDir 'tapeout-journal.jsonl'
if (-not (Test-Path -LiteralPath $journal)) {
    $createdJournal = [IO.File]::Open(
        $journal,
        [IO.FileMode]::CreateNew,
        [IO.FileAccess]::ReadWrite,
        [IO.FileShare]::Read
    )
    $createdJournal.Flush($true)
    $createdJournal.Dispose()
}
if (-not (Test-Path -LiteralPath $journal -PathType Leaf)) {
    throw 'Transaction journal must be a regular file.'
}
$journalInfo = Get-Item -LiteralPath $journal -Force
if (($journalInfo.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw 'Transaction journal must not be a symlink or other reparse point.'
}
if ($journalInfo.Length -ne 0) {
    throw 'A journal already contains transaction state but no keystore exists. Refusing a new identity.'
}
& icacls.exe $journal /inheritance:r /grant:r "${account}:(F)" | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not secure the transaction journal ACL; no secret was requested.' }
Assert-PrivateAcl $journal

$bundledNode = Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe'
if (Test-Path -LiteralPath $bundledNode) {
    $node = $bundledNode
} else {
    $systemNode = Get-Command node -ErrorAction SilentlyContinue
    if ($null -eq $systemNode) { throw 'Node.js 22 or newer was not found.' }
    $node = $systemNode.Source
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

Write-Host 'The private key is passed only to the reviewed local entrypoint and is encrypted before disk write.' -ForegroundColor Yellow
Write-Host 'Do not paste it into chat, source code, .env, or a command-line argument.' -ForegroundColor Yellow
$privateSecure = Read-Host 'Dedicated wallet private key (hidden)' -AsSecureString
$passwordSecure = Read-Host 'New keystore password: 24+ ASCII characters (hidden)' -AsSecureString
$passwordAgainSecure = Read-Host 'Repeat keystore password (hidden)' -AsSecureString

$privatePtr = [IntPtr]::Zero
$passwordPtr = [IntPtr]::Zero
$passwordAgainPtr = [IntPtr]::Zero
$oldOutputEncoding = $OutputEncoding
try {
    $privatePtr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($privateSecure)
    $passwordPtr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($passwordSecure)
    $passwordAgainPtr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($passwordAgainSecure)
    $privatePlain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($privatePtr)
    $passwordPlain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($passwordPtr)
    $passwordAgainPlain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($passwordAgainPtr)

    if ($passwordPlain.Length -lt 24) { throw 'Keystore password must contain at least 24 characters.' }
    if ($passwordPlain -cne $passwordAgainPlain) { throw 'The two keystore passwords do not match.' }
    if ($passwordPlain -notmatch '^[\x20-\x7E]+$') {
        throw 'Use printable ASCII characters only; Windows PowerShell 5.1 can corrupt non-ASCII piped secrets.'
    }

    $OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    $payload = "$privatePlain`n$passwordPlain`n$passwordAgainPlain`n"
    $oldKeystoreGuard = $env:TAPEOUT_KEYSTORE_WRAPPER_GUARD
    $env:TAPEOUT_KEYSTORE_WRAPPER_GUARD = '1'
    Push-Location $project
    try {
        $payload | & $node $entry
        if ($LASTEXITCODE -ne 0) { throw 'Keystore creation failed.' }
    } finally {
        Pop-Location
        $env:TAPEOUT_KEYSTORE_WRAPPER_GUARD = $oldKeystoreGuard
    }

    & icacls.exe $keystore /inheritance:r /grant:r "${account}:(F)" | Out-Null
    if ($LASTEXITCODE -ne 0) {
        Write-Warning 'The keystore is encrypted, but its Windows ACL could not be tightened automatically.'
    } else {
        Assert-PrivateAcl $keystore
        Write-Host "Restricted keystore ACL to $account" -ForegroundColor Green
    }
} finally {
    $OutputEncoding = $oldOutputEncoding
    if ($privatePtr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($privatePtr) }
    if ($passwordPtr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($passwordPtr) }
    if ($passwordAgainPtr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($passwordAgainPtr) }
    $privatePlain = $null
    $passwordPlain = $null
    $passwordAgainPlain = $null
    $payload = $null
}
