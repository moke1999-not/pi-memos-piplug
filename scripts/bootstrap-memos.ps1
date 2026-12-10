# Explicit, foreground bootstrap only. No administrator privileges, system changes, or auto-learning.
[CmdletBinding()]
param([ValidateRange(1, 65535)][int]$Port = 18807)
$ErrorActionPreference = 'Stop'
$pluginDir = Split-Path -Parent $PSScriptRoot
$profileDir = if ($env:PI_DESKTOP_DATA_DIR) { [IO.Path]::GetFullPath($env:PI_DESKTOP_DATA_DIR) } else { Join-Path $HOME '.pi-desktop' }
$dataDir = Join-Path $profileDir 'plugins/data/local.memos'
$tmpDir = Join-Path $dataDir 'tmp'

function Assert-NoReparsePoint([string]$Path) {
    $cursor = [IO.Path]::GetFullPath($Path)
    while ($cursor) {
        if (Test-Path -LiteralPath $cursor) {
            $item = Get-Item -LiteralPath $cursor -Force
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Refusing symlink/reparse-point storage.' }
        }
        $parent = Split-Path -Parent $cursor
        if ($parent -eq $cursor) { break }
        $cursor = $parent
    }
}
Assert-NoReparsePoint $tmpDir
$null = New-Item -ItemType Directory -Path $tmpDir -Force
Assert-NoReparsePoint $tmpDir
$node = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$major = & $node -p 'process.versions.node.split(".")[0]'
if ($LASTEXITCODE -ne 0 -or [int]$major -lt 22) { throw 'Node.js 22 or later is required; install it yourself without administrator elevation.' }
if (-not $env:MEMOS_PYTHON) {
    $python = Get-Command python -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($python -and $python.Source -notmatch '[\\/]WindowsApps[\\/]') { $pythonExe = $python.Source }
}

# Change this process only, then restore its environment when the foreground manager exits.
$localEnv = @{
    PI_DESKTOP_DATA_DIR = $profileDir
    TMP = $tmpDir
    TEMP = $tmpDir
    TMPDIR = $tmpDir
    npm_config_cache = (Join-Path $tmpDir 'npm-cache')
    XDG_CACHE_HOME = (Join-Path $tmpDir 'cache')
    PIP_CACHE_DIR = (Join-Path $tmpDir 'pip')
    UV_CACHE_DIR = (Join-Path $tmpDir 'uv')
    npm_config_audit = 'false'
    npm_config_fund = 'false'
}
if ($pythonExe) { $localEnv.MEMOS_PYTHON = $pythonExe }
$previous = @{}
foreach ($key in $localEnv.Keys) { $previous[$key] = [Environment]::GetEnvironmentVariable($key, 'Process') }
Push-Location -LiteralPath $pluginDir
try {
    foreach ($key in $localEnv.Keys) { [Environment]::SetEnvironmentVariable($key, $localEnv[$key], 'Process') }
    Write-Host 'Starting only the local manager in this terminal. Services and learning remain unchanged.'
    & $node (Join-Path $pluginDir 'memos-manager.mjs') $Port
    if ($LASTEXITCODE -ne 0) { throw 'MemOS manager exited with an error.' }
}
finally {
    Pop-Location
    foreach ($key in $previous.Keys) { [Environment]::SetEnvironmentVariable($key, $previous[$key], 'Process') }
}
