# The waffle-windows runner has no Python or Rust of its own, by design: every Windows job that builds the app
# puts an embedded Python and an isolated rustup with the pinned wasm toolchain into the job's temp folder, each
# download checked against its SHA-256, and exports them to the later steps. Used by ci.yml and
# windows-title-bar.yml so the jobs cannot drift apart.
param([string]$Name = 'waffle-windows-tools')
$ErrorActionPreference = 'Stop'

$tools = New-Item -ItemType Directory -Force (Join-Path $env:RUNNER_TEMP $Name)
function Get-Tool([string]$url, [string]$file, [string]$checksum) {
  curl.exe --fail --location --silent --show-error --connect-timeout 20 --max-time 120 --output $file $url
  if ($LASTEXITCODE -ne 0 -or (Get-FileHash -Algorithm SHA256 $file).Hash -ne $checksum) {
    throw "Tool download did not match the reviewed SHA-256 for $(Split-Path -Leaf $file)."
  }
}

$pythonZip = Join-Path $tools 'python.zip'
Get-Tool 'https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip' $pythonZip '4acbed6dd1c744b0376e3b1cf57ce906f9dc9e95e68824584c8099a63025a3c3'
$pythonDir = Join-Path $tools 'python'
Expand-Archive -LiteralPath $pythonZip -DestinationPath $pythonDir -Force
Remove-Item -LiteralPath (Join-Path $pythonDir 'python312._pth') -ErrorAction SilentlyContinue

$rustup = Join-Path $tools 'rustup-init.exe'
$url = 'https://static.rust-lang.org/rustup/archive/1.28.2/x86_64-pc-windows-msvc/rustup-init.exe'
$rustSha = ((Invoke-RestMethod "$url.sha256" -TimeoutSec 20) -split '\s+')[0]
if ($rustSha -notmatch '^[a-f0-9]{64}$') { throw 'Official rustup hash is unavailable.' }
Get-Tool $url $rustup $rustSha
$env:RUSTUP_HOME = Join-Path $tools 'rustup'
$env:CARGO_HOME = Join-Path $tools 'cargo'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$toolchainToml = Get-Content -Raw (Join-Path $repoRoot 'engine/rust-toolchain.toml')
if ($toolchainToml -notmatch '(?m)^channel\s*=\s*"([^"]+)"') {
  throw 'engine/rust-toolchain.toml has no channel.'
}
$rustChannel = $Matches[1]

& $rustup -y --profile minimal --default-toolchain none --no-modify-path
if ($LASTEXITCODE -ne 0) { throw 'Isolated Rust setup failed.' }
& (Join-Path $env:CARGO_HOME 'bin/rustup.exe') toolchain install $rustChannel --profile minimal --target wasm32-unknown-unknown --no-self-update
if ($LASTEXITCODE -ne 0) { throw "The pinned wasm build toolchain ($rustChannel) is unavailable." }

"RUSTUP_HOME=$env:RUSTUP_HOME" >> $env:GITHUB_ENV
"CARGO_HOME=$env:CARGO_HOME" >> $env:GITHUB_ENV
"PYTHONNOUSERSITE=1" >> $env:GITHUB_ENV
"PYTHONUTF8=1" >> $env:GITHUB_ENV
"WAFFLE_PYTHON=$(Join-Path $pythonDir 'python.exe')" >> $env:GITHUB_ENV
$pythonDir >> $env:GITHUB_PATH
(Join-Path $env:CARGO_HOME 'bin') >> $env:GITHUB_PATH
