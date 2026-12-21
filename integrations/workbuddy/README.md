# 鹰谷记录 · WorkBuddy 插件维护

**2.0.0**　普通用户只需 [Windows 或 Mac 安装器](../../docs/使用说明-发给同门.md)，无需单独安装技能、Node.js、Python 或独立版。构建命令和旧库处理见[分发与验收](../../docs/分发与验收.md)。

- Windows x64 双击 `InELN-WorkBuddy-Windows-x64.exe`。Mac 解压 `InELN-WorkBuddy-macOS.zip` 后双击 `安装鹰谷记录.app`。安装器按当前用户安装或更新并核验结果，跳过同版，保留停用状态。旧私人绑定核验不通过时拒绝覆盖。
- 原始插件 ZIP 供构建和[手动安装](distribution/安装说明.txt)使用。手动替换私人版前，先备份并确认独立版能找到原库。安装器会处理兼容的旧绑定，无需这一步独立版操作。

一个 `ineln` 插件包含同名技能和本机 stdio 连接器。WorkBuddy 负责模型和本地定时任务，连接器负责收件、版本和审阅。定时收件只准备待审稿，保存草稿由用户在审阅页发起。

[记录规则](../../prompts/agent.md)和[分栏规则](../../prompts/eln-organize/SKILL.md)的源码放在项目根目录的 `prompts/` 中。打包时复制到插件的 `scripts/prompts/`，安装后技能文档中的相对链接指向随包副本。

## 安装器的工作方式

