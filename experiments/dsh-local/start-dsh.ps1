param(
    [ValidateRange(1024, 65535)]
    [int]$Port = 3080,
    [switch]$Probe,
    [switch]$Bridge,
    [switch]$SessionLibraries,
    [switch]$EventVectorSearch,
    [switch]$KnowledgeSearchBudget,
    [switch]$KnowledgeDocumentSearch,
    [switch]$KnowledgeVectorSearch,
    [switch]$KnowledgeNavigationFilter,
    [switch]$KnowledgeFinalization,
    [switch]$KnowledgeEmptyReplyCue,
    [switch]$ExternalBackend,
    [ValidatePattern('^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')]
    [string]$TimelineProjectId,
    [ValidatePattern('^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')]
    [string]$CaptureProjectId,
    [ValidatePattern('^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')]
    [string]$MemoryProjectId,
    [ValidatePattern('^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')]
    [string]$StartupGateProjectId,
    [string]$HistoryExitPlanFile,
    [switch]$AnalyzeEvents,
    [switch]$UsageAudit,
    [switch]$RerankedSearch
)

$ErrorActionPreference = 'Stop'
# Multi-library launches enable retrieval features by default. Explicit false remains available for A/B runs.
$eventVectorEnabled = $SessionLibraries -and ($EventVectorSearch -or -not $PSBoundParameters.ContainsKey('EventVectorSearch'))
$knowledgeBudgetEnabled = $SessionLibraries -and ($KnowledgeSearchBudget -or -not $PSBoundParameters.ContainsKey('KnowledgeSearchBudget'))
$knowledgeDocumentsEnabled = $knowledgeBudgetEnabled -and ($KnowledgeDocumentSearch -or -not $PSBoundParameters.ContainsKey('KnowledgeDocumentSearch'))
$knowledgeVectorEnabled = $SessionLibraries -and ($KnowledgeVectorSearch -or -not $PSBoundParameters.ContainsKey('KnowledgeVectorSearch'))
$knowledgeEmptyReplyEnabled = $knowledgeBudgetEnabled -and ($KnowledgeEmptyReplyCue -or -not $PSBoundParameters.ContainsKey('KnowledgeEmptyReplyCue'))
if ($AnalyzeEvents -and -not $CaptureProjectId) {
    throw 'AnalyzeEvents requires an explicit CaptureProjectId.'
}
if ($UsageAudit -and -not ($TimelineProjectId -or $MemoryProjectId)) {
    throw 'UsageAudit requires a TimelineProjectId or MemoryProjectId.'
}
if ($RerankedSearch -and -not $MemoryProjectId) {
    throw 'RerankedSearch requires a MemoryProjectId.'
}
if ($SessionLibraries -and $MemoryProjectId) {
    throw 'Choose SessionLibraries for per-session search or MemoryProjectId for legacy search.'
}
if ($SessionLibraries -and $CaptureProjectId) {
    throw 'Choose SessionLibraries for bound session capture or CaptureProjectId for legacy capture.'
}
if ($EventVectorSearch -and -not $SessionLibraries) {
    throw 'EventVectorSearch requires SessionLibraries.'
}
if ($KnowledgeSearchBudget -and -not $SessionLibraries) {
    throw 'KnowledgeSearchBudget requires SessionLibraries.'
}
if ($KnowledgeVectorSearch -and -not $SessionLibraries) {
    throw 'KnowledgeVectorSearch requires SessionLibraries.'
}
if ($KnowledgeNavigationFilter -and -not $SessionLibraries) {
    throw 'KnowledgeNavigationFilter requires SessionLibraries.'
}
if ($KnowledgeFinalization -and -not $SessionLibraries) {
    throw 'KnowledgeFinalization requires SessionLibraries.'
}
if ($KnowledgeDocumentSearch -and -not $knowledgeBudgetEnabled) {
    throw 'KnowledgeDocumentSearch requires SessionLibraries and KnowledgeSearchBudget.'
}
if ($KnowledgeEmptyReplyCue -and -not $knowledgeBudgetEnabled) {
    throw 'KnowledgeEmptyReplyCue requires KnowledgeSearchBudget.'
}
if ($HistoryExitPlanFile) {
    if (-not $AnalyzeEvents -or -not $StartupGateProjectId -or $CaptureProjectId -ne $StartupGateProjectId -or $MemoryProjectId -ne $StartupGateProjectId) {
        throw 'HistoryExitPlanFile requires analyzed capture, memory tools, and startup recovery for the same project.'
    }
    $HistoryExitPlanFile = (Resolve-Path -LiteralPath $HistoryExitPlanFile).Path
    if (-not (Test-Path -LiteralPath $HistoryExitPlanFile -PathType Leaf)) {
        throw 'HistoryExitPlanFile must identify an existing session plan file.'
    }
    $CaptureProjectId = $CaptureProjectId.ToLowerInvariant()
    $MemoryProjectId = $MemoryProjectId.ToLowerInvariant()
    $StartupGateProjectId = $StartupGateProjectId.ToLowerInvariant()
}
$dshEntry = Join-Path $PSScriptRoot 'node_modules/@deepseek-ai/dsh/lib/bin.js'
$stateRoot = Join-Path $PSScriptRoot '.state'
$agentsRoot = Join-Path $stateRoot 'agents'
$workspaceRoot = Join-Path $PSScriptRoot 'test-workspace'
$dshArguments = @('web')
if ($Probe) {
    $probePatch = Join-Path $PSScriptRoot 'plugins/turn-probe/probe.patch.yml'
    $dshArguments += @('--patch', $probePatch)
}
if ($Bridge -or $TimelineProjectId -or $SessionLibraries) {
    $bridgePatch = Join-Path $PSScriptRoot 'plugins/service-bridge/bridge.patch.yml'
    $dshArguments += @('--patch', $bridgePatch)
}
if ($TimelineProjectId -or $SessionLibraries) {
    $timelinePatch = Join-Path $stateRoot "timeline-$TimelineProjectId-libraries-$([bool]$SessionLibraries).patch.yml"
    $dshArguments += @('--patch', $timelinePatch)
}
if ($CaptureProjectId) {
    $capturePatch = Join-Path $stateRoot "capture-$CaptureProjectId.patch.yml"
    $dshArguments += @('--patch', $capturePatch)
}
if ($SessionLibraries) {
    $sessionCapturePatch = Join-Path $stateRoot 'session-capture.patch.yml'
    $dshArguments += @('--patch', $sessionCapturePatch)
}
if ($MemoryProjectId -or $SessionLibraries) {
    $budgetSuffix = if ($knowledgeBudgetEnabled) { '-knowledge-budget' } else { '' }
    if ($knowledgeDocumentsEnabled) { $budgetSuffix += '-documents' }
    $vectorSuffix = if ($knowledgeVectorEnabled) { '-knowledge-vector' } else { '' }
    $finalizationSuffix = if ($KnowledgeFinalization) { '-knowledge-finalization' } else { '' }
    $emptyReplySuffix = if ($knowledgeEmptyReplyEnabled) { '-knowledge-empty-reply' } else { '' }
    $memoryPatch = Join-Path $stateRoot "memory-$MemoryProjectId-libraries-$([bool]$SessionLibraries)$budgetSuffix$vectorSuffix$finalizationSuffix$emptyReplySuffix.patch.yml"
    $dshArguments += @('--patch', $memoryPatch)
}
if ($StartupGateProjectId) {
    $startupGatePatch = Join-Path $stateRoot "startup-gate-$StartupGateProjectId.patch.yml"
    $dshArguments += @('--patch', $startupGatePatch)
}
if ($HistoryExitPlanFile) {
    $historyPatch = Join-Path $stateRoot "history-exit-$StartupGateProjectId.patch.yml"
    $dshArguments += @('--patch', $historyPatch)
}
$dshArguments += @('--host', '127.0.0.1', '--port', [string]$Port, '--no-open')

