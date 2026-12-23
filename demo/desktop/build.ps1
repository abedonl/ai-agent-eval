$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$out = Join-Path $PSScriptRoot "bin"
New-Item -ItemType Directory -Force -Path $out | Out-Null

$csc = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) { throw "csc.exe not found: $csc" }

& $csc /nologo /target:winexe /out:$out\DemoOrder.exe `
    /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.dll `
    (Join-Path $PSScriptRoot "DemoOrder.cs")

if ($LASTEXITCODE -ne 0) { throw "csc failed with exit code $LASTEXITCODE" }
Write-Host "Built $out\DemoOrder.exe"
