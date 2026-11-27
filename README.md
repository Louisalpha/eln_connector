# 鹰谷实验记录工作台

将 Word、PDF、Markdown、纯文本或粘贴的流水账整理为鹰谷 InELN 草稿。在本机预览六列材料、实验步骤、实验结果与配图，确认后选择草稿并上传回读。运行环境为 Node.js v24，项目无外部 npm 依赖。

## 从源码启动

Windows 上双击根目录的 **启动源码工作台.bat**。它依次查找系统 Node.js、当前用户的 Codex 运行时和已有便携版的运行时，并校验主版本。也可在项目目录运行以下命令。

```powershell
node src/local-gui-server.mjs --open
```

工作台监听本机环回地址。独立运行时可用终端首行的完整 URL 在同一台电脑上打开，按 Ctrl+C 结束服务并清理本次导入的暂存文件。源码启动窗口关闭后，服务仍运行到终端退出。刷新页面会恢复服务内的当前草稿、参考模板和对话。

## 整理与核对

1. 在第一步选择 `.docx`、`.pdf`、`.txt`、`.md` 或粘贴流水账。离线直传适合已有排版的记录。PDF 的文字批注和表单修改会标为“【PDF批注/手动修改】”；仅有扫描图像的记录需补录文字或先做 OCR。
2. 如需智能归类，填写本机或局域网的兼容模型地址和模型名。可在参考模板栏导入往期文档，再在补充说明中写明本次变动。模型接收本次记录、模板章节及表头摘要，并给出分类依据与待核对项。仅逐句润色模式会分批改写文字，保留表格和数值结构。
3. 在分栏预览中核对步骤、结果、材料表和图片。区块列表可直接移动段落。在对话中引用 `@P1`、`@R2` 等实际编号并选择作用域，例如“把 @P1 的纸片清单排成表格”。可单独提问、停止生成，或撤销上一步修改。新增或遗漏的数值会列入核对提示。
4. 如需连同原件存档，勾选“附带导入的原文件”。在第三步测试连接，按页码、已有草稿或选定记录本新建页上传，检查标题、材料、编辑区和附件的回读报告。

内置整理规范位于 [prompts/agent.md](prompts/agent.md)，维护者可随源码修订。文中规定数值、样品名、未知字段、结果分区、原图与模板的处理方式。工作台中的编辑默认仅对本次会话生效，勾选保存到本机后写入 `%LOCALAPPDATA%\InELNAssistant\agent-override.md`。重置时同时勾选本机保存可清除该覆盖文件。

## 克隆和维护

从 GitHub 的仓库页面复制克隆地址，用 `git clone <仓库地址> eln_connector` 获取源码，再进入 `eln_connector`。在功能分支上修改，使用 `examples/synthetic-record.docx` 等虚构样例验证后提交。提交前检查数据文件与暂存区，个人原稿、Cookie、DPAPI 文件和便携包保留在本机。

```powershell
node --test --test-isolation=none test/*.test.mjs
node src/ineln-mcp-server.mjs
```

`npm start` 打开工作台，`npm run serve` 仅启动服务，`npm run mcp` 启动 stdio MCP，`npm test` 运行测试。若只需离线编译 PDF 或文本，可运行 `node src/pdf-record-compiler.mjs 输入.pdf bundle.json`。发布与便携构建选项见 [维护说明](docs/round-two-usage.md)，桌面操作见 [使用说明](docs/使用说明-发给同门.md)。
