# Resolve the shared model cache for either host without changing the parent process.
function Get-AsterismVectorEnvironment {
    param([string]$StateRoot)
    $knowledgeEnvironment = @{}
    $cachedRevision = '46fbe35fd4374a00fee7de77dfddaeb6dd6a2c59'
    $cachedModel = Join-Path $stateRoot "em014-b/model-cache/models--Qdrant--bge-small-zh-v1.5/snapshots/$cachedRevision"
    if (-not ($env:MEMORYHUB_EMBEDDING_MODEL -or $env:MEMORYHUB_EMBEDDING_REVISION -or $env:MEMORYHUB_EMBEDDING_MODEL_DIR) -and
        (Test-Path -LiteralPath $cachedModel -PathType Container)) {
        $knowledgeEnvironment.MEMORYHUB_EMBEDDING_MODEL = 'BAAI/bge-small-zh-v1.5'
        $knowledgeEnvironment.MEMORYHUB_EMBEDDING_REVISION = $cachedRevision
        $knowledgeEnvironment.MEMORYHUB_EMBEDDING_MODEL_DIR = $cachedModel
    }
    $cachedDependencies = Join-Path $stateRoot 'em014-b/venv/Lib/site-packages'
    $backendDependencies = Join-Path $PSScriptRoot '../../../backend/.venv/Lib/site-packages'
    if ((Test-Path -LiteralPath (Join-Path $cachedDependencies 'fastembed') -PathType Container) -and
        (Test-Path -LiteralPath (Join-Path $cachedDependencies 'chromadb') -PathType Container) -and
        (Test-Path -LiteralPath $backendDependencies -PathType Container) -and
        (-not (Test-Path -LiteralPath (Join-Path $backendDependencies 'fastembed') -PathType Container) -or
         -not (Test-Path -LiteralPath (Join-Path $backendDependencies 'chromadb') -PathType Container))) {
        $knowledgeEnvironment.PYTHONPATH = (@((Resolve-Path -LiteralPath $backendDependencies).Path, $env:PYTHONPATH, $cachedDependencies) |
            Where-Object { $_ }) -join [IO.Path]::PathSeparator
    }
    return $knowledgeEnvironment
}
