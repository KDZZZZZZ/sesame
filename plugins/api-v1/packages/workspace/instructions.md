用 `read` 读取工作区相对路径或宿主 filePolicy 允许的显式绝对路径。默认按行读取文本，`offset` 从 1 起，`limit` 最多 2000 行。图片返回 base64。读取二进制或大文件时传 `mode: "bytes"`，`byte_offset` 从 0 起，`byte_limit` 每页最多 256 KiB。按返回的 `next_offset` 续读，`chunk_sha256` 只校验本页。

用 `write` 原子写入工作区相对路径，可用完整文件的 `expected_sha256` 防止覆盖已变化的内容。`edit` 一次提交唯一且互不重叠的替换，保留 BOM 和换行，并在提交前核对原文件摘要。两者均拒绝绝对路径、越出工作区的相对路径或符号链接，以及硬链接文件。

用 `bash` 在本机运行命令，`command` 和 `argv` 二选一。`command` 在 Windows 使用 Windows PowerShell，在 macOS 和 Linux 使用 `/bin/bash`。`argv` 直接执行首项指定的程序，其余参数逐项传入。`cwd` 默认为工作区根，启动前会检查目录的真实路径并拒绝越界。进程使用当前系统用户权限和已有运行环境，不在 OS 沙箱中运行，无需 WSL2 或 bubblewrap。宿主通过 `host.process.exec` 管理 Run、超时和取消，返回实际输出、退出码和 Run 引用。

`host_files_browse` 的 `list` 和 `search` 动作用于列目录和按文件名搜索，`import` 将普通文件复制为持久资源，返回资源引用、受管路径及原文件路径、修改时间、摘要和大小。三个动作接受工作区相对路径和 filePolicy 允许的显式绝对路径。

主 Agent 用 `host_files_manage` 管理宿主文件和本机进程，路径参数均须显式绝对。文件操作受 filePolicy 保护，拒绝设备及硬链接文件。`write` 覆盖须显式传 `overwrite: true`，可携带完整文件的 `expected_sha256`。`mkdir` 创建目录，`move` 将普通文件移到不存在的目标，`remove` 仅删除普通文件或空目录。`run` 接受逐项 `argv` 和绝对 `cwd`，以当前用户身份运行宿主进程。准备依赖见 prepare-environment skill。
