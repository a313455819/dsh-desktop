# DeepSeek Harness 桌面版

此桌面程序只是 Windows 外壳，实际服务仍由 WSL 中已有的 DeepSeek Harness 启动。

- 地址固定为 `http://127.0.0.1:3080`
- 启动时先检查 3080；已有服务直接复用，没有服务时隐藏启动后台 DSH 命令行，服务就绪后再打开界面
- 后台命令行使用前台独立进程组运行，Electron 可以跟踪并回收它
- 关闭窗口会先停止 3080 服务，再递归关闭 DSH、MCP 和 Node 子进程，最后退出桌面程序
- 后台日志临时写入 WSL 的 `/tmp/deepseek-harness-desktop.log`
- 清理日志临时写入 WSL 的 `/tmp/deepseek-harness-desktop-cleanup.log`
- 同时只允许一个桌面实例运行，重复启动会自动聚焦已有窗口
- 继续使用 WSL 用户目录中的 `~/.dsh`
- 不复制、不覆盖现有 settings、credentials、sessions、profiles 和 plugins
- 如果 3080 已经运行，关闭桌面窗口仍会按桌面版约定结束该服务

当前机器的主要数据位置为：

```text
~/.dsh
```
