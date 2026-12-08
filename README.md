# Proxy Guard (`proxy-guard`)

专为 **Google Antigravity (Windows)** 打造的原生代理守护插件：在不开启全局 TUN 模式、也不修改安装包/打 `version.dll` 补丁的前提下，帮你管理代理环境变量、在跑任务期间轻量巡检代理链路、异常时弹出 Windows 系统通知，并支持修改端口后自动平滑重启 Antigravity 生效。

---

## 核心特性

- **一键全自动环境配置（`install.bat`）**
  - 双击即可自动同步插件文件、扫描本地全端口代理（支持 Clash / v2rayN / sing-box 等常见及非标端口）、持久化写入用户级环境变量并广播，同时为桌面与开始菜单的 Antigravity 快捷方式自动注入 `--remote-debugging-port=0` 调试参数。
- **冷启动自动接管**
  - 首次安装或清空环境变量后冷启动 Antigravity 时，后台 MCP 服务会自动探测本地可用代理端口并接管配置（支持代理客户端延迟连接的多次自动重试）。
- **任务期精准巡检（降低风控与无效流量）**
  - 通过 Antigravity 原生生命周期钩子 `hooks.json`（`PreInvocation` / `Stop`）感知会话运行状态。
  - 默认 `task_only` 模式下，**闲置时完全休眠（0 外网请求）**；仅在执行任务期间每 30 秒通过本地代理请求一次 Google 标准连通性接口 `https://connectivitycheck.gstatic.com/generate_204`（轻量、不触发业务接口高频 `401`）。
  - 任务以 `ERROR` 中断时自动触发一次复检；也支持切换为「始终每 30 秒巡检」或「暂停自动巡检」。
- **分级出口与“送中”地区校验**
  - 仅在启动校准、手动点击「深度检测 (含地区)」，或节点从断连恢复时，交叉校验 Cloudflare 出口 IP/国家、匿名 `gemini.google.com` 地区开关与 3 位地区码（`45631641` + ISO-3）以及 YouTube `INNERTUBE_CONTEXT_GL`，可及时识别“假海外/送中”或地区受限节点，全程零账号关联，也不刷业务接口。
- **网络/热点切换自动感知与 DNS 刷新**
  - 纯本地对比本机主网卡（WLAN/以太网）IPv4 与网段指纹（零外网请求、自动排除 Radmin/WSL 等虚拟网卡）。一旦检测到手机热点重开或 Wi-Fi 切换，自动执行 `ipconfig /flushdns` 清理本机 DNS 缓存并立即触发深度复检；若切网后立即发生代理异常，会在日志与通知中给出重启代理客户端刷新内核连接的针对性提示。面板还提供一键「清 DNS 并复检」按钮。
- **Windows 原生系统通知与差异化提示音**
  - 代理端口断开、节点超时、出口落回 CN 或地区不合规时弹出 Windows Toast 通知并播放断连警示音（内置 120 秒冷却防刷屏）；节点恢复正常时播放轻柔提示音（可在设置中关闭提示音）。
- **Antigravity 原生侧边栏面板 + 可选主窗口悬浮胶囊**
  - 基于 MCP App（`ui://proxy-guard/app.html`）内置于右侧辅助栏 `+` 菜单与左侧边栏，跟随宿主深浅色主题。
  - 可选开启主窗口 Shadow DOM 代理状态胶囊（需 Antigravity 启动时带 `--remote-debugging-port=0` 本机调试端口），点击展开可一键直达纯本地离线控制台。
- **纯本地离线备用面板（0 外网依赖）**
  - 插件内置仅监听 `127.0.0.1` 的本地备用服务（默认 `http://127.0.0.1:24580`，带 `Host`/`Origin` 与自定义请求头校验），在断网或 Antigravity 远程沙箱加载黑屏时依然可以 10ms 秒开排障、清 DNS 与切换端口。

---

## 安装方法

1. 克隆或解压本仓库到任意目录（或直接放入 `$env:USERPROFILE\.gemini\config\plugins\proxy-guard`）：

   ```powershell
   git clone https://github.com/Crimekal/antigravity-proxy-guard.git "$env:USERPROFILE\.gemini\config\plugins\proxy-guard"
   ```

2. 确保你的代理客户端已开启并连接节点，然后**双击运行根目录的 `install.bat`**。
3. 脚本会自动完成插件同步、端口探测、环境变量写入、快捷方式参数配置并重启 Antigravity。之后直接正常打开 Antigravity 即可。

> 如需固定某个本地代理端口，除直接在面板输入外，也可在插件目录的 `.runtime/port.txt` 中写入一行端口号（如 `7897`）。

---

## 目录结构

```text
proxy-guard/
├── install.bat                    # 一键安装与环境初始化双击入口
├── plugin.json                    # 插件元数据清单
├── mcp_config.json                # MCP App 服务配置（由 Antigravity 内置 Node 托管）
├── hooks.json                     # PreInvocation / Stop 生命周期钩子
├── assets/
│   └── logo.svg                   # 插件图标
├── skills/proxy-guard/
│   └── SKILL.md                   # Agent 触发指引
├── ui/
│   └── app.html                   # 独立自包含 MCP App 面板界面
└── scripts/
    ├── setup.ps1                  # 环境策略配置、插件同步与快捷方式参数注入
    ├── mcp-server.mjs             # 零第三方依赖 Node MCP 服务与 30s 调度器
    ├── cdp-overlay.mjs            # 可选主窗口 Shadow DOM 状态胶囊控制器（含本地控制台直达）
    ├── hook-handler.py            # 生命周期钩子状态记录脚本
    ├── env-helper.ps1             # 全端口探测与用户级环境变量读写
    ├── notify.ps1                 # Windows Toast / 托盘气泡通知
    ├── open-local-panel.ps1       # 独立 Edge/Chrome 小窗启动离线面板
    ├── open-local-panel.vbs       # 独立小窗静默启动器（无黑框）
    ├── restart-antigravity.ps1    # 环境变量刷新与 Antigravity 重启脚本
    └── restart-detached.vbs       # 脱离进程树静默启动器
```

---

## License

[MIT](./LICENSE)