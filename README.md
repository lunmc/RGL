# RGL（Rastar Group Launcher）

Rastar Group Launcher 是一个**手柄优先**的 Minecraft 启动器：不接键鼠也能走完「选版本 → 选账号 → 启动」的全流程，同时保留完整的桌面操作体验。界面与交互参考 PCL2-CE，配置和游戏数据默认放在启动器同级目录，整个文件夹拷走就能换机器继续用。

- 技术栈：Electron 33 + React 18 + TypeScript + Vite（electron-vite）
- 平台：Windows（便携 exe）/ macOS / Linux
- 许可证：MIT
- 当前版本：**0.1.13**

## 下载

便携版在 [Releases](https://gitee.com/JBountyWave/rgl/releases) 页面提供，下载 `RGL-x64.exe` 直接双击运行，无需安装（文件名不带版本号，下载即最新版）。启动器每天第一次打开时会自动检查一次新版本，设置页也能手动检查；只有仓库里有比本地更新的版本才会提示，点「立即更新」后启动器自己下载，下载完成由新版本接管覆盖并自动重启（不再跑批处理、不等待），通常几秒内完成，不需要手动换文件。更新会沿用你给启动器起的名字（改过名就继续用那个名字），并顺手清理目录里带版本号的旧启动器文件。

配置、缓存、Java、日志都在 exe 同级的 `rgl-launcher` 目录，游戏目录默认是同级的 `.minecraft`，两者都不会被新版本覆盖。

## 主要特性

- **手柄原生支持**：Gamepad API（XInput / DualSense / DualShock / Switch Pro / Steam Deck）+ 可选 `node-hid` 原生层；四向空间导航、弹窗焦点、按协议族切换的按键图标、可调死区与重复延迟、震动反馈。
- **账号**：微软账号（Live 授权 + 自动续期）、离线账号（对齐原版离线 UUID）、Yggdrasil / authlib-injector 外置登录（LittleSkin 等）。
- **版本与加载器**：Mojang 版本下载（SHA1 校验、并发、镜像回退）；Fabric / Quilt 走 Meta profile，Forge / NeoForge 用官方 installer 并预取依赖；OptiFine 静默安装，可与 Forge 同实例共存。
- **完整实例隔离**：每个版本是独立文件夹（`mods / saves / config / resourcepacks / options.txt` 与 jar、json 同处），可单独开关。
- **模组与整合包**：Modrinth / CurseForge 统一搜索（来源、标签、排序、版本、加载器筛选，两源合并去重）；`.mrpack` 与 CurseForge `.zip` 直接拖进窗口导入为实例；实例可导出为整合包（导出时按实例规模放大 SHA1 反查预算）。
- **社区镜像优先**：搜索、项目详情、文件列表默认走 [MCIM 社区镜像](https://www.mcimirror.top)，Modrinth 与 CurseForge 双平台通用，CurseTools 与官方接口兜底；中文关键词检索走 MC 百科。
- **其他**：存档管理（NBT 解析、备份）、Java 探测与 Temurin 下载、日志流式输出、Auto 内存与 JVM 参数、Windows / macOS / Linux 同一套代码。

## 截图

| 首页 | 版本管理 |
| --- | --- |
| ![首页](docs/ui-round26-home.png) | ![版本管理](docs/ui-round27-versions.png) |

| 整合包搜索 | 自动检查更新 |
| --- | --- |
| ![整合包](docs/ui-round28-packaged-packs.png) | ![更新提示](docs/ui-round31-update-prompt.png) |

## 快速开始（开发）

要求 Node.js ≥ 20。国内网络建议设置 Electron 镜像：

```bash
npm install
npm run dev        # 开发模式（热更新）
npm run build      # 编译到 out/
npm start          # 用编译产物启动
npm run dist:win   # 打包 Windows 便携版（另有 dist:mac / dist:linux）
```

打包产物在 `release/`，便携 exe 命名规则为 `RGL-<version>-Portable.exe`。

> 便携版启动复用：打包前会执行 `node scripts/patch-nsis-template.cjs`，把 `build/portable.nsi` 覆盖到 electron-builder 模板。这样单文件 exe 只在首次运行或版本变化时解压一次，解压目录在 exe 同级 `rgl-launcher\portable-runtime`（该位置不可写时自动退回 `%LOCALAPPDATA%\rgl-launcher\portable-runtime`），之后启动直接复用（秒开）。手动执行 `npx electron-builder` 前请先跑一次这个脚本，否则会退回「每次启动重新解压」的默认行为。

### 命令行模式（脚本 / CI，无窗口）

```bash
npx electron . --install 1.20.1 --dir D:\mc                    # 安装原版
npx electron . --install-loader 1.20.1 fabric 0.16.9 --dir D:\mc
npx electron . --install-mod YL57xq9U 1.20.1 fabric --dir D:\mc # 模组 + 递归前置
npx electron . --install-curse 876781 1.20.1 --dir D:\mc       # CurseForge 整合包
npx electron . --install-optifine 1.8.9 HD_U H5 --dir D:\mc    # OptiFine 静默安装
npx electron . --dry-launch 1.20.1 --dir D:\mc                 # 只打印启动命令
```

## 项目结构

```
src/
├─ main/                  主进程
│  ├─ index.ts            窗口 / CLI 模式 / 生命周期
│  ├─ ipc.ts              全部 IPC 通道
│  ├─ store.ts            设置与账号持久化（原子写）
│  ├─ paths.ts            便携目录与 .minecraft 约定
│  └─ core/
│     ├─ http.ts          镜像改写、带重试的请求
│     ├─ downloader.ts    并发下载、SHA1 校验、原子落盘
│     ├─ ua.ts            对外 User-Agent（RGL/版本号）
│     ├─ update.ts        Gitee Releases 检查更新
│     ├─ cf-api.ts         CurseForge 来源链（MCIM → CurseTools → 官方）
│     ├─ install/         原版 / 加载器 / OptiFine 安装
│     ├─ launch.ts        启动参数与进程管理
│     ├─ auth/            微软 / 离线 / Yggdrasil
│     ├─ modpack.ts       整合包导入导出
│     ├─ mods.ts          模组元数据解析
│     ├─ saves.ts, nbt.ts 存档与 NBT
│     └─ java.ts          Java 探测与 Temurin 下载
├─ preload/index.ts       contextBridge 暴露的强类型 API
├─ shared/types.ts        主进程 / 渲染进程共享类型
└─ renderer/              React 界面（gamepad / components / pages）
```

安全模型：`contextIsolation: true`、`nodeIntegration: false`，渲染进程只能通过 preload 白名单方法访问文件系统与网络，CSP 限制脚本来源。

## 用到的项目与服务

界面上的「设置 → 关于」列出了全部依赖及其官网；主要几个：

- [MCIM 社区镜像](https://www.mcimirror.top) — Modrinth / CurseForge 的搜索、项目详情、文件列表镜像
- [Modrinth](https://modrinth.com)、[CurseForge](https://www.curseforge.com)、[CurseTools](https://curse.tools) — 模组与整合包数据源
- [MC 百科](https://www.mcmod.cn) — 中文关键词检索
- [BMCLAPI](https://bmclapi2.bangbang93.com) — 原版文件与库的国内镜像
- [authlib-injector](https://github.com/yushijinhun/authlib-injector) — 外置登录支持
- [Electron](https://www.electronjs.org)、[React](https://react.dev) — 运行与界面框架
- [PCL2-CE](https://github.com/PCL-Community/PCL2-CE)、[HMCL](https://github.com/HMCL-dev/HMCL) — 界面交互与版本 JSON 合并的参考项目

## 许可证

本项目以 [MIT 许可证](LICENSE) 开源，欢迎 issue 与 PR。各依赖项目与服务遵循其自身的许可协议。

## 变更日志

每一轮的开发记录（问题、方案、实测结果）见 [docs/CHANGELOG.md](docs/CHANGELOG.md)。
