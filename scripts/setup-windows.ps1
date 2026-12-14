param([switch]$CheckOnly)
$ErrorActionPreference = 'Stop'
Push-Location (Join-Path $PSScriptRoot '..')
try {
    Get-Command npm.cmd -ErrorAction Stop | Out-Null
    $version = [version](node -p 'process.versions.node')
    if ($version.Major -ne 22 -or $version.Minor -lt 12) {
        throw "Use Node.js 22.12 or later in the 22.x series. Found $version."
    }
    foreach ($file in 'package-lock.json','assets/posicon.ico','electron-main.js','setup.html') {
        if (!(Test-Path -LiteralPath $file)) { throw "Missing $file" }
    }
    Write-Host "Node $version and project files found."
    if ($CheckOnly) { return }
    npm.cmd ci --include=dev --prefer-offline --no-audit --no-fund
    if ($LASTEXITCODE) { throw 'Dependency installation failed.' }
    foreach ($task in 'rebuild','build:server','build','build:monitor') {
        npm.cmd run $task
        if ($LASTEXITCODE) { throw "npm run $task failed." }
    }
    Write-Host 'Ready. Run npm.cmd run electron:dev to launch.'
} finally {
    Pop-Location
}
