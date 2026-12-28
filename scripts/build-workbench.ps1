# Package the committed CLI and UI as an unsigned local Windows preview.
[CmdletBinding()]
param(
    [string] $Destination = (Join-Path $PSScriptRoot '..\node_modules\.preview\Snout Workbench')
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $compiler)) { throw 'Windows .NET Framework 4.x compiler not found.' }
if (Test-Path -LiteralPath $Destination) { throw 'Choose a new destination folder.' }
$bundle = (New-Item -ItemType Directory -Path $Destination).FullName
$dist = New-Item -ItemType Directory -Path (Join-Path $bundle 'dist')
$scripts = New-Item -ItemType Directory -Path (Join-Path $bundle 'scripts')
Copy-Item -LiteralPath (Join-Path $root 'dist\snout.mjs'),(Join-Path $root 'dist\lib.mjs') -Destination $dist.FullName
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'workbench-host.mjs') -Destination $scripts.FullName
Copy-Item -LiteralPath (Join-Path $root 'src\ui\brand\snout.png'),(Join-Path $root 'LICENSE') -Destination $bundle
$exe = Join-Path $bundle 'Snout Workbench.exe'
& $compiler /nologo /target:winexe /platform:x64 /codepage:65001 /r:System.Windows.Forms.dll /r:System.Drawing.dll "/out:$exe" (Join-Path $PSScriptRoot 'SnoutWorkbench.cs')
if ($LASTEXITCODE -ne 0) { throw 'Launcher compilation failed.' }
Write-Output $exe
