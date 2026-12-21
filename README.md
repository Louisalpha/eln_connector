# 鹰谷记录

把文档、照片或粘贴的文字整理成实验记录。在本机核对原图、编辑正文，确认后再保存到鹰谷草稿。

## 下载 2.0.0

**选一个文件即可。** 在 WorkBuddy 里使用现有模型，选插件版。希望直接双击打开，选独立版。两种方式都自带运行环境，同一台电脑的同一系统用户可以接着审阅原来的稿件。

| 系统 | WorkBuddy 插件版 | 独立版 |
| --- | --- | --- |
| Windows x64 | [下载安装器（EXE）](https://github.com/Louisalpha/eln_connector/releases/download/v2.0.0/InELN-WorkBuddy-Windows-x64.exe) | [下载独立版（ZIP）](https://github.com/Louisalpha/eln_connector/releases/download/v2.0.0/InELN-Windows-x64.zip) |
| macOS 13.5 及以上，Apple 芯片或 Intel | [下载安装器（ZIP）](https://github.com/Louisalpha/eln_connector/releases/download/v2.0.0/InELN-WorkBuddy-macOS.zip) | [下载独立版（ZIP）](https://github.com/Louisalpha/eln_connector/releases/download/v2.0.0/InELN-macOS.zip) |

- **独立版**　完整解压后双击 `鹰谷记录.exe` 或 `鹰谷记录.app`。本机预览无需登录。使用 AI 时填自己的 API Key，学校服务地址已预填，也可更换兼容服务。
- **插件版**　先安装并登录 [WorkBuddy](https://www.workbuddy.cn/)。Windows 直接运行下载的 EXE，Mac 解压后双击 `安装鹰谷记录.app`。点「安装」，在新对话中发送下面这句话，首次授权由你本人确认。

> 请调用「鹰谷记录」插件，用侧栏打开鹰谷待审。

未调用插件时，点「＋ → 插件 → 鹰谷记录」再试。通过 **Code → Download ZIP** 或 **Source code** 拿到的是源码，解压后双击 `00-下载鹰谷记录.html` 即可选择上面的成品。

应用和安装器尚未做发行签名，Mac 版未公证，仍待真机验证。遇到系统拦截请使用获准的版本。[版本与校验值](https://github.com/Louisalpha/eln_connector/releases/tag/v2.0.0)

[日常使用与安装帮助](docs/使用说明-发给同门.md) · [Mac 说明](docs/macOS.md) · [分发与验收](docs/分发与验收.md) · [版本沿革](CHANGELOG.md)

## 在 WorkBuddy 里工作

在「记录库 → 打开文件夹」查看投递位置。把文档放进去，同一份记录的照片放在同一子文件夹。可随时让插件检查并整理，也可按[日常使用说明](docs/使用说明-发给同门.md)设置 WorkBuddy 定时收件。

| 想做什么 | 怎么做 |
| --- | --- |
| 审阅和改稿 | 在侧栏核对原图、疑点和历史版本。打开可编辑的正文后，在对话里说明要改哪一处，改前版本会保留 |
| 直接看一份文档 | 在首页点「直接预览本机文档」 |
| 只加文件 | 点「给已有草稿补附件」，核对原页后确认，保留原页正文 |
| 保存整份稿件 | 点「保存整份记录…」，选记录本或已有草稿，可随稿添加附件。确认写入后会回读核对 |
| 清理本机稿 | 在记录库点该行「删除」，核对后移入回收站。可立即撤销或从「全部记录 → 回收站」恢复 |

对话结束后仍可在侧栏继续审阅。复核参照左上角可返回首页或记录库，按 Esc 也可返回。

只投递允许 WorkBuddy 当前模型处理的资料。定时收件止于待审。模型工具无法写入鹰谷或提交审批。回执不明时先核对原页，系统不会自动重发。

## 在独立版里工作

把原稿拖进本机页面或粘贴文字。点「仅本机预览」即可离线查看。要整理文字或识别照片，点「开始整理」或「用 AI 识图」。只发送允许所选服务处理的资料。

预览时可直接编辑或对话修改。选「保存整份到鹰谷」进入保存页，登录并读取记录本，按需「随稿添加附件」。只给现有草稿加文件，用「给已有草稿补附件」。回执不明时先只读核对。

同一次登录中修改刚核实保存的稿件，点「查看原页改动」即可比对原页。核对原页标题、账号、ID 和差异后，再亲自确认更新。换过账号或重新登录后，手动选择目标草稿或输入页码。

多份材料可用「投递文件夹 → 检查并整理」。同一用户的独立版与分发插件共用记录库。

## 维护入口

| 位置 | 负责内容 |
| --- | --- |
| [插件](integrations/workbuddy/ineln/) | 插件清单、连接器、[技能](integrations/workbuddy/ineln/skills/ineln/SKILL.md)和启动入口 |
| [规则](prompts/agent.md) · [分栏](prompts/eln-organize/SKILL.md) | 共用的内容要求和文档组织规则 |
| [记录库](docs/Windows记录库.md) | 收件、版本、保护原件、核对回执和恢复备份 |
| [开发参考](docs/round-two-usage.md) | 连接器协议、兼容接口与离线验收命令 |
| [src](src/) · [ui](ui/) · [test](test/) | 核心程序、共用审阅页和回归测试 |

使用 Node.js 24。在源码目录运行 `npm test` 做回归，`npm run desktop` 启动独立版。分发包从源码白名单构建。个人工作区、市场安装目录和备份都留在源码库外。旧式工作区绑定见[插件维护说明](integrations/workbuddy/README.md)。
