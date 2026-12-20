<# : Gatekeeper Launcher. The batch lines below start the PowerShell part of this same file; keep them first.
@echo off
setlocal
set "GK_LAUNCHER=%~f0"
set "GK_LAUNCHER_ACTION=%~1"
title Gatekeeper Launcher
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "& ([ScriptBlock]::Create([IO.File]::ReadAllText($env:GK_LAUNCHER)))" & exit /b
#>

# Gatekeeper Launcher: install, update, set up and start Gatekeeper on this Windows computer.
# Copy this file into an empty folder (or use it from the Gatekeeper folder) and double-click it.
# It never shows or logs a password or token. Your personal settings are written only to Gatekeeper's .env.

# ======================= Team settings: edit before sharing the launcher (no secrets here) =======================
# The copy inside the Gatekeeper folder is the one that counts: other copies hand over to it, and Update adds new team settings
# to everyone's .env without changing values that are already there.
$Team = @{
  RepoUrl    = 'https://github.com/wdey-cz/gatekeeper.git'
  Branch     = 'Main'
  FolderName = 'gatekeeper'
}
$TeamSettings = [ordered]@{
  # Shared by every product (SM1, Nova, Cozeva, UDP): products are not Azure DevOps projects. The first ADO project listed is the default
  # one. Update never reorders a value already in a person's .env; to make Portfolio their default, they reorder it themselves.
  'ADO_ORG'                      = 'vatica'
  'ADO_PROJECTS'                 = 'Portfolio,Sandbox'
  # SM1's application URLs. Nova, Cozeva and UDP have none yet; they are added here once their onboarding names them.
  'DEVTEST_ORION'                = 'https://devtest.cozeva.com/orion/queue'
  'DEVTEST_COMPASS'              = 'https://devtest.cozeva.com/compass/ui/main'
  'QASTAGE_ORION'                = 'https://qastage.cozeva.com/orion/queue'
  'QASTAGE_COMPASS'              = 'https://qastage.cozeva.com/compass/ui/main'
  'GATEKEEPER_MODEL'             = 'opus'
  'GATEKEEPER_EXECUTION_ENV'     = 'devtest'
  'SM1_PLANNER_AGENT'            = 'on'
  'GATEKEEPER_GENERATOR_AGENT'   = 'on'
  'GATEKEEPER_PLAYWRIGHT_VISION' = 'on'
  'GATEKEEPER_HEALER_AGENT'      = 'on'
  'GATEKEEPER_ENV_TEST'          = 'on'
  # Execution always signs in automatically with the dedicated Devtest test account; SSO_PASSWORD is a placeholder value.
  'SSO_PASSWORD'                 = 'dummy value'
  'SSO_AUTO_SIGNIN'              = 'true'
}
# Settings Gatekeeper no longer reads, with a short reason. Update reports them; it never deletes anything. Example:
#   'OLD_SETTING_NAME' = 'replaced by NEW_SETTING_NAME'
$RetiredSettings = [ordered]@{
}
# ==================================================================================================================

$ErrorActionPreference = 'Continue'
$Here = Split-Path -Parent $env:GK_LAUNCHER

function Test-GatekeeperRepo([string]$dir) {
  return (Test-Path -LiteralPath (Join-Path $dir 'bin\gatekeeper.cjs')) -and (Test-Path -LiteralPath (Join-Path $dir '.git'))
}
# Used from inside a Gatekeeper folder, it manages that folder; otherwise it installs into a subfolder next to itself.
$InstallDir = if (Test-GatekeeperRepo $Here) { $Here } else { Join-Path $Here $Team.FolderName }
$RepoLauncher = Join-Path $InstallDir 'Gatekeeper Launcher.bat'

