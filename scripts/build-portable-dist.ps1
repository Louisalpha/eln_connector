[CmdletBinding()]
param(
    [string]$NodePath = (Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe'),
    [string]$OutputDir = (Join-Path $PSScriptRoot '..\dist\鹰谷实验记录助手-便携版')
)
$ErrorActionPreference = 'Stop'
$project = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$launcherSource = Join-Path $project 'launcher\InELNAssistantLauncher.cs'
$launcherName = '鹰谷实验记录助手.exe'

$sources = @(
    'src\docx-package.mjs','src\docx-record-compiler.mjs','src\table-renderer.mjs',
    'src\ineln-view.mjs','src\ineln-protocol.mjs','src\ineln-auth.mjs',
    'src\ineln-headless-publisher.mjs','src\ineln-targets-attachments.mjs',
    'src\credential-store.mjs','src\ai-transport.mjs', 'src\local-ai-assistant.mjs','src\local-gui-server.mjs','src\ineln-mcp-server.mjs',
    'src\pdf-record-compiler.mjs','src\record-blocks.mjs','src\record-sections.mjs','src\runtime-logger.mjs','prompts\agent.md',
    'src\record-tools.mjs','prompts\eln-organize\SKILL.md',
    'ui\index.html','ui\style.css','ui\app.js','docs\使用说明-发给同门.md','docs\round-two-usage.md'
)
$copies = [ordered]@{}
foreach ($relative in $sources) { $copies[$relative] = Join-Path $project $relative }
$copies['runtime\node.exe'] = $NodePath
$copies['启动鹰谷实验记录助手.bat'] = Join-Path $project 'launcher\启动鹰谷实验记录助手.bat'

foreach ($inputFile in (@($copies.Values) + @($compiler, $launcherSource))) {
    if (-not (Test-Path -LiteralPath $inputFile -PathType Leaf)) { throw "缺少打包输入文件：$inputFile" }
}
$node = (Resolve-Path -LiteralPath $NodePath).Path
$version = & $node --version
if ($LASTEXITCODE -ne 0 -or $version -notmatch '^v24\.') { throw '便携包需要 Node.js v24。' }
$destination = $OutputDir.TrimEnd('\', '/')
$outputName = Split-Path -Leaf $destination
if ([string]::IsNullOrWhiteSpace($outputName) -or $outputName -in @('.', '..')) { throw '请输入有效的输出目录名称。' }
if (Test-Path -LiteralPath $destination) {
    if (-not (Test-Path -LiteralPath $destination -PathType Container) -or
        @(Get-ChildItem -LiteralPath $destination -Force).Count -gt 0) { throw '请使用空的输出目录。' }
}
else {
    [void](New-Item -ItemType Directory -Path $destination)
}
$destination = (Resolve-Path -LiteralPath $destination).Path
$createdDirectories = @()
$writtenFiles = @()
try {
    foreach ($folder in @('runtime', 'src', 'ui', 'docs', 'prompts', 'prompts\eln-organize')) {
        $directory = New-Item -ItemType Directory -Path (Join-Path $destination $folder)
        $createdDirectories += $directory.FullName
    }
    $exe = Join-Path $destination $launcherName
    if (Test-Path -LiteralPath $exe) { throw '目标目录已变化。' }
    $writtenFiles += $exe
    & $compiler /nologo /target:winexe /platform:anycpu /langversion:5 /codepage:65001 /reference:System.Windows.Forms.dll /reference:System.Web.Extensions.dll "/out:$exe" $launcherSource
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw '启动器编译失败。' }
    foreach ($relative in $copies.Keys) {
        $target = Join-Path $destination $relative
        if (Test-Path -LiteralPath $target) { throw '目标目录已变化。' }
        $writtenFiles += $target
        Copy-Item -LiteralPath $copies[$relative] -Destination $target
    }
    $files = @(Get-ChildItem -LiteralPath $destination -Recurse -Force -File)
    $forbidden = @($files | Where-Object { $_.Name -match '(?i)\.(cookie|dpapi|docx)(\.|$)' })
    if ($forbidden.Count -ne 0 -or $files.Count -ne ($copies.Count + 1)) { throw '便携包文件清单检查失败。' }
    Write-Output "已生成 $destination。扫描结果：0 个 .cookie、.dpapi 或 .docx 文件。"
}
catch {
    foreach ($file in $writtenFiles) {
        if (Test-Path -LiteralPath $file -PathType Leaf) { Remove-Item -LiteralPath $file -Force }
    }
    foreach ($directory in $createdDirectories) {
        if ((Test-Path -LiteralPath $directory -PathType Container) -and
            @(Get-ChildItem -LiteralPath $directory -Force).Count -eq 0) { Remove-Item -LiteralPath $directory }
    }
    throw
}
