# Sesame 工作区 M2.5 验证记录

`sesame/workspace@4.0.0` 保留 M2 的六个工具。`bash` 通过宿主在真实任务目录内启动本机进程，使用当前系统用户的权限、环境和已安装的程序。工作区进程无需 WSL2 发行版或 bubblewrap。

## 工具契约

| 工具 | 路径、输入及结果 |
| --- | --- |
| `read` | 支持工作区相对路径及 filePolicy 允许的绝对路径。默认文本从第 1 行分页，图片返回 base64。`mode: "bytes"` 从第 0 字节分页，保留 `encoding`、`chunk_sha256`、`bytes_returned`、`next_offset` 和 `read_only: true`。无法解码的二进制返回 base64。 |
| `write` | 工作区相对路径，按需建父目录，原子写入，支持覆盖控制和整文件 SHA-256 前置条件。 |
| `edit` | 工作区相对路径。每段旧文本须唯一且互不重叠，全部匹配后以原文件摘要校验并一次提交，保留 BOM 和换行风格。 |
| `bash` | `command` 与 `argv` 二选一。Windows 使用 `powershell.exe -NoLogo -NoProfile -NonInteractive -Command`，macOS/Linux 使用 `/bin/bash -c`。`argv` 直接启动可执行文件并逐项传参。`host.process.exec` 管理等待、超时、取消和执行记录。 |
| `host_files_browse` | `list / search / import` 共用入口。工作区相对路径和显式绝对路径均经过 FileAccess。导入返回 `ref`、受管 `path` 和含 `sourcePath / modifiedAt / sha256 / bytes` 的 `provenance`。 |
| `host_files_manage` | 仅主 Agent。文件操作 `write / mkdir / move / remove` 校验显式绝对路径与 filePolicy。覆盖须显式授权，写入和删除支持摘要检查，移动不覆盖已有目标，目录须为空才能删除。`run` 通过受管进程执行原生 argv，校验显式绝对 cwd。 |

## 路径与子 Agent 权限

`write` 和 `edit` 只接受工作区相对路径。真实子任务通过外部绝对路径、相对路径穿越、指向外部目录的链接、指向外部文件的硬链接尝试修改同一份标记文件。四种访问均被拒绝，外部文件内容仍为原值。

`bash` 默认从任务工作区根启动。插件先检查 `cwd` 位于 `workspaceRoot` 内，再用 `files.assertPath(cwd, { write: true })` 校验真实路径，确认是目录后才调用宿主。外部目录、相对穿越和指向外部目录的链接均被拒绝。进程本身没有 OS 沙箱，启动后可访问当前系统用户有权访问的文件。

委派测试给子 Agent 授予 `read`、`write`、`edit` 和 `bash`，并核对其实际工具列表。子任务成功用本机 Python 写入自己的工作区。`host_files_manage` 只对主 Agent 可见，子 Agent 按 capability ID 直接调用收到 `CAPABILITY_FORBIDDEN`。

## M2 与 M2.5 涉及的文件

同一行的文件名均相对于左栏目录。

### 插件仓库

| 目录 | 文件 |
| --- | --- |
| `plugins/api-v1/packages/workspace/` | `plugin.yaml`、`package.json`、`tools.js`、`host-files.js`、`file-access.js`、`instructions.md`、`requirements.yaml`、`surface.lock.json`、`evals/cases/discovery.yaml`、`skills/prepare-environment/SKILL.md` |
| `plugins/api-v1/packages/workspace/tools/` | 更新 `read.yaml`、`write.yaml`、`bash.yaml`。新增 `host_files_browse.yaml`、`host_files_manage.yaml`。删除旧 `host_files_{list,search,read,import,write,mkdir,move,remove,run}.yaml` 共九份。 |
| `plugins/api-v1/` | `inventory.json`、`official-plugins.lock.json`、`scripts/plugin-lock.mjs`、`packages/user-guide/references/workflows.md`、`packages/user-guide/surface.lock.json` |
| `plugins/api-v1/tests/` | `core-host.test.mjs`、`core-v2-workspace.test.mjs`、`host-files.test.js`、`lock.test.mjs`、`profiles.test.mjs`、`research-history-dependencies-host.test.mjs`、`workspace-command-errors.test.js`、`workspace-process-abort.test.js`、`fixtures/plugin-boundaries-reviewed-changes.json` |
| `plugins/optional-api-v1/` | `docs/method-packages.md`、`packages/mt5/skills/dependencies/SKILL.md`、`packages/mt5/surface.lock.json`、`official-plugins.lock.json`、`tests/method-host.test.mjs` |
| `docs/` | `plugin-capabilities-by-responsibility.md`、本交付记录 |

