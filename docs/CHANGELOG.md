# 变更日志

RGL 从第一轮到第三十八轮的开发记录（含每轮的问题、方案与实测结果）。项目简介、安装与构建请看仓库根目录的 README。

---

---

## 0.1.29：中文核对把请求压到 1 个/秒，并区分「真没搜到」与「被限流」

1. **请求节奏**：mcmod 查询改成全局串行队列，任意两次请求至少间隔 1 秒（含兜底查询与重试），并发降为 1；撞到限流后整个队列冷却 2.5 秒再继续。0.1.28 的「并发 2 + 每条 400ms」对公开站点还是太密。
2. **限流与「确实没有」区分开**：mcmod 的「没搜到」页和被限流页都是约 20.9KB、同样没有结果列表，旧逻辑把两者都当成限流反复重试。现在以页面里「没有找到与…有关的内容」为准：有这句就是确实没结果，直接缓存；没有这句才判定限流并重试（3 次，1.5s / 3s 递增）。
3. **存档更抗中断**：核对每 10 条落一次盘，中途关闭启动器不会把这一轮全部作废。
4. **实测**：① 连查 30 个常见模组，总计 34.8 秒、25 个命中、全程未被限流卡住（改动前同样 30 个要 61.2 秒）；② 走 IPC 实际调用的核对函数连跑 6 个，5.3 秒 6/6 命中、缓存正常写入，再点一次 0 秒跳过 6 个；③ `npm run typecheck` 通过。

## 0.1.28：模组去重（安装时替换、列表自动禁用）+ 中文核对

1. **安装时按 modId 去重**：Modrinth 安装、CurseForge 单文件安装、链接安装三条路径都改为「先下载到 `xxx.jar.rglinstall` 临时名 → 读出 jar 里的 `modId` → 删掉同 modId 的旧文件（含 `.disabled`、含不同版本）→ 改名成正式文件名」。以前装一个新版本会把旧版本原样留着，模组列表里就出现「同一个模组两份、都启用」。
2. **前置依赖跳过**：装前置时如果同 modId 已经装过（任何版本），保留用户现成的那份，下载下来也直接丢掉；同时把「Modrinth 项目 ID → modId」记到 `cache/modids.json`，下次解析依赖时连下载都省掉。
3. **已安装列表重复检测**：按 `modId` 分组，组内多份时保留版本号最高（版本相同取修改时间最新）的那份并保持启用，其余自动重命名为 `.disabled` 禁用，列表里标红并加「重复」角标，卡片标题显示「重复 N 个 · 已禁用」；保留的那份显示「N 份」方便判断。
4. **中文核对**：已安装模组卡片右上角加「中文核对」按钮，用 mcmod（MC 百科）搜索结果里「苹果皮 (AppleSkin)」这种条目把英文名对出中文名，列表显示成 `[苹果皮] AppleSkin`。结果按 `modId` 存到 `cache/modcn2/*.json`，已核对过的（含确认没有中文名的）下次直接跳过；模组升级到新版本后仍沿用同一个中文名。
5. **核对漏查修复**：mcmod 被限流时会返回一份没有搜索结果的精简页（约 20KB），0.1.28 早期版本把它当成「没查到」并永久缓存，导致 AppleSkin 这类明明有条目的模组也核对不出来。现在：① 识别空页并退避重试 3 次；② 并发降到 2、每条间隔 400ms，不触发限流；③ 英文名没查到再用 `modId` 兜底查一次；④ 只认「括号里英文名完全一致 / 方括号简称一致 / 标题去掉中文后只剩这个名字」三种，教程、攻略、修复类条目（如「Iris指南 01：着色器介绍」）一律不要，查不到就不加前缀；⑤「没查到」只缓存 3 天，过期自动重试。
6. **实测**：① 同一 `rgltest` 的 1.0.0 与 1.1.0 两个 jar 放一起，读取列表时 1.0.0 自动变 `.disabled` 并标红，1.1.0 保留；② 先装 JEI 的 neoforge 包再装 fabric 包，第二次落盘把旧文件删掉，目录里只剩一份；③ 装 Sodium Extra 时 Sodium 前置因已存在而跳过，再装 Iris 时 Sodium 直接在解析阶段跳过；④ 8 个常见模组批量核对：AppleSkin→苹果皮、Create→机械动力、Jade→玉、JEI→JEI物品管理器、Sodium→钠、Twilight Forest→暮色森林、Xaero's Minimap→Xaero的小地图 全部命中，Iris Shaders 因 mcmod 没有专门条目而保持原样；再点一次提示「没有待核对的模组（8 个已核对过）」。

## 0.1.27：修掉 update 目录里的更新残留删不掉

1. **问题**：0.1.26 每次启动都会清 `update` 目录，但这台机器上 `rgl-launcher\rgl\update\rgl-launcher\portable-runtime`（199MB）一直留着，日志里也没有任何清理记录。
2. **原因**：更新助手（下载下来的那个便携 exe）解压出来的运行目录就在 `update` 里，它退出前的几百毫秒到几十秒内文件一直处于占用状态；`fs.rmSync` 抛 `EBUSY`，而清理逻辑把异常直接吞掉，连日志都没有，于是每次都「静默失败」。
3. **修复一**：删除统一走 `rmTree()`，带重试与退避（单次 4 次尝试，250ms 起），失败会写 WARN 并带上真实错误，不再静默。
4. **修复二**：更新残留单独抽成 `sweepUpdateLeftovers()`，启动后按 6s / 20s / 45s / 120s 继续补清，直到 `update` 里只剩 `apply-update.log`；两次清完后如果还占着，写一条「下次启动再清」。
5. **修复三**：`update` 里除 `apply-update.log` 外的一切（目录、`exe`、`zip`、`blockmap` 等任意文件）都在清理范围内，不再按扩展名挑。
6. **实测**：造 `update\rgl-launcher\portable-runtime`（13MB，含 2MB `RGL.exe`），并用独占句柄锁住 `RGL.exe` 模拟更新助手占用——启动时首轮与 6s、20s 重试均报 `EBUSY` 并留日志，45s 那次在锁释放后成功删除，日志「补清更新残留：1.9MB」，目录彻底清空，`apply-update.log` 保留。

## 0.1.26：自动清理改为每次启动执行，手动清理清空所选目录

1. **自动清理去掉 7 天限制**：改为每次启动都清一遍，范围不变——`tmp` 里所有整合包解压目录、`natives` 里所有旧目录、`update` 整棵树（保留 `apply-update.log`）。可复用的整合包原包与安装器缓存仍不在范围内。
2. **手动清理改为整体清空**：设置页勾选哪个目录就把那个目录整个清掉（`tmp` 里的整合包原包也一起删），清完目录重建、路径不变，不再只删解压目录和 `.part`。
3. **文案同步**：三条缓存的用途说明、卡片提示都改成「手动清理会清空整个目录，启动时自动清的是解压目录等临时件」。
4. **实测**：造 `tmp\cf-*`（2MB）+ `tmp` 原包（1.2MB）+ `natives\1.20.1-fresh`（0.4MB）+ `update\assistant`（3MB）+ `apply-update.log`，启动后解压目录、natives、update 助手树全部清掉，原包与日志保留；再点「全选 → 清理所选」，`tmp` / `installers` / `optifine` 三个目录全部归零（含原包），提示「已释放 12 MB」。

## 0.1.25：缓存自动清理 + 设置页「缓存与清理」

1. **问题**：`rgl-launcher\rgl` 目录越用越大（实测 2.4GB，其中整合包临时区 1.78GB、加载器安装器 236MB、更新残留 199MB、natives 179MB），装完整合包的解压目录从不清理。
2. **自动清理（启动时后台跑，不拖慢窗口）**：① `tmp` 里超过 7 天的整合包解压目录（`cf-*` / `mrpack-*`，安装中断留下的）；② `natives` 里超过 7 天的目录（每次启动游戏都会新建一份，7 天前的肯定没人用了）；③ `update` 整棵树（更新助手自解压出来的整份程序），只留 `apply-update.log`。可复用的整包原包、安装器缓存都保留。
3. **安装流程顺手清**：整合包安装（`.mrpack` / CurseForge zip）改成装完必清解压目录；中途报错或取消也会清掉，不再留下半截安装源。
4. **设置页新增「缓存与清理」**：分 `tmp` / `installers` / `optifine` 三行，显示各自体积、文件数、用途与绝对路径，可单独勾选或全选后清理，带「刷新大小」「打开目录」，清完提示释放了多少。
5. **实测**：造 3MB 解压目录 + 0.5MB `.part` + 7MB 安装器 + 4MB OptiFine 缓存，界面点「全选 → 清理所选」后 `tmp` 只剩保留下来的整合包原包（1.5MB），另两个目录归零，提示「已释放 14 MB」，与预期字节数一致。

## 0.1.24：修掉更新后残留的「RGL Setup: Installing」进度窗

1. **问题**：0.1.23 更新完（或首次运行）后，屏幕角落多出一个 `RGL Setup: Installing` 小窗，显示 `Execute: …\portable-runtime\RGL.exe` 和一条满格进度条，关不掉，直到启动器退出才消失。
2. **原因**：0.1.23 给便携版加了启动图（`splashImage`），electron-builder 只有在没有启动图时才走 `SetSilent silent`；带启动图时引导程序以可见模式运行，解压完会从启动图恢复成小尺寸的 NSIS 进度页，而 `ExecWait` 要等启动器整个退出，进度窗就一直挂着。
3. **修复**：便携引导脚本在 `ExecWait` 之前先 `HideWindow` 再销毁启动图，解压结束后引导窗口彻底隐藏，不再出现进度窗。启动图仍然在解压期间显示。
4. **实测**：全新目录冷启动，按秒枚举所有可见窗口——0~13 秒只有 760×460 的启动图窗口（无标题、无进度条内容），解压结束到启动器窗口出现之间没有任何 `RGL Setup` 窗口；启动器窗口正常出现，退出后无残留窗口。
5. **说明**：0.1.23 的发行版已从 Gitee 撤回，本版号接着发，避免新旧包同号。

## 0.1.23：启动提速（单文件便携版秒开）

1. **问题**：双击便携版 exe，到看见界面要 20 秒以上（任务管理器里进程 15:44:29 起来，真正的 `RGL.exe` 15:44:44 才出现）。
2. **原因**：单文件便携版每次启动都要把整包（333 个文件 / 282MB）用 NSIS 解压到临时目录，这台机器实测 13~15 秒，绝大部分时间花在这里；应用本体的窗口显示只要 0.4 秒左右。
3. **修复一（关键）**：换成自带的便携引导脚本 `build/portable.nsi`（打包前由 `scripts/patch-nsis-template.cjs` 覆盖到 electron-builder 模板）。解压目录优先放在 exe 同级的 `.\rgl-launcher\portable-runtime`（放 exe 旁边写不了时自动退回 `%LOCALAPPDATA%\rgl-launcher\portable-runtime`），并写 `rgl-runtime-<版本>.mark` 标记：标记命中就直接启动已解压好的程序，只在首次运行或版本变化时解压一次。仍然是**单个 exe 文件**分发，配置、缓存与游戏目录照旧跟着 exe 走。
4. **修复二（感官）**：便携版启动时显示启动图（`build/portable-splash.bmp`，深色底 + 图标 + 「RGL 正在启动 / 正在准备运行环境，请稍候…」），解压期间不再是一片空白等 10 多秒。
5. **修复三**：主进程加启动打点（`启动耗时 electron 就绪 / 窗口已创建 / 后台维护完成 / 窗口显示`）；清理旧启动器、迁移游戏目录、实例归一这些维护挪到窗口显示之后在后台跑；渲染层页面改按需加载（主 chunk 431KB → 289KB）。
6. **实测**：便携包首次运行解压一次（有启动图，19.3 秒），之后冷启动到窗口可见 **1.0~1.1 秒**（进程内窗口显示 397ms）；解压目录落在 exe 同级 `rgl-launcher\portable-runtime`（335 文件，mark 命中后不再重写），配置与 `.minecraft` 仍在 exe 同级。界面与版本号显示 `v0.1.23` 正常。

## 0.1.22：修好「更新完还是原版本」

1. **问题**：点更新后进度走完、提示「即将重启」，重启回来版本号还是旧的，`rgl-launcher\rgl\update\apply-update.log` 里是一串 `retry N: EBUSY`。
2. **原因一**：更新完成后代码用 `app.quit()` 退出，而 0.1.19 加的「关闭启动器时」确认弹窗会在窗口 close 事件里 `preventDefault()`。进程根本没退，更新助手一直覆盖不上正在运行的 exe。
3. **原因二**：启动器没有单实例锁，多开时别的实例也会锁住同一个 exe。
4. **原因三**：覆盖只有 `copyFileSync` 一条路，文件被占用时只能干等。
5. **修复**：更新退出改用 `markQuitting()` + `app.exit(0)`，绕开关闭弹窗直接退；加单实例锁（同配置再开一个会还原并聚焦已有窗口）；覆盖逻辑改成「直接写 → 失败就先把旧文件改名成 `.rgl-old` 再写新的」，等 10 秒还占用就按可执行文件路径精确强杀旧进程（不误伤同名不同路径），重试窗口拉长到 200 秒。
6. **实测**：用本地假发行版（`RGL_UPDATE_FEED` 指向本机 http 服务）做真实链路：0.1.21 启动 → 下载 → 助手覆盖 → 自动重启，`RGL.exe` 文件版本从 0.1.21 变成 0.1.22，`apply-update.log` 只有一行 `replaced after 0 tries`，重启后的进程日志正常；再连开两次，第二个实例自动退出，只剩一个主进程。

## 0.1.21：实例名支持小数点，修掉分段下载把文件下大下坏的毛病

1. **问题一**：版本管理里安装游戏时，实例名默认就是版本号（`1.19.4`、`1.20.1-forge-47.4.29`），但旧规则只许字母、数字、`-`、`_`，弹窗里的默认名一提交就报「只能用英文字母…」，等于默认值直接装不下去。
2. **修复一**：命名校验抽到 `src/shared/instanceName.ts` 共用，规则改为「字母、数字、`.`、`-`、`_`，1–64 字符」，并额外挡掉开头的点、结尾的点、`.`、`..` 和「一个字母数字都没有」的名字（避免生成隐藏目录或空目录名）。主进程的 `renameInstance` 与安装弹窗用同一套校验，不会出现前端放行、后端拒绝。
3. **问题二**：安装时偶发「大小不符」——`lwjgl-3.3.1.jar` 期望 724243 字节落盘 1019723 字节，`1.19.4.jar` 合并后 29062953 字节（应为 23476620）。查下来是续传与镜像行为不匹配：有的 CDN 收下 `Range: bytes=N-` 却从 0 开始回数据，照旧追加就把旧 `.part` 和整份文件拼在一起；有的源干脆忽略 Range 直接回 200 整文件，被写进某个分段后合并自然变大。
4. **修复二**：单流续传前核对响应里的 `Content-Range` 起点，对不上就丢掉 `.part` 重来；分段下载只接受 206（本段就是整个文件的除外），回整文件直接判这条源不可用并换源；大小校验失败时删掉坏 `.part`，不再带着错误长度反复续传。
5. **实测**：开发态干净目录连续安装 `1.19.4`（默认名）与 `1.20.1`（改名 `1.20.1.test`）两个实例，均一次成功——`versions\1.19.4\1.19.4.jar` 23476620 字节、`versions\1.20.1.test\1.20.1.test.jar` 23028853 字节，日志「实例已重命名：1.20.1 -> 1.20.1.test」，全程 0 条大小不符/下载失败。

