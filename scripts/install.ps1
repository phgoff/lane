<#
.SYNOPSIS
  Install Lane on Windows (x86_64) from GitHub Releases with SHA256 verification.

.DESCRIPTION
  Downloads the signed release manifest (latest.json), verifies the Windows archive
  SHA256 hash, atomically extracts Lane into the install directory, and creates a
  Start Menu shortcut. Works on Windows PowerShell 5.1+ and PowerShell 7+.

.PARAMETER Nightly
  Install the rolling Nightly prerelease instead of Stable.

.PARAMETER InstallDir
  Override the installation directory. Defaults to
  %LOCALAPPDATA%\Programs\Lane (or Lane Nightly with -Nightly).
#>
[CmdletBinding()]
param(
  [switch]$Nightly,
  [string]$InstallDir
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

if (-not [Environment]::Is64BitOperatingSystem) {
  throw "Unsupported Windows architecture: 64-bit Windows is required."
}

# Ensure TLS 1.2 is enabled on Windows PowerShell 5.1.
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
  # Ignore on runtimes where SecurityProtocol is managed by the OS.
}

$repo = if ($env:LANE_REPO) { $env:LANE_REPO } else { "phgoff/lane" }
$channel = if ($Nightly) { "nightly" } else { "stable" }
$appName = if ($Nightly) { "Lane Nightly" } else { "Lane" }

