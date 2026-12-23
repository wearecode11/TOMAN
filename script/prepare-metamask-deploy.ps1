$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot
try {
    if (-not (Test-Path (Join-Path $repoRoot "lib/openzeppelin-contracts"))) {
        Write-Host "Installing pinned OpenZeppelin contracts..."
        forge install OpenZeppelin/openzeppelin-contracts@v5.6.0 --no-commit
        if ($LASTEXITCODE -ne 0) { throw "OpenZeppelin installation failed." }
    }
    if (-not (Test-Path (Join-Path $repoRoot "lib/forge-std"))) {
        Write-Host "Installing pinned Foundry standard library..."
        forge install foundry-rs/forge-std@v1.9.7 --no-commit
        if ($LASTEXITCODE -ne 0) { throw "forge-std installation failed." }
    }

    Write-Host "Building TOMAN contracts with Foundry..."
    forge build --sizes
    if ($LASTEXITCODE -ne 0) { throw "forge build failed." }

    Push-Location (Join-Path $repoRoot "deployment-ui")
    try {
        if (-not (Test-Path "node_modules")) {
            Write-Host "Installing local deployment UI dependencies..."
            npm install
            if ($LASTEXITCODE -ne 0) { throw "npm install failed." }
        }

        npm run artifacts:copy
        if ($LASTEXITCODE -ne 0) { throw "Could not prepare Foundry artifacts." }

        Write-Host ""
        Write-Host "Open MetaMask in this browser, then open http://127.0.0.1:5173"
        Write-Host "Keep this PowerShell window open while using the local deployer."
        npm run dev
        if ($LASTEXITCODE -ne 0) { throw "Vite dev server failed." }
    }
    finally {
        Pop-Location
    }
}
finally {
    Pop-Location
}