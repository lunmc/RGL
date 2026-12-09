import { spawn, ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { Account, LaunchOptions, LogLine } from '../../shared/types'
import { ensureDir, gamePaths, launcherDataDirSafe } from '../paths'
import { ensureLibraries, extractNatives, loadInstalledVersionJson, versionDir } from './install/vanilla'
import { expandArguments, libraryPath, OS_NAME, ruleAllows } from './version-json'
import { pickJava } from './java'
import { store } from '../store'
import { log } from '../log'
import { ensureAuthlibInjector, yggdrasilRefresh } from './auth/yggdrasil'
import { needsRefresh, refreshMicrosoft } from './auth/microsoft'
import { ensureInstanceEnvironment } from './repair'
import { RGL_UA } from './ua'

export interface LaunchContext {
  versionId: string
  /** 启动器根目录（versions/libraries/assets 所在处） */
  gameDir: string
  /** 实例内容目录（mods/saves/config/logs 所在处） */
  instanceDir?: string
  account: Account
  options: LaunchOptions
}

export type LogSink = (line: LogLine) => void

let current: {
  child: ChildProcess
  versionId: string
  killing: boolean
  closed: Promise<void>
  detachLogs: () => void
} | null = null

export function isRunning(): { running: boolean; versionId?: string } {
  return { running: !!current, versionId: current?.versionId }
}

/** 等待 Windows 进程树真正退出，不在 taskkill 刚发出时就假装结束 */
export async function killGame(): Promise<void> {
  const session = current
  if (!session) return
  session.killing = true
  // 先摘掉 stdout/stderr 监听，避免结束过程中继续向界面灌旧日志
  session.detachLogs()
  const pid = session.child.pid
  try {
    if (OS_NAME === 'windows' && pid) {
      await new Promise<void>((resolve) => {
        const killer = spawn('taskkill', ['/pid', String(pid), '/f', '/t'], { windowsHide: true })
        killer.once('error', () => resolve())
        killer.once('close', () => resolve())
      })
    } else {
      session.child.kill('SIGTERM')
    }
  } catch (e) {
    log.warn('结束进程失败', String(e))
  }
  await Promise.race([session.closed, new Promise<void>((r) => setTimeout(r, 5000))])
  if (session.child.exitCode === null && !session.child.killed) {
    try {
      session.child.kill('SIGKILL')
    } catch {
      /* ignore */
    }
  }
  if (current === session) current = null
}

/** 解析库列表为 classpath */
function buildClasspath(librariesRoot: string, libraries: ReturnType<typeof loadInstalledVersionJson>['libraries']): string[] {
  const sep = OS_NAME === 'windows' ? ';' : ':'
  const out: string[] = []
  for (const lib of libraries ?? []) {
    if (!ruleAllows(lib.rules)) continue
    const artifact = lib.downloads?.artifact
    let rel = artifact?.path
    if (!rel && lib.name) rel = libraryPath(lib.name)
    if (!rel) continue
    const abs = path.join(librariesRoot, rel)
    if (fs.existsSync(abs)) out.push(abs)
    else if (!lib.natives) log.warn('缺少库文件', rel)
  }
  return out
}

function substitute(template: string, vars: Record<string, string>): string {
  return template.replace(/\$\{([^}]+)\}/g, (m, key: string) => vars[key] ?? m)
}

async function refreshAccount(account: Account): Promise<Account> {
  try {
    if (account.type === 'microsoft' && needsRefresh(account)) {
      return await refreshMicrosoft(account, store.settings.msClientId)
    }
    if (account.type === 'yggdrasil') {
      return await yggdrasilRefresh(account)
    }
  } catch (e) {
    log.warn('令牌刷新失败，继续使用旧令牌', String(e))
  }
  return account
}