# A copy outside the Gatekeeper folder only installs; once Gatekeeper is there, the folder's own launcher (kept current by Update) takes over.
if ($env:GK_LAUNCHER_HANDOVER -ne '1' -and (Test-GatekeeperRepo $InstallDir) -and (Test-Path -LiteralPath $RepoLauncher) -and
    [IO.Path]::GetFullPath($RepoLauncher) -ne [IO.Path]::GetFullPath($env:GK_LAUNCHER)) {
  $env:GK_LAUNCHER_HANDOVER = '1'
  $env:GK_LAUNCHER = $RepoLauncher
  & ([ScriptBlock]::Create([IO.File]::ReadAllText($RepoLauncher)))
  return
}

# ------------------------------------------------------------------------------------------------ small helpers

function Say([string]$text, [string]$color = 'Gray') { Write-Host $text -ForegroundColor $color }
function Ok([string]$text) { Say "  [OK]      $text" 'Green' }
function Todo([string]$text) { Say "  [ACTION]  $text" 'Yellow' }
function Bad([string]$text) { Say "  [PROBLEM] $text" 'Red' }
function Step([string]$text) { Say ''; Say $text 'Cyan' }
function Ask-YesNo([string]$question, [bool]$default = $false) {
  $hint = if ($default) { 'Y/n' } else { 'y/N' }
  $answer = Read-Host "$question [$hint]"
  if ([string]::IsNullOrWhiteSpace($answer)) { return $default }
  return $answer.Trim().ToLower().StartsWith('y')
}
function Wait-Enter { [void](Read-Host 'Press Enter to return to the menu') }
function Update-SessionPath {
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}
function Find-Exe([string]$name) {
  $found = Get-Command $name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($found) { return $found.Source }
  return $null
}
function Find-Claude {
  foreach ($p in @("$env:USERPROFILE\.local\bin\claude.exe", "$env:APPDATA\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe")) {
    if (Test-Path -LiteralPath $p) { return $p }
  }
  foreach ($n in @('claude.exe', 'claude.cmd')) { $f = Find-Exe $n; if ($f) { return $f } }
  return $null
}
function Find-Edge {
  foreach ($p in @("${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe", "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe")) {
    if (Test-Path -LiteralPath $p) { return $p }
  }
  return $null
}
function Get-NodeMajor {
  $node = Find-Exe 'node.exe'
  if (-not $node) { return 0 }
  $version = & $node --version 2>$null
  if ("$version" -match '^v(\d+)') { return [int]$Matches[1] }
  return 0
}
function Install-WithWinget([string]$id, [string]$label, [string]$url) {
  $winget = Find-Exe 'winget.exe'
  if (-not $winget) { Bad "$label is missing and winget is not available on this computer. Install it from $url, then choose Install again."; return $false }
  Say "  Installing $label with winget (Windows may ask for permission)..." 'Cyan'
  & $winget install --id $id -e --source winget --accept-package-agreements --accept-source-agreements
  Update-SessionPath
  return $true
}
function Get-State {
  $installed = Test-GatekeeperRepo $InstallDir
  return @{
    Installed  = $installed
    Deps       = $installed -and (Test-Path -LiteralPath (Join-Path $InstallDir 'node_modules\tsx'))
    Configured = $installed -and (Test-Path -LiteralPath (Join-Path $InstallDir '.env'))
  }
}
function Get-RunningWorkspace {
  try {
    return @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction Stop | Where-Object { $_.CommandLine -and $_.CommandLine -match 'gatekeeper\.cjs"?\s+workspace' })
  } catch { return @() }
}
function Invoke-InRepo([scriptblock]$block) {
  Push-Location -LiteralPath $InstallDir
  try { & $block } finally { Pop-Location }
}
function Invoke-Doctor {
  $node = Find-Exe 'node.exe'
  if (-not $node) { Bad 'Node.js is not found.'; return }
  Step 'Checking everything (gatekeeper doctor; read-only)'
  Invoke-InRepo { & $node 'bin\gatekeeper.cjs' doctor }
  if ($LASTEXITCODE -eq 0) { Ok 'No problems found.' } else { Todo 'Fix the items marked ERROR above (the messages say how), then check again with First-time setup.' }
}
function Install-Dependencies {
  if (@(Get-RunningWorkspace).Count -gt 0) { Bad 'Gatekeeper is running. Close its window first (Ctrl+C), then try again.'; return $false }
  $npm = Find-Exe 'npm.cmd'
  if (-not $npm) { Bad 'npm (part of Node.js) is not found. Choose Install.'; return $false }
  Step 'Installing Gatekeeper''s components (npm ci; this can take a few minutes)'
  Invoke-InRepo { & $npm ci --no-audit --no-fund }
  if ($LASTEXITCODE -ne 0) { Bad 'The components could not be installed (see the messages above).'; return $false }
  Ok 'Components installed.'
  return $true
}
# A .bat file cannot have its own icon, so the Desktop and Start menu get shortcuts with the Gatekeeper icon: "Gatekeeper" starts
# Gatekeeper directly, "Gatekeeper Launcher" (Start menu) opens this menu. They start through cmd.exe so that Windows allows pinning.
function Set-Shortcuts {
  $icon = Join-Path $InstallDir 'ui\assets\Gatekeeper.ico'
  $desktop = [Environment]::GetFolderPath('Desktop'); $programs = [Environment]::GetFolderPath('Programs')
  $links = @(
    @{ Folder = $desktop; Name = 'Gatekeeper'; Action = ' launch'; Description = 'Start Gatekeeper' },
    @{ Folder = $programs; Name = 'Gatekeeper'; Action = ' launch'; Description = 'Start Gatekeeper' },
    @{ Folder = $programs; Name = 'Gatekeeper Launcher'; Action = ''; Description = 'Gatekeeper: install, update and set up' }
  )
  try {
    # The shortcuts start the Gatekeeper folder's own launcher (kept current by Update), or this one before Gatekeeper is installed.
    $target = if (Test-Path -LiteralPath $RepoLauncher) { $RepoLauncher } else { $env:GK_LAUNCHER }
    $shell = New-Object -ComObject WScript.Shell
    foreach ($l in $links) {
      if (-not $l.Folder) { continue }
      $link = $shell.CreateShortcut((Join-Path $l.Folder "$($l.Name).lnk"))
      $link.TargetPath = $env:ComSpec
      $link.Arguments = '/c ""' + $target + '"' + $l.Action + '"'
      $link.WorkingDirectory = Split-Path -Parent $target
      $link.Description = $l.Description
      if (Test-Path -LiteralPath $icon) { $link.IconLocation = "$icon,0" }
      $link.Save()
    }
    Ok 'Shortcuts created: "Gatekeeper" on the Desktop and in the Start menu starts Gatekeeper (right-click it to pin it to the taskbar); "Gatekeeper Launcher" in the Start menu opens this menu.'
  } catch { Todo "The Gatekeeper shortcuts could not be created ($($_.Exception.Message)). Start this launcher directly instead." }
}