if ([string]::IsNullOrWhiteSpace($InstallDir)) {
  if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    throw "LOCALAPPDATA is not set; pass -InstallDir explicitly."
  }
  $InstallDir = Join-Path (Join-Path $env:LOCALAPPDATA "Programs") $appName
}
$InstallDir = $InstallDir.TrimEnd('\', '/')

if ($env:LANE_MANIFEST_URL) {
  $manifestUrl = $env:LANE_MANIFEST_URL
} elseif ($Nightly) {
  $manifestUrl = "https://github.com/$repo/releases/download/nightly/latest.json"
} else {
  $manifestUrl = "https://github.com/$repo/releases/latest/download/latest.json"
}

$tempRoot = Join-Path ([IO.Path]::GetTempPath()) ("lane-install-" + [Guid]::NewGuid().ToString("N"))
$stageDir = $null

try {
  New-Item -ItemType Directory -Path $tempRoot -Force | Out-Null

  Write-Host "Fetching Lane ($channel) manifest..."
  $manifestPath = Join-Path $tempRoot "latest.json"
  try {
    Invoke-WebRequest -Uri $manifestUrl -OutFile $manifestPath -UseBasicParsing
  } catch {
    $statusCode = $null
    $ex = $_.Exception
    while ($null -ne $ex -and $null -eq $statusCode) {
      if ($null -ne $ex.PSObject.Properties["Response"] -and $null -ne $ex.Response) {
        $resp = $ex.Response
        if ($null -ne $resp.PSObject.Properties["StatusCode"] -and $null -ne $resp.StatusCode) {
          try {
            $statusCode = [int]$resp.StatusCode
          } catch {
            $statusCode = $null
          }
        }
      }
      $ex = $ex.InnerException
    }
    if ($statusCode -eq 404 -and -not $Nightly) {
      [Console]::Error.WriteLine("error: No Stable release is published yet. Run with -Nightly to install the latest Nightly build:")
      [Console]::Error.WriteLine("  & ([scriptblock]::Create((irm https://raw.githubusercontent.com/$repo/main/scripts/install.ps1))) -Nightly")
      exit 1
    }
    if ($null -ne $statusCode) {
      [Console]::Error.WriteLine("error: Failed to fetch release manifest from $manifestUrl (HTTP $statusCode)")
      exit 1
    }
    throw
  }

  $manifest = Get-Content -Path $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $version = [string]$manifest.version
  if ([string]::IsNullOrWhiteSpace($version)) {
    throw "Manifest is missing a version field."
  }

  $platformEntry = $manifest.platforms.'windows-x86_64'
  if (-not $platformEntry) {
    throw "Manifest is missing windows-x86_64 entry."
  }

  $assetUrl = [string]$platformEntry.url
  $expectedSha = ([string]$platformEntry.sha256).Trim().ToLowerInvariant()
  if ([string]::IsNullOrWhiteSpace($assetUrl)) {
    throw "Manifest is missing windows-x86_64 download URL."
  }
  if ($expectedSha -notmatch '^[0-9a-f]{64}$') {
    throw "Manifest sha256 for windows-x86_64 is malformed: $expectedSha"
  }

  $archivePath = Join-Path $tempRoot "Lane-$version-windows-x86_64.zip"
  Write-Host "Downloading Lane $version (windows-x86_64)..."
  Invoke-WebRequest -Uri $assetUrl -OutFile $archivePath -UseBasicParsing

  $actualSha = (Get-FileHash -Path $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actualSha -ne $expectedSha) {
    throw "SHA256 mismatch! expected=$expectedSha actual=$actualSha"
  }
  Write-Host "Verified SHA256: $actualSha"

  $extractDir = Join-Path $tempRoot "extract"
  Expand-Archive -Path $archivePath -DestinationPath $extractDir -Force

  $exeFile = Get-ChildItem -Path $extractDir -Recurse -File -Filter "Lane.exe" | Select-Object -First 1
  if (-not $exeFile) {
    throw "Expected Lane.exe inside extracted archive."
  }
  $srcDir = $exeFile.Directory.FullName

  $parentDir = Split-Path -Path $InstallDir -Parent
  if ([string]::IsNullOrWhiteSpace($parentDir)) {
    throw "Invalid install directory: $InstallDir"
  }
  New-Item -ItemType Directory -Path $parentDir -Force | Out-Null

  $suffix = [Guid]::NewGuid().ToString("N").Substring(0, 8)
  $leafName = Split-Path -Path $InstallDir -Leaf
  $stageDir = Join-Path $parentDir ".$leafName.new.$suffix"
  $backupDir = Join-Path $parentDir ".$leafName.old.$suffix"

  Copy-Item -Path $srcDir -Destination $stageDir -Recurse -Force
  Get-ChildItem -Path $stageDir -Recurse -File | ForEach-Object {
    Unblock-File -Path $_.FullName -ErrorAction SilentlyContinue
  }

  $hadExisting = Test-Path -LiteralPath $InstallDir
  if ($hadExisting) {
    Move-Item -LiteralPath $InstallDir -Destination $backupDir
  }

  try {
    Move-Item -LiteralPath $stageDir -Destination $InstallDir
    $stageDir = $null
  } catch {
    if ($hadExisting -and (Test-Path -LiteralPath $backupDir) -and (-not (Test-Path -LiteralPath $InstallDir))) {
      Move-Item -LiteralPath $backupDir -Destination $InstallDir -ErrorAction SilentlyContinue
    }
    throw
  }

  if (Test-Path -LiteralPath $backupDir) {
    Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue
  }

  $installedExe = Join-Path $InstallDir "Lane.exe"
  if (-not (Test-Path -LiteralPath $installedExe)) {
    throw "Installation completed without expected executable: $installedExe"
  }

  $programsDir = [Environment]::GetFolderPath("Programs")
  $shortcutPath = Join-Path $programsDir "$appName.lnk"
  New-Item -ItemType Directory -Path $programsDir -Force | Out-Null

  $wsh = New-Object -ComObject WScript.Shell
  $shortcut = $wsh.CreateShortcut($shortcutPath)
  $shortcut.TargetPath = $installedExe
  $shortcut.WorkingDirectory = $InstallDir
  $shortcut.IconLocation = "$installedExe,0"
  $shortcut.Description = "Native desktop multi-agent visual design IDE"
  $shortcut.Save()

  Write-Host ""
  Write-Host "Installed $appName $version to $InstallDir"
  Write-Host "Start Menu shortcut: $shortcutPath"
  Write-Host "Launch: & `"$installedExe`""
} finally {
  if ($stageDir -and (Test-Path -LiteralPath $stageDir)) {
    Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
  }
  if (Test-Path -LiteralPath $tempRoot) {
    Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