if (-not (Test-Path -LiteralPath $dshEntry -PathType Leaf)) {
    throw 'DSH is not installed. Run npm ci in the dsh-local directory first.'
}

$nodeExecutable = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
if ($SessionLibraries) {
    & $nodeExecutable (Join-Path $PSScriptRoot 'scripts/patch-knowledge-tool-scope.mjs') --mode apply
    if ($LASTEXITCODE -ne 0) {
        throw 'The Asterism Knowledge tool scope patch could not be installed.'
    }
}
if ($StartupGateProjectId) {
    $pauseStatus = & $nodeExecutable (Join-Path $PSScriptRoot 'scripts/patch-request-pause.mjs') --mode status
    if ($LASTEXITCODE -ne 0 -or ($pauseStatus | ConvertFrom-Json).targets.state -contains 'original') {
        throw 'StartupGateProjectId requires the reviewed native request-pause patch.'
    }
}
if ($Bridge -or $TimelineProjectId -or $SessionLibraries) {
    & $nodeExecutable (Join-Path $PSScriptRoot 'plugins/service-bridge/scripts/build-client.mjs')
    if ($LASTEXITCODE -ne 0) {
        throw 'MemoryHub browser module build failed.'
    }
}
if ($HistoryExitPlanFile) {
    $writerStatus = & $nodeExecutable (Join-Path $PSScriptRoot 'scripts/patch-writer-proof.mjs') --mode status
    if ($LASTEXITCODE -ne 0 -or ($writerStatus | ConvertFrom-Json).targets.state -contains 'original') {
        throw 'HistoryExitPlanFile requires the reviewed native writer proof patch.'
    }
}
New-Item -ItemType Directory -Path $stateRoot, $agentsRoot, $workspaceRoot -Force | Out-Null
if ($TimelineProjectId -or $SessionLibraries) {
    # Existing capture, tool and history adapters still share the explicit local endpoint.
    $managedBackend = -not ($ExternalBackend -or $CaptureProjectId -or $MemoryProjectId -or $StartupGateProjectId)
    $bridgeConfig = @{ usageAudit = [bool]$UsageAudit; managedBackend = $managedBackend; sessionLibraries = [bool]$SessionLibraries }
    if ($TimelineProjectId) { $bridgeConfig.timelineProjectId = $TimelineProjectId.ToLowerInvariant() }
    $timelineOverlay = @(@{ id = 'memoryhub-service-bridge'; config = $bridgeConfig })
    ConvertTo-Json -InputObject $timelineOverlay -Depth 5 | Set-Content -LiteralPath $timelinePatch -Encoding utf8
}
if ($CaptureProjectId) {
    # JSON is valid YAML. Keep per-run configuration in the ignored state directory.
    $captureOverlay = @(@{ insert = @(@{
        id = 'memoryhub-turn-capture'
        name = Join-Path $PSScriptRoot 'plugins/turn-capture/src/index.ts'
        config = @{
            projectId = $CaptureProjectId
            stateDirectory = Join-Path $stateRoot 'capture'
            analyze = [bool]$AnalyzeEvents
        }
    }) })
    ConvertTo-Json -InputObject $captureOverlay -Depth 6 | Set-Content -LiteralPath $capturePatch -Encoding utf8
}
if ($SessionLibraries) {
    $sessionCaptureOverlay = @(@{ insert = @(@{
        id = 'memoryhub-session-capture'
        name = Join-Path $PSScriptRoot 'plugins/turn-capture/src/session-capture.ts'
        config = @{ stateDirectory = Join-Path $stateRoot 'session-capture' }
    }) })
    ConvertTo-Json -InputObject $sessionCaptureOverlay -Depth 6 | Set-Content -LiteralPath $sessionCapturePatch -Encoding utf8
}
if ($MemoryProjectId -or $SessionLibraries) {
    $memoryConfig = if ($SessionLibraries) { @{ sessionLibraries = $true } } else {
        @{ projectId = $MemoryProjectId.ToLowerInvariant(); usageAudit = [bool]$UsageAudit; rerankedSearch = [bool]$RerankedSearch }
    }
    if ($knowledgeBudgetEnabled) { $memoryConfig.knowledgeSearchBudget = $true }
    if ($knowledgeDocumentsEnabled) { $memoryConfig.knowledgeDocumentSearch = $true }
    if ($knowledgeVectorEnabled) { $memoryConfig.knowledgeVectorSearch = $true }
    if ($KnowledgeFinalization) { $memoryConfig.knowledgeFinalization = $true }
    if ($knowledgeEmptyReplyEnabled) { $memoryConfig.knowledgeEmptyReplyCue = $true }
    $memoryOverlay = @(@{ insert = @(@{
        id = 'memoryhub-memory-tools'
        name = Join-Path $PSScriptRoot 'plugins/memory-tools/src/index.ts'
        config = $memoryConfig
    }) })
    if ($SessionLibraries) { $memoryOverlay[0].insert[0].inject = @('memoryhubLibraryBackend') }
    if ($SessionLibraries) { $memoryOverlay[0].insert[0].inject += 'llm' }
    if ($KnowledgeFinalization) { $memoryOverlay[0].insert[0].inject += 'agents' }
    ConvertTo-Json -InputObject $memoryOverlay -Depth 6 | Set-Content -LiteralPath $memoryPatch -Encoding utf8
}
if ($StartupGateProjectId) {
    $startupGateOverlay = @(@{ insert = @(@{
        id = 'memoryhub-startup-gate'
        name = Join-Path $PSScriptRoot 'plugins/startup-gate/src/index.mjs'
        config = @{ projectId = $StartupGateProjectId.ToLowerInvariant(); rootPath = $workspaceRoot; recover = [bool]$HistoryExitPlanFile }
    }) }, @{ id = 'agent-loop'; inject = @('memoryhubStartupGate') })
    ConvertTo-Json -InputObject $startupGateOverlay -Depth 6 | Set-Content -LiteralPath $startupGatePatch -Encoding utf8
}
if ($HistoryExitPlanFile) {
    $historyOverlay = @(@{ insert = @(@{
        id = 'memoryhub-history-preview'
        name = Join-Path $PSScriptRoot 'plugins/history-preview/src/index.mjs'
        inject = @('memoryhubHistoryRecovery')
        config = @{ projectId = $StartupGateProjectId.ToLowerInvariant(); planFile = $HistoryExitPlanFile; execute = $true }
    }) })
    ConvertTo-Json -InputObject $historyOverlay -Depth 6 | Set-Content -LiteralPath $historyPatch -Encoding utf8
}