# ------------------------------------------------------------------------------------------------ 1. Install

function Invoke-Install {
  Step 'Install: checking the tools Gatekeeper needs'
  if (Find-Exe 'git.exe') { Ok 'Git' }
  elseif ((Install-WithWinget 'Git.Git' 'Git' 'https://git-scm.com/download/win') -and (Find-Exe 'git.exe')) { Ok 'Git installed' }
  else { Bad 'Git is still not found. Close this window, open the launcher again and choose Install.'; return }

  if ((Get-NodeMajor) -ge 20) { Ok "Node.js $(Get-NodeMajor)" }
  elseif ((Install-WithWinget 'OpenJS.NodeJS.LTS' 'Node.js (LTS)' 'https://nodejs.org') -and (Get-NodeMajor) -ge 20) { Ok 'Node.js installed' }
  else { Bad 'Node.js 20 or later is still not found. Close this window, open the launcher again and choose Install.'; return }

  if (Find-Edge) { Ok 'Microsoft Edge' } else { Todo 'Microsoft Edge was not found. Gatekeeper needs it to run tests in the browser; install it from https://www.microsoft.com/edge.' }

  if (Find-Claude) { Ok 'Claude Code' }
  else {
    Say '  Installing Claude Code (npm install -g @anthropic-ai/claude-code)...' 'Cyan'
    & (Find-Exe 'npm.cmd') install -g '@anthropic-ai/claude-code'
    Update-SessionPath
    if (Find-Claude) { Ok 'Claude Code installed' } else { Bad 'Claude Code could not be installed (see the messages above).'; return }
  }

  Step 'Install: downloading Gatekeeper'
  if (Test-GatekeeperRepo $InstallDir) { Ok "Gatekeeper is already in $InstallDir (choose Update to get the latest version)." }
  else {
    if ((Test-Path -LiteralPath $InstallDir) -and (Get-ChildItem -LiteralPath $InstallDir -Force | Select-Object -First 1)) {
      Bad "The folder $InstallDir already exists and is not Gatekeeper. Move or rename it, then choose Install again."; return
    }
    Say "  Cloning $($Team.RepoUrl) ($($Team.Branch)). If GitHub asks you to sign in, do so in the window that opens." 'Cyan'
    & (Find-Exe 'git.exe') clone --branch $Team.Branch $Team.RepoUrl $InstallDir
    if ($LASTEXITCODE -ne 0 -or -not (Test-GatekeeperRepo $InstallDir)) { Bad 'Gatekeeper could not be downloaded (see the messages above). Check that you have access to the repository.'; return }
    Ok "Gatekeeper downloaded to $InstallDir"
  }
  if (-not (Install-Dependencies)) { return }
  Set-Shortcuts
  Say ''
  if (-not (Get-State).Configured -and (Ask-YesNo 'Run First-time setup now?' $true)) { Invoke-Setup }
}