## 0.1.20：修复托盘图标不显示

1. **问题**：0.1.19 关窗口选「最小化到托盘」后，托盘区没有图标，只能从任务管理器结束进程。
2. **原因**：打包配置只把 `out/**` 和 `package.json` 收进 asar，`resources/icon.png` 并不在包里；托盘代码用 `nativeImage.createFromPath()` 去读这个不存在的路径，拿到的是一个空图标，`new Tray(空图标)` 不报错但托盘区什么都不显示，日志还会打「托盘图标已创建」，所以从日志看不出问题。
3. **修复**：把 64×64 的图标转成 base64 内嵌进代码（`src/main/trayIcon.ts`），托盘优先用内嵌数据建图，读不到文件也不受影响；只有内嵌数据异常时才回退读磁盘文件。启动日志会打出实际图标尺寸（如 `托盘图标就绪 16x16`），再出问题能一眼看出来。
4. **实测**：开发态触发「最小化到托盘」，日志出现「托盘图标就绪 16x16」「托盘图标已创建」，窗口隐藏后任务栏托盘溢出区出现 RGL 图标（深色绿方块 + 白色手柄），左键还原窗口、右键菜单「显示主界面 / 彻底退出」均正常；0.1.20 便携包重复同样操作，图标正常显示。

## 0.1.19：安装可改实例名，窗口关闭/启动行为可配，设置页新增通用文件下载

1. **安装前确认弹窗（可改实例名）**：版本管理 → 安装游戏，点「安装原版」或任意加载器/OptiFine/LabyMod 版本，先弹确认框，默认填好实例名（如 `1.20.1`、`1.20.1-forge-47.4.29`），可改成自己喜欢的名字；实例文件夹名与版本名同步（`versions/<名字>`），只允许英文、数字、`-`、`_`，输错就地提示且不会开始安装。安装完成后重命名文件夹、`<名字>.json`、`<名字>.jar`，并把 json 里的 `id` 一起改掉，隔离配置也跟着搬过去。实测：1.20.1 装成 `rgl-test`，目录、jar、json、`isolatedInstances` 全部一致。
2. **关闭启动器先询问**：点窗口关闭按钮弹选择框——「最小化到托盘」或「彻底关闭」，可勾「记住我的选择，下次不再询问」。选最小化时窗口收进托盘，托盘菜单有「显示主界面 / 彻底退出」，点图标即可还原；下载任务不会中断。
3. **启动游戏时**（设置 → 窗口）：保持不变 / 启动器最小化 / 彻底关闭启动器，启动成功后按选择处理窗口。
4. **关闭启动器时**（设置 → 窗口）：彻底关闭启动器 / 最小化启动器（托盘）；配合上面「点关闭按钮时先弹窗询问」开关使用（关掉询问就直接按这里的设置执行）。
5. **设置页拆成「下载」和「内容源」两栏**：
   - 「下载」栏：并发数滑杆 + 新增**文件下载**（http / https / 磁力链）。http(s) 先探测大小，大文件自动切片多通道并行（单文件最多 32 段，并发取启动器设置），下完合并并校验大小；磁力链走内置 BT 客户端（WebTorrent），节点越多越快。保存目录可自选，默认系统下载文件夹。所有进度都进左下角下载面板，展开能看到每个切片/连接走哪个源、实时速度。
   - 「内容源」栏：原版本/资源下载源选择，模组与整合包仍统一走 MCIM 镜像。
6. **关于栏两列**：关于里的项目列表改成左右两列（窄窗口自动退回一列），11 个项目一屏放得下。
7. **实测**：抽取测试用文件下载拉 75.8MB 的 `RGL-x64.exe`，多段并行 42 秒完成、字节数与发行版资产完全一致；磁力链用本地做种验证，元数据解析、落盘、完成回调均正常。

## 0.1.18：模组下载并行化，默认并发 80，所有下载都进左下角面板

1. **默认并发 32 → 80**：设置里的「下载并发数」默认值改成 80（滑杆上限仍是 128，下载器内部仍按 160 封顶）。老配置里留着 16 / 32 这两个历史默认值的会一次性抬到 80，用户手动调过的其它值不动。2. **模组下载改成并行**：以前 `installWithDependencies` 是「下主文件 → 解析前置 → 下前置 → 再解析」的一条链，十个模组就排队十次、每个文件一个连接。现在先把「主文件 + 全部 required 前置」一次性解析出来，再把所有文件丢给下载器并行拉；
3. **模组文件也能分段**：Modrinth 的文件以前调用 `downloadFile` 时没给体积，走的是单连接；现在带上 `fileSize` 和 `sha1`，大文件（光影、资源包型模组）自动切成多段同时下，合并后校验 SHA-1。CurseForge 单文件安装同理，forgecdn 的两个域名轮着试。
4. **所有下载都进左下角下载面板**：模组安装（Modrinth / CurseForge 链接 / CurseForge 文件）、启动器更新包下载原来只在各自页面转圈或压根没进度，现在都挂成任务，面板里能看到文件名、走的源、实时速度，展开还能看每条连接。整合包导入、实例修复、Fabric/Quilt 依赖、Forge/NeoForge 预取依赖库这些原本只有一行文字的，也把速度和连接明细一路透传上来了。
5. **实测**（全新目录、0.1.18）：
   - Fabric 1.21 实例里装 Iris：自动带出 Sodium 前置，日志「模组安装：2 个文件（新下 2 个）」，两个 jar 并行下完，面板显示「下载模组 x/y」。
   - 老配置 32 → 启动后自动变成 80（`launcher.json` 里已落盘）。

6. **Forge 安装器不再卡在 DownloadMojmaps 超时**：报错 `Forge 安装器执行失败 (code 1)`，堆栈是 `net.minecraftforge.installertools.DownloadMojmaps` → `java.net.ConnectException: Connection timed out`。Forge 这条 processor 没有 NeoForge 的 `--skipIfExists`，即使映射文件已经预置好，它仍然会去 Mojang 重下一遍，国内连不上就整装失败。现在映射预置成功后，安装器改用 `--offline` 运行：既不联网做连通性自检，也不会重抓映射，直接用磁盘上的文件；离线跑不通（老安装器不认这个参数）会自动退回联网模式，原逻辑不受影响。
   （安装器 jar 带 `FORGE.SF`/`FORGE.RSA` 签名，改 `install_profile.json` 会让它自检失败，所以走的是「离线运行原包」而不是改包。）

7. **下载器的三处稳定性修复**（抽测 1.16.5 / 1.20.1 时暴露）：
   - 分段大小改为「以官方 json 的 size 为准」：镜像有时会报错长度，按它切片必然合并大小不符（实测 1.20.1 出现 11.7MB/23MB）。
   - 同一目标文件加并发去重：原版和加载器同时装会抢同一个 `.part`/`.mp` 目录，合并出半截文件。
   - 分段和单线程都补了连接阶段硬超时 + 单文件总时限：以前某个源连上既不发数据也不断开时，安装会永久停在「下载中」。

8. **实测（0.1.18 复测）**：Forge 1.20.1-47.4.29、1.19.2-43.4.6、1.16.5-36.2.42、NeoForge 1.21.1-21.1.268 均为全新目录从零安装，全部一次成功；1.16.5 的 17.5MB 客户端 jar 10 段合并后 SHA-1 正确，2596 个资源文件落地，目录里没有残留 `.part`。

## 0.1.17：NeoForge/Forge 预置客户端映射，Fabric/Quilt 装完即依赖齐全

1. **故障**：整合包安装 NeoForge 21.1.268（MC 1.21.1）时，安装器在 `MERGE_MAPPING` 一步报 `Right does not exist: ...\libraries\net\minecraft\client\1.21.1-20240808.144430\client-1.21.1-20240808.144430-mappings.txt`。原因是前一步 `DOWNLOAD_MOJMAPS` 需要自己去 Mojang 抓客户端映射，国内这段链接经常连不上或中途断开，文件没落地，下一步就找不到右边的左合并对象。
2. **方案**：`prepareForgeInstaller` 不再是空实现。运行安装器前，从 `install_profile.json` 的 `data` 里找出 `[net.minecraft:client:<ver>:mappings@txt]`，换算成 `libraries/net/minecraft/client/<ver>/<ver>-mappings.txt`；文件不存在就用启动器自己的下载器（多镜像 + 分段 + SHA-1 校验）预置好。安装器该 processor 自带 `--skipIfExists`，看到文件已在就跳过联网下载。
3. **地址来源**：已安装的原版版本 json 的 `downloads.client_mappings` 优先；本地没有原版 json 时查 Mojang 版本清单拿到该版本 json。旧版 Forge（1.7.x/1.6.x）的 profile 里没有这个坐标，自动跳过，不影响老版本。
4. **实测**：全新目录安装 1.21.1 + NeoForge 21.1.268，映射 9.2MB 预置成功，安装器一次跑通，`neoforge-21.1.268` 版本 json、`libraries/net/neoforged/neoforge/21.1.268` 全部就位，日志无「任务失败」。
5. **顺带观察**：预置映射时有个镜像忽略 `Range` 把整个文件按段返回，导致分段合并大小不符（26.6MB/9.6MB），已自动回退单线程下载并校验通过——多通道的分段大小校验在这里起了作用。

6. **Fabric / Quilt 装完直接可启动**：以前这两个加载器只写 `versions/<id>/<id>.json`，profile 里的 `fabric-loader`、`intermediary`、`asm`、`mixin` 这些库一个都不下，要等启动时被「环境补全」抓一遍才进得去，用户看到的就是「装完启动提示缺依赖，补全一次才能开」。现在装完立刻按 profile 的 libraries 补齐（同一套多镜像 + 校验通道），启动前依赖就是齐的。



1. **抽测发现的漏网之鱼**：连续装 1.7.10 / 1.12.2 / 1.16.5 / 1.21 时，1.21 的 `minecraft/sounds/music/game/deeper.ogg`（16.5MB）两轮都没下完——它既不是 jar/zip，走的是单连接 + 断点续传，被单个源限速卡在 7.6MB。
2. **修复一**：≥10MB 的资源文件（大音频）也交给多通道分段——切成 10 段同时从不同镜像拉，合并后校验 SHA-1。实测这个 16.7MB 的文件 10 段一次过。
3. **修复二**：单文件时限按体积放大（`max(150s, 体积MB×22s)`，上限 600s），不再用统一的 150 秒把大文件永远卡在最后几 MB。
4. **实测结果**（同一次连续安装、同一网络）：
   - 1.7.10：资源 686/686，98.3 秒
   - 1.12.2：资源 1305/1305，33.9 秒
   - 1.16.5：资源 2615/2615，173.9 秒
   - 1.21（0.1.16 重测）：资源 3913/3913，187.2 秒，3890 个对象全齐、无残留 `.part`
5. 四个版本均为「完整实例 · 原版」，jar / json 齐全。

---

## 0.1.15：下载框可展开，逐条看「哪个文件 / 哪一段走哪个源、真实多快」

1. **现象**：进度条只有一个总速度和百分比，慢的时候完全看不出是哪个源在拖后腿、哪个文件卡住了。
2. **可展开**：点任务条的标题栏（左侧小三角）展开下载明细，再点一次收起；展开后窗口自动变宽，不挡着看内容。
3. **每条连接一行**：资源名（例如 `minecraft/sounds/music/game/calm1.ogg`，不再是 40 位哈希）、实际在用的源主机、这条连接的实时速度、已下 / 该连接总量。
4. **多通道分段也看得见**：客户端 jar、安装器这类走分段下载的文件，会显示成「1.21.jar · 段 3/10」，每段单独一行，能看到不同段分别落在哪个镜像上。
5. **按源汇总**：明细顶部有一排小胶囊（`mirror.hkmc.online 1.2 MB/s`、`bmclapi2.bangbang93.com 0.3 MB/s`），哪个镜像在真干活一眼就能看出来。
6. **数据来源就是下载器本身**：每条连接按 250ms 采一次字节差算实时速度再平滑，600ms 推一次界面，不是估算值。
7. 资源、库、安装器全部实现；模组相关部分本轮仍未改动。

---

## 0.1.14：多镜像同时下载 + 断点续传，资源再也不会卡在最后几个文件

1. **现象**：设了 32 路并发还是慢，同一台机器上 HMCL 明显更快；偶尔还会卡在「资源 3890/3913」不动，或者某个 20MB 的音频下一个晚上。
2. **实测结论（本机兰州联通/电信，2026-12-10 多次对比）**：单机对单个源的吞吐大概只有 1MB/s 上下，加并发到 128、256 也上不去（是按 IP 限速，不是按连接）；而不同源之间是独立的——HKMC 约 1.1MB/s、Mojang 官方约 1.1MB/s、BMCLAPI 0.2MB/s。所以想快，**只能让多个源同时干活**。
3. **新增镜像**：除 BMCLAPI 外接入 HKMC 光速镜像（`mirror.hkmc.online`，assets / maven / manifest 兼容 BMCLAPI 规则）和 FastMinecraftMirror（按子域映射 launchermeta/piston-data/libraries/resources/forge/fabric）。设置里显示为「自动镜像（BMCLAPI / HKMC / FastMirror 按实测速度选）」，不需要用户手动挑。
4. **小文件按速度分摊**：以前每个文件都先问最快的那个源，等于把所有流量压在一个源上（上限 1MB/s）。现在按各源实测速度算权重轮转，三个源同时分着拉，聚合吞吐大约是单个源的 2~3 倍。
5. **大文件多通道分段**：客户端 jar、安装器、库这类压缩包切成多段，**按段错开分配到不同镜像**同时下；某一段在某个源上失败或限流，这一段自动换下一个源重下，合并后再校验（大小 + SHA-1 + zip 完整性）。段文件落盘，换源时从已下到的位置续传。
6. **单文件改断点续传**：以前单文件用「总时长 60 秒」超时，20MB 的文件在 0.2MB/s 的源上永远下不完，到点就从头再来。现在改成「30 秒没有新数据才算卡死」，并用 Range 从 `.part` 已下到的位置继续。
7. **几个会卡死安装的坑（本轮实测踩到并修掉）**：`res.arrayBuffer()` 读探测数据时没有超时（源给完响应头就不给数据 → 无限等待）；分段流被 abort 后旧连接还在往同一个文件追加（合并后大小偏大）；更隐蔽的一个——某个源「能连上、十几秒才给 1KB」，文件大小一直在变，`30 秒无新数据` 永远触发不了，安装就停在 `资源 3909/3913 · 1KB/s` 一动不动。现在给每次尝试加了硬时限和**慢速换源**（12 秒后平均速度仍低于 20KB/s 就掐掉换下一个源），单个文件 150 秒上限，整段资源还有总量兜底。
8. **最后一轮统一补齐**：第一轮跑完后，凡是没有下到或校验没过的一律**换源再拉一遍**（大文件重新分段、缺失的从小文件队列重排），镜像都不行时落到官方源；仍然失败的记数并提示「安装完成（N 个资源文件没下到，游戏仍可启动）」，不会挂住。
9. **进度与日志**：日志新增 `客户端与依赖库：73 个 / 8.5s`、`资源文件：3913/3913 个 / 300s`、`下载源测速：host KB/s / ...`、`N 个文件第一轮没下到，换源重试`，慢在哪一段一眼能看到。
10. **实测**：1.21 原版全新安装 assets 3913 个 / 771MB 完成，聚合吞吐 2.4~3.7MB/s（同一时段单个源约 1MB/s），资源阶段约 5 分钟；重复安装（已缓存）资源校验 13 秒。

