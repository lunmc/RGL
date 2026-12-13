import { useEffect, useState } from 'react'
import type { UpdateInfo } from '@shared/types'
import { Btn, Field, Switch, formatBytes, formatDate } from '../components/ui'
import { UpdateDialog } from '../components/UpdatePrompt'
import { useApp } from '../state/store'

type CacheKey = 'tmp' | 'installers' | 'optifine'
interface CacheRow {
  key: CacheKey
  label: string
  desc: string
  dir: string
  size: number
  files: number
}

export function SettingsPage() {
  const settings = useApp((s) => s.settings)
  const patch = useApp((s) => s.patchSettings)
  const toast = useApp((s) => s.toast)
  const [paths, setPaths] = useState<{ root: string; config: string; defaultGameDir: string } | null>(null)
  const [version, setVersion] = useState('')
  const [update, setUpdate] = useState<UpdateInfo | null>(null)
  const [checking, setChecking] = useState(false)
  const [confirm, setConfirm] = useState<UpdateInfo | null>(null)
  const [dlUrl, setDlUrl] = useState('')
  const [dlDir, setDlDir] = useState('')
  const [caches, setCaches] = useState<CacheRow[]>([])
  const [picked, setPicked] = useState<CacheKey[]>([])
  const [cleaning, setCleaning] = useState(false)
  const [lastFreed, setLastFreed] = useState<number | null>(null)

  const loadCaches = async (): Promise<void> => {
    try {
      const list = await window.rgl.cache.stats()
      setCaches(list as CacheRow[])
      setPicked((prev) => prev.filter((k) => list.some((c) => c.key === k && c.size > 0)))
    } catch {
      /* 统计失败就当没有缓存 */
    }
  }

  const cleanPicked = async (): Promise<void> => {
    if (!picked.length || cleaning) return
    setCleaning(true)
    try {
      const r = await window.rgl.cache.clean(picked)
      setLastFreed(r.freed)
      toast(r.freed > 0 ? `已释放 ${formatBytes(r.freed)}` : '没有可清理的内容', 'success')
      setPicked([])
      await loadCaches()
    } catch (e) {
      toast(String(e).replace(/^Error:\s*/, '').slice(0, 160), 'error')
    } finally {
      setCleaning(false)
    }
  }

  useEffect(() => {
    window.rgl.app.paths().then(setPaths).catch(() => undefined)
    window.rgl.update
      .version()
      .then(setVersion)
      .catch(() => undefined)
    window.rgl.update
      .check(false)
      .then(setUpdate)
      .catch(() => undefined)
    window.rgl.download
      .defaultDir()
      .then(setDlDir)
      .catch(() => undefined)
    void loadCaches()
  }, [])

  const checkUpdate = async (): Promise<void> => {
    if (checking) return
    setChecking(true)
    try {
      const info = await window.rgl.update.check(true)
      setUpdate(info)
      if (info.hasUpdate) toast(`发现新版本 v${info.latest}`, 'success')
      else if (!info.tag) toast('仓库还没有发布发行版', 'info')
      else toast('已是最新版本', 'success')
    } catch (e) {
      toast(String(e).replace(/^Error:\s*/, '').slice(0, 160), 'error')
    } finally {
      setChecking(false)
    }
  }

  if (!settings) return null

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h2 className="page-title">设置</h2>
          <p className="page-desc">游戏目录、内存、下载源与账号相关配置</p>
        </div>
      </div>

      <div className="card">
        <div className="card-title">游戏目录</div>
        <div className="row">
          <input className="input" value={settings.gameDir} readOnly />
          <Btn
            icon="folder"
            onClick={async () => {
              const dir = await window.rgl.settings.pickDir()
              if (dir) {
                await patch({ gameDir: dir })
                toast('已切换游戏目录', 'success')
              }
            }}
          >
            选择
          </Btn>
          <Btn variant="ghost" onClick={() => window.rgl.app.openPath(settings.gameDir)}>
            打开
          </Btn>
        </div>
        <div className="hint-text" style={{ marginTop: 8 }}>
          版本、库、资源与整合包实例都保存在这里；切换目录后需要重新安装版本。默认位置是启动器同级的{' '}
          <span className="mono">.minecraft</span>，整个启动器文件夹可以整体拷走。
        </div>
        {paths && settings.gameDir !== paths.defaultGameDir && (
          <div className="row" style={{ marginTop: 8 }}>
            <Btn
              size="sm"
              variant="ghost"
              onClick={async () => {
                await patch({ gameDir: paths.defaultGameDir })
                toast('已改回启动器同级的 .minecraft', 'success')
              }}
            >
              改回默认目录
            </Btn>
            <span className="hint-text mono">{paths.defaultGameDir}</span>
          </div>
        )}
      </div>

      <div className="grid cols-2" style={{ marginTop: 14 }}>
        <div className="card">
          <div className="card-title">内存与 Java</div>
          <Field label={`最大内存：${settings.maxMemory} MB`}>
            <input
              data-focusable="true"
              type="range"
              min={1024}
              max={32768}
              step={512}
              value={settings.maxMemory}
              onChange={(e) => patch({ maxMemory: Number(e.target.value) })}
              style={{ width: '100%', accentColor: '#4ade80' }}
            />
          </Field>
          <Field label={`最小内存：${settings.minMemory} MB`}>
            <input
              data-focusable="true"
              type="range"
              min={256}
              max={8192}
              step={256}
              value={settings.minMemory}
              onChange={(e) => patch({ minMemory: Number(e.target.value) })}
              style={{ width: '100%', accentColor: '#4ade80' }}
            />
          </Field>
          <Field label="额外 JVM 参数">
            <input
              data-focusable="true"
              className="input"
              placeholder="-XX:+UseZGC"
              value={settings.jvmArgs}
              onChange={(e) => patch({ jvmArgs: e.target.value })}
            />
          </Field>
          <Field label="Java 路径（留空则自动选择）">
            <input
              data-focusable="true"
              className="input"
              value={settings.javaPath ?? ''}
              placeholder="自动"
              onChange={(e) => patch({ javaPath: e.target.value || null })}
            />
          </Field>
        </div>

        <div className="card">
          <div className="card-title">窗口</div>
          <div className="row">
            <Field label="宽度">
              <input
                data-focusable="true"
                className="input"
                type="number"
                value={settings.windowWidth}
                onChange={(e) => patch({ windowWidth: Number(e.target.value) })}
              />
            </Field>
            <Field label="高度">
              <input
                data-focusable="true"
                className="input"
                type="number"
                value={settings.windowHeight}
                onChange={(e) => patch({ windowHeight: Number(e.target.value) })}
              />
            </Field>
          </div>
          <Switch on={settings.fullscreen} onChange={(v) => patch({ fullscreen: v })} label="以全屏启动游戏" />
          <Field label="启动游戏时">
            <select
              data-focusable="true"
              className="select"
              value={settings.launchWindowAction}
              onChange={(e) => patch({ launchWindowAction: e.target.value as 'keep' | 'minimize' | 'quit' })}
            >
              <option value="keep">启动游戏时启动器保持不变</option>
              <option value="minimize">启动游戏时启动器最小化</option>
              <option value="quit">启动时彻底关闭启动器</option>
            </select>
          </Field>
          <Field label="关闭启动器时">
            <select
              data-focusable="true"
              className="select"
              value={settings.closeAction}
              onChange={(e) => patch({ closeAction: e.target.value as 'quit' | 'tray' })}
            >
              <option value="quit">彻底关闭启动器</option>
              <option value="tray">最小化启动器（托盘）</option>
            </select>
          </Field>
          <Switch
            on={settings.askOnClose}
            onChange={(v) => patch({ askOnClose: v })}
            label="点关闭按钮时先弹窗询问"
          />
        </div>
      </div>

      <div className="card" style={{ marginTop: 14 }}>
        <div className="card-title">下载</div>
        <div className="grid cols-2">
          <Field label={`下载并发数：${settings.concurrency}（越高越快，被限流时会自动降）`}>
            <input
              data-focusable="true"
              type="range"
              min={4}
              max={128}
              step={4}
              value={settings.concurrency}
              onChange={(e) => patch({ concurrency: Number(e.target.value) })}
              style={{ width: '100%', accentColor: '#4ade80' }}
            />
          </Field>
          <Field label="文件下载保存目录（留空 = 系统下载文件夹）">
            <div className="row" style={{ gap: 8 }}>
              <input className="input mono ellipsis" value={dlDir || '系统下载文件夹'} readOnly />
              <Btn
                size="sm"
                icon="folder"
                onClick={async () => {
                  const dir = await window.rgl.settings.pickDir()
                  if (dir) {
                    setDlDir(dir)
                    await patch({ downloadDir: dir })
                  }
                }}
              >
                选择
              </Btn>
              <Btn size="sm" variant="ghost" onClick={() => window.rgl.app.openPath(dlDir || paths?.root || '.')}>
                打开
              </Btn>
            </div>
          </Field>
        </div>
        <Field label="文件下载（支持 http / https / 磁力链接）">
          <div className="row" style={{ gap: 8 }}>
            <input
              data-focusable="true"
              className="input"
              placeholder="https://example.com/file.zip 或 magnet:?xt=urn:btih:…"
              value={dlUrl}
              onChange={(e) => setDlUrl(e.target.value)}
            />
            <Btn
              variant="primary"
              icon="download"
              disabled={!dlUrl.trim()}
              onClick={async () => {
                try {
                  const r = await window.rgl.download.file({ url: dlUrl.trim(), dir: dlDir || undefined })
                  toast(`已开始下载到 ${r.dir}`, 'success')
                } catch (e) {
                  toast(String(e).replace(/^Error:\s*/, ''), 'error')
                }
              }}
            >
              开始下载
            </Btn>
          </div>
        </Field>
        <div className="hint-text" style={{ marginTop: 8 }}>
          大文件会自动切片、多通道并行（并发数取上面的设置），下完自动合并校验大小；
          进度在左下角下载面板里，展开能看到每个切片/连接走的是哪个源和真实速度。磁力链接走 BT，节点越多越快。
        </div>
      </div>

      <div className="card" style={{ marginTop: 14 }}>
        <div className="card-title">缓存与清理</div>
        <div className="hint-text">
          勾选要清理的目录，点「清理所选」会把该目录整个清空（含里面的缓存文件），清完目录仍保留。只清缓存，不动已安装的版本、实例与存档。
        </div>
        <div className="list" style={{ marginTop: 8 }}>
          {caches.map((c) => {
            const checked = picked.includes(c.key)
            return (
              <div key={c.key} className="list-item" style={{ cursor: 'default', alignItems: 'flex-start' }}>
                <label style={{ display: 'flex', gap: 10, flex: 1, minWidth: 0, cursor: 'pointer' }}>
                  <input
                    data-focusable="true"
                    type="checkbox"
                    className="check"
                    checked={checked}
                    disabled={cleaning || c.size === 0}
                    onChange={() => setPicked(checked ? picked.filter((k) => k !== c.key) : [...picked, c.key])}
                    style={{ marginTop: 4 }}
                  />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="title">
                      {c.label} · {formatBytes(c.size)}
                      <span className="sub" style={{ marginLeft: 8 }}>
                        {c.files} 个文件
                      </span>
                    </div>
                    <div className="sub">{c.desc}</div>
                    <div className="sub mono ellipsis" title={c.dir}>
                      {c.dir}
                    </div>
                  </div>
                </label>
                <Btn size="sm" variant="ghost" icon="folder" onClick={() => window.rgl.app.openPath(c.dir)}>
                  打开
                </Btn>
              </div>
            )
          })}
        </div>
        <div className="row" style={{ marginTop: 8 }}>
          <Btn
            size="sm"
            variant="ghost"
            onClick={() => setPicked(picked.length && picked.length === caches.filter((c) => c.size > 0).length ? [] : caches.filter((c) => c.size > 0).map((c) => c.key))}
          >
            {picked.length && picked.length === caches.filter((c) => c.size > 0).length ? '取消全选' : '全选'}
          </Btn>
          <Btn size="sm" variant="ghost" onClick={() => void loadCaches()} disabled={cleaning}>
            刷新大小
          </Btn>
          <Btn size="sm" variant="danger" onClick={() => void cleanPicked()} disabled={cleaning || picked.length === 0}>
            {cleaning ? '清理中…' : `清理所选（${picked.length}）`}
          </Btn>
          {lastFreed !== null && !cleaning && (
            <span className="hint-text" style={{ alignSelf: 'center' }}>
              上次清理释放 {formatBytes(lastFreed)}
            </span>
          )}
        </div>
        <div className="hint-text" style={{ marginTop: 8 }}>
          另外每次启动都会自动清一遍：tmp 里的整合包解压目录、natives 旧目录、update 更新残留（保留 apply-update.log）。
        </div>
      </div>

      <div className="card" style={{ marginTop: 14 }}>
        <div className="card-title">内容源</div>
        <Field label="版本/资源下载源">
          <select
            data-focusable="true"
            className="select"
            value={settings.downloadSource}
            onChange={(e) => patch({ downloadSource: e.target.value as 'official' | 'bmclapi' })}
          >
            <option value="bmclapi">自动镜像（BMCLAPI / HKMC / FastMirror 按实测速度选）</option>
            <option value="official">仅 Mojang 官方源</option>
          </select>
        </Field>
        <div className="hint-text" style={{ marginTop: 8 }}>
          模组与整合包的搜索、详情、文件列表统一走 MCIM 镜像；镜像不可用时自动直连 Modrinth / CurseForge 官方。
        </div>
      </div>

      <div className="card" style={{ marginTop: 14 }}>
        <div className="card-title">更新</div>
        <div className="update-row">
          <div className="update-info">
            <div className="update-line">
              当前版本 <b>v{version || '…'}</b>
              {update && (
                <span className="hint-text">
                  {update.hasUpdate
                    ? `　· 最新 v${update.latest}`
                    : update.tag
                      ? '　· 已是最新'
                      : '　· 仓库还没有发行版'}
                </span>
              )}
            </div>
            <div className="hint-text">
              {update?.hasUpdate
                ? `发现新版本，更新后配置与整合包不受影响（检查于 ${formatDate(update.checkedAt)}）`
                : `每天第一次打开启动器时自动检查一次，也可以手动点右侧按钮（来自 Gitee 公开仓库）`}
            </div>
          </div>
          <div className="update-actions">
            <Btn
              variant="ghost"
              icon="link"
              onClick={() => void window.rgl.app.openExternal(update?.pageUrl ?? 'https://gitee.com/JBountyWave/rgl/releases')}
            >
              发行版页面
            </Btn>
            {update?.hasUpdate ? (
              <Btn variant="primary" icon="download" onClick={() => setConfirm(update)}>
                立即更新 v{update.latest}
              </Btn>
            ) : (
              <Btn variant="primary" icon="refresh" disabled={checking} onClick={() => void checkUpdate()}>
                {checking ? '检查中…' : '检查更新'}
              </Btn>
            )}
          </div>
        </div>
        {update?.hasUpdate && update.notes && <div className="update-notes">{update.notes}</div>}
        {update?.hasUpdate && (
          <div className="update-actions" style={{ marginTop: 10 }}>
            <Btn variant="ghost" icon="refresh" disabled={checking} onClick={() => void checkUpdate()}>
              {checking ? '检查中…' : '重新检查'}
            </Btn>
          </div>
        )}
      </div>

      <div className="card" style={{ marginTop: 14 }}>
        <div className="card-title">关于</div>
        <div className="about-head">
          <div className="about-brand">
            <div className="about-name">Rastar Group Launcher</div>
            <div className="about-sub">RGL · v{version || '0.1.29'} · MIT 许可 · 便携版（配置与游戏都在启动器同级目录）</div>
          </div>
          <Btn
            variant="ghost"
            size="sm"
            icon="link"
            onClick={() => void window.rgl.app.openExternal('https://gitee.com/JBountyWave/rgl')}
          >
            Gitee 仓库
          </Btn>
        </div>
        <div className="about-list">
          {ABOUT_PROJECTS.map((p) => (
            <div className="about-row" key={p.name}>
              <div className="about-row-main">
                <div className="about-row-name">{p.name}</div>
                <div className="about-row-desc">{p.desc}</div>
              </div>
              <div className="about-links">
                {p.site && (
                  <Btn size="sm" variant="ghost" onClick={() => void window.rgl.app.openExternal(p.site!)}>
                    官网
                  </Btn>
                )}
                {p.github && (
                  <Btn size="sm" variant="ghost" onClick={() => void window.rgl.app.openExternal(p.github!)}>
                    GitHub
                  </Btn>
                )}
                {p.docs && (
                  <Btn size="sm" variant="ghost" onClick={() => void window.rgl.app.openExternal(p.docs!)}>
                    文档
                  </Btn>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>

      {confirm && <UpdateDialog info={confirm} onClose={() => setConfirm(null)} />}
    </div>
  )
}

interface AboutProject {
  name: string
  desc: string
  site?: string
  github?: string
  docs?: string
}

/** 关于栏：启动器用到的项目 / 服务（名称 · 用途 · 官网 · GitHub） */
const ABOUT_PROJECTS: AboutProject[] = [
  {
    name: 'MCIM（Minecraft 模组信息镜像）',
    desc: 'Modrinth 与 CurseForge 的搜索、项目详情、文件列表镜像；本启动器默认全部走它',
    site: 'https://www.mcimirror.top',
    github: 'https://github.com/mcmod-info-mirror',
    docs: 'https://www.mcimirror.top/docs'
  },
  {
    name: 'Modrinth',
    desc: '模组 / 整合包 / 资源包数据源（MCIM 不可用时直连官方）',
    site: 'https://modrinth.com',
    github: 'https://github.com/modrinth/code'
  },
  {
    name: 'CurseForge',
    desc: '模组 / 整合包数据源与整合包格式标准',
    site: 'https://www.curseforge.com',
    docs: 'https://docs.curseforge.com'
  },
  {
    name: 'CurseTools',
    desc: 'CurseForge 的第三方代理，作为镜像之后的兜底',
    site: 'https://curse.tools'
  },
  {
    name: 'MC 百科（mcmod.cn）',
    desc: '中文关键词 → 英文项目名的译名索引，用于中文搜索辅助',
    site: 'https://www.mcmod.cn'
  },
  {
    name: 'BMCLAPI',
    desc: 'Minecraft 原版文件、库与资源文件的国内下载镜像',
    site: 'https://bmclapi2.bangbang93.com',
    github: 'https://github.com/bangbang93/BMCLAPI'
  },
  {
    name: 'authlib-injector',
    desc: '外置登录（第三方皮肤站 / 账号体系）支持',
    github: 'https://github.com/yushijinhun/authlib-injector'
  },
  {
    name: 'Electron',
    desc: '桌面运行框架',
    site: 'https://www.electronjs.org',
    github: 'https://github.com/electron/electron'
  },
  {
    name: 'React',
    desc: '界面渲染',
    site: 'https://react.dev',
    github: 'https://github.com/facebook/react'
  },
  {
    name: 'PCL2-CE',
    desc: '界面布局与交互流程的参考项目',
    github: 'https://github.com/PCL-Community/PCL2-CE'
  },
  {
    name: 'HMCL',
    desc: '版本 JSON 合并、加载器安装思路的参考项目',
    github: 'https://github.com/HMCL-dev/HMCL'
  }
]