# Keep this experiment's settings, credentials, sessions, and shared agent files
# separate from the user's existing DSH installation. These are process overrides.
$previousDshHome = [Environment]::GetEnvironmentVariable('DSH_HOME', 'Process')
$previousAgentsHome = [Environment]::GetEnvironmentVariable('DSH_AGENTS_HOME', 'Process')
$knowledgeEnvironment = @{}
if ($KnowledgeNavigationFilter -and -not $ExternalBackend) {
    $knowledgeEnvironment.MEMORYHUB_KNOWLEDGE_NAVIGATION_FILTER = '1'
}
if ($SessionLibraries -and -not $ExternalBackend) {
    $knowledgeEnvironment.MEMORYHUB_KNOWLEDGE_VECTOR_SEARCH = if ($knowledgeVectorEnabled) { '1' } else { '0' }
    $knowledgeEnvironment.MEMORYHUB_EVENT_VECTOR_SEARCH = if ($eventVectorEnabled) { '1' } else { '0' }
}
if (($knowledgeVectorEnabled -or $eventVectorEnabled) -and -not $ExternalBackend) {
    . (Join-Path $PSScriptRoot 'scripts/local-vector-environment.ps1')
    $knowledgeEnvironment += Get-AsterismVectorEnvironment -StateRoot $stateRoot
}
$previousKnowledgeEnvironment = @{}

try {
    foreach ($name in $knowledgeEnvironment.Keys) {
        $previousKnowledgeEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
        [Environment]::SetEnvironmentVariable($name, $knowledgeEnvironment[$name], 'Process')
    }
    $env:DSH_HOME = $stateRoot
    $env:DSH_AGENTS_HOME = $agentsRoot
    Push-Location -LiteralPath $workspaceRoot
    try {
        Write-Host "DSH home: $stateRoot"
        Write-Host "Test workspace: $workspaceRoot"
        & $nodeExecutable $dshEntry @dshArguments
        if ($LASTEXITCODE -ne 0) {
            throw "DSH exited with code $LASTEXITCODE."
        }
    }
    finally {
        Pop-Location
    }
}
finally {
    foreach ($name in $previousKnowledgeEnvironment.Keys) {
        [Environment]::SetEnvironmentVariable($name, $previousKnowledgeEnvironment[$name], 'Process')
    }
    [Environment]::SetEnvironmentVariable('DSH_HOME', $previousDshHome, 'Process')
    [Environment]::SetEnvironmentVariable('DSH_AGENTS_HOME', $previousAgentsHome, 'Process')
}
