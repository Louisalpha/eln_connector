# InELN 5.3.11 本机编译与无头草稿发布

以下命令均从 `eln_connector/` 运行。示例使用虚构 Word 文件、占位站点和记录编号。请在本机将站点、记录 ID 和连接文件路径替换为授权测试环境的对应值。以详情接口返回的实验 ID 为准，包括有意义的前导零。

## 一条命令写入并回读草稿

```powershell
node src/ineln-headless-publisher.mjs --docx examples/synthetic-record.docx --exp-id 002 --base-url https://eln.example.invalid --cookie-file ./connection.txt --verify
```

连接文件由本机操作者保存在非同步目录中。文件可以包含一行请求头、分号分隔的键值对，或每行一个键值对。客户端去除可选的 `Cookie:` 前缀并折叠换行。优先使用 `--cookie-file` 可避免把凭据写进 shell 历史。CLI 也接受 `--cookie`，两种显式来源互斥。环境变量可提供 `INELN_BASE_URL` 和 `INELN_COOKIE_FILE`，并兼容原有的 `INELN_COOKIE`。

Word 默认编译到输入文件旁的 `<文件主名>-compiled/`。`--out-dir` 可指定编译目录。已有编译产物时可以直接指定其目录或 `bundle.json`。例如：

```powershell
node src/ineln-headless-publisher.mjs --bundle examples/synthetic-output --exp-id 002 --base-url https://eln.example.invalid --cookie-file ./connection.txt --title "Synthetic draft" --keywords "mock, layout" --company-id 1 --verify
```

发布器先核验目标 ID 和可编辑状态，只补缺少的材料、步骤、结果及附件模块。它从详情回读模块顺序和 relay ID，按清单上传正文图片，再将步骤及结果中引用这些图片的 `src` 替换为服务器地址。材料表按六列写入，既有附件继续绑定原 relay ID。遇到额外且无法映射的模块会停止，以免整篇保存时覆盖其内容。

整篇保存只发送一个 `tempData` 表单字段。其内容是 UTF-8 JSON 的 gzip level 3 标准 Base64，限长为 9.5 × 1024 × 1024 个字符。每个模块使用 `{ info, data }`，`info.class` 按回读顺序从 1 开始。材料表的 `info.config.column_config` 配置 8 列，六个数据列各占 15.5%，`define_upload` 隐藏且宽度为 0%，`define_add` 显示且宽度为 7%。`info.config` 在传输时为 JSON 字符串。标题与关键词优先采用显式参数，其次采用编译包的非空元数据，最后沿用草稿原值。

CLI 默认在保存后回读。正常成功时，JSON 返回 `saved: true`、`verified: true`、新增模块数和上传图片数。`readback` 给出材料行数、附件数和编辑器排版计数。标题与关键词只在本机内存中比对，CLI 和 MCP 的发布结果均省略原文。发布器还核对材料单元格、原附件、两个编辑模块中的图片地址和超链接目标。

从详情页读取到的项目、项目进度、任务和公司字段会随草稿保存，并在回读时核对。页面未提供的关联字段从请求中省略。显式指定的 `--company-id` 可在页面未提供公司字段时补入。

保存回执中的记录编号必须与请求一致。若整篇保存时断线或回执不完整，默认进行一轮只读核对。内容吻合时返回 `saved: null, verified: true, receiptConfirmed: false`，表示目标草稿已有预期内容，本次写入的回执仍然缺失。无法核实时，CLI 以非零状态退出，MCP 返回错误，提示先查看同一草稿。程序不会自动重发保存。关闭回读时，回执缺失会直接提示待核。中断前可能已有模块或图片上传成功。

从 JavaScript 调用 `publishDocxHeadless({expId, docxPath, baseUrl, cookieFilePath})`，也可用 `bundlePath` 替换 `docxPath`。可选 `imageUrlMap` 将已上传的 `media/...` 映射到站内根路径或 HTTP(S) 图片 URL，命中的媒体会跳过重传。`verify: false` 仅返回保存回执摘要。

## 修复材料模块与复用图片

材料模块缺少 `define_upload` 或 `define_add` 时，`view-exp` 和该模块的 `reload-module` 可能返回 `HTTP 500 错误 (#8)`。通过已核对的材料 relay ID 指定修复目标。以下编号为虚构示例，连接设置由本机环境变量提供。

```powershell
node src/ineln-headless-publisher.mjs --bundle examples/synthetic-output --exp-id 002 --repair-materials-relay 839 --reuse-existing-images --verify
```