原 M2 在 `plugins/api-v1/packages/workspace/requirements.yaml`、`plugins/api-v1/packages/user-guide/references/workflows.md` 和 `docs/plugin-capabilities-by-responsibility.md` 中也使用了“隔离环境”的旧表述。这三处在 M2.5 指定的修改清单之外，其措辞与上面的实际进程权限有出入。

### 宿主仓库

| 目录 | 文件 |
| --- | --- |
| `modules/agent/` | M2.5 恢复 `host-command.js`、`host-workspace.js` 的原生执行，删除 `workspace-process.js` 和 `workspace-process-launch.py`。 |
| `modules/plugins/host-v2/` | `execution.js` 移除工作区隔离选项，保留 `completeModelOnce` 与已有的 Run 回执说明。 |
| `docs/` | `agent-execution-design.md`、`workspace-design.md`、`windows-setup.md`、`plugin-api-v2/interfaces.md` |
| `scripts/` | `verify-conversation-attachments-live.mjs` |
| `tests/` | `external-files.test.js`、`message-attachments.test.js`、`mt5-chat-import.test.js`、`plugin-host-execution.test.js`、`report-kind-contract.test.js`、`fixture-provider.js`、`native-research.test.js`。M2.5 删除沙箱专用的 `workspace-process.test.js`。 |

本次从当前源码重新组装宿主核心开发包，并校验了 12 个核心包和 44 个可选包的 ID、版本及树摘要。`workspace@4.0.0` 的开发包树摘要为 `sha256:921c273d3cefdb91d6f760afe1bf4cceeec154a9ca82e30e5f9124c73e56e87e`。宿主根目录的发行锁仍对应已发布的 dev.10 归档，本次验证使用开发包。

## 验证结果

`node scripts/plugin.mjs check --fix` 通过，12 个 core、44 个 optional、56 项 inventory。58 个 replay 用例共 262 项断言全部通过，延迟执行数为 0。workspace discovery 的 24 项断言包含在该总数中。

指定的 15 个测试文件在 Windows、Node.js 24.18.0 上串行运行，**89/89 通过**，失败、跳过、取消均为 0。插件测试使用 `SESAME_HOST_ROOT` 和 `node --import $env:SESAME_PLUGIN_SDK_LOADER --test --test-concurrency=1`，宿主测试使用本地开发包和 `node --test --test-concurrency=1`。

| 插件仓库指定文件 | 通过数 | 宿主仓库指定文件 | 通过数 |
| --- | ---: | --- | ---: |
| `core-v2-workspace.test.mjs` | 5 | `external-files.test.js` | 7 |
| `host-files.test.js` | 9 | `message-attachments.test.js` | 8 |
| `workspace-command-errors.test.js` | 3 | `mt5-chat-import.test.js` | 6 |
| `workspace-process-abort.test.js` | 2 | `plugin-host-execution.test.js` | 3 |
| `core-host.test.mjs` | 1 | `report-kind-contract.test.js` | 18 |
| `profiles.test.mjs` | 5 | | |
| `research-history-dependencies-host.test.mjs` | 1 | | |
| `plugin-boundaries.test.mjs` | 10 | | |
| `inventory-taxonomy.test.mjs` | 10 | | |
| `method-host.test.mjs` | 1 | | |
| **合计** | **47** | **合计** | **42** |

Windows 集成测试从正在运行的 shell 读取到进程名 `powershell`。直接启动的 Node 程序返回 `win32`、真实子目录及逐项参数，空字符串、空格和 shell 特殊字符均保留原值。新增的取消测试分别等到 shell 和直接启动的程序输出各自的 PID，再触发取消，验证宿主清除了进程登记且该 PID 已退出。15 个文件运行期间，Node 子进程启动记录中有 3 次带指定参数的 `powershell.exe`、3 次原生 `python.exe`，WSL 启动次数为 0。

本次实机验证使用 Windows。另以测试宿主捕获 `darwin` 和 `linux` 分支发送的参数，两者均为 `['/bin/bash', '-c', command]`。长脚本作为单个命令行参数时受宿主及操作系统的长度限制，可先写入工作区，再用 `argv` 调用解释器。

独立运行 `node plugins/api-v1/scripts/verify-plugin-boundaries.mjs --check` 通过，覆盖 22 个包、44 份声明和 256 项能力。本次更新 workspace 的 `bash` 公共边界摘要和审查差异，并校正主 Agent 专属权限的审查说明。不可变基线文件 SHA-256 为 `d81b8b0e33ae5c1cbac9e255131d6f139a094f01d146cf96dc90e6d19d29a04c`。

宿主补充回归 `host-command.test.js` 和 `host-v2-execution.test.js` 共 18/18 通过，覆盖原生进程树取消与执行快照。`native-research.test.js` 和 `model-retry.test.js` 中使用本机计算及脚本重试的 4 个定向用例也全部通过。两仓本次涉及的 11 份 JS 文件均通过 `node --check`。