/** 组织启动命令（不直接执行，便于测试与预览） */
export async function buildLaunchCommand(ctx: LaunchContext): Promise<{
  javaPath: string
  args: string[]
  cwd: string
  nativesDir: string
  mainClass: string
  classpath: string[]
  javaMajor: number
}> {
  const settings = store.settings
  const gp = gamePaths(ctx.gameDir)
  const contentDir = ctx.instanceDir ?? ctx.gameDir
  const versionId = ctx.versionId
  const versionJson = loadInstalledVersionJson(ctx.gameDir, versionId)
  const account = await refreshAccount(ctx.account)
  ctx.account = account

  const javaMajor = versionJson.javaVersion?.majorVersion ?? 8
  const java = await pickJava(javaMajor)
  if (!java) throw new Error(`未找到合适的 Java ${javaMajor}，请先在「运行环境」中下载安装`)

  // natives
  const nativesDir = path.join(launcherDataDirSafe(), 'natives', `${versionId}-${Date.now()}`)
  ensureDir(nativesDir)
  const planLike = {
    versionJson,
    items: [],
    natives: (versionJson.libraries ?? [])
      .filter((l) => l.natives && ruleAllows(l.rules))
      .map((l) => {
        const key = l.natives?.[OS_NAME]?.replace('${arch}', process.arch === 'ia32' ? '32' : '64')
        const art = key ? l.downloads?.classifiers?.[key] : undefined
        return art
          ? { jar: path.join(gp.libraries, art.path ?? ''), exclude: l.extract?.exclude ?? ['META-INF/'], targetDirName: 'natives' }
          : null
      })
      .filter(Boolean) as { jar: string; exclude: string[]; targetDirName: string }[],
    jarPath: path.join(versionDir(ctx.gameDir, versionId), `${versionId}.jar`)
  }
  if (planLike.natives.length) {
    try {
      await extractNatives(planLike as never, ctx.gameDir, nativesDir)
    } catch (e) {
      log.warn('natives 解压失败', String(e))
    }
  }

  // classpath：版本自身 jar + 所有库
  const classpathParts = buildClasspath(gp.libraries, versionJson.libraries)
  const jarPath = versionJson.__jar ?? versionJarFallback(ctx.gameDir, versionId)
  if (jarPath && fs.existsSync(jarPath)) classpathParts.unshift(jarPath)
  else log.warn('未找到客户端 jar', jarPath)

  const sep = OS_NAME === 'windows' ? ';' : ':'
  const classpath = classpathParts.join(sep)

  const width = ctx.options.width ?? settings.windowWidth
  const height = ctx.options.height ?? settings.windowHeight
  const features: Record<string, boolean> = {
    is_demo_user: false,
    has_custom_resolution: !!ctx.options.width && !!ctx.options.height,
    has_quick_plays_support: false,
    is_quick_play_singleplayer: false,
    is_quick_play_multiplayer: false,
    is_quick_play_realms: false
  }

  const assetIndex = versionJson.assetIndex?.id ?? versionJson.assets ?? 'legacy'
  const userType = account.type === 'microsoft' ? 'msa' : account.type === 'yggdrasil' ? 'mojang' : 'legacy'

  const vars: Record<string, string> = {
    auth_player_name: account.name,
    version_name: versionId,
    game_directory: contentDir,
    assets_root: gp.assets,
    game_assets: path.join(gp.assets, 'virtual', 'legacy'),
    assets_index_name: assetIndex,
    auth_uuid: account.uuid.replace(/-/g, ''),
    auth_access_token: account.accessToken ?? '0',
    auth_session: `token:${account.accessToken ?? '0'}:${account.uuid.replace(/-/g, '')}`,
    user_type: userType,
    version_type: versionJson.type ?? 'release',
    user_properties: '{}',
    clientid: 'rgl-launcher',
    auth_xuid: '',
    launcher_name: 'RGL',
    launcher_version: RGL_UA.split('/')[1] ?? '',
    natives_directory: nativesDir,
    library_directory: gp.libraries,
    classpath,
    classpath_separator: sep,
    resolution_width: String(width),
    resolution_height: String(height)
  }

  let gameArgs: string[]
  if (versionJson.arguments?.game) {
    gameArgs = expandArguments(versionJson.arguments.game, features).map((a) => substitute(a, vars))
  } else {
    gameArgs = (versionJson.minecraftArguments ?? '').split(/\s+/).filter(Boolean).map((a) => substitute(a, vars))
  }
  // 服务器直连
  if (ctx.options.serverAddress) {
    gameArgs.push('--server', ctx.options.serverAddress.split(':')[0])
    const port = ctx.options.serverAddress.split(':')[1]
    if (port) gameArgs.push('--port', port)
  }
  if (ctx.options.fullscreen ?? settings.fullscreen) gameArgs.push('--fullscreen')
  if (ctx.options.width && ctx.options.height) {
    gameArgs.push('--width', String(ctx.options.width), '--height', String(ctx.options.height))
  }

  let jvmArgs: string[]
  if (versionJson.arguments?.jvm) {
    jvmArgs = expandArguments(versionJson.arguments.jvm, features).map((a) => substitute(a, vars))
  } else {
    jvmArgs = [`-Djava.library.path=${nativesDir}`, '-cp', classpath]
  }

  const maxMemory = ctx.options.maxMemory ?? settings.maxMemory
  const memoryArgs = [`-Xmx${maxMemory}M`, `-Xms${settings.minMemory}M`]
  // 只补一个 G1 开关。G1NewSizePercent / G1ReservePercent / G1HeapRegionSize 在 JDK 21+
  // 属于实验参数，必须由 -XX:+UnlockExperimentalVMOptions 提前开启，缺了它 JVM 直接退出（code 1）。
  // 官方启动器本身不带这些调参，这里也就不加，避免换 JDK 就崩。
  if (javaMajor >= 17 && !jvmArgs.some((a) => a.includes('UseG1GC'))) {
    memoryArgs.push('-XX:+UseG1GC')
  }
  const extra = settings.jvmArgs.trim() ? settings.jvmArgs.trim().split(/\s+/) : []

  // 外置登录注入
  if (account.type === 'yggdrasil' && account.authServer) {
    const jar = await ensureAuthlibInjector()
    jvmArgs.unshift(`-javaagent:${jar}=${account.authServer}`)
    jvmArgs.unshift(
      `-Dauthlibinjector.side=client`,
      `-Dauthlibinjector.yggdrasil.prefetched=${Buffer.from(
        JSON.stringify({ skinDomains: [], meta: { serverName: account.authServer } })
      ).toString('base64')}`
    )
  }

  // 日志配置
  if (versionJson.logging?.client?.argument) {
    const fileArg = versionJson.logging.client.argument
    const file = versionJson.logging.client.file
    const id = file.path ?? path.posix.basename(new URL(file.url).pathname)
    const cfg = path.join(gp.assets, 'log_configs', id)
    if (fs.existsSync(cfg)) jvmArgs.push(substitute(fileArg, { path: cfg }))
  }

  const args = [
    ...memoryArgs,
    ...extra,
    ...jvmArgs,
    versionJson.mainClass,
    ...gameArgs
  ]

  return {
    javaPath: java.path,
    args,
    cwd: contentDir,
    nativesDir,
    mainClass: versionJson.mainClass,
    classpath: classpathParts,
    javaMajor
  }
}