# ------------------------------------------------------------------------------------------------ 2. Update

function Invoke-Update {
  if (-not (Get-State).Installed) { Bad 'Gatekeeper is not installed yet. Choose 1 (Install) first.'; return }
  $git = Find-Exe 'git.exe'
  if (-not $git) { Bad 'Git is not found. Choose Install.'; return }
  Step 'Update: downloading the latest Gatekeeper'
  $changes = @(& $git -C $InstallDir status --porcelain --untracked-files=no)
  if ($changes.Count -gt 0) {
    Bad 'Some Gatekeeper files were changed on this computer, so nothing was updated:'
    $changes | Select-Object -First 10 | ForEach-Object { Say "    $_" }
    Say '  Your settings, runs and references are not affected by an update. Undo or keep these file changes (ask the person who maintains Gatekeeper), then choose Update again.'
    return
  }
  & $git -C $InstallDir pull --ff-only
  if ($LASTEXITCODE -ne 0) { Bad 'The update could not be downloaded (see the messages above). Nothing else was changed.'; return }
  Ok 'Latest version downloaded.'
  # The team settings are read from the launcher that was just downloaded, not from this running copy.
  try { Sync-TeamSettings } catch { Bad "Your settings could not be updated: $($_.Exception.Message)" }
  Set-Shortcuts
  if (Install-Dependencies) { Invoke-Doctor }
}

# ------------------------------------------------------------------------------------------------ 3. First-time setup