[安装入口](installer/install.mjs)定位客户端自带的插件命令。按当前系统用户的 `WORKBUDDY_CONFIG_DIR` 或默认 `~/.workbuddy` 确定目标，只登记本地市场中的 `ineln` 条目。安装、升级、保持停用和最终回读通过宿主的 [plugin 命令](https://www.workbuddy.cn/docs/cli/plugins-reference)完成。回执必须匹配 `ineln@workbuddy-plugins-local`、用户范围、版本和实际缓存内容。安装器不直接改写宿主的已安装清单、插件缓存或其他插件设置。

旧版的插件来源保存在该配置目录下的 `.ineln-installer/change-*/previous`。升级私人绑定版前核验并记住记录库身份。中断后先用同版安装器重试，勿删除未完成的 `pending.json`。若宿主缓存已被部分改写、来源冲突或旧库身份不符，安装器会停止。此时请保留旧插件和工作区，再核对本机插件管理中的来源及版本。

## 审阅页的运行方式

Windows 上主动开页时，插件经当前用户的桌面启动短期本机审阅进程。它仅监听本机。WorkBuddy 结束一轮命令后，侧栏仍能独立访问同一份本机稿。定时收件不启动审阅页，无需另装服务或设置开机启动项。

首次打开须在两分钟内用掉一次性入口。页面保持连接就不计时，短暂中断自动重连，断开约三分钟后释放。正在写入时会等到操作结束。若系统刚从长时间挂起中恢复，延迟触发的清理会让出一次重连时间。侧栏刷新通过原标签临时凭证恢复本机稿，旧授权失效。不会自动重新登录或重发鹰谷保存。

侧栏首次从首页打开复核参照时，左上角应出现「返回首页」。从记录库打开时显示「返回记录库」。入口已打开后，不需要通过重复对话来维持连接。验收命令见[开发说明](../../docs/round-two-usage.md)。

## Windows 私人绑定版的生成和登记

以下步骤仅供维护指定工作区的开发者使用。

使用 Node.js 24 和 Python 3，从源码根目录 `eln_connector` 运行 PowerShell。下面假定工作区是源码的上一级，`$creator` 指向 WorkBuddy 5.13.1 随附的 `workbuddy-builtin\skills\plugin-creator` 目录。生成前先确保工作区已有 `本机数据\工作台\记录库.sqlite`。仅在首次创建空库时执行下行。

```powershell
node --input-type=module -e "(await import('./src/library-store.mjs')).openLibrary('..').close()"
```

正式安装源固定为本地插件市场根目录下的 `ineln`。生成器校验工作区和文件，遇到内容不同的现有插件会停止。已安装时先按下文准备升级。

```powershell
$config = if ($env:WORKBUDDY_CONFIG_DIR) { $env:WORKBUDDY_CONFIG_DIR } else { Join-Path $HOME '.workbuddy' }
$market = Join-Path $config 'plugins\marketplaces\workbuddy-plugins-local'
$plugin = Join-Path $market 'ineln'
node scripts/prepare-workbuddy.mjs --workspace .. --out $market
if ($LASTEXITCODE -ne 0) { throw '生成失败' }
python -B -X utf8 "$creator\scripts\validate_plugin.py" $plugin
if ($LASTEXITCODE -ne 0) { throw '校验失败' }
python -B -X utf8 "$creator\scripts\register_plugin.py" $plugin
if ($LASTEXITCODE -ne 0) { throw '登记失败' }
```

在 WorkBuddy 打开「发现 → 插件 → 我的 → 鹰谷记录」。核对启用状态和版本，按宿主提示连接本机的 `ineln`。首次授权由用户本人确认。在新对话发送下面这句话。未调用时点「＋ → 插件 → 鹰谷记录」再试。

> 请调用「鹰谷记录」插件，用侧栏打开鹰谷待审。

## 本机市场已登记，客户端仍显示旧版

市场登记只更新安装源。已安装的插件按版本从缓存加载，旧会话可继续使用旧版。优先在客户端更新。若本地自建插件没有更新按钮，可用 WorkBuddy 5.13.1 随附的 [plugin update](https://www.workbuddy.cn/docs/cli/plugins-reference) 更新这一个插件。以下只适用于上文安装源、同一用户范围、已完成版本递增和校验的情形。[配置目录](https://www.workbuddy.cn/docs/cli/installation)只在当前进程临时指定。

```powershell
$cli = (Resolve-Path -LiteralPath "$creator\..\..\..\..\..\cli\dist\codebuddy-lite-wb.mjs" -ErrorAction Stop).Path
$id = 'ineln@workbuddy-plugins-local'
$want = (Get-Content -LiteralPath "$plugin\.codebuddy-plugin\plugin.json" -Raw -Encoding UTF8 | ConvertFrom-Json).version
$old = $env:CODEBUDDY_CONFIG_DIR
try {
  $env:CODEBUDDY_CONFIG_DIR = $config
  function Get-InelnUserPlugin {
    $json = node $cli plugin list --json
    if ($LASTEXITCODE -ne 0) { throw '无法读取已安装插件' }
    $match = @(($json -join "`n" | ConvertFrom-Json) | Where-Object { $_.id -eq $id -and $_.scope -eq 'user' })
    if ($match.Count -ne 1) { throw '请核对本机插件来源和安装范围' }
    $match[0]
  }
  $current = Get-InelnUserPlugin
  if ($current.version -ne $want) {
    node $cli plugin update $id --scope user
    if ($LASTEXITCODE -ne 0) { throw '更新失败' }
  }
  $result = Get-InelnUserPlugin
  if ($result.version -ne $want) { throw '客户端的安装版本仍未更新' }
  $result | Select-Object id, version, enabled, installPath
} finally {
  $env:CODEBUDDY_CONFIG_DIR = $old
}
```

## 更新后检查实际运行版本

1. 在 WorkBuddy 确认「发现 → 插件 → 我的 → 鹰谷记录」显示新版本。用上面的指令打开侧栏，等对话显示完成后再试复核返回。旧标签仍使用打开时的代码。
2. 若已显示新版，**新开的侧栏**仍提示「未连接 WorkBuddy 对话」且没有返回按钮，先保留未保存的文字，等待其他任务结束。在 5.13.1 里选「关于 → 退出 WorkBuddy」，重新启动后开新对话并再次调用插件。旧会话可能继续使用更新前的连接器。无需退出登录。
3. 验收时在复核参照中停留至少五分钟，保持原页，确认仍能返回、重新打开和查阅历史。离线验收用 `npm run verify:continuity`，真实客户端还须检查实际返回按钮与对话结束后的可用性。

不要手动编辑安装索引或缓存，也不要把未生成的源码模板当作已绑定插件。

## 升级和移机

升级时同步提升 `package.json`、`src/app-version.mjs` 与 `ineln/.codebuddy-plugin/plugin.json` 的版本号。保留插件名、技能目录、连接器标识和授权方式。在市场外的空目录先生成并校验候选版，备份原安装源到市场外，再在原位置生成、校验和登记。不要手改市场清单或缓存。升级无需重建定时任务。

私人绑定版插件只复制运行文件和本机绑定，不携带记录库。`scripts/binding.json` 校验工作区路径和目录身份。移动或重建工作区后需重新生成并登记，给同学分发时仅使用通过验收的通用安装器。

移机前在记录库点「备份并校验」。核对 `SHA256SUMS.txt`，排除有 `未完成.txt` 的目录，把已校验备份里的 `本机数据` 放入新的空工作区。保留原库，单独迁移未收件文件，重新检查投递位置和本机登录。启用新机收件前先停用旧机任务。
