[CmdletBinding()]
param(
  [string]$CacheRoot = "",
  [string]$OutputRoot = ""
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\.."))
if (-not $CacheRoot) { $CacheRoot = Join-Path $env:LOCALAPPDATA "CourseAgent\release-cache" }
if (-not $OutputRoot) { $OutputRoot = Join-Path $repoRoot "release" }
$CacheRoot = [IO.Path]::GetFullPath($CacheRoot)
$OutputRoot = [IO.Path]::GetFullPath($OutputRoot)
$workRoot = Join-Path $CacheRoot "work"
$lock = Get-Content -LiteralPath (Join-Path $repoRoot "release-lock.json") -Raw | ConvertFrom-Json
$package = Get-Content -LiteralPath (Join-Path $repoRoot "package.json") -Raw | ConvertFrom-Json
$version = [string]$package.version
$fixedTimestamp = [DateTimeOffset]::Parse("2000-01-01T00:00:00Z")

if ($env:OS -ne "Windows_NT" -or -not [Environment]::Is64BitOperatingSystem) {
  throw "Windows x64 releases must be built on Windows x64."
}

function Get-Sha256([string]$Path) {
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Assert-ExpectedFile([string]$Path, [string]$Sha256, [Nullable[long]]$Size) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
  if ($null -ne $Size -and (Get-Item -LiteralPath $Path).Length -ne [long]$Size) { return $false }
  return (Get-Sha256 $Path) -eq $Sha256.ToLowerInvariant()
}

function Get-VerifiedDownload([string]$Url, [string]$Destination, [string]$Sha256, [Nullable[long]]$Size = $null) {
  if (Assert-ExpectedFile $Destination $Sha256 $Size) { return $Destination }
  if (Test-Path -LiteralPath $Destination) { Remove-Item -LiteralPath $Destination -Force }
  $directory = Split-Path -Parent $Destination
  New-Item -ItemType Directory -Path $directory -Force | Out-Null
  $part = "$Destination.part-$PID-$([Guid]::NewGuid().ToString('N'))"
  try {
    Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $part
    if (-not (Assert-ExpectedFile $part $Sha256 $Size)) {
      throw "Downloaded file failed length or SHA-256 verification: $Url"
    }
    Move-Item -LiteralPath $part -Destination $Destination
  }
  finally {
    if (Test-Path -LiteralPath $part) { Remove-Item -LiteralPath $part -Force }
  }
  if (-not (Assert-ExpectedFile $Destination $Sha256 $Size)) { throw "Cached download verification failed: $Destination" }
  return $Destination
}

function Invoke-External([string]$Command, [string[]]$Arguments, [string]$WorkingDirectory = $repoRoot) {
  Push-Location -LiteralPath $WorkingDirectory
  try {
    & $Command @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Command failed with exit code $LASTEXITCODE`: $Command" }
  }
  finally { Pop-Location }
}

function Copy-Directory([string]$Source, [string]$Destination) {
  New-Item -ItemType Directory -Path $Destination -Force | Out-Null
  $null = & robocopy.exe $Source $Destination /E /COPY:DAT /DCOPY:DAT /R:2 /W:1 /NFL /NDL /NJH /NJS /NP
  if ($LASTEXITCODE -gt 7) { throw "Failed to copy $Source to $Destination (robocopy $LASTEXITCODE)." }
}

function Initialize-NodeRuntime {
  $archive = Join-Path $CacheRoot "downloads\node-v$($lock.node.version)-win-x64.zip"
  Get-VerifiedDownload $lock.node.url $archive $lock.node.sha256 | Out-Null
  $runtime = Join-Path $CacheRoot "runtime\node-$($lock.node.version)-win-x64"
  $node = Join-Path $runtime "node.exe"
  if (Test-Path -LiteralPath $node) { return $runtime }
  $temporary = "$runtime.part-$PID-$([Guid]::NewGuid().ToString('N'))"
  New-Item -ItemType Directory -Path $temporary -Force | Out-Null
  try {
    Expand-Archive -LiteralPath $archive -DestinationPath $temporary
    $inner = @(Get-ChildItem -LiteralPath $temporary -Directory)
    if ($inner.Count -ne 1 -or -not (Test-Path -LiteralPath (Join-Path $inner[0].FullName "node.exe"))) {
      throw "Unexpected Node archive layout."
    }
    New-Item -ItemType Directory -Path (Split-Path -Parent $runtime) -Force | Out-Null
    Move-Item -LiteralPath $inner[0].FullName -Destination $runtime
  }
  finally { if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Recurse -Force } }
  return $runtime
}

function Assert-PackageIsClean([string]$PackageRoot) {
  $forbiddenSegments = @("workspace", "logs", "secrets", ".git", "tests", "test", "devDependencies")
  $forbiddenNames = @("app.json", ".env", ".env.local", "grading.sqlite", "summary.csv")
  foreach ($item in Get-ChildItem -LiteralPath $PackageRoot -Recurse -Force) {
    $relative = $item.FullName.Substring($PackageRoot.Length).TrimStart('\')
    $segments = $relative -split '[\\/]'
    if ($forbiddenNames -contains $item.Name.ToLowerInvariant()) { throw "Forbidden release file: $relative" }
    foreach ($segment in $segments) {
      if ($segments[0] -eq "app" -and $segments -notcontains "node_modules" -and $forbiddenSegments -contains $segment.ToLowerInvariant()) { throw "Forbidden release path: $relative" }
    }
    if ($segments[0] -eq "app" -and $segments -notcontains "node_modules" -and $item.Name -match '(?i)^(api[-_]?key|secret|student-material)(?:\.[^.]+)?$') { throw "Potentially sensitive release file: $relative" }
  }
}

function Test-BetterSqliteAbi([string]$PackageRoot) {
  $node = Join-Path $PackageRoot "runtime\node\node.exe"
  $script = "const Database=require('better-sqlite3');const db=new Database(':memory:');db.exec('create table ok(value)');db.close();console.log(process.versions.modules)"
  Push-Location (Join-Path $PackageRoot "app")
  try { $output = @(& $node -e $script 2>&1) } finally { Pop-Location }
  if ($LASTEXITCODE -ne 0 -or -not ($output -match '^\d+$')) { throw "Bundled Node ABI cannot load better-sqlite3." }
  return ($output | Select-Object -Last 1).Trim()
}

function Test-LocalDocumentEngine([string]$PackageRoot) {
  $node = Join-Path $PackageRoot "runtime\node\node.exe"
  $script = "import('mupdf').then((m)=>{if(typeof m.Document?.openDocument!=='function')throw new Error('mupdf missing');console.log('mupdf-ok');})"
  Push-Location (Join-Path $PackageRoot "app")
  try { $output = @(& $node -e $script 2>&1) } finally { Pop-Location }
  if ($LASTEXITCODE -ne 0 -or -not ($output -match 'mupdf-ok')) { throw "Bundled Node runtime cannot load mupdf WASM." }
}

function Write-Utf8([string]$Path, [string]$Content) {
  [IO.File]::WriteAllText($Path, $Content, (New-Object Text.UTF8Encoding($false)))
}

function New-DeterministicZip([string]$Source, [string]$Destination) {
  Add-Type -AssemblyName System.IO.Compression
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  if (Test-Path -LiteralPath $Destination) { Remove-Item -LiteralPath $Destination -Force }
  $stream = [IO.File]::Open($Destination, [IO.FileMode]::CreateNew)
  try {
    $archive = New-Object IO.Compression.ZipArchive($stream, [IO.Compression.ZipArchiveMode]::Create, $false)
    try {
      foreach ($file in Get-ChildItem -LiteralPath $Source -Recurse -File | Sort-Object FullName) {
        $relative = $file.FullName.Substring($Source.Length + 1).Replace('\', '/')
        $entry = $archive.CreateEntry($relative, [IO.Compression.CompressionLevel]::Optimal)
        $entry.LastWriteTime = $fixedTimestamp
        $input = [IO.File]::OpenRead($file.FullName)
        $output = $entry.Open()
        try { $input.CopyTo($output) } finally { $output.Dispose(); $input.Dispose() }
      }
    }
    finally { $archive.Dispose() }
  }
  finally { $stream.Dispose() }
  # Compress-Archive is intentionally avoided because it does not normalize timestamps.
}

function Build-Package([string]$NodeRuntime) {
  $packageName = "course-agent-v$version-win-x64"
  $stage = Join-Path $workRoot $packageName
  if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
  New-Item -ItemType Directory -Path $stage -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $stage "app\dist") -Force | Out-Null
  Copy-Directory (Join-Path $repoRoot "dist\src") (Join-Path $stage "app\dist\src")
  Copy-Directory (Join-Path $repoRoot "dist\web") (Join-Path $stage "app\dist\web")
  Copy-Item -LiteralPath (Join-Path $repoRoot "package.json") -Destination (Join-Path $stage "app\package.json")
  Copy-Item -LiteralPath (Join-Path $repoRoot "package-lock.json") -Destination (Join-Path $stage "app\package-lock.json")
  Copy-Item -LiteralPath (Join-Path $repoRoot "start-course-agent.bat") -Destination $stage
  Copy-Item -LiteralPath (Join-Path $repoRoot "THIRD_PARTY_NOTICES.md") -Destination $stage
  Copy-Item -LiteralPath (Join-Path $repoRoot "release-lock.json") -Destination $stage
  Copy-Directory $NodeRuntime (Join-Path $stage "runtime\node")

  $savedPath = $env:PATH
  try {
    $env:PATH = (Join-Path $stage "runtime\node") + ";" + $env:PATH
    $appRoot = Join-Path $stage "app"
    $bundledNode = Join-Path $stage "runtime\node\node.exe"
    Invoke-External (Join-Path $stage "runtime\node\npm.cmd") @("ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund") $appRoot
    $prebuildInstall = Join-Path $appRoot "node_modules\prebuild-install\bin.js"
    $betterSqliteRoot = Join-Path $appRoot "node_modules\better-sqlite3"
    Invoke-External $bundledNode @($prebuildInstall, "--force") $betterSqliteRoot
  }
  finally { $env:PATH = $savedPath }

  $abi = Test-BetterSqliteAbi $stage
  Test-LocalDocumentEngine $stage
  Assert-PackageIsClean $stage
  $build = Get-Content -LiteralPath (Join-Path $stage "app\dist\src\build-info.json") -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($build.version -ne $version) { throw "Application and build versions differ" }
  $manifest = [ordered]@{
    build = $build
    schemaVersion = 1
    name = "course-agent"
    version = $version
    platform = "win32"
    architecture = "x64"
    documentEngine = "mupdf+fflate"
    node = [ordered]@{ version = [string]$lock.node.version; abi = $abi; archiveSha256 = [string]$lock.node.sha256 }
  }
  Write-Utf8 (Join-Path $stage "release-manifest.json") (($manifest | ConvertTo-Json -Depth 5) + "`n")
  New-Item -ItemType Directory -Path $OutputRoot -Force | Out-Null
  $zip = Join-Path $OutputRoot "$packageName.zip"
  New-DeterministicZip $stage $zip
  return $zip
}

New-Item -ItemType Directory -Path $CacheRoot -Force | Out-Null
New-Item -ItemType Directory -Path $workRoot -Force | Out-Null
New-Item -ItemType Directory -Path $OutputRoot -Force | Out-Null

Invoke-External "npm.cmd" @("ci", "--no-audit", "--no-fund") $repoRoot
Invoke-External "npm.cmd" @("run", "build") $repoRoot
$nodeRuntime = Initialize-NodeRuntime
Build-Package $nodeRuntime | Write-Host

$outerHashes = Get-ChildItem -LiteralPath $OutputRoot -Filter "course-agent-v*-win-x64.zip" -File | Sort-Object Name | ForEach-Object { "$(Get-Sha256 $_.FullName)  $($_.Name)" }
Write-Utf8 (Join-Path $OutputRoot "SHA256SUMS.txt") (($outerHashes -join "`n") + "`n")
Write-Host "Windows release build completed: $OutputRoot"