> 说明：模组（Modrinth / CurseForge / MCIM）这部分本轮未改动。

---

## 0.1.13：下载提速（并发真的生效了）+ 新版本不再被 429 限流打死

1. **现象**：下载很慢，同样的整合包 HMCL 快好几倍；26.3 还会报 `HTTP 429`。
2. **根因一（慢）**：设置里的「下载并发数」只在界面里存着，下载器根本没用它——资源小文件一直只开 16 路，而这类文件瓶颈全在往返延迟上。改成真正生效，默认 32 路。
3. **根因二（慢）**：始终优先走 bmclapi。镜像抽风时并不是报错，而是「能连上、几乎不给数据」（实测同一批资源：镜像 0.03MB/s，官方 1.39MB/s），代码只看状态码，发现不了。
4. **修复**：下载器按实测速度给每个源打分（镜像 / 官方各自统计吞吐与失败次数），开跑前先用两个小文件各测一段做预热，谁快先用谁；某个源一直不给数据就自动让位，不需要用户手动切源。
5. **根因三（429）**：镜像 429 被当成「镜像坏了」整站熔断 600 秒，流量全压官方源，官方也 429，整次安装失败。现在 429 不算镜像故障（只有 403/5xx 算），冷却从 600 秒降到 90 秒，分段并发遇到 429 减半（下限 4）、30 秒不限流后自动回升。
6. **进度条加实时速度**：安装时直接显示 `资源 432/3913 · 46.5 MB/s`，慢不慢一眼能看出来。
7. **实测**：1.20.1 原版完整安装通过（assets 624MB 约 1.5 分钟）；1.21 实测峰值 46.5MB/s；26.3 原版完整安装通过；1.7.2 / 1.4.2 + Forge 回归通过。

## 0.1.12：1.5.2 及更早的 Forge（jar mod）也能装

1. **现象**：1.4.2 报 `HTTP 404 ... 1.4.2-6.0.1.355/forge-1.4.2-6.0.1.355-installer.jar`。
2. **根因**：1.5.2 及更早的 Forge 压根没有「加载器 + 安装器」这套东西。1.4.x 的 maven 里只有 `-universal.zip` 和 `-src.zip`（连 installer.jar 都没有），1.5.2 虽有 installer，但它只是把 universal 类合并进 minecraft.jar 的图形外壳。
3. **修复**：这条线改走 jar mod 安装——取安装器里的 universal jar 或直接下 `-universal.zip`，把类合并进原版客户端 jar（两边都丢掉 META-INF），再写一份完整版本 json；实例标记 `__forgeJarMod`，列表里能正确显示 `Forge 6.0.1.355`。
4. **分界**：`1.x (x<=5)` 走 jar mod；1.6+ 仍走安装器 / install_profile 离线安装（1.6.2、1.6.4 已验证）。
5. **实测**：1.4.2 + 6.0.1.355、1.5.2 + 7.8.1.738、1.6.2 + 9.10.1.871 均安装成功；合并后的 jar 含 `cpw/mods/fml` 与 `net/minecraftforge` 类、META-INF 已清理。

---
## 0.1.11：老版本 Forge 全区间安装修复（1.6.4 / 1.7.2 / 1.9 / 1.10 / 1.20.1）

1. **安装器地址按 maven 版本表解析**：1.6.4 / 1.7.2 / 1.7.10 / 1.9 / 1.10 在 maven 里的目录名多带一段后缀（`-mc172`、`-1.9.0`、`-1.10.0`、`-1.7.10`），以前一律拼 `mc-forge` 导致 404。现在先读 `maven-metadata.xml` 精确匹配版本串，再实测探测文件是否存在，把命中的排在前面，其余拼法留兜底。
2. **1.6.4 改走离线安装**：这一代安装器的 `install_profile.json` 里 `versionInfo` 没有 `inheritsFrom`，被判成“非老版安装器”后去跑 `--installClient`，报 `UnrecognizedOptionException`。现在用 `install.minecraft` 补基础版本，直接按 install_profile 落盘，不再执行安装器。
3. **Mojang CDN 429 退避**：客户端 jar 被限流时不再整批失败，退避 4/8/12 秒单独重试该文件；单文件下载对 429 的等待从 0.5s 提到 2s 起步。
4. **老版本 Forge 实例识别**：`cpw.mods.fml` 时代的实例能从库里认出加载器与版本，不再显示成“原版”。
5. **实测**：1.7.2 + 10.12.2.1161、1.9 + 12.16.1.1938、1.6.4 + 9.11.1.1345、1.10 + 12.18.0.2000、1.20.1 + 47.2.0 全部安装成功并摊平为完整实例。

---
## 第三十八轮：修复「执行安装器」失败（A problem installing was detected）

1. **现象**：安装/导入整合包时，安装器下载完成、依赖也预取成功，但安装器执行 1~2 秒就退出，输出只有 `A problem installing was detected, install cannot continue`。
2. **排查**：同目录、同 Java、同网络，用**原版** Forge 安装器跑 1.19.2-43.4.6 → 54 秒安装成功；换回启动器改写过的安装器 → 1.4 秒必失败。差异只在「安装器文件被改过」。
3. **根因**：`prepareForgeInstaller` 为了复用本地 Mozang 映射文件，会重写安装器里的 `install_profile.json`，给 `DOWNLOAD_MOJMAPS` 追加 `--skipIfExists`。1.19.x 的 installertools 不接受这个参数，processor 直接抛错。中间还发现用 AdmZip 原地 `updateFile/writeZip` 重写的安装器同样不可用（Java 读 `data/` 条目出错），所以这条路彻底放弃。
4. **修复**：不再修改安装器文件，`prepareForgeInstaller` 变成直通；映射交给安装器自行下载（runInstaller 本来就强制 IPv4、关 keep-alive、网络失败自动重试）。依赖库仍由 `prefetchInstallerLibraries` 并发预取。
5. **兜底**：安装器若仍是秒退（<12s 且输出含该错误），判定为旧版本遗留的坏缓存，自动删掉重下一次再跑。
6. **实测**：1.19.2 + Forge 43.4.6 → 预取 66/66 → 安装器 29 秒完成 → 摊平 `1.19.2-forge-43.4.6`，版本页显示「完整实例」。

---

## 第三十七轮：修复安装/导入卡在「下载加载器」

1. **现象**：所有安装和整合包导入都在「下载 XXX 安装器」一步失败，错误是 `TypeError: fetch failed`。
2. **根因**：`mirrorUrl()` 在镜像被判定限流（冷却 600s）后直接返回官方地址，`sourceCandidates` 的候选列表就只剩官方源。`maven.minecraftforge.net`、`maven.neoforged.net` 在国内经常整段连不上，于是必然失败。日志里能直接看到：所有重试都打在 `https://maven.minecraftforge.net/...installer.jar`，一个镜像地址都没有。
3. **修复**：新增 `sourceCandidates()`（`http.ts`），任何地址都同时保留镜像与官方两个候选；冷却期只把官方排前面，绝不丢弃镜像。`fetchJson` / `fetchText` / 批量下载器 / 单文件下载全部改用它。
4. **附带修复**：新版 Forge 安装器清单里不少库是 `url: ""` + `downloads.artifact.url: ""`，直接拼接会得到空地址（`Failed to parse URL from`），现在统一回落到官方 maven；`prefetchInstallerLibraries` 单条失败不再中断整批。
5. **实测**（隔离目录、真实安装 26.2 + Forge 65.1.7）：安装器 7.5MB / 8 段下载完成 → 预取 55/55 依赖库 → 安装器执行 → 摊平为 `26.2-forge-65.1.7` 完整实例。过程中镜像确实触发过「限流/错误，600s 内改为直连官方源」，但安装器与依赖仍然全部下成，证明候选列表不再被冷却掐断。

---

## 第三十六轮：一步更新到最新版本

1. **问题**：更新检查原先按「发布时间」取列表第一条，补发旧版本或一天内连发多个版本时，用户会先被提示到中间版本，等于一次只跳一个小版本。
2. **改成按版本号挑最高**：新增 `pickLatestRelease()`，过滤没有版本号 tag 的发行版、优先取带 `.exe` 资产的，逐个用 `compareVersion` 比大小取最大者；发布时间只在版本号相同时才起作用。任意旧版本（实测 0.1.1）打开就提示最新版本，一次下载覆盖完成。
3. **缓存不再挡住新版本**：当天缓存里的「最新」如果已经被本地版本追上，就再请求一次；避免「今天已经检查过」导致新发的版本要等第二天才看到。每天首次启动仍然只发一次请求。
4. **实测**：0.1.8 搭配临时 0.1.9 发行版，日志 `更新检查：当前 0.1.8 / 最新 0.1.9`；把缓存伪造成 0.1.5 后重启，日志出现「更新缓存落后于当前版本（缓存 0.1.5 / 本地 0.1.8），重新检查」并拉到 0.1.9；0.1.1 旧包直接提示 0.1.9。临时发行版验证后已删除。

---

## 第三十五轮：更新提速（去掉 ping 等待）

1. **问题**：上一轮的替换脚本用批处理逐次 `copy /y`，失败就 `ping -n 2 127.0.0.1` 等一秒，最坏要空转 90 次（约 90 秒）。用户反馈「下载完还一直 ping，很久才更新」。
2. **新做法**：下载好的新版本 exe 自己当更新助手——用它启动一个无窗口实例（`--apply-update <目标路径>`，配独立 `--user-data-dir` 避免单实例锁冲突），每 150ms 尝试覆盖一次，成功后立刻拉起目标并退出。
3. **结果**：不再有批处理、不再有 ping 刷屏；实测下载完成后助手接管，`replaced after 0 tries` 直接覆盖成功，旧进程退出到新窗口出现只差一次便携版解压。
4. **收尾**：启动时清掉上一轮留下的下载包、助手临时配置目录（`update/rgl-launcher`、`helper-profile`），只保留 `apply-update.log` 方便排查。

---
## 第三十四轮：打包命名、更新提示与旧文件清理

1. **同版本不打扰**：每天第一次启动的自动检查只在「仓库版本比本地新」时弹窗（`compareVersion(latest, current) > 0`），版本号相同或本地更新时静默跳过；手动检查仍会给出结果。
2. **打包名去掉版本号**：`electron-builder.yml` 的 `artifactName` 改为 `RGL-${arch}.${ext}`，产物统一是 `RGL-x64.exe`，下载地址固定不变，不需要每次换代改文档。
3. **更新后清理旧启动器**：覆盖成功后清掉同目录里形如 `RGL-<版本>-<架构>.exe` 的旧文件；启动时也会再扫一遍（`cleanupOldLaunchers()`），把上次没删掉的补删。
4. **沿用用户改过的名字**：替换的目标就是 `PORTABLE_EXECUTABLE_FILE`，改过名的启动器原地覆盖同名文件，新版本继续叫那个名字，不会多出一份 `RGL-x64.exe`。
5. **中文文件名**：批处理按本地代码页解析，直接写 UTF-8 会在中文路径上生成乱码副本，改为按 GBK(936) 写盘，实测 `我的启动器.exe` 更新后名字不变、字节与版本都对。
6. **实测**：0.1.5（改名为 `我的启动器.exe`，同目录放一个 `RGL-0.1.1-x64.exe` 假旧文件）→ 更新到仓库新版后，名字保留、旧版本文件被删除、旧进程退出后新进程自动启动。

---
## 第三十三轮：更新改成覆盖当前文件并自动重启

1. **一键更新**：更新弹窗从「去下载（开浏览器）」改成「立即更新」——主进程把发行版里的 exe 下到 `<配置目录>/update/`，边下边通过 `update:progress` 回报进度（弹窗里显示百分比和已下载/总大小），下完再用批处理脚本在启动器退出后覆盖、重启。
2. **覆盖的是真实份**：electron-builder 的 portable 版运行时 `process.execPath` 指向临时解压目录里的副本，直接覆盖会白改，所以改成优先取 `PORTABLE_EXECUTABLE_FILE`（用户双击的那个 exe），日志里会打印这两个路径。
3. **替换脚本**：`apply-update.cmd` 逐秒重试 `copy /y`（最多 90 次），成功后 `start` 新 exe、删掉下载包并自删；失败保留旧版本照常启动，过程写 `update/apply-update.log`。
4. **安全门**：只在 `app.isPackaged` 且平台为 Windows 时自动替换（其他平台回退为打开发行版页面）；仓库版本不比本地新时拒绝覆盖，不会降级。
5. **缓存修正**：当天缓存里的 `hasUpdate` 现在按实际 `app.getVersion()` 重算，覆盖升级后不会残留「有新版本」。
6. 实测：用 0.1.1 的便携包（含本轮代码）放在 `E:\RGL\.updtest`，启动 → 弹出「发现新版本 0.1.2」→ 点「立即更新」→ 下载 75.8 MB → 脚本覆盖 `.updtest\RGL-test.exe` → 自动拉起，文件版本变成 0.1.2、`apply-update.log` 记录 `replaced`，验证了覆盖目标与重启链路。
7. 版本号 0.1.2，已发布 Gitee 发行版 v0.1.2。截图：`docs/ui-round33-update-dialog.png`、`docs/ui-round33-settings-updated.png`。
多平台 Minecraft 启动器，**手柄优先**设计：不接键鼠也能完成「选版本 → 选账号 → 启动」的全流程。

技术栈：Electron 33 + React 18 + TypeScript + Vite（`electron-vite`），桌面端覆盖 Windows / macOS / Linux。

## 第二十六轮：改名 / 拖入整合包 / 三页 UI 对齐

**产品名**：RGL = Rastar Group Launcher，界面上不再出现「RGL Launcher」这种重复写法。侧栏品牌区、窗口标题、`index.html`、加载提示、首页欢迎语、`package.json` 描述统一为 `Rastar Group Launcher`（侧栏一行放得下，12.5px 单行省略）；`electron-builder.yml` 的 `productName` 收成 `RGL`，exe 产物名仍是 `RGL-<version>-<arch>.exe`，便携配置目录 `rgl-launcher` 不受影响。

**拖入整合包即导入**：首页 / 版本管理 / 整合包三页，把 `.mrpack` / `.zip` 拖进窗口就会出现「松开即可导入整合包」遮罩；松手后走新 IPC `modpacks:probe-archive`（按磁盘路径识别，不弹对话框），声明了版本的整合包直接开始导入，没声明版本的弹出「实例名 / MC 版本 / 加载器 / 加载器版本」补全框。其余页面拖入会提示去哪儿放，其他扩展名（`.jar`、`.rar`、文件夹等）直接 toast 报「不支持」。Electron 33 已删掉 `File.path`，路径统一走 preload 的 `webUtils.getPathForFile()`；任何页面都会拦掉 drop 默认行为，避免窗口被导航到本地文件。

**三页 UI 对齐**：
- 全局 `.card + .card { margin-top: 14px }` 之前会命中栅格里的卡片，把第 2、3 张卡整体往下顶 14px——这是账号页标题错位、首页三卡基线不齐的根因。现在只对栅格外的相邻卡片生效（`.grid > .card + .card` 归零）。
- 首页 hero 的账号块 / 版本下拉 / 内存条统一 48px 高（`.hero-chip` / `.hero-select`）；三张统计卡改成 `.stat-card` 纵向弹性布局，标题→数值→说明→按钮四行固定节奏，按钮贴底。
- 账号页三卡 `.account-card` 纵向布局，标题同基线、首行表单对齐，操作按钮用 `.account-foot` 贴到卡片底部。
- 运行环境「下载 Java 运行时」从 `grid auto`（列宽不齐、按钮压字）改成 `.java-rt-grid` 固定 4 列（1220px 以下 3 列、940px 以下 2 列），卡片 `.rt-card` 等高、按钮绝对定位在右上、文案右侧留 76px 并最多两行。

