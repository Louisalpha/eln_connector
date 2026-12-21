# Windows 开发与兼容接口

适用「鹰谷记录」2.0.0 和 Node.js 24。以下命令在源码根目录执行。日常操作见[一页指南](使用说明-发给同门.md)，部署和移机见[插件维护](../integrations/workbuddy/README.md)。

[独立版与双平台分发验收](分发与验收.md) · [记录库与恢复](Windows记录库.md)

## WorkBuddy 连接器

安装版由 WorkBuddy 启动 `ineln` 插件内的 `scripts/start.mjs`，通用分发版通过当前系统用户定位工作区，私有生成版按生成时的绑定查找记录库。源码调试用 `node src/workbuddy-mcp.mjs`，它使用源码上一级的工作区。测试时请使用独立工作区，避免收取正式投递。

连接器通过标准输入输出交换逐行 JSON-RPC。支持 `initialize` 或 `server/discover` 协商。以 `tools/list` 返回的参数为准。工具只写本机稿，鹰谷保存由用户在审阅页操作。

| 操作 | 调用顺序 |
| --- | --- |
| 收件 | `eln_collect` 返回首次投递及未完成项。同一连接逐件传 `id`、`v` 给 `eln_prepare`，每轮最多 20 份。 |
| 文档 | 按 `input.blocks` 分栏。`inspect_table`、`check_layout`、`place_record` 都传当前批次的字符串 `batchId`。每个编号只放进 `abstract`、`procedure`、`results` 之一。收到 `issues` 修正本批，收到新编号继续，直到 `done`。 |
| 照片 | 按 `nextPage` 读完整页，可用 `detail` 复看局部。`eln_transcribe` 接收转录或本机 OCR 请求。为兼容旧版，两端沿用 `windowsOcr` 这个参数名。疑点留待核对。 |
| 汇总 | `eln_digest` 返回匿名计数。空轮已有 `summary` 且 `notify` 为假时直接结束。 |
| 审阅与改稿 | `eln_queue` 查标题，`eln_review` 打开审阅。面板当前稿用 `context` 调 `eln_record`，明确修改时向 `eln_edit` 回传最新 `id`、`v`、`context` 和 `turn`。换稿或冲突需重新定位。面板打开时要改用户明确点名的另一稿，先按完整标题或文件名查找唯一命中项，再用其编号读稿、改稿。 |

`eln_review` 为每次主动审阅单独启动一页。原连接结束后仍可读写本机稿。新连接需用本页 `context` 重读当前版本和 `turn` 后再改稿。复核参照始终只读。页面刷新或切稿后不得复用旧修改授权。

`resources/list` 提供收件卡和审阅页。资源预取不选稿。宿主不支持内嵌应用时使用 WorkBuddy 侧栏。用户点「发送设置请求」只向 WorkBuddy 发出设置意图，任务状态由宿主管理。

回收站仅在本机审阅页操作。恢复后须重新读取，即使编号和版本号未变。若 `eln_record` 返回 `readToken`，本次 `eln_edit` 必须原样带回，不写入正文、回复或日志。

## 离线编译与测试

在 PowerShell 中把合成 Word 编译到独立临时目录。输出包含 `preview.html`、`bundle.json` 和 `media`，移动时整组保留。

```powershell
$out = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString('N'))
node src/docx-record-compiler.mjs examples/synthetic-record.docx $out
```

| 命令 | 用途 |
| --- | --- |
| `npm test` | 运行单元和集成测试 |
| `npm run verify:trash` | 用独立测试库检查同名副本、二次确认、撤销、断线核对、重开与恢复 |
| `npm run evaluate:organizer` | 默认评估合成资料的脚本分栏，不调用模型 |
| `npm run verify:documents` | 验收合成 Word 的图表、版本和重复收件 |
| `npm run verify:images` | 默认用模拟视觉模型检查图片流程 |
| `npm run verify:library` | 用独立记录库验证编辑、恢复和原图核对 |
| `npm run verify:continuity` | Windows Edge 验证独立审阅页、断流、窄栏返回、丢失保存响应、刷新和关闭回收。使用合成样本和临时工作区。 |
| `npm run verify:delivery` | 以模拟宿主和鹰谷服务验证审阅与草稿回读 |
| `npm run verify:attachments` | 在独立侧栏选取两张合成 PNG 和一份 Word，本机 HTTP 接收端逐字节核对。覆盖取消、同名冲突、丢失响应和只读核对。禁止外部请求 |
| `npm run verify:update` | 模拟更新已有草稿，切换账号、页码和失效会话，检查本人确认前没有写入 |

后四项需 Edge 和可由 Node.js 加载的 Playwright。模拟验收不代表已通过真实宿主或在线服务验证。单独调试编辑器可用 `npm run serve` 打开临时服务，请勿分享控制台返回的地址。`npm run library` 读取工作区统计，`npm run inbox` 会实际收件入库。备份和恢复见 [Windows 记录库](Windows记录库.md)。

## 仅整理的 MCP 入口

兼容程序通过 `node src/ineln-mcp-server.mjs --organize-only` 处理纯文本或 Markdown。`record_guide` 返回规则，`open_record` 接收 `text` 并替换内存中的上一份稿。沿用上表的三种分栏工具，此处 `batchId` 是整数。完成时返回 `done` 和 `preview`，随后释放文稿。此入口不连接鹰谷。

## 旧版草稿接口

这些接口供维护已有集成使用，具备写入能力，不能作为 WorkBuddy 收件连接器。调试写入时使用隔离的模拟服务。

- `node src/ineln-mcp-server.mjs` 提供 `eln_render_table`、`eln_compile_docx`、`eln_list_targets`、`eln_publish_docx_headless` 和 `eln_save_draft`。最后一项接收 `exp_id` 和 `payload` 或 `bundle_path`，保存回执不能代替独立回读。
- `src/ineln-headless-publisher.mjs` 导出 `publishDocxHeadless(options)`。命令行入口只选 `--docx` 或 `--bundle` 之一。目标用 `--exp-id` 或 `--exp-num` 指定已有页，新页必须同时指定 `--create-new-page` 和 `--book-id`。省略 `--preview-only` 可能写入。

| 命令行 | JavaScript | 旧版 MCP | 含义 |
| --- | --- | --- | --- |
| `--preview-only` | `previewOnly` | `preview_only` | 只读核对已有页，不新建或修复模块 |
| `--keep-target-metadata` | `keepTargetMetadata` | `keep_target_metadata` | 保留目标标题和关键词 |
| `--reuse-existing-images` | `reuseExistingImages` | `reuse_existing_images` | 核对后复用已有图像 |
| `--skip-unchanged` | `skipUnchanged` | `skip_unchanged` | 完整比对一致且没有待上传内容时跳过重复写入 |
| `--compact-sections` | `compactSections` | `compact_sections` | 兼容旧版双正文栏格式 |
| `--attach-docx` | `attachDocx` | `attach_docx` | 同时附上 Word 原稿 |
| `--attachment` | `extraAttachmentPaths` | `extra_attachment_paths` | 可重复的额外附件参数，接口传数组 |
| `--repair-materials-relay` | `repairMaterialsRelayId` | `repair_materials_relay_id` | 仅对指定 `expId` 的已有草稿修复材料模块，会写入 |

只读比较返回 `previewOnly: true`。`unchanged: true` 且 `verified: true` 表示原页已一致。写入后同时检查 `saved` 和 `verified`。若 `saved` 为 `null`、目标不匹配或回读失败，先核对原页和附件，不自动重发。
