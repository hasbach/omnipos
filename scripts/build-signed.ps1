param([string]$Thumbprint = $env:OMNIPOS_SIGNING_THUMBPRINT, [switch]$CheckOnly)
$ErrorActionPreference = 'Stop'
$Thumbprint = ($Thumbprint -replace '\s','').ToUpperInvariant()
if ($Thumbprint -notmatch '^[A-F0-9]{40}$') {
    throw 'Provide the Windows code signing certificate thumbprint with -Thumbprint.'
}
$now = Get-Date
$cert = Get-ChildItem Cert:\CurrentUser\My,Cert:\LocalMachine\My -CodeSigningCert |
    Where-Object { $_.Thumbprint -eq $Thumbprint -and $_.HasPrivateKey -and
        $_.NotBefore -le $now -and $_.NotAfter -gt $now } | Select-Object -First 1
if (!$cert) { throw 'No matching, in-date Windows code signing certificate with a private key.' }
Write-Host "Signing identity found for $($cert.Subject)"
if ($CheckOnly) { return }

Push-Location (Join-Path $PSScriptRoot '..')
try {
    foreach ($task in 'build','build:server') {
        npm.cmd run $task
        if ($LASTEXITCODE) { throw "npm run $task failed." }
    }
    $out = 'release/signed-' + [guid]::NewGuid().ToString('N')
    & .\node_modules\.bin\electron-builder.cmd --win --x64 --publish never "-c.directories.output=$out" "-c.forceCodeSigning=true" "-c.win.signtoolOptions.certificateSha1=$Thumbprint"
    if ($LASTEXITCODE) { throw 'Packaging failed. Do not distribute these files.' }
    foreach ($file in 'OmniPOS-Setup.exe','OmniPOS-Portable.exe','win-unpacked/OmniPOS Terminal.exe') {
        $signature = Get-AuthenticodeSignature -LiteralPath (Join-Path $out $file)
        if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Thumbprint -ne $Thumbprint) {
            throw "Signature verification failed for $file. Do not distribute these files."
        }
    }
    Write-Host "Verified signed files in $out. Nothing was published."
} finally {
    Pop-Location
}