**调试钩子**：`RGL_SHOT_EVAL` 可在截图前执行任意渲染层 JS 并打日志（本轮用它验证 `modpacks:probe-archive` 的各种返回值与拖拽遮罩）。

![首页](docs/ui-home.png)

## 功能与需求对照

| 需求 | 实现情况 | 代码位置 |
| --- | --- | --- |
| 多平台 | Windows / macOS / Linux 同一套代码；路径、分隔符、Java 可执行文件按平台适配；`electron-builder` 输出 nsis / dmg / AppImage+deb | `src/main/paths.ts`、`electron-builder.yml` |
| 手柄原生支持 | Gamepad API（XInput、DualSense、DualShock、Switch Pro、Steam Deck）+ 可选 `node-hid` 原生层（HID 枚举、GIP 指令解析、原始报文读取）；四向空间导航、弹窗焦点陷阱、按协议族切换的按键图标提示、死区与重复延迟可调、震动反馈 | `src/renderer/gamepad/*`、`src/renderer/components/PadHints.tsx`、`src/main/core/gamepad-hid.ts` |
| 微软账号登录 | 两条路径：① 内嵌窗口经典 Live 授权（内置应用，开箱可用）② 设备码流程（填自建 Azure Client ID 时使用）；均走 MS Token → Xbox Live → XSTS → Minecraft Services → 档案，支持 refresh token 自动续期 | `src/main/core/auth/microsoft.ts`、`microsoft-live.ts` |
| 离线账号 | `UUID.nameUUIDFromBytes("OfflinePlayer:"+name)` 完全对齐原版离线 UUID | `src/main/core/auth/offline.ts` |
| 外部登录 | Yggdrasil / authlib-injector（LittleSkin、Blessing Skin 等），启动时 `-javaagent` 注入 + 服务器探测 + 令牌刷新 | `src/main/core/auth/yggdrasil.ts` |
| 游戏版本下载 | Mojang 版本清单 → 版本 JSON → 客户端 jar / 库 / natives / 资源索引 / 资源对象 / log4j 配置；SHA1 全量校验、并发下载、失败重试与官方源回退 | `src/main/core/install/vanilla.ts`、`core/downloader.ts` |
| 模组加载器安装 | Fabric / Quilt 走 Meta profile（秒级）；Forge / NeoForge 用官方 installer 执行 `--installClient`，但依赖库先由启动器并发预取（镜像 + 校验），installer 只跑 processor | `src/main/core/install/loaders.ts` |
| 安装流水线（二级选项） | 选完 MC 版本进入**第二级页面**：**原版为默认项**（顶部独立卡片，带「默认」徽标与安装按钮，进入页面焦点即落此按钮），下方「额外内容」只列 Forge / NeoForge / Fabric / Quilt / OptiFine，点开行内是该加载器的版本胶囊，点一个即开装——可只装原版，也可任叠加一个加载器或 OptiFine | `src/renderer/pages/Versions.tsx` |
| OptiFine 安装 | 版本列表来自 BMCLAPI；静默调用官方安装器 `java -DQUIET=true -cp <jar> optifine.Installer`（走临时 HOME + Windows 目录联接指向真实 `.minecraft`，装完安全拆除联接），产出版本自动识别为 `optifine` 并带 `--tweakClass optifine.OptiTweaker` | `src/main/core/install/optifine.ts` |
| 版本隔离（完整实例） | 每个版本可单独开关隔离：开启后 `mods/saves/config/resourcepacks/options.txt` 与 jar/json 同处 `<gameDir>/versions/<版本>` 一个完整文件夹，启动时 `--gameDir` 指向它；可把内容目录指到任意位置；设置页可设「新装版本默认隔离」；旧的 `instances/` 目录启动时自动并入 | `src/main/core/instance.ts` |
| 整合包下载与安装 | Modrinth `.mrpack`（index + overrides）；CurseForge `.zip` **无需 API Key**（cfwidget + ForgeCDN 直链，装全 manifest 文件）；每个整合包自动建立独立实例目录 | `src/main/core/modpack.ts`、`curseforge.ts` |
| 模组下载 | **统一搜索页**：一个搜索框 + 来源（Modrinth/CurseForge）+ 标签 + 排序 + 版本 + 加载器五类筛选，两源结果合并去重，每行带来源徽标；详情弹窗列出可安装文件，Modrinth 一键安装并递归安装 required 前置，CurseForge 走 MCIM 镜像 API 取文件、ForgeCDN 直链下载；仍保留「链接安装」粘贴 CurseForge 链接/ID | `src/main/core/pack-search.ts`、`src/renderer/pages/Mods.tsx` |
| 模组管理 | 扫描 `.jar` / `.jar.disabled`，解析 `fabric.mod.json`、`quilt.mod.json`、`mods.toml`/`neoforge.mods.toml`、`mcmod.info`，读取名称/版本/作者/图标；启用禁用、删除、打开目录 | `src/main/core/mods.ts` |
| 存档管理 | 读取 `level.dat`（自研 NBT 解析器）得到世界名/版本/游戏模式/作弊/最后游玩时间；备份为 zip、删除、打开目录 | `src/main/core/saves.ts`、`core/nbt.ts` |
| Java 下载管理 | 扫描系统 Java（JAVA_HOME、常见安装目录、托管目录）并探测版本/架构/供应商；Adoptium API 下载 Temurin JRE 并解压托管；按版本 JSON 的 `javaVersion.majorVersion` 自动匹配 | `src/main/core/java.ts` |
| 启动 | classpath / natives 解压 / 规则求值 / 参数模板替换 / 内存与 GC 参数 / 日志流式回传 / 进程结束清理；支持服务器直连与窗口尺寸 | `src/main/core/launch.ts` |

## 快速开始

```bash
npm install          # 国内网络可加 ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
npm run dev          # 开发模式（热更新）
npm run build        # 编译到 out/
npm start            # 以生产产物启动
npm run dist:win     # 打包 Windows 安装包（另见 dist:mac / dist:linux）
```

要求：Node.js ≥ 20。游戏本体运行需要本机有对应 Java，启动器「运行环境」页可一键下载。

### 命令行模式（脚本 / CI，无窗口）

```bash
npx electron . --install 1.20.1 --dir D:\mc            # 安装原版
npx electron . --install-loader 1.20.1 fabric 0.16.9 --dir D:\mc
npx electron . --prefetch-forge 1.20.1 47.2.0 --dir D:\mc   # 只测试安装器依赖预取
npx electron . --install-mod YL57xq9U 1.20.1 fabric --dir D:\mc  # 装模组 + 递归前置
npx electron . --install-curse 876781 1.20.1 --dir D:\mc   # CurseForge 整合包（无需 Key）
npx electron . --install-optifine 1.8.9 HD_U H5 --dir D:\mc  # OptiFine 静默安装
npx electron . --set-isolated 1.8.9 1                    # 开/关版本隔离（1 开 / 0 关）
npx electron . --isolation-info 1.8.9                    # 打印隔离状态与内容目录
npx electron . --flatten 1.8.9-forge-…                   # 把某个继承版本摊平成单文件夹实例
npx electron . --flatten-all --dir D:\mc                 # 批量摊平（启动时也会自动跑一次）
npx electron . --dry-launch 1.20.1 --dir D:\mc         # 只打印启动命令，不启动
```

## 架构

```
src/
├─ main/                     主进程
│  ├─ index.ts               窗口 / CLI 模式 / 生命周期
│  ├─ ipc.ts                 全部 IPC 通道（typed invoke + 进度事件）
│  ├─ store.ts               设置与账号持久化（原子写）
│  ├─ paths.ts               .minecraft 目录约定
│  └─ core/
│     ├─ http.ts             镜像改写（BMCLAPI）、带重试的 JSON 请求
│     ├─ downloader.ts       并发下载器：SHA1 校验、镜像回退、原子落盘
│     ├─ version-json.ts     版本 JSON 类型、inheritsFrom 合并、rule 求值、库名解析
│     ├─ install/            vanilla / loaders / optifine / 安装编排
│     ├─ launch.ts           启动参数组装与进程管理
│     ├─ auth/               microsoft / offline / yggdrasil
│     ├─ mods.ts             模组元数据解析
│     ├─ modrinth.ts         Modrinth API + 依赖递归安装
│     ├─ curseforge.ts       CurseForge（cfwidget + ForgeCDN，无需 Key）
│     ├─ modpack.ts          mrpack / CurseForge 整合包
│     ├─ saves.ts + nbt.ts   存档与 NBT
│     ├─ java.ts             Java 探测与 Temurin 下载
│     └─ gamepad-hid.ts      原生 HID 层（可选依赖）
├─ preload/index.ts          contextBridge 暴露的强类型 API
├─ shared/types.ts           主进程 / 渲染进程共享类型
└─ renderer/                 React 界面
   ├─ gamepad/               手柄服务、协议映射、空间导航
   ├─ components/            侧边栏、通用控件、浮层、手柄按键提示
   └─ pages/                 首页 / 版本 / 模组 / 整合包 / 存档 / 账号 / Java / 手柄 / 设置
```

安全模型：`contextIsolation: true`、`nodeIntegration: false`，渲染进程只能通过 preload 暴露的白名单方法访问文件系统与网络。CSP 限制脚本来源。

## 手柄协议说明

| 协议 / 设备 | 接入方式 | 说明 |
| --- | --- | --- |
| XInput（Xbox 360 / One / Series） | Gamepad API（Chromium 内置 XInput） | 标准映射，`mapping === "standard"` |
| GIP（Xbox 私有 USB 协议） | 系统驱动转为 XInput；`node-hid` 可读原始报文 | `GIP_COMMANDS` 提供指令名映射，便于扩展自定义驱动 |
| HID 通用手柄 | `node-hid` 枚举 + Gamepad API | 无标准映射的设备走 `GENERIC` 布局经验映射 |
| Switch Pro / Joy-Con | 蓝牙标准映射 | A/B、X/Y 按物理位置校正（下方键=确认） |
| DualShock 4 / DualSense | 标准映射 | 支持震动（`vibrationActuator`） |
| Steam Deck | 呈现为 XInput 或 DualSense | 关闭 Steam Input 时为原生 XInput |

手柄操作：十字键 / 左摇杆移动焦点，**A 确认**、**B 返回**（有弹窗时先关弹窗并把焦点还给原位置）、**LB/RB 切页**、**Start 随时跳回侧边栏**。焦点系统基于元素几何做四向寻路并自动滚动；弹窗打开后焦点被限制在最上层弹窗内（背景页面不可达），到边界会环回，不会「丢焦点」。

**A 键能真正「点进去」**：卡片、列表行这类 `div` 在聚焦前会自动补 `tabindex=-1`（否则浏览器里 `focus()` 是空操作，A 键自然无从触发）；按钮、开关直接执行点击。

**滑杆 / 下拉框 / 数字框**：A 进入"调节态"（出现绿色粗描边 + 底部提示条），此时 ←/→ 改值、↑/↓ 也改值，不再移动焦点；再按 **A 完成**、**B 取消**。鼠标点击或切页会自动退出调节态。

**手柄测试模式**（「手柄」页开关）：开启后所有按键只更新按键/摇杆显示，不移动焦点、不切页、不会误触其它选项，按 **B** 退出；离开该页也会自动解除。

连接手柄后，侧边栏底部、右下角图例、每个弹窗的标题栏与底部都会显示实际按键图标；图标按协议族切换：Xbox / XInput 显示 A / B / LB / RB / ☰，PlayStation 显示 ✕ / ○ / L1 / R1 / OPT，Switch 显示 A / B / L / R / +。弹窗打开时焦点会自动落在第一个「安装 / 确定」类按钮上，A 一下就能执行。

![弹窗内的按键提示](docs/ui-modal-pad.png)

## 下载源

- 默认使用 **BMCLAPI** 镜像（`libraries` / `assets` / `versions` / Forge maven 等自动改写），失败自动回退 Mojang 官方源。
- 设置页可切换为纯官方源，或调整并发数。

## 第三轮：版本隔离 / 二级安装 / 手柄弹窗

### 1. 版本隔离（图形化）

「版本管理 → 已安装」每行右侧多出**隔离开关**与**内容目录**按钮：

- 打开隔离：该版本变成**完整实例**——`mods/`、`saves/`、`config/`、`resourcepacks/`、`options.txt` 与 `<版本>.json` 同处 `<gameDir>/versions/<版本名>` 一个文件夹，行内直接显示真实路径并打上「已隔离」标记；启动时的 `cwd` 与 `--gameDir` 一并切换（`launch.ts` 用 `contentDirFor()` 解析）。删版本会连同存档/模组一起删，界面有提示。
- 点「内容目录」可把内容目录指到任意位置（例如把整合包实例放在另一个磁盘），再次点开可改回隔离默认目录。
- 关闭隔离会把 `mods/saves/config/...` 搬回全局 `.minecraft`（版本 json/jar 留在 `versions`），不会让存档「凭空消失」；旧版本遗留的 `instances/<版本>` 在启动时自动并入 `versions/<版本>`。
- 装了加载器后不会出现「两个版本」：实例目录里的 `<版本>.json` 是解算完成的完整 json（不带 inheritsFrom），`<版本>.jar` 也在这一个文件夹里；原版作为基础版本被合并后从 `versions` 里删掉（PCL2-CE 同款结构）。若基础版本还被别的版本引用，会保留它，只在列表底部折叠展示。
- 设置页新增「新安装的版本默认开启隔离」，安装完成后按 `applyIsolationDefault()` 自动落地。

![版本隔离](docs/ui-instance-model.png)

### 2. 加载器 / OptiFine 二级安装选项

安装流程拆成两级：**选 MC 版本**（网格 + 搜索 + 正式版/快照筛选）→ **选要加装的内容**。

第二级页面**默认项是原版**：顶部返回箭头 + 版本名，紧接着一张带「默认」徽标的原版卡片（状态 + 「安装原版 / 重新安装」按钮，手柄进入该页时焦点直接落在这个按钮上，A 一下就开始装）。下面才是「额外内容 · 可选 · 不选就只装原版」：`Forge / NeoForge / Fabric / Quilt / OptiFine` 五行，右侧是「可以添加」或「已安装 <版本>」+ 箭头；点开行内展示可选版本胶囊，点一下就开始安装。原版与任何加载器、OptiFine 都是**可选可不选**的关系，只装原版也成立。

- Forge 版本列表优先读 BMCLAPI（`/forge/minecraft/<mc>`，1.20.1 有 138 个构建），失败回退官方 promotions；只把最新构建标「推荐」。
- OptiFine 走官方静默安装器，装完多出一个 `<mc>-OptiFine_<type>_<patch>` 版本，并在列表里被识别成 `OptiFine`（不再显示 UNKNOWN）。

![选择 Forge 版本](docs/ui-install-addons.png)

![选择 OptiFine 版本](docs/ui-install-optifine.png)

### 3. 手柄操作二级菜单 + 按键图标

