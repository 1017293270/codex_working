param([switch]$KeepState)

& {
    $ErrorActionPreference = 'Stop'
    $homeDir = $env:USERPROFILE
    if (!$homeDir) { $homeDir = $HOME }
    if (!$homeDir) { throw '无法确定用户主目录。' }
    $target = $env:AGY_PLUGIN_DIR
    if ($null -eq $target) {
        $target = Join-Path $homeDir '.gemini/config/plugins/astra-architect'
    }
    if ([string]::IsNullOrWhiteSpace($target)) { throw '目标目录不能为空。' }
    $target = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($target)
    if (!(Test-Path -LiteralPath $target)) {
        Write-Host '未安装 Codex 工作台。'
        return
    }

    $item = Get-Item -LiteralPath $target -Force
    $profileDir = Get-Item -LiteralPath $homeDir -Force
    if (!$item.PSIsContainer -or !$item.Parent -or
        $item.FullName.TrimEnd('\', '/') -eq $profileDir.FullName.TrimEnd('\', '/') -or
        ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        ($item.Name -ne 'astra-architect' -and
         !(Test-Path -LiteralPath (Join-Path $target 'plugin.json') -PathType Leaf))) {
        throw "拒绝卸载：目标路径不安全（$target）。"
    }

    if ($KeepState) {
        foreach ($name in 'plugin.json','README.md','LICENSE','assets','rules','scripts','sidecars','skills','tests') {
            $path = Join-Path $target $name
            if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Recurse -Force }
        }
        Write-Host '已卸载 Codex 工作台，保留 state/。'
    } else {
        Remove-Item -LiteralPath $target -Recurse -Force
        Write-Host '已卸载 Codex 工作台。'
    }
}