`--repair-materials-relay <relayId>` 对应 JavaScript 的 `repairMaterialsRelayId`。它在首次读取前调用 `save-module`，用 8 列配置和编译包的材料行替换指定模块。单模块表单将元数据放入 `module_data[info]`，标记 `encode_type=gzip`，并将编码的数据放入 `module_data[data]`。首次读取成功后，发布器核对材料模块的 relay ID，再整篇保存并回读。

`--reuse-existing-images` 对应 JavaScript 的 `reuseExistingImages: true`。发布器按编辑模块内的图片数量和位置找到候选旧图，然后从同一站点读取静态图片并逐字节与本地图片比较。字节一致时才复用旧地址。图片已换、读取失败、地址跨站或无法确认内容时，按原流程上传本地图片。默认仍直接上传本地媒体。显式指定的 `imageUrlMap` 优先，表示调用者已经选定该地址。

## 把 Word 记录编译成草稿

```powershell
node src/docx-record-compiler.mjs examples/synthetic-record.docx examples/synthetic-output
```

打开输出目录的 `preview.html` 查看正文、三线表和内嵌图片。在 `bundle.json` 核对元数据、六列材料行、步骤 HTML、结果 HTML 和自检提示。包内 HTML 的图片地址对应同目录的 `media/`。同一正文图可在多个位置出现，媒体清单只收录一次。阶段匹配依据 Word 标题与正文用语；上线前请对照原文核对图与阶段的对应关系。

从 JavaScript 调用时，`compileDocxBuffer(buffer, {fileName, imageUrlMap})` 可将文档内的 `media/image1.png` 映射为本机已核实的 ELN 图片地址。省略映射时使用内嵌图。独立编译表格时可调用 `renderTable(input, {defaultEmptyHeader: 'Components', shortRowMode: 'colspan'})`。这两个选项也可以放在 JSON 表格对象中。

## 启动本机 MCP

```powershell
node src/ineln-mcp-server.mjs
```

在本机 MCP 宿主中选择 stdio 传输，把 Node 可执行文件设为 command，脚本的绝对路径设为第一个 argument。服务通过 stdin/stdout 交换每行一个的 JSON-RPC 消息。本机宿主可配置连接文件和站点环境变量。设置 `INELN_BASE_URL` 时，无头发布工具仅接受该来源的站点。MCP 的连接参数只需本地文件路径。

| 工具 | 调用参数 | 返回 |
| --- | --- | --- |
| `eln_render_table` | `input` 为 JSON 表格或 Markdown 表格 | HTML 与体积核验告警 |
| `eln_compile_docx` | `input_path`、`out_dir` 为本机路径 | `previewPath`、`bundlePath` 与 `mediaCount` |
| `eln_save_draft` | `exp_id`，加 `payload` 或 `bundle_path` 其一 | 接受保存时返回 `saved: true, verified: false`。回执含其他记录编号或缺少保存确认时提示先核对草稿 |
| `eln_publish_docx_headless` | `exp_id`，加 `docx_path` 或 `bundle_path` 其一；可选 `out_dir`、`title`、`keywords`、`base_url`、`cookie_file`、`verify` | 自动建模块、上传、保存并回读的摘要 |

无头发布的 `tools/call` 示例使用上文的本机环境变量。相对输入路径以 MCP 进程的工作目录为基准。

```json
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"eln_publish_docx_headless","arguments":{"exp_id":"002","docx_path":"examples/synthetic-record.docx","verify":true}}}
```

真实科研记录只在已核验的非同步本机离线环境中处理。使用本机 CLI 或完全离线的 MCP 宿主。MCP 的工具参数、编译产物路径和表格 HTML 对其宿主可见。在线 AI 和在线 ELN 的这一轮联调用虚构或可公开的蓝本。

## 沿用已有协议草稿

原有 `eln_save_draft` 继续接受完整的 `{base_data, module_data}`。它的编译包适配方式支持 `template`、`module_map` 和预先准备的 `image_url_map`。需要自动挂载模块、上传图片和逐项回读时，使用 `eln_publish_docx_headless`。两者使用同一草稿接口白名单，签署、送审、删除、锁定及签署查看路由均被拒绝。

## 第 8 轮桌面工作台、目标定位与附件

Windows 便携版使用方法见同目录的《使用说明-发给同门》。从源码启动时，在项目根目录运行 `node src/local-gui-server.mjs`，打开 stdout 首行 JSON 中的完整 URL，结束时按 Ctrl+C。本机 API 依赖该次启动生成的令牌、准确的 Host 和 Origin。导入、预览、编辑及保存凭据均可离线完成。