- **A 键可点进任意卡片**：`div` 焦点前自动补 `tabindex=-1`，修掉「能选中、按 A 没反应」的问题（版本卡片、加载器行、模组结果都能进）。
- **滑杆/下拉可改值**：A 进入调节态（绿框 + 底部提示），←/→ 改值，A 完成 / B 取消；内存、死区、重复延迟、版本下拉全部适用。
- **弹窗自动落到按钮**：打开弹窗后焦点直接落在第一个「安装 / 确定」按钮上，A 一下执行。
- **手柄测试模式**：「手柄」页开关，开启后按键只更新显示、不操作界面（不会误跳页面），B 退出。
- **弹窗焦点陷阱**：`focusables()` 只在最上层 `.overlay` 内取元素，到边界环回；B/Esc 只由最上层弹窗响应，关闭后焦点归还。
- **Start 键**随时跳回侧边栏导航。
- **按键图标提示**：`PadHints` 按 `layout.family` 渲染 A/B/LB/RB/☰ 或 ✕/○/L1/R1/OPT 或 A/B/L/R/+，出现在侧边栏底部、右下角常驻图例、以及每个弹窗的标题栏和底部。

![手柄按键图标](docs/ui-pad-hints.png)

## 第四轮：装完不显示 / 启动崩溃

| 症状 | 根因 | 修法 |
| --- | --- | --- |
| 启动直接闪退，日志 `Error: VM option 'G1NewSizePercent' is experimental… Program will exit (code 1)` | JDK 21+ 里 `G1NewSizePercent / G1ReservePercent / G1HeapRegionSize` 是实验参数，必须由 `-XX:+UnlockExperimentalVMOptions` 提前开启；启动器自己补了这几个参数却没补 unlock | 只保留 `-XX:+UseG1GC`，去掉这几个实验性调参（官方启动器本身也不带），换任何 JDK 都不会再崩 |
| 安装「失败」，但 `versions/26.3/` 下已有 jar/json，界面里看不到版本，必须重启才有 | ① 资源文件走 BMCLAPI 时偶发 `fetch failed`，被当成致命错误整包失败；② 前端只在任务 `done` 时刷新版本列表，失败路径不刷新 | ① 资源对象改用官方 `resources.download.minecraft.net` 地址交给 `mirrorUrl()` 转镜像，镜像失败自动回退官方；资源标 `optional`，个别缺失只提示「N 个资源文件没下到，游戏仍可启动」，不再整包失败；② 任务失败也刷新版本列表，且每次回到「已安装」都会重新扫盘 |
| Forge 安装报 `Invalid or corrupt jarfile` / `ADM-ZIP: Invalid CEN header` | 镜像返回了**大小相同但内容损坏**的安装器（本地文件 8002520 字节，SHA1 与官方不一致、zip 目录项为 0），安装器缓存又只判断「文件存在」 | 下载统一校验 `content-length` + jar/zip 头；缓存先用 `AdmZip` 验完整性，坏了就删掉重下；下载时读 maven 的 `.sha1` 校验，失败自动换源重试 2 轮 |

实测：26.3 原版与 26.3-forge-66.1.9 均用 JDK 25 正常启动（进程稳定运行 40s+ 未退出），Forge 66.1.9 全流程安装成功，版本列表装完立即出现。

![已安装版本](docs/ui-versions-fixed.png)

## 第五轮：一个实例 = 一个文件夹（摊平继承）

装 Forge 后 `versions` 里原本会同时出现 `26.3` 与 `26.3-forge-66.1.9`：Forge 安装器写的 json 只是增量（`inheritsFrom: "26.3"`），jar 借用原版。现在安装完成时（以及启动时）自动**摊平**：

- 把继承链解算成一份完整 json（去掉 `inheritsFrom`，父版本的 libraries / arguments / assetIndex / javaVersion 全部并入，同 `group:artifact[:classifier]` 只留加载器版本，避免主体 jar 与 natives jar 互相顶掉）；
- 把客户端 jar 复制成 `versions/<实例>/<实例>.jar`；
- 原版目录在不再被引用、且里面没有 mods/saves/config 时删除。

结果与 PCL2-CE 一致：`versions/<实例>/` 里同时有 `<实例>.json`、`<实例>.jar`、`mods/`、`saves/`、`config/`，`versions` 下只有一个文件夹。若原版还被别的版本引用，则保留原版，只在列表底部折叠显示。

实测：26.3-forge-66.1.9 摊平后 `versions` 只剩一个目录，jar 39.5MB 落在实例内；`--dry-launch` 的 `-cp` 指向实例 jar，实际运行 45s 正常（Mixin / mod 加载阶段无异常）。

![单文件夹实例](docs/ui-single-folder.png)

## 第六轮：Fabric 完整安装（加载器 + Fabric API）

Fabric 的「完整安装」包含两部分，界面上按 PCL2 的两行式做成两个可选段落，都能单独选版本：

- **加载器版本**：`meta.fabricmc.net` 按游戏版本过滤的 Fabric Loader 构建，默认选推荐版；
- **Fabric API**：Modrinth 项目 `P7dR8mSH` 里支持该游戏版本的构建（`0.169.0+26.3` 这种带 MC 版本号的），默认选最新，也可选「不装」。

点一次按钮走完：补原版 → 装加载器 → 摊平成单文件夹实例 → 自动隔离 → 把 Fabric API 写进 `versions/<实例>/mods`（含 required 前置递归）。若实例没开自动隔离，API 会落到全局 `mods`，界面上有说明。

CLI：`--fabric-api-versions <mc>` 列出可选 API 版本，`--install-fabric <mc> <loaderVer> [latest|<versionId>] [--isolate]` 完整安装。

![Fabric 加载器与 API](docs/ui-fabric-api.png)

## 第七轮：各加载器的配套 + LabyMod 入口 + 支持版本门控

### 配套模组

| 加载器 | 配套 | 说明 |
| --- | --- | --- |
| Fabric | Fabric API（`P7dR8mSH`） | 必装度最高，可「不装」 |
| Quilt | **QFAPI / QSL（`qvIfYCYJ`）或 Fabric API，二选一** | QFAPI 内含 Fabric API 兼容层；QFAPI 停更在 1.20.2，1.21+ 只剩 Fabric API 可选，1.20.2 及更早两个都能选 |
| Forge / NeoForge | 无 | API 在加载器本体里，不需要外置 jar，界面上不做假入口 |

安装入口统一走 `installLoaderWithCompanion()`：补原版 → 装加载器 → 摊平 → 隔离 → 把配套写进 `versions/<实例>/mods`（含 required 前置递归）。旧的 `--install-fabric` 保留并复用它。

### 支持版本门控

进入某个 MC 版本的安装页时，先并行算出该版本支持哪些组件（`addonSupport()`），**不支持的入口直接不显示**，底部用一行说明隐藏了哪些：

| 组件 | 判定依据 |
| --- | --- |
| Fabric / Quilt | `meta.fabricmc.net` / `meta.quiltmc.org` 按版本的构建列表（返回 400/404 即不支持，不能复用带「回退到全量列表」的旧函数，否则 1.7.10 会被误判为支持） |
| Forge | BMCLAPI 该版本的构建列表 |
| NeoForge | maven 版本列表 + 规则兜底（1.20.2 起；新版本号体系默认支持） |
| OptiFine | BMCLAPI OptiFine 构建列表 |
| QFAPI / Fabric API | Modrinth 该版本 + 对应 loader 的构建 |
| LabyMod | 官方清单 `manifest/{channel}/latest.json` 里的 `minecraftVersions`（有 26.x 年份式版本，硬编码版本族会误判） |

单个数据源 6–8 秒超时兜底（网络抽风时按「支持」显示，点进去会提示没有构建），避免一个慢源把整个列表卡成空白。

实测：1.20.2 六项全开；1.7.10 只剩 Forge + OptiFine；1.21.4 有 LabyMod 但 QFAPI 已停更被隐藏。

![Quilt 配套二选一](docs/ui-quilt-companions.png)

![1.7.10 隐藏不支持的入口](docs/ui-addon-support.png)

### LabyMod（Laby Client）：第七轮只做到入口，第八轮补成真安装

见下节。

## 第八轮：LabyMod 真正能装、门控改成问官方清单

### 上一版错在哪

第七轮的 LabyMod 门控是**硬编码版本族**（1.8 / 1.12 / 1.16~1.21），遇到 `26.3` 这种新年份式版本号直接判成「不支持」，于是出现「别的启动器能装、我们提示不支持」的矛盾。同时上一版结论「官方没有版本清单接口」是错的——只是当时没试对路径。

### 真正的官方接口（PCL2-CE 用的就是这套）

| 用途 | 地址 |
| --- | --- |
| 客户端清单（含支持的 MC 列表） | `https://releases.r2.labymod.net/api/v1/manifest/{production\|snapshot}/latest.json` |
| 某个 MC 版本的完整版本 JSON | 上面清单里每条 `minecraftVersions[].customManifestUrl` |
| LabyMod 自己的运行库（含 `net.minecraft:launchwrapper:4.1.4`） | `https://releases.r2.labymod.net/api/v1/libraries/{channel}.json` |
| 客户端核心 jar | `https://releases.r2.labymod.net/api/v1/download/labymod4/{channel}/{commit}.jar` |

所以 LabyMod 可以像 PCL2 一样一条龙安装：拿清单 → 取该 MC 的完整 JSON（本身就是原版 JSON + LabyMod 的启动参数）→ 合并 LabyMod 库与核心 jar → 生成自包含实例。

### 现在的行为

- 安装页 LabyMod 行展开后是两个可选版本：**`50.7 稳定版` / `51 快照版`**（数字来自官方清单，和别的启动器一致），点哪个装哪个。
- 装出来的目录是 `versions/LabyMod-50.7-26.3/`，里面 `LabyMod-50.7-26.3.jar`（对应原版 client.jar）+ 完整 json + `logs/`，LabyMod 首次启动会自己生成 `labymod-neo/`（加载器、addon、缓存）。没有第二个版本文件夹，也不依赖被继承的原版目录。
- 门控改成**问清单**：`addonSupport()` 里 LabyMod 一项来自 `manifest/{channel}/latest.json` 的 `minecraftVersions`，有该版本才显示入口；网络异常按「显示」处理，点进去给具体错误。`26.3` 现在六项全开（QFAPI 因为停更在 1.20.2 仍被隐藏）。
- 版本列表里 LabyMod 实例显示为 `LabyMod 50.7 稳定版`（`__loader=labymod`），和其它加载器一样可以启动、隔离、管理模组。

### 实测

`--install-labymod 26.3 production --isolate` 装出 `versions/LabyMod-50.7-26.3`：jar 41.5MB、json 81KB、166 个库（含 launchwrapper 4.1.4、LabyMod 核心 43.8MB）；`--launch-test` 实跑，日志有 `Captured mixin condition context: Minecraft 26.3, platform VANILLA ... addons [keystrokes, ...spotify]`、`Launching net.minecraft.client.main.Main`、`Startup took 32015 ms (process start to first main menu frame)`，40 秒后仍在运行。唯一报错是离线测试号导致的 `/player/attributes` 401 与 Realms 鉴权，和启动无关。

> 坑：清单里的 `sha1`/`size` 与服务端实际文件对不上（实测差 13 字节），照抄会把一个能用的 jar 判成校验失败，所以核心 jar 只做 content-length 校验。

### 顺带

- 安装时补下 `assets/log_configs/client-*.xml`，否则 LabyMod 的 log4j 会退化成 XML 输出。
- CLI：`--labymod-versions <mc>`、`--install-labymod <mc> <production|snapshot> [--isolate]`。

![LabyMod 可选稳定版 / 快照版](docs/ui-labymod.png)

### 顺带修的两个坑

- **下载卡死**：`downloadFile` 加停滞看门狗，连接建立但 25 秒收不到任何字节就中断换源重试（之前 Modrinth CDN 偶发挂起，`.part` 停在 0 字节、整个安装卡几分钟）。
- **IPv6 半通**：本机到 CDN / quilt meta 的 IPv6 连接会握手后直接被对端关闭，表现为随机 `fetch failed`、下载卡住。主进程启动时 `dns.setDefaultResultOrder('ipv4first')`，优先走 IPv4。
- **Quilt 加载器版本排序**：`meta.quiltmc.org` 返回的顺序是乱的（第一条是 `0.20.0-beta.9`，实际最新是 `0.29.2`），直接取第一个会装到 2023 年的旧加载器，QFAPI 8.0.0 会报 `25 mods requires version [0.23.1, ∞) of quilt_loader`。现在按语义版本倒序（稳定版优先）排列。

CLI：`--addon-support <mc>` 打印支持矩阵，`--companion-versions <fabric-api|qfapi> <mc>` 列配套版本，`--install-with-companion <mc> <fabric|quilt> <loaderVer> <none|fabric-api|qfapi> [latest|<id>] [--isolate]` 完整安装，`--install-companion <实例ID> <fabric-api|qfapi> [latest|<id>]` 给已有实例补配套，`--launch-test <实例ID> [秒数]` 实跑验证启动。

## 第九轮：OptiFine 显示修复、Forge + OptiFine 装进同一实例

### 「OptiFine 不能正常显示」的真实原因

BMCLAPI 的 OptiFine 清单对新年份版本只有**预览版**：`26.3` 是 `HD_U_K3_pre1~pre3`，`1.21.10` 是 `HD_U_J7_pre2~pre11`，一个正式版都没有。而界面里写着 `.filter(b => !b.preview)`，预览版全被过滤掉，于是展开 OptiFine 行后是一块空白（连「没有可用的 OptiFine」这句提示都不触发，因为原始列表并不为空）。

修复：

- 不再过滤预览版，列表里给它们加 `预览` 小标签（`docs/ui-optifine-preview.png`）。
- 排序改成**正式版在前、预览版在后**，各自再按自然序倒序（`pre14 > pre10 > pre3`，而不是字符串比较的 `pre3 > pre14`）。上一版按字符串排，`HD_U_G8_pre14` 会挤到 `HD_U_G8` 前面，把唯一的正式版顶出前 8 个。

### OptiFine 和加载器一起跑：查证结果

直接看 jar 里的元数据（不是猜）：

| OptiFine 构建 | 关键内容 | 结论 |
| --- | --- | --- |
| `1.8.9_HD_U_M5` | MANIFEST `TweakClass: optifine.OptiFineForgeTweaker` | 可当 Forge 模组 |
| `1.16.5_HD_U_G8` | `META-INF/mods.toml` + `META-INF/services/cpw.mods.modlauncher.api.ITransformationService` + `TweakClass` | 可当 Forge 模组 |
| `1.20.1_HD_U_I6` | 同样带 `mods.toml` / `OptiFineForgeTweaker` | 元数据在，但官方只承诺到 1.16.5，不做入口 |
| `26.3` 预览版 | 镜像文件不完整（4.36MB / 应 8MB，zip 打不开） | 无法核实，不做入口 |

所以**门控定在 1.8.9 ~ 1.16.5**：只有这些版本的 OptiFine jar 自带 Forge 侧的 `mods.toml` / `OptiFineForgeTweaker`。Fabric / Quilt 侧不是「jar 丢进 mods 就行」，中间必须有 **OptiFabric**（CurseForge 项目 322385，1008 万下载、75 个文件），它的支持面到 1.19.3 就停了（1.18.2 / 1.19.x 各有对应构建，1.20+ 没有）。因此本轮只做 Forge 叠加，Fabric 叠加没有接入口，避免给出装得上但起不来的选项。

### 现在的装法：新建实例时勾一下

按你的要求，不做「装到已有实例」的入口，只在新建时附带：