function Read-Secret([string]$prompt) {
  $secure = Read-Host $prompt -AsSecureString
  $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
}
# A .env value as dotenv reads it literally: single quotes, else backticks, else double quotes.
function Format-EnvValue([string]$value) {
  if ($value -match "[`r`n]") { throw 'A value cannot contain a line break.' }
  if (-not $value.Contains("'")) { return "'" + $value + "'" }
  if (-not $value.Contains('`')) { return '`' + $value + '`' }
  if (-not $value.Contains('"') -and -not $value.Contains('\n')) { return '"' + $value + '"' }
  throw 'A value contains single quotes, double quotes and backticks together, which the settings file cannot hold.'
}
# GATEKEEPER_X and its legacy alias SM1_X are one setting (src/gatekeeper/env.ts), so either name counts as present.
function Get-SettingNames([string]$key) {
  if ($key -like 'GATEKEEPER_*') { return @($key, ('SM1_' + $key.Substring(11))) }
  if ($key -like 'SM1_*') { return @($key, ('GATEKEEPER_' + $key.Substring(4))) }
  return @($key)
}
# The names and values in a .env file, read the way dotenv reads them (quoted values literally, unquoted ones up to a # comment).
function Read-EnvValues([string]$file) {
  $values = @{}
  foreach ($line in [IO.File]::ReadAllLines($file)) {
    if ($line -notmatch '^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$') { continue }
    $name = $Matches[1]; $value = $Matches[2].Trim()
    if ($value -match '^''([^'']*)''' -or $value -match '^"([^"]*)"' -or $value -match '^`([^`]*)`') { $value = $Matches[1] }
    else { $value = ($value -replace '#.*$', '').Trim() }
    $values[$name] = $value
  }
  return $values
}
# A team setting block ($TeamSettings, $RetiredSettings) from the Gatekeeper folder's launcher, which Update keeps current; this copy's
# block when there is none. After an Update, that is the newly downloaded version, not the one running.
function Get-LauncherBlock([string]$variable, $fallback) {
  if (-not (Test-Path -LiteralPath $RepoLauncher)) { return $fallback }
  try {
    $ast = [Management.Automation.Language.Parser]::ParseInput([IO.File]::ReadAllText($RepoLauncher), [ref]$null, [ref]$null)
    $assign = $ast.Find({ param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -eq $variable }, $false)
    if ($assign) { $block = & ([ScriptBlock]::Create($assign.Right.Extent.Text)); if ($block -is [Collections.IDictionary]) { return $block } }
  } catch { }
  return $fallback
}
# The agent switches must be exactly on or off (Gatekeeper refuses to start otherwise); no value may span lines.
function Test-TeamSettings($settings) {
  $problems = @()
  foreach ($key in $settings.Keys) {
    $value = [string]$settings[$key]
    if ($value -match "[`r`n]") { $problems += "$key contains a line break" }
    elseif ($key -match '_(AGENT|VISION)$' -and $value -cnotin @('on', 'off')) { $problems += "$key must be on or off (it is ""$value"")" }
  }
  return $problems
}
# A copy of .env that, like .env itself, only this Windows user can read (it holds a password and a token).
function Backup-EnvFile([string]$envFile) {
  $backup = "$envFile.backup-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
  Copy-Item -LiteralPath $envFile -Destination $backup
  & icacls $backup /inheritance:r /grant:r "$($env:USERNAME):F" | Out-Null
  return $backup
}
# Adds the team settings that .env does not have under either name, after a backup. Values already in .env (team or personal,
# including the password and token) are never changed; the ones that differ from the team default are listed by name and value.
function Sync-TeamSettings {
  $envFile = Join-Path $InstallDir '.env'
  if (-not (Test-Path -LiteralPath $envFile)) { return }
  $team = Get-LauncherBlock '$TeamSettings' $TeamSettings
  $retired = Get-LauncherBlock '$RetiredSettings' $RetiredSettings
  $problems = @(Test-TeamSettings $team)
  if ($problems.Count) {
    foreach ($p in $problems) { Bad "Team setting in the launcher: $p" }
    Todo 'Your settings were not changed. Ask the person who maintains Gatekeeper to correct the launcher.'
    return
  }
  $have = Read-EnvValues $envFile
  $missing = [ordered]@{}; $different = @()
  foreach ($key in $team.Keys) {
    $present = @(Get-SettingNames $key | Where-Object { $have.ContainsKey($_) })
    if (-not $present.Count) { $missing[$key] = [string]$team[$key] }
    elseif ($have[$present[0]] -cne [string]$team[$key]) {
      # Never print a secret: for password, token and similar settings only the name is listed.
      $different += if ($key -match 'PASSWORD|PAT$|TOKEN|SECRET') { "$($present[0]) (your own value, not shown)" } else { "$($present[0]) = $($have[$present[0]]) (team default: $($team[$key]))" }
    }
  }
  if ($missing.Count) {
    $backup = Backup-EnvFile $envFile
    $text = [IO.File]::ReadAllText($envFile)
    $nl = if ($text.Contains("`n") -and -not $text.Contains("`r`n")) { "`n" } else { "`r`n" }
    $block = if ($text.Length -and -not $text.EndsWith("`n")) { $nl } else { '' }
    $block += "$nl# Added by the Gatekeeper Launcher on $(Get-Date -Format 'yyyy-MM-dd HH:mm'): team settings that are new since this file was created.$nl"
    foreach ($key in $missing.Keys) { $block += "$key=$(Format-EnvValue $missing[$key])$nl" }
    [IO.File]::AppendAllText($envFile, $block, (New-Object Text.UTF8Encoding $false))
    Ok "New team settings added to your .env: $($missing.Keys -join ', ') (backup: $backup)"
  } else { Ok 'Your .env already has every team setting.' }
  if ($different.Count) {
    Say '  Kept as you have them (different from the team default; change them in .env if you want the default):'
    foreach ($d in $different) { Say "    $d" }
  }
  foreach ($name in $retired.Keys) {
    foreach ($n in (Get-SettingNames $name)) { if ($have.ContainsKey($n)) { Todo "$n in your .env is no longer used ($($retired[$name])); you can delete that line." } }
  }
}
function Get-ClaudeStatus([string]$claude) {
  $raw = & $claude auth status 2>$null | Out-String
  try { return ($raw | ConvertFrom-Json) } catch { return $null }
}
function Get-AdoConnector([string]$claude) {
  Say '  Checking the Azure DevOps connector (this takes a few seconds)...' 'DarkGray'
  $line = @(& $claude mcp list 2>$null) | Where-Object { $_ -match 'Azure DevOps' } | Select-Object -First 1
  if (-not $line) { return 'missing' }
  if ($line -match 'Connected') { return 'connected' }
  if ($line -match 'authenticat') { return 'auth' }
  return 'other'
}
function Write-Settings {
  $envFile = Join-Path $InstallDir '.env'
  $team = Get-LauncherBlock '$TeamSettings' $TeamSettings
  if (Test-Path -LiteralPath $envFile) {
    Say '  Your settings file (.env) already exists.'
    Say '    A. Add the new team settings only; everything you have stays as it is (recommended)'
    Say '    R. Create it again (you type the e-mail, password and token again; the current file is kept as a backup)'
    Say '    K. Keep it as it is'
    $choice = (Read-Host '  Choose A, R or K [A]').Trim().ToUpper()
    if ($choice -eq 'K') { Ok 'Settings kept as they are.'; return $true }
    if ($choice -ne 'R') { Sync-TeamSettings; return $true }
    Ok "Backup: $(Backup-EnvFile $envFile)"
  }
  $problems = @(Test-TeamSettings $team)
  if ($problems.Count) { foreach ($p in $problems) { Bad "Team setting in the launcher: $p" }; Todo 'Ask the person who maintains Gatekeeper to correct the launcher.'; return $false }
  Say '  Gatekeeper signs in to the Devtest applications automatically with the dedicated test account.'
  $email = (Read-Host '  Devtest sign-in e-mail of that account').Trim()
  Say '  Publishing test cases to Azure DevOps needs your personal access token (scopes: Work Items Read, Test Management Read and write).'
  $pat = (Read-Secret '  Azure DevOps token (hidden; leave empty to skip publishing)').Trim()
  $writes = $false
  if ($pat) { $writes = Ask-YesNo '  Allow Gatekeeper to publish to Azure DevOps? (each publication still needs your approval)' $true }

  $lines = @(
    "# Gatekeeper settings, created by the Gatekeeper Launcher on $(Get-Date -Format 'yyyy-MM-dd HH:mm').",
    '# Personal: keep this file private. All available settings are explained in .env.example. Check with: gatekeeper doctor',
    ''
  )
  foreach ($key in $team.Keys) { $lines += "$key=$(Format-EnvValue $team[$key])" }
  if (Test-Path -LiteralPath (Join-Path $InstallDir 'ui-v2')) { $lines += 'GATEKEEPER_UI=v2' }
  $lines += "GATEKEEPER_AUTHORIZED_REVIEWERS=$(Format-EnvValue $env:USERNAME)"
  $lines += "SSO_EMAIL=$(if ($email) { Format-EnvValue $email })"
  $lines += "ADO_PAT=$(if ($pat) { Format-EnvValue $pat })"
  $lines += "ADO_ALLOW_WRITES=$(if ($writes) { 'true' } else { 'false' })"
  [IO.File]::WriteAllText($envFile, ($lines -join "`r`n") + "`r`n", (New-Object Text.UTF8Encoding $false))
  $pat = $null
  # Only this Windows user may read the file (it holds a password and a token).
  & icacls $envFile /inheritance:r /grant:r "$($env:USERNAME):F" | Out-Null
  if ($LASTEXITCODE -ne 0) { Todo 'Access to .env could not be limited to your user; keep the folder private.' }
  Ok "Settings written to $envFile"
  return $true
}
function Invoke-Setup {
  $state = Get-State
  if (-not $state.Installed) { Bad 'Gatekeeper is not installed yet. Choose 1 (Install) first.'; return }
  if (-not $state.Deps) { Bad 'Gatekeeper''s components are missing. Choose 2 (Update) or 1 (Install).'; return }
  $claude = Find-Claude
  if (-not $claude) { Bad 'Claude Code is not installed. Choose 1 (Install) first.'; return }

  Step 'First-time setup 1 of 3: Claude sign-in'
  $status = Get-ClaudeStatus $claude
  if (-not ($status -and $status.loggedIn)) {
    Todo 'Sign in to Claude with your Vatica account. A browser window opens; come back here when you are done.'
    & $claude auth login
    $status = Get-ClaudeStatus $claude
  }
  if ($status -and $status.loggedIn) {
    Ok "Claude: signed in$(if ($status.orgName) { " ($($status.orgName))" })"
    if ($status.orgName -and $status.orgName -notmatch 'Vatica') { Todo 'This is not the Vatica organization. Sign out (claude auth logout) and sign in with your Vatica account, then run setup again.' }
  } else { Bad 'Claude is not signed in. Run First-time setup again to retry.'; return }

  Step 'First-time setup 2 of 3: Azure DevOps connector (part of the Vatica Claude account)'
  while ($true) {
    $ado = Get-AdoConnector $claude
    if ($ado -eq 'connected') { Ok 'Azure DevOps connector: connected'; break }
    if ($ado -eq 'missing') { Bad 'Your Claude account has no Azure DevOps connector. Make sure you signed in with your Vatica account, or ask your Claude administrator.'; break }
    Todo 'Connect it once: open https://claude.ai, go to Settings > Connectors, choose "Azure DevOps Standard" and Connect with your Azure DevOps (Vatica) account.'
    $again = Read-Host '  Press Enter to check again, or type S to skip'
    if ($again.Trim().ToUpper() -eq 'S') { Todo 'Skipped: reading stories from Azure DevOps will not work until it is connected.'; break }
  }

  Step 'First-time setup 3 of 3: your settings'
  try { [void](Write-Settings) } catch { Bad $_.Exception.Message; return }
  Invoke-Doctor
  Say ''
  Say '  Next: choose 4 to launch Gatekeeper.' 'White'
}