在项目根目录打开 Windows PowerShell，使用本机 Node.js v24 测试并构建便携包。

```powershell
$node24 = (Get-Command node.exe).Source
& $node24 --test --test-isolation=none test/*.test.mjs
& $node24 scripts/build-portable-dist.mjs
```

`--node-path` 可指定要随包分发的 Node.js v24，默认采用运行脚本的 Node。输出目录默认为项目下的 `dist\鹰谷实验记录助手-便携版`，可用 `--out-dir` 指定新目录或空目录。从其他工作目录调用时，将命令中的 `scripts/build-portable-dist.mjs` 换成该脚本的绝对路径即可。构建需使用 Windows 自带的 .NET Framework 4.x C# 编译器，生成的启动器为 `鹰谷实验记录助手.exe`。

项目也保留了 `scripts/build-portable-dist.ps1`。部分系统的执行策略限制运行 PowerShell 脚本，在这些系统上可直接使用上面的 Node 命令。

原地更新前关闭桌面工作台，然后在项目根目录用便携包外的 Node.js v24 执行：

```powershell
& $node24 scripts/build-portable-dist.mjs --update
```

自定义目标可再加 `--out-dir`。更新前先检查整个目标树，发现清单以外的文件、目录或链接会停止。清单校验通过后，脚本逐个备份和替换旧文件。若编译或复制失败，会尝试恢复旧文件。当前清单含 20 个项目文件，加上运行时、启动批处理和启动器共 23 个分发文件。

工作台可先通过 `POST /api/auth/test` 测试登录，只读统计记录本和草稿。桌面窗口使用独立会话，首次邮箱验证可直接重输四位码，或通过 `POST /api/mfa/resend` 重新请求。微信扫码等无密码登录可用本次会话内的浏览器 Cookie。

选择本机、局域网或已加白名单的学校 AI 接口（默认内置 `http://console.cfff.fudan.edu.cn/token/v1` 与 `https://console.cfff.fudan.edu.cn/token/v1`；可通过 `GET/POST /api/ai-allowlist`、本机 `%LOCALAPPDATA%\InELNAssistant\ai-allowlist.json` 或 `src/local-ai-assistant.mjs` 的 `DEFAULT_ALLOWED_AI_BASE_URLS` 维护，仍阻断未加白名单的公网域名、非单播地址及跨站重定向）后，第二步通过 `POST /api/organize-stream` 接收逐批 NDJSON 进度、修改明细和最新文稿，预览可滚动。点击停止会调用 `POST /api/organize/cancel`，保留服务端已完成的批次。重新执行时从当前文稿开始。

发布 JS 接口可传 `docxPath`、`bundlePath` 或内存 `bundle`。用 `compileDocxBuffer(bytes,{fileName,localMediaReferences:true})` 生成带内嵌媒体字节和 `media/...` 引用的内存包。目标三选一：`expId`、`expNum`、显式 `createNewPage:true` 配合 `bookId`。用 `attachDocx:true` 和 `extraAttachmentPaths` 指定附件。来源是 bundle 时，另传 `originalDocxPath` 指向原 Word。MCP 新工具 `eln_list_targets` 只读列出记录本、模板和候选实验，`eln_publish_docx_headless` 支持对应的下划线命名参数。可在 `tools/list` 查看完整输入定义。

使用 Cookie 文件或 Plug 登录。交互程序可以创建 `createAuthSession({authBase,elnBase,credentials,onMfaKey})`，首次需要邮箱验证时复用同一个会话并调用 `session.login({mfaCodeInfo:{...challenge.codeInfo,code}})`。凭据仅在本机提供，业务请求前才握手。服务端明确提示掉线时，最多重登一次；整篇保存先回读并比较。目标完整即停止重发，完整原稿才允许补存一次，部分改变或缺少证据时停止。普通传输中断仍按原有回执不确定流程处理。

在工作台保存账号后，MCP 工具 `eln_list_targets` 可直接使用参数 `{"use_saved_credentials":true}`，`eln_publish_docx_headless` 也接受这个开关。两者默认读取当前 Windows 用户的 `%LOCALAPPDATA%\InELNAssistant\credentials.dpapi.json`，也可用 `credential_store_path` 指定另一份本机加密库。凭据库、显式 `credentials` 和 `cookie_file` 三选一。使用凭据库时，目标站点须与 MCP 宿主配置的 `INELN_BASE_URL`、`INELN_AUTH_BASE` 同源，未配置时使用鹰谷默认站点。