1. 安装游戏 → 选一个 1.8.9~1.16.5 的版本 → 展开 Forge 行，顶部多出「附加 OptiFine（可选，装进新实例的 mods）」。
2. 选择「不附加」（默认）或某个 OptiFine 构建（`HD_U_G8` / `HD_U_G8_pre14` 预览…）。
3. 点 Forge 版本号 → 一次装出**一个**实例：`versions/<mc>-forge-<ver>/` 里同时有 jar、json 和 `mods/OptiFine_<mc>_<type>_<patch>.jar`。

OptiFine 行自己仍然是独立安装（`versions/<mc>-OptiFine_…`），提示里指路「想和 Forge 一起跑就在 Forge 里勾附加 OptiFine」。

![1.16.5 Forge 行的「附加 OptiFine」](docs/ui-forge-optifine.png)

1.20.1 这类超出范围的版本，Forge 行里不会出现这条（`docs/ui-forge-gate-1201.png`）。

### 实测

`--install-forge 1.8.9 11.15.1.2318 HD_U M5` 装出 `versions/1.8.9-forge-11.15.1.2318/`：jar 8.46MB、json、`mods/OptiFine_1.8.9_HD_U_M5.jar`，没有第二个版本文件夹。`--launch-test` 实跑 60 秒仍在运行，日志确认：

```
[OptiFine] Loading tweaker optifine.OptiFineForgeTweaker from OptiFine_1.8.9_HD_U_M5.jar
[OptiFine] OptiFine ZIP file: ...\mods\OptiFine_1.8.9_HD_U_M5.jar
[OptiFine] *** Reloading custom textures ***
```

即 Forge 把 OptiFine 当模组加载了，光影管线正常初始化。

### 顺手修掉的两个真 bug

- **1.8.9 的 Forge 安装器只认 `--installServer`**（`--installClient` 直接抛 `UnrecognizedOptionException`）。改成直接读 `install_profile.json` 里的 `versionInfo` 和 `install.filePath`，把 universal jar 解出来自己写 json / 补库，完全跳过 java 安装器。
- **Forge 老 maven 目录名多带一次 MC 版本**（`1.8.9-11.15.1.2318-1.8.9/forge-1.8.9-11.15.1.2318-1.8.9-installer.jar`），常规路径 404；改成两个候选 URL 依次尝试。
- **摊平时按 `group:artifact` 去重把 Windows 的 lwjgl 顶掉了**：Forge 1.8.9 的 versionInfo 里有一条 `org.lwjgl.lwjgl:lwjgl:2.9.2-nightly-20140822` 且只有 `rules: allow osx`，去重键不含版本，于是它覆盖了基础版本里 Windows 用的 `2.9.4-nightly-20150209`，启动报 `NoClassDefFoundError: org/lwjgl/LWJGLException`。现在带系统规则的库把版本也并入去重键，两条都留下，由 `ruleAllows` 按平台筛。



## 第十轮：便携化（配置与游戏目录跟着启动器走）+ NeoForge / 模组搜索修复

### 1. NeoForge 列表空、装不上

两个原因叠在一起：

- 版本表接口走错了。代码请求 `maven.neoforged.net/api/maven/versions/...`，镜像（BMCLAPI）只代理 maven 文件路径，这个 API 在镜像上是 404，官方域名国内又经常超时，于是列表永远是空的；界面只能显示那句「这个版本没有可用的 NeoForge 构建」。
- 版本号前缀算错。旧逻辑按 `1.x.y` 拆 `major.minor.`，而 NeoForge 自己的版本号是 `20.2.x / 21.1.x / 26.3.0.x`，而且 26.3 这种两位版本号直接被判成不支持。

现在改成读 `maven-metadata.xml`（镜像有完整版本表，69KB），前缀用 `mc.replace(/^1\./, '')` 推：`26.3 → 26.3.*`、`1.21.1 → 21.1.*`、`1.20.2 → 20.2.*`；排序按语义化倒序（`21.1.209 > 21.1.80 > 21.1.80-beta`）。安装器下载也补了 NeoForge 专用的镜像改写（官方地址多一层 `/releases/`，镜像没有），实测 `--install-loader 26.3 neoforge 26.3.0.119` 全流程成功，`--launch-test` 跑到主菜单，日志有 `Loaded 0 entity animations`（NeoForge 客户端正常初始化）。

![26.3 的 NeoForge 版本列表](docs/ui-neoforge-list.png)

### 2. 模组 / 整合包搜索「用不了」

搜索本身没坏，坏的是「拿哪个 MC 版本去搜」。页面里写的是 `version.inheritedFrom ?? version.id`，可摊平之后的实例没有 `inheritsFrom` 了，于是拿 `fabric-loader-0.20.1-26.3`、`LabyMod-50.7-1.21.10` 这种 id 当 MC 版本去问 Modrinth，facet 匹配不到任何东西——结果永远是空列表。

修法：实例列表多返回一个 `mcVersion` 字段（`InstalledVersion.mcVersion`），三级兜底：

1. json 里的 `__mc`（摊平时写进去的）；
2. 顺 `inheritsFrom` 链往上找；
3. 按命名约定反推：`fabric-loader-*`、`quilt-loader-*`、`*-forge-*`、`*-neoforge-*`、`neoforge-<ver>`、`LabyMod-*`、`*-OptiFine_*`，原版就是 id 本身。

模组页改用 `version.mcVersion`，选 Fabric 实例时右上角显示 `MC 26.3 · Fabric`，Sodium 这类模组能正常搜到。

![Fabric 实例下的模组搜索](docs/ui-mods-fabric.png)

### 3. 配置与游戏目录搬到启动器同级

| 项目 | 之前 | 现在 |
| --- | --- | --- |
| 配置 / 账号 / 缓存 / Java / 日志 | `%AppData%\rgl-launcher\rgl` | `<启动器目录>\rgl-launcher\rgl` |
| 默认游戏目录 | `%AppData%\.minecraft` | `<启动器目录>\.minecraft` |

实现方式：主进程启动最早期（`app.whenReady` 之前）调 `app.setPath('userData', <启动器目录>/rgl-launcher)`，Electron 的 Cache / Local Storage / 微软登录分区全部跟着走；`portableRoot()` 优先取 `PORTABLE_EXECUTABLE_DIR`（electron-builder portable 引导程序会写），其次 exe 所在目录，开发态是工程根目录。设置页新增「便携目录」卡片，直接显示这三条路径并能一键打开。

第一次以新布局启动时会自动迁移一次（只做一次，且旧目录原样保留）：

- 旧配置整份复制到新位置（跳过 `logs` / `tmp` / `natives`，这些能重新生成）；
- 只有当 `settings.gameDir` 仍然等于旧的默认路径时才切换，用户手动选过的目录一律不动；旧目录有内容、新目录还没有时用 robocopy 多线程整份复制过去（1.5GB 实测 15 秒），之后启动器只认新路径；
- 顺手清掉 `instanceDirs` 里指向已不存在文件夹的历史残留（之前测试留下的 `E:\RGL\.selftest2\instances\BMC4`），整合包页不再出现幽灵实例。

「只迁移一次」的判断依据是 `<启动器目录>\rgl-launcher\.legacy-imported` 这个标记文件，不是「配置文件在不在」。早期版本用后者判断，导致删掉 `launcher.json` 后下次启动又被当成首次启动，账号从 `%AppData%` 原样搬回来；现在标记一旦落下，删配置文件只会得到一份全新的空配置，不会再导入旧数据。想彻底重置账号就删 `launcher.json`，想连旧备份一起清掉再删 `%AppData%\rgl-launcher`。



| 原限制 | 现在怎么做 | 实测 |
| --- | --- | --- |
## 第十一轮：两个整合包安装入口的报错

- **CurseForge 整合包一律 404**：cfwidget 的路径分段和官网不一样——模组是 `/minecraft/mc-mods/<slug>`，整合包却是 `/minecraft/modpacks/<slug>`。代码直接把内部 kind（`mc-modpacks`）拼进路径，于是每个整合包请求都打到 `/mc-modpacks/<slug>` 上，稳定 404。现在按 kind → 路径段做映射，404 时也会给出「找不到该项目」而不是一串英文 HTTP 错误。实测 `--install-curse better-mc-forge-bmc4 1.20.1`：433/433 个模组全部下载，`skipped=0`，摊平成单文件夹实例 `BMC4`。
- **Modrinth 整合包报 fetch failed**：失败点在版本清单 `bmclapi2.bangbang93.com/mc/game/version_manifest_v2.json`，镜像偶发连不上时整条链路直接断掉。`fetchJson` / `fetchText` 现在会「镜像 → 官方源」两条路各重试到底，全挂了才报错，且错误文案变成「网络请求失败：<host> 连不上（已同时尝试镜像与官方源）」。实测 `Fabulously Optimized`（1.21.1）安装完成，`skipped=0`。
- **只留 json、没有 jar 的残废版本**：加载器安装原先只判断 `versions/<mc>/<mc>.json` 在不在。上次装一半被打断后 json 留着、客户端 jar 没有，Forge 安装器就会自己去 Mojang 抓 client，在国内必然 `invalid checksum` 失败（表现为整合包装到「安装安装器」就崩）。现在 json 与 jar 都检查，缺一个就重跑原版安装。

命令行自测入口：`--install-mrpack <项目ID或slug> [MC版本]`（新加）、`--install-curse <链接或slug> [MC版本]`，都可配合 `--dir <目录>` 用临时游戏目录验证。

## 第十二轮：整合包压缩包「下载不完整」

用户装 `All the Mods`（ATM1 v4.2）时报 `ADM-ZIP: Invalid CEN header (bad signature)`。查下来是下载器只检查了文件头是不是 `PK`，没检查压缩包的**中央目录**：CDN 节点用 chunked 传输、丢包或提前断开时，会留下一个「头是 PK、目录尾巴缺一块」的 zip，AdmZip 解析目录时才炸，用户在界面上看到的就是一句 ADM-ZIP 内部错误。

现在三层兜底：

1. `downloadFile` 支持传入期望大小（CurseForge 文件大小来自 cfwidget，Modrinth 来自版本接口），大小不符直接重试；
2. 下完 `.zip/.jar/.mrpack` 时读文件尾找 EOCD，核对「中央目录偏移 + 大小」是否都落在文件内，不完整就删掉重下（最多 5 次，镜像/官方轮换）；
3. CurseForge 整合包入口按「正式版优先、新→旧」列出候选文件，前一个下载或解压失败就自动换下一个（最多试 4 个）；全都不行才报「该整合包的文件在 CurseForge 上都不完整」，不再是 ADM-ZIP 原文。

顺手确认了 ATM1 v4.2 这份文件本身在 CDN 上是完整可用的（682 个条目，7-Zip 与 adm-zip 都能正常读），所以这类报错以后基本只会以「自动重试后成功」结束。

## 第十三轮：Forge 安装器卡在「下载映射」

打包后测 `Better MC [FORGE] BMC4` 时，Forge 安装器在 processor 阶段抛 `java.net.ConnectException: Connection timed out`，位置是 `installertools.DownloadMojmaps` —— 它会自己去 `launchermeta.mojang.com` 拿版本清单，再下载客户端映射，国内这段连接经常直接超时，整包安装就此失败。

现在改成由启动器代劳：

1. 运行安装器前先读包里的 `install_profile.json`，找到 `DOWNLOAD_MOJMAPS` 这个 processor；
2. 按 `{MOJMAPS}` 占位符算出映射文件应该落在 `libraries/net/minecraft/client/...` 的哪个位置，并用启动器自己的下载器（镜像 + 大小校验）把它下好；
3. 给该 processor 的启动参数补上 `--skipIfExists`（installertools 自带选项），安装器发现文件已在就跳过联网；
4. 安装器 JVM 统一加 `-Djava.net.preferIPv4Stack=true`、`-Dhttp.keepAlive=false`，并对连接类错误自动重试两次；仍失败时错误提示会直接说明「安装器需要访问 Mojang，当前网络连不上，请换网络或开加速重试」，不再只丢一串 Java 堆栈。

实测 `--install-curse better-mc-forge-bmc4 1.20.1`：433/433 个模组下载、Forge processor 全部本地完成、摊平成单文件夹实例 `BMC4`，`skipped=0`。

## 第十四轮：CurseForge 下载进度循环（参考 PCL2-CE）