function versionJarFallback(gameDir: string, versionId: string): string {
  const own = path.join(versionDir(gameDir, versionId), `${versionId}.jar`)
  if (fs.existsSync(own)) return own
  return own
}

/** 启动游戏 */
export async function launch(
  ctx: LaunchContext,
  onLog: LogSink
): Promise<{ pid: number }> {
  if (current) throw new Error('已有游戏正在运行')
  // 实例自检：版本 json / jar / 加载器 / 依赖库 / 资源索引缺了就自动补齐，
  // 不再等到游戏崩在 ClassNotFound 才暴露
  try {
    const actions = await ensureInstanceEnvironment(ctx.gameDir, ctx.versionId, (msg) => {
      onLog({ stream: 'launcher', time: Date.now(), text: `实例环境：${msg}` })
    })
    if (actions.length) {
      onLog({ stream: 'launcher', time: Date.now(), text: `已自动补全实例环境：${actions.join(' / ')}` })
    }
  } catch (e) {
    log.warn('实例环境自检失败，继续尝试启动', String(e))
    onLog({ stream: 'launcher', time: Date.now(), text: `实例环境自检失败：${String(e)}` })
  }
  // 补齐加载器依赖（Fabric/Quilt profile 的库在安装阶段不落盘）
  const versionJson = loadInstalledVersionJson(ctx.gameDir, ctx.versionId)
  const missing = await ensureLibraries(ctx.gameDir, versionJson, (done, total) => {
    onLog({ stream: 'launcher', time: Date.now(), text: `补齐依赖库 ${done}/${total}` })
  })
  if (missing > 0) log.info('补齐依赖库', missing)
  const cmd = await buildLaunchCommand(ctx)
  await fsp.mkdir(cmd.cwd, { recursive: true })
  log.info('启动命令', cmd.javaPath, cmd.args.join(' '))

  const child = spawn(cmd.javaPath, cmd.args, {
    cwd: cmd.cwd,
    windowsHide: false,
    env: { ...process.env, JAVA_TOOL_OPTIONS: '', _JAVA_OPTIONS: '' }
  })
  let markClosed!: () => void
  const closed = new Promise<void>((resolve) => {
    markClosed = resolve
  })
  const session = {
    child,
    versionId: ctx.versionId,
    killing: false,
    closed,
    detachLogs: () => {
      child.stdout?.removeAllListeners('data')
      child.stderr?.removeAllListeners('data')
      child.stdout?.destroy()
      child.stderr?.destroy()
    }
  }
  current = session

  const logDir = path.join(cmd.cwd, 'logs')
  ensureDir(logDir)
  const logStream = fs.createWriteStream(path.join(logDir, 'rgl-latest.log'), { flags: 'w' })

  const pipe = (stream: NodeJS.ReadableStream | null, kind: 'stdout' | 'stderr'): void => {
    let buf = ''
    stream?.on('data', (chunk: Buffer) => {
      if (session.killing) return
      const text = chunk.toString()
      logStream.write(text)
      buf += text
      const lines = buf.split(/\r?\n/)
      buf = lines.pop() ?? ''
      for (const line of lines) {
        if (line.trim()) onLog({ stream: kind, time: Date.now(), text: line })
      }
    })
  }
  pipe(child.stdout, 'stdout')
  pipe(child.stderr, 'stderr')

  child.on('close', (code) => {
    onLog({ stream: 'launcher', time: Date.now(), text: `游戏进程已退出 (code ${code})` })
    logStream.end()
    if (current === session) current = null
    markClosed()
  })
  child.on('error', (e) => {
    onLog({ stream: 'launcher', time: Date.now(), text: `启动失败: ${e.message}` })
    logStream.end()
    if (current === session) current = null
    markClosed()
  })

  return { pid: child.pid ?? -1 }
}