# ------------------------------------------------------------------------------------------------ 4. Launch

function Invoke-Launch {
  $state = Get-State
  if (-not $state.Installed) { Bad 'Gatekeeper is not installed yet. Choose 1 (Install) first.'; return }
  if (-not $state.Deps) { Bad 'Gatekeeper''s components are missing. Choose 2 (Update) or 1 (Install).'; return }
  if (-not $state.Configured) {
    Todo 'First-time setup has not been done yet.'
    if (Ask-YesNo 'Run it now?' $true) { Invoke-Setup } else { return }
    if (-not (Get-State).Configured) { return }
  }
  if (@(Get-RunningWorkspace).Count -gt 0 -and -not (Ask-YesNo 'Gatekeeper already seems to be running (see its window). Start another one anyway?' $false)) { return }
  $node = Find-Exe 'node.exe'
  if (-not $node) { Bad 'Node.js is not found. Choose 1 (Install).'; return }
  # Versions without --open only print the sign-in link.
  $canOpen = Select-String -LiteralPath (Join-Path $InstallDir 'src\gatekeeper\cli.ts') -Pattern "'--open'" -Quiet
  $arguments = @('bin\gatekeeper.cjs', 'workspace')
  if ($canOpen) { $arguments += '--open' }
  Start-Process -FilePath $node -ArgumentList $arguments -WorkingDirectory $InstallDir
  $script:Launched = $true
  Ok 'Gatekeeper is starting in its own window (the first start builds the screens, which takes a moment).'
  if ($canOpen) { Say '  Your browser opens it when it is ready.' } else { Say '  Open the sign-in link shown in that window.' }
  Say '  To stop Gatekeeper, press Ctrl+C in its window.'
}