参考 [PCL2-CE 的 CurseForge 整合包实现](https://github.com/PCL-Community/PCL-CE/blob/dev/PCL.Launcher.Core/Modpack/CurseForge.cs) 与 [下载地址处理](https://github.com/PCL-Community/PCL-CE/blob/dev/PCL.Launcher.Core/Comp/File.cs)，这次不再把「换旧版本重装」当作下载重试：

- 只安装用户选定的那个整合包文件。后续 Forge、依赖或模组安装失败会原样报错，不再自动尝试旧版并从头安装。
- 外层整合包和 manifest 内的模组都按 `edge.forgecdn.net → mediafilez.forgecdn.net` 轮换下载。
- `downloadFile` 支持 `.part` 断点续传：连接或响应头 35 秒无进展就换节点，已经下载的字节保留，下次通过 HTTP Range 继续；已完成且校验通过的文件直接复用。
- 除文件大小和中央目录检查外，整合包还会逐条目执行解压检查，能够拦截「大小正确但压缩数据损坏」的包。
- 前端任务进度只增不减；同一整合包任务运行中禁用安装按钮，避免重复创建安装任务。

实测 `--install-curse all-the-mods 1.10.2`（ATM1 v4.2）：外层 zip 在多次网络中断后续传完成，7-Zip 校验 `Everything is Ok`；只生成一个 `All the Mods` 实例，没有再连续尝试 v4.1/v4.0/v3.03。manifest 中 3 个过老文件因 cfwidget 项目列表未收录而列为 skipped，其余 212 个模组下载成功。

## 第十五轮：界面下载得到「长度正确但字节错位」的 ZIP

上一版在命令行可以下载成功，但真实界面会持续报 `Invalid CEN header` 或「中央目录被截断」。保留坏档后与正常文件做字节级对比，发现它们长度都为 5,256,092 字节，但从某些数据块开始内容错位；日志同时确认只有一个任务、从 0 开始下载、HTTP 200 且 Content-Length 正确，排除了 CDN 原文件损坏、并发任务和 Range 续传错误。

根因是进度统计额外给 `Readable.fromWeb()` 的 body 挂了 `data` 监听，使流提前进入 flowing 状态；真实界面存在高频 IPC 进度消息时会触发缺块/重块，命令行下则不容易复现。现在进度统计改为下载管道内的 `Transform`，数据仍由 `pipeline` 严格按顺序、带背压地写入文件；同时为 206 响应增加 Content-Range 起点核对。

验证：

- 真实界面完整下载 ATM1 v4.2，最终 SHA-256 为 `F44976E9C57F9C28480058BE1FEFF23A651E8417DCB55F4FA998190A59DE9B91`，与系统 curl、独立 Node 下载及 CDN 正常文件一致。
- 预置 2,000,000 字节 `.part` 后，edge 返回 404，自动切换 mediafilez 得到 `206 bytes 2000000-5256091/5256092`，续传后的哈希仍完全一致。
- 打包版真实界面再次下载同一文件，哈希一致且成功进入后续安装阶段。

## 第十六轮：CurseForge 老文件漏下与 LibVulpes 依赖错误

All the Mods v4.2 启动时提示 `Advanced Rocketry is missing mods it depends on: libVulpes 0.2.5 or above`。原因是 cfwidget 的项目 `files` 列表不保证收录所有历史文件，之前逐项目解析时把 manifest 中的 3 个必需文件列为 skipped：LibVulpes、Chisels & Bits、Flat Colored Blocks。

现在与 PCL2-CE 一样按 manifest 的 fileID 批量解析精确文件：有用户 API Key 时优先官方 `POST /v1/mods/files`，无 Key 时使用 MCIM 的 CurseForge API 镜像；镜像不可用时再退回 cfwidget。下载计划记录接口返回的 SHA-1，`downloadFile` 与已有文件复用都会校验哈希，不再只按文件大小判断。

实测：

- 当前实例已补入 `LibVulpes-1.10.2-0.2.6-universal.jar`、`chiselsandbits-12.18.jar`、`flatcoloredblocks-mc1.10-v4.4.jar`，SHA-1 均与 CurseForge 记录一致。
- 从头安装 ATM1 v4.2，批量解析得到 218 个文件，最终 `skipped=0`。
- 使用测试账号实际启动当前实例 120 秒，LibVulpes 已加载，未再出现 Advanced Rocketry 的依赖错误，进程保持运行。

## 第十七轮：游戏日志刷屏与强退后继续输出

大型 Forge 整合包启动时，部分模组会用 log4j XML 格式连续输出大量相同警告。旧版把每行原始 XML 单独通过 IPC 发给渲染进程，并对每行执行一次状态更新，消息积压后即使游戏已经退出，界面仍会继续消费旧日志。

现在：

- 游戏原始输出仍完整写入实例的 `logs/rgl-latest.log`，不丢失排错信息。
- 界面日志去掉 `<log4j:Event>` / `<log4j:Message>` 等 XML 外壳，只显示 CDATA 中的可读内容。
- 连续相同的游戏日志在 3 秒窗口内自动折叠；每 120ms 批量发送并只更新一次界面；单批最多保留 200 条，超出时提示省略数量并指向完整日志文件。
- 渲染层一次接收整批日志，最多保留最近 800 条、显示最近 200 条，避免逐行 IPC 与逐行渲染造成积压。
- 「结束游戏」改为异步等待 Windows `taskkill /f /t` 和 Java 进程退出；开始时先摘除 stdout/stderr 监听，结束后停止并清空界面日志队列，不再立即假装进程已结束。
- 启动日志卡片新增「清空」按钮，结束过程中按钮显示「正在结束…」并防止重复点击。

实测：

- 打包版真实界面启动 All the Mods 90 秒后点击「结束游戏」，Java 进程数为 0。
- 退出时 `rgl-latest.log` 为 333,571 字节，5 秒后仍为 333,571 字节，确认没有残留进程继续写日志。
- 界面截图：`docs/ui-log-flood-fixed.png`。

## 第十八轮：整合包页统一搜索与筛选（对齐 PCL2-CE）

原先整合包页分成两块互不相干的功能：Modrinth 关键词搜索、CurseForge 粘贴链接安装，页面上还挂着一张「已安装实例」列表。现在合并成一个搜索页：

- 一个搜索框 + 五个筛选器：来源（全部 / Modrinth / CurseForge）、标签、排序（默认 / 下载量 / 最新发布 / 最近更新）、MC 版本、加载器。
- 两个来源的结果合并成一个列表，每行显示图标、标题、中文标签、加载器、MC 版本、下载量、更新时间与来源徽标；同一整合包两边都发布时按标题去重。
- 「全部」来源按两个引擎各自的相关度交替排列，改任一筛选器立即重新检索；底部「加载更多」分页。
- 点开任一整合包可看到跨来源统一的文件列表（版本号、MC 版本、加载器、正式/测试版、体积），直接安装。
- 页面不再展示已安装实例，只负责检索与安装；本地 `.mrpack`/`.zip` 与 CurseForge 链接安装收进右上角两个按钮。
- CurseForge 无 Key 也能搜索：走 MCIM 的 CurseForge API 镜像（`/v1/mods/search`、`/v1/mods/{id}/files`），下载仍走 ForgeCDN 双节点直链并校验大小与 ZIP 完整性。
- Modrinth 走官方 v2 接口，失败时自动退回 MCIM 的 Modrinth 镜像。
- 新增 CLI 自测入口 `--install-cf-file <fileId> <fileName> [fileSize] --dir <目录>`，与界面「选版本安装」共用同一条链路。

## 第十九轮：模组页统一搜索与筛选

模组页原先也是「右边 Modrinth 搜索」+「下方 CurseForge 粘贴链接」两块，现在跟整合包页对齐成一个可筛选的搜索页（左侧已安装模组列表保留）：

- 一个搜索框 + 来源 / 标签 / 排序 / 版本 / 加载器 五类筛选；打开页面时默认按当前实例的 MC 版本与加载器过滤，可随时改成「任意」。
- Modrinth（`project_type=mod`）与 CurseForge（`classId=6`）并行检索后合并，两源同名项目去重；「全部」按名次交替排列，保证两边都有曝光。
- 结果行显示图标、标题、中文分类标签（CurseForge 一级分类已本地化）、加载器徽标、下载量、匹配的 MC 版本与来源徽标；「加载更多」分页。
- 详情弹窗按当前版本 / 加载器拉文件列表：Modrinth 走 `/project/{id}/version`，CurseForge 走镜像 `/mods/{id}/files?gameVersion=…&modLoaderType=…`（不带 `gameVersion` 时 CurseForge 只返回最新一页，老版本模组会看不到文件，这是这轮修掉的一个坑）。
- 安装：Modrinth 复用原有「递归装 required 前置」链路；CurseForge 取 `fileId` 拼 ForgeCDN 双节点直链下载并校验大小，落进当前实例的 `mods` 目录后自动刷新左侧列表。
- 「链接安装」保留为右上角按钮，弹窗内粘贴 `curseforge.com` 链接或数字 ID 仍可直接装。
- 顺带把 `src/main/core/modrinth.ts` 的所有读取调用改成「官方 → MCIM 镜像」自动回退，`api.modrinth.com` 偶发 `fetch failed` 时不再让详情页空白。

## 第二十轮：隔离扩展到所有实例，删除「内容目录」

之前隔离是「每个版本一个开关」，只有开了开关（或整合包自动开的）才拥有独立文件夹，原版版本仍然和游戏根目录共用 `mods/saves/config`。这轮改成固定模型：

- 所有版本（原版、只装加载器的、整合包实例）一律是完整实例：内容目录恒为 `<游戏目录>/versions/<版本>`，`--gameDir` 启动时也指向它，不再有「共用根目录」的分支。
- `contentDirFor()` 不再读 `isolatedInstances` / `instanceDirs`，隔离没有「关」这个状态；调用关闭只会被忽略并记一条日志。
- 启动时 `ensureAllInstances()` 统一收口：给每个已安装版本建好实例目录，把历史 `instances/<版本>` 与旧的「自定义内容目录」并进去；游戏根目录里残留的 `mods/saves/config/resourcepacks/shaderpacks/screenshots/options.txt/servers.dat` 在「只有一个未隔离版本」时自动搬进该实例（多个时留在原处并写日志，不猜归属）。
- 「版本管理」里删掉每个实例的隔离开关和「内容目录」按钮，改成固定的「完整实例」徽标 + 「实例目录」快捷入口；删除实例时一律提示“存档/模组/配置会一起删除”。
- 设置页「版本隔离」卡片去掉开关，改为纯说明（这是启动器的固定行为）。
- 新装任何版本（含原版）安装完成即调用 `setIsolated`，因此落地即是完整实例。

## 第二十一轮：修好实例的加载器类型识别

现象：整合包实例（例如 All the Mods 10，NeoForge 21.1.268 / MC 1.21.1）在版本管理里显示「原版」，加载器下拉也跟着错。

原因：1.17 之后 Forge / NeoForge 的 `mainClass` 都换成了 `cpw.mods.bootstraplauncher.BootstrapLauncher`（1.13~1.16 是 `cpw.mods.modlauncher.Launcher`），类名里既没有 forge 也没有 neoforge；而摊平又删掉了 `inheritsFrom`，旧 `detectLoader()` 只看类名，于是落到 vanilla。

- `core/install/loaders.ts`：`detectLoader()` 改为按优先级判断 —— `__loader`（自记的）→ LabyMod id → OptiFine → **`--fml.neoForgeVersion` / `--fml.forgeVersion` 参数值**（新格式最可靠，顺带拿到加载器版本）→ 老版 `FMLTweaker`（1.12.2 及更早，版本从 `forge-x.y.z.w` 里取）→ Fabric / Quilt（类名或 `net.fabricmc` 参数，版本从 `fabric-loader-` 取）→ 类名含 forge/neoforge → `BootstrapLauncher`/`ModLauncher` 时按库里有没有 `net.neoforged` / `net.minecraftforge` 兜底 → `inheritsFrom`。
- `core/flatten.ts`：摊平时把识别结果固化进实例 json（`__loader` / `__loaderVersion`），以后不再依赖 `mainClass` 猜测；老实例不需要重装，参数还在就能认出来。
- 实测：`All the Mods 10` 现在显示「NeoForge 21.1.268 · Java 21」（`docs/ui-instances-loader-packaged.png`）；人造用例 1.12.2-Forge 14.23.5.2860、1.18.2-Forge 40.2.0、纯原版 1.21.1 分别识别为 forge / forge / vanilla。

## 第二十二轮：模组/存档列表改成异步并发读取

现象：整合包动辄 400+ 个模组，打开「模组管理」要卡十几秒，主进程同步读盘时窗口还会假死。

原因有三个：`listMods()` 是同步函数；每个 jar 都用 `new AdmZip(file)` 把**整个包**读进内存再找 `fabric.mod.json`；图标 base64 每次重新解压，没有缓存。

- 新增 `core/zip-read.ts`：只读文件尾部 EOCD → 中央目录 → 命中条目的本地头和数据（支持 deflate / Zip64），单次只碰几 KB；`mapLimit()` 提供并发池。用 494 个真实模组 jar 与 `AdmZip` 逐个比对，条目与内容零差异。
- `core/mods.ts` 重写为异步：`readdir` + `stat` 并发，解析并发 16 路；解析结果按「文件大小 + 修改时间」缓存在 `rgl-launcher/rgl/cache/modmeta/<实例哈希>/`（`index.json` + `icons/`），命中缓存直接读；换新包只重解析变化的那几个；失效图标自动清理。定向读取失败（少见的压缩方式）时自动回退 AdmZip。
- IPC 改为流式：`mods:list` 边读边发 `mods:progress`，界面显示「读取中 120/494」；快速切换实例时只采用最后一次请求的结果。
- 界面：长列表加 `content-visibility: auto`（只绘制视口内的行）；存档页同样改为异步并发，并改用 `dirSizeAsync()`，大存档不再阻塞主进程；版本/标签筛选项的 MC 版本列表加 1 小时内存缓存，进页面不再等网络。
- 实测（`All the Mods 10`，494 个模组，打包版）：旧实现按 60 个抽样外推约 13–14.5 秒；新实现冷启动 1.17 秒、二次进入 95ms，日志会打印每次的实际耗时。

## 第二十三轮：手柄可点开下拉菜单 / 长页面能翻页 / 版本隔离开关回来

1. **手柄打开二级下拉菜单**。原生 `<select>` 的候选列表是浏览器内部窗口，手柄的焦点与按键进不去，之前只能进「调节态」用方向键一项项改值。新增 `gamepad/selectMenu.ts` + `components/SelectMenu.tsx`：A 键落在下拉框上时，按控件位置在下方（放不下就翻到上方）弹出应用内选项列表，方向键选项、A 确认、B 关闭，当前值高亮，和鼠标点开原生下拉一致；确认时写回原生 select 并派发 `change`，React 受控组件照常更新。菜单复用 `.overlay` 类，因此打开期间方向键只在菜单内移动。
2. **长页面可以往下翻**。`navigation.ts` 的 `visible()` 原先要求元素必须落在视口内，导致视口外的条目根本没参与导航，手柄只能在已显示的一屏里打转。现在只判断尺寸与 `visibility/display/opacity`，焦点到视口外的元素时由 `scrollIntoView({ block: 'nearest' })` 滚过去——「整合包」页连按 18 次方向键可以一路翻到底部条目。
3. **版本隔离开关恢复，默认开、可以关**。第二十轮把隔离改成了「恒开」，关闭请求被直接忽略。现在 `contentDirFor()` 按 `isolatedInstances[id] !== false` 决定内容目录：开 = `versions/<版本>`，关 = 游戏根目录（与未隔离版本共用 mods/存档/config，已有文件原地保留不删）；`setIsolated(id,false)` 真正写配置；`ensureAllInstances()` 只给没有记录的新实例补默认值，不再覆盖用户关掉的开关。版本管理每行右侧加「隔离」开关，关闭后徽标变「共用目录」、路径实时变成游戏根目录；设置页文案同步为「默认开启，可关闭」。

验证（开发态截图）：`docs/ui-pad-dropdown.png`（手柄 A 打开「版本/资源下载源」候选列表）、`docs/ui-pad-scroll.png`（连按下键翻到整合包列表底部）、`docs/ui-instances-iso-off.png`（A 键关掉隔离后徽标「共用目录」+ 路径回到 `E:\RGL\.minecraft`）。

## 第三十二轮：版本号升到 0.1.1

1. `package.json` / `package-lock.json` 版本号 0.1.0 → **0.1.1**，打包产物随之变成 `release/RGL-0.1.1-x64.exe`，exe 资源里的 FileVersion / ProductVersion 也是 0.1.1。
2. 界面上的版本号不再写死：侧栏左下角改为读 `app.getVersion()`（`window.rgl.update.version()`），关于栏副标题同样用真实版本；`core/ua.ts` 的兜底值与 `launcher_version`（游戏启动参数）也统一取真实版本，对外 UA 变成 `RGL/0.1.1`。
3. 截图：`docs/ui-round32-version-011.png`。

## 第三十一轮：Gitee 发行版自动检查更新

1. 新增 `src/main/core/update.ts`：匿名读 Gitee 公开仓库 `JBountyWave/rgl` 的 Releases 接口（`/api/v5/repos/{owner}/{repo}/releases`，无需 token、无需登录），取最新一条发行版的 `tag_name` 与 `app.getVersion()` 比对；仓库一条发行版都没有时按「已是最新」处理，不报错。
2. 频率控制：检查结果（当天日期 + 结果）写在便携目录 `update.json` 里，**每天第一次打开启动器只请求一次**，当天再次启动直接读缓存；手动点「检查更新」会强制请求。
3. 启动时若版本号不一致，弹出确认框（当前版本 → 最新版本、更新说明、以后再说 / 去下载）；点「去下载」优先打开发行版里的 exe 资产，没有资产就开发行版页面。
4. 设置页新增「更新」卡片（在「关于」上方）：当前版本、最新版本 / 已是最新 / 尚无发行版、检查时间，按钮为「发行版页面」+「检查更新／下载 vX」；手动检查发现新版本同样弹确认框。
5. 下载是替换式更新：新的便携 exe 覆盖旧文件即可，配置与整合包都在启动器同级目录，不受影响。
6. 截图：`docs/ui-round31-update-prompt.png`（启动弹窗）、`docs/ui-round31-settings-update.png`（设置页更新卡片，示例版本）、`docs/ui-round31-settings-update-live.png`（真实请求结果）。

## 第三十轮：账号页精简 / 关于栏改 Gitee

1. 账号页「微软账号」卡里隐藏设备码登录入口（说明 + 按钮一起撤掉），只保留「登录 Microsoft 账号」的浏览器授权流程；设备码相关逻辑留在代码里，后续要恢复改回两行 JSX 即可。
2. 关于栏右上角的「对外 User-Agent」换成 **Gitee 仓库** 按钮，指向 https://gitee.com/JBountyWave/rgl（用系统浏览器打开）。
3. 关于栏里启动器名称下方那段 MCIM 白名单/登记说明删掉，项目清单直接接在标题下。
4. 截图：`docs/ui-round30-accounts.png`、`docs/ui-round30-settings.png`。

## 第二十九轮：设置页精简

1. 隐藏「模组/整合包来源」「CurseForge API Key」「微软登录（Azure Client ID）」三块设置：数据源已在页面内的来源筛选里选，CurseForge 一律走 MCIM 镜像不需要 Key，微软登录固定用内置应用。对应配置项仍保留在 `launcher.json` 里，老用户的自定义值不会被清掉。
2. 账号页「设备码登录」的说明同步改为「使用内置 Azure 应用，无需申请」，不再引导去设置页填 Client ID。
3. 截图：`docs/ui-round29-settings.png`。

## 第二十八轮：User-Agent 登记 / Modrinth 也走 MCIM / 关于栏

1. **User-Agent 统一成 `RGL/0.1.0`**（`core/ua.ts`，版本号取 `app.getVersion()`）。MCIM 的「接入登记」要求格式为「启动器名/版本号」（如 `HMCL/3.6.0`），镜像会按 UA 开白名单，所以 JSON 请求、文本请求、下载、分段下载、addons 探测全部换成同一个常量，不再带旧的 `RGL-Launcher/0.1` 或 HTTP 库默认 UA。mcmod 需要浏览器 UA，改为「Chrome UA + 末尾 RGL/0.1.0」。
2. **Modrinth 也走 MCIM**：`mod.mcimirror.top/modrinth/v2` 与官方 v2 同构，搜索（facets/index 照旧）、项目详情、版本列表、`POST /version_files`（sha1 批量反查）全部改成**镜像优先、官方兜底**——之前是官方优先。CurseForge 侧的来源链也调整为 **MCIM → CurseTools → 官方（仅当填了 Key）**，搜索、项目详情、文件列表、整合包浏览共用这条链。指纹接口两家报文不同（官方收 `[{fileId,fingerprint}]`，MCIM 只收 `[fingerprint]`），`cfFetch` 增加 `bodyFor(src)` 按来源生成请求体。
3. **导出的 sha1 反查按规模放大**：总预算从固定 4 分钟改成 `max(2.5 分钟, 模组数 × 1.8 秒)`，上限 20 分钟；模组数 >150 时候选项目从 5 提到 6。500 个模组的包预算约 15 分钟，小包仍是两三分钟级别。
4. **左下角只显示版本号**（`v0.1.0`），不再带「N 个版本」。
5. **设置页最下方新增「关于」**：启动器名称/版本/许可 + 当前对外 UA，再逐行列出用到的项目（名称 · 用途 · 官网 / GitHub / 文档）：MCIM、Modrinth、CurseForge、CurseTools、MC 百科、BMCLAPI、authlib-injector、Electron、React、PCL2-CE、HMCL，链接用 `app.openExternal` 打开系统浏览器。

实测：`https://mod.mcimirror.top/modrinth/v2/search`（中文 + facets）、`/project/sodium`、`POST /version_files` 带 `RGL/0.1.0` 均 200 且字段完整（author / versions / icon 都在）；CurseForge 侧搜索与指纹接口同样正常。截图：`docs/ui-round28-settings-about.png`。

## 第二十七轮：导入前统一确认 / CurseForge 免 Key（社区镜像 + 百科索引）

1. **导入整合包一律先弹确认框**（拖入与「导入整合包」按钮同一个弹窗）：包里带了版本信息就直接读取预填——`Minecraft 1.20.1 · forge 47.4.0`；包里没写就留空让你选。Minecraft 版本与加载器版本都是可输入的联想框（`<datalist>`）而不是死下拉，写什么都能提交；弹窗顶部用徽标标出包格式、模组数、以及「版本信息来自包内 / 包内缺少版本信息」。
2. **CurseForge 去掉「必须有 Key」**：新增 `core/cf-api.ts` 统一来源链——填了 Key 走官方 `api.curseforge.com`，否则走 MCIM 社区镜像 `mod.mcimirror.top/curseforge/v1`（镜像侧持合法 Key，我们不需要），最后 `api.curse.tools` 兜底。搜索、项目详情、文件列表、整合包浏览全部走这条链，没 Key 也能用。
   - 实测：`/mods/search`、`/mods/{id}`、`/mods/{id}/files`、`POST /fingerprints` 均 200 且返回官方结构；官方接口不带 Key 是 401；CurseTools 在本机网络 403（保留为第三档）。
3. **中文关键词先翻译再搜**：官方与镜像都不认中文。新增 mcmod（MC 百科）辅助索引，把「物品管理器」翻译成 `Just Enough Items` 等候选英文名，再多轮搜索去重合并。搜索页标题形如 `[JEI] JEI物品管理器 (Just Enough Items)`，只取括号里的英文名，不做 ID 映射。
4. **导出 CurseForge 整合包不再依赖 Key**：镜像的指纹库实测是空的（`exactMatches` 恒为空），所以无 Key 时改用 **sha1 比对**——文件名拆词做项目搜索 → 取候选项目文件列表（`pageSize=200`，镜像返回的 `hashes.algo=1` 就是官方 sha1）→ 命中的写进 `manifest.json` 的 `projectID/fileID`，没命中的进 `overrides/mods`。有 Key 时仍先用官方指纹反查（一次 100 个，最准）。
   - 实测 8 个真实模组的实例：**5/8 命中并写进清单**（Accelerated Decay、Ad Astra: Giselle Addon、Additional Enchanted Miner、Additional Lights、Advanced Peripherals），3 个进 overrides，耗时约 2 秒/模组；导出的 zip 里 `manifest.json` 的 projectID/fileID 与 CurseForge 站内一致。并发 6、总预算 4 分钟，超时的模组自动转 overrides。
5. **设置页文案同步**：来源选择改成「CurseForge（无需 Key，走社区镜像）」，Key 输入框注明「填了走官方接口」，并加了一行说明：不填 Key 也能搜索/安装/导出，中文词会先经百科译名再检索。
6. 截图：`docs/ui-round27-import-confirm.png`（导入确认框，预填 1.20.1 · Forge 47.4.0）、`docs/ui-round27-versions.png`（版本管理页）。

## 第二十五轮：整合包导入卡在「提前下载 Mojang 映射文件」的修复

现象：CurseForge 格式的整合包（比如 Ultramodern optimization 2.5.6，MC 1.20.1 + Forge 47.4.16）导入时进度永远停在 43%「提前下载 Mojang 映射文件」，十几分钟不动。日志里最后一行是「已预取 63/63 个依赖库」，之后一片空白。

定位：

1. 卡点是 Forge 安装器的 `DOWNLOAD_MOJMAPS` processor 前置步骤：我们要先替安装器把 `client-1.20.1-….txt`（7.6MB）下好并加 `--skipIfExists`。
2. 实测这个网络的**单连接**被压到 27KB/s（piston 官方）到 38KB/s（bmclapi），单线程下这个文件要跑四五分钟；而且中途只要中断一次，就从头再来。
3. 同时发现 bmclapi 镜像对并发极敏感：16 条并发有一半直接 429，还有一半连接被挂住不返回，所以库文件和安装器下载也时常「一动不动」。

改动：

1. 新增 `downloadMultiPart()`：按 Range 把文件切成 6~10 段并行下载、各自断点续传、最后合并校验（大小 / zip 头 / 中央目录 / SHA-1）。实测同一个 7.6MB 映射文件从「四分钟以上没下完」变成 **10 秒**；22MB 客户端 jar 从预计十几分钟变成 20 秒左右；1.20.1 的 icu4j（13MB）约 40 秒。
2. `downloadFile()` 遇到 ≥4MB 的文件自动走分段下载，失败自动回退单线程；安装器 jar、映射文件、客户端 jar、java 运行时、整合包本体都因此受益；`Downloader` 里 ≥3MB 的单个文件同样分段（6 段，≥8MB 用 10 段）。
3. 新增镜像熔断（`http.ts` 的 `penalizeMirror` / `mirrorCooling`）：一旦镜像返回 403/429/5xx 或连接超时，**10 分钟内**所有请求直接走官方源，不再逐个撞超时。原来 60 秒冷却太短，会在镜像和官方之间来回抖动。
4. `runInstaller()` 增加空闲看门狗：安装器 5 分钟没有任何输出就掐掉并给出「投递 processor 依赖失败」提示，不再无限挂着。
5. 安装器单次 HTTP 请求超时从 120s 降到 60s，减少单文件卡死时间。

验证：用用户给的 `Ultramodern optimization-2.5.6-2.5.6.zip` 完整跑通导入（esbuild + 假 gameDir），日志顺序为：预取 63 个依赖库 → 分段下载映射文件 10s → 安装器改本地映射 → processor 执行 → 摊平 → 自检，最终实例目录含 `mods`（35 个模组）/ `config` / `options.txt` / `rgl-instance.json` 与自包含的 json+jar，总耗时约 7.5 分钟（大头是原版库与 3600 个资源文件）。

## 第二十四轮：整合包导入为实例 / 实例导出为整合包 / 环境缺失自动补全

1. **导入为实例**（版本管理 → 导入整合包）。识别五种主流方案：Modrinth `.mrpack`、CurseForge / Twitch `.zip`（含 FTB App 的 `targets` 变体）、MultiMC / Prism 实例 zip（`mmc-pack.json` + `instance.cfg` + `.minecraft/`）、ATLauncher（`instance.json`，带直链时按清单补 mods）、只有 mods/config 的普通 zip。包里没声明 MC 版本时弹窗让你选版本与加载器（加载器列表按该 MC 版本实时拉取），再开始导入。整包页的「本地文件」也走同一套识别，遇到缺版本会提示去版本管理补选。
2. **导出为整合包**（实例行 ↑ 按钮），导出方案可选：Modrinth `.mrpack`（按 sha1 调 `/v2/version_files` 反查官方文件，查不到的进 `overrides/mods`，实测 4 个模组 3 个命中）、CurseForge `.zip`（填了 API Key 时按 murmur2 指纹反查 projectID/fileID，没 Key 就全部走 overrides，CurseForge App 仍能装）、MultiMC / Prism 实例 zip（`mmc-pack.json` + `instance.cfg` + `.minecraft/`，不依赖在线清单）。可选是否带存档；日志/崩溃报告/截图/natives 默认不打包。
3. **环境缺失自动补全**（导入结束时 + 每次启动前）。新增 `core/repair.ts`：实例 json 缺失用 `rgl-instance.json` 里的版本信息重建；父版本或客户端 jar 没了就补装原版 / 加载器再重新摊平；加载器依赖库按 profile 清单补齐；资源索引缺失补下索引，资源对象整目录为空才整批补。健康实例只做几次 `existsSync`，不产生网络请求；补全动作会写进启动日志（「实例环境：…」「已自动补全实例环境：…」）。同时给每个实例落一个 `rgl-instance.json`（MC 版本 / 加载器 / 加载器版本 / 来源），导出与修复都靠它。
4. 自测（esbuild + 假 gameDir）：普通 zip 导入 → 自包含实例（json/jar/mods/config + 元信息齐全）；三种方案导出结构正确（multimc 里 `.minecraft/mods/a.jar`、mrpack 里 `modrinth.index.json` + `overrides/`、curse 里 `manifest.json` + `overrides/`）；MultiMC 包再导入回来得到第二个实例；删掉实例的 json + jar 后 `ensureInstanceEnvironment()` 自动重建。界面截图：`docs/ui-versions-packio.png`、`docs/ui-instances-packio.png`。

## 已解决的五个限制（第二轮）

| 原限制 | 现在怎么做 | 实测 |
| --- | --- | --- |
| Forge / NeoForge 首次安装慢、只有 installer 输出 | 先读 installer 内的 `install_profile.json` / `version.json` / `processors[].classpath`，用启动器自己的下载器（并发 12 + BMCLAPI 镜像 + SHA1 校验）把库预取到 `libraries/`，installer 发现文件已存在直接跳过，只跑 processor；进度拆成「下载安装器 78→82% / 预取库 82→93% / processor 94→100%」 | Forge 1.20.1-47.2.0 全流程 38s（含 547MB 资源与 73 个库），prefetch 阶段 73/73 |
| CurseForge 需要 API Key，无 Key 只能装 overrides | 改用社区镜像 `api.cfwidget.com` 读项目与文件列表（无需 Key），再用 ForgeCDN 固定路径 `mediafilez.forgecdn.net/files/{id/1000}/{id%1000}/{name}` 直链下载；整合包 `manifest.files` 逐个 projectID/fileID 解析后并发 8 下载。搜索仍只在填了 Key 时可用（cfwidget 无搜索接口） | Better MC BMC4 整合包：433/433 个模组、1.04GB，`skipped=0` |
| Modrinth 只解析依赖不安装 | `installWithDependencies()` 递归处理 `dependency_type === 'required'` 前置，按当前 MC 版本 + 加载器取最新版，去重 + 深度 8 / 总数 40 上限，失败项返回 `missing` | Iris 1.7.6 → 自动补装 Sodium 0.5.13 |
| 微软登录内置 Client ID 不可用（v2 设备码报 AADSTS700016） | 加「经典 Live 授权」：内嵌窗口打开 `login.live.com/oauth20_authorize.srf`，拦截 `oauth20_desktop.srf?code=`，用 `oauth20_token.srf` 换 token，RpsTicket 不带 `d=` 前缀；账号标记 `authFlow: 'live'` 走对应刷新端点。设备码保留给自建 Azure 应用 | 授权页在 Electron 内正常渲染（截图 `docs/ms-login-window.png`），token 端点校验通过 |
| 便携 exe 无图标、无版本信息 | `scripts/make-icon.cjs` 用 Electron `nativeImage` 生成 16–256 多尺寸 `build/icon.ico`；`scripts/after-pack.cjs` 在 afterPack 用 `rcedit` 直接改写 exe 资源（绕开 winCodeSign 解压需要符号链接权限的问题） | `RGL Launcher.exe` 已带图标（32×32 可提取）、`FileVersion 0.1.0`、`CompanyName RGL Project` |

## 仍然存在的限制

1. **CurseForge 站内搜索**走社区镜像（MCIM）时可用，但镜像本身没有站内搜索缓存不足的情况；官方搜索仍更全，填 Key 时会优先用官方。
2. **代码签名**没有证书，Windows 首次运行仍会弹 SmartScreen；图标与版本信息已写入。
3. 皮肤/披风上传未实现；LabyMod 已能在支持的版本上直接安装（第八轮），但它内部 addon（语音、Spotify 等）由 LabyMod 自己下载，不归启动器管。
4. 手柄按键重映射（用户自定义布局）界面按你的要求暂不实现，当前内置 Xbox / PS / Switch / Steam Deck / 通用五套映射。

## 参考项目

- [HMCL](https://github.com/HMCL-dev/HMCL)：版本 JSON 合并、加载器安装、外置登录思路
- [PCL-CE](https://github.com/PCL-Community/PCL-CE)：安装流程与整合包实例隔离思路

本项目为独立实现，未复制上述项目代码；协议细节依据 Mojang 公开接口、Modrinth API、Fabric/Quilt Meta 与 authlib-injector 规范。

## 许可证

MIT



