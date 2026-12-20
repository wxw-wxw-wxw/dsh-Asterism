# Windows only. Keep the official app, its account/profile and the patched Web runtime separate.
[CmdletBinding()]
param(
    [string]$Executable,
    [switch]$PrepareOnly
)
$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'This preview requires Windows x64.' }
$state = Join-Path $PSScriptRoot '.state'
if (-not $Executable) { $Executable = Join-Path $state 'desktop-check/official/DeepSeek Harness.exe' }
$desktopHome = Join-Path $state 'asterism-desktop'
$profile = Join-Path $desktopHome 'profiles/desktop'
$browser = Join-Path $desktopHome 'browser-data'
$patch = Join-Path $profile 'cordis.patch.yml'
$backend = Join-Path $PSScriptRoot '../../backend'
if (-not (Test-Path -LiteralPath $Executable -PathType Leaf)) {
    throw 'DeepSeek Harness Desktop 0.3.0-rc.1 was not found. Supply -Executable with the full path to DeepSeek Harness.exe.'
}
$Executable = (Resolve-Path -LiteralPath $Executable).Path
$asar = Join-Path (Split-Path -Parent $Executable) 'resources/app.asar'
# The desktop host is not the web CLI. Do not assume a new auto-updated build is compatible.
if ((Get-FileHash -LiteralPath $Executable).Hash -ne '73F88A9B5D75E915D3931F149205508E252CABD6782989115B10C2F9EEED9DA5' -or
    (Get-FileHash -LiteralPath $asar).Hash -ne 'A9D03513BCD6028132CB9E8061715A0FFB42267D027AFF42A4A87F4D1B38CED1') {
    throw 'This launcher has only been verified with the official Windows 0.3.0-rc.1 build. No desktop profile was changed.'
}
if (-not (Test-Path -LiteralPath (Join-Path $backend '.venv/Scripts/python.exe') -PathType Leaf) -or
    -not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'node_modules/@deepseek-ai/dsh-session/package.json'))) {
    throw 'Install the existing Asterism Python and dsh-local dependencies first.'
}
$node = (Get-Command node -CommandType Application | Select-Object -First 1).Source
& $node (Join-Path $PSScriptRoot 'plugins/service-bridge/scripts/build-client.mjs') --desktop
if ($LASTEXITCODE -ne 0) { throw 'Desktop library UI build failed.' }
New-Item -ItemType Directory -Path $profile, $browser -Force | Out-Null
& $node (Join-Path $PSScriptRoot 'plugins/desktop-library/profile.mjs') $patch
if ($LASTEXITCODE -ne 0) { throw 'Desktop profile verification failed.' }
. (Join-Path $PSScriptRoot 'scripts/local-vector-environment.ps1')
$info = [Diagnostics.ProcessStartInfo]::new($node)
$info.UseShellExecute = $false
$info.WorkingDirectory = $desktopHome
# Windows PowerShell 5.1 lacks ArgumentList. Quote each file path for node.exe.
$launchScript = Join-Path $PSScriptRoot 'plugins/desktop-library/launch.mjs'
$info.Arguments = '"{0}" "{1}" "--user-data-dir={2}"' -f $launchScript, $Executable, $browser
$info.EnvironmentVariables['DSH_HOME'] = $desktopHome
$info.EnvironmentVariables['DSH_AGENTS_HOME'] = Join-Path $desktopHome 'agents'
$info.EnvironmentVariables['MEMORYHUB_KNOWLEDGE_VECTOR_SEARCH'] = '1'
$info.EnvironmentVariables['MEMORYHUB_EVENT_VECTOR_SEARCH'] = '1'
foreach ($entry in (Get-AsterismVectorEnvironment -StateRoot $state).GetEnumerator()) {
    $info.EnvironmentVariables[$entry.Key] = $entry.Value
}
Write-Host "Asterism Desktop: session archives, Chat routing and event recall. Profile: $profile"
if ($PrepareOnly) { return }
$launcher = [Diagnostics.Process]::Start($info)
$launcher.WaitForExit()
if ($launcher.ExitCode -eq 10) {
    # A second Electron process exits normally after notifying the first instance.
    # Never count another profile, renderer or tray-only process as an open window.
    $session = [Diagnostics.Process]::GetCurrentProcess().SessionId
    $arg = '(?:^|\s)"?--user-data-dir="?'+[regex]::Escape($browser)+'"?(?=\s|$)'
    $instances = Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe' AND SessionId=$session" |
        Where-Object { $_.ExecutablePath -eq $Executable -and $_.CommandLine -match $arg -and $_.CommandLine -notmatch '--type=' }
    foreach ($instance in $instances) {
        for ($attempt = 0; $attempt -lt 10; $attempt++) {
            $window = Get-Process -Id $instance.ProcessId -ErrorAction SilentlyContinue
            if (-not $window) { break }
            if ($window.MainWindowHandle -ne 0 -and $window.Responding) {
                Write-Host "Asterism Desktop is already running (PID $($window.Id))."
                return
            }
            Start-Sleep -Milliseconds 200
        }
    }
    throw 'Desktop exited early (code 0). No responding Asterism window found. Check Harness in the system tray.'
}
if ($launcher.ExitCode -ne 0) { throw 'Desktop startup failed. See the launcher message above.' }