# ------------------------------------------------------------------------------------------------ menu

function Show-Menu {
  Clear-Host
  $state = Get-State
  Say 'Gatekeeper Launcher' 'White'
  Say "Folder: $InstallDir" 'DarkGray'
  if (-not $state.Installed) { Say 'Status: NOT INSTALLED' 'Red' }
  elseif (-not $state.Configured) { Say 'Status: installed, first-time setup not done' 'Yellow' }
  else { Say 'Status: installed and set up' 'Green' }
  Say ''
  Say '  1. Install             Check and install the tools, download Gatekeeper'
  Say '  2. Update              Download the latest Gatekeeper'
  Say '  3. First-time setup    Claude sign-in, Azure DevOps connector, your settings'
  $mark = if (-not $state.Installed) { '   [Not installed]' } elseif (-not $state.Configured) { '   [Setup needed]' } else { '' }
  Say "  4. Launch Gatekeeper$mark"
  Say '  Q. Quit'
  Say ''
}

if ($env:GK_LAUNCHER_SELFTEST -eq '1') {
  $state = Get-State
  Say "folder=$InstallDir installed=$($state.Installed) deps=$($state.Deps) configured=$($state.Configured) action=$env:GK_LAUNCHER_ACTION"
  return
}

# "Gatekeeper Launcher.bat" launch (the Gatekeeper shortcut) starts Gatekeeper directly; the menu opens only when that cannot be done.
$script:Launched = $false
if ($env:GK_LAUNCHER_ACTION -eq 'launch') {
  Invoke-Launch
  if ($script:Launched) { Start-Sleep -Seconds 4; return }
  Wait-Enter
}

while ($true) {
  Show-Menu
  $choice = (Read-Host 'Choose 1-4 or Q').Trim().ToUpper()
  switch ($choice) {
    '1' { Invoke-Install; Wait-Enter }
    '2' { Invoke-Update; Wait-Enter }
    '3' { Invoke-Setup; Wait-Enter }
    '4' { Invoke-Launch; Wait-Enter }
    'Q' { return }
  }
}
