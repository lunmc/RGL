import { useEffect, useState } from 'react'
import type { JavaRuntimeManifest } from '@shared/types'
import { Btn, Empty } from '../components/ui'
import { Icon } from '../components/Icon'
import { useApp } from '../state/store'

export function JavaPage() {
  const javas = useApp((s) => s.javas)
  const settings = useApp((s) => s.settings)
  const refresh = useApp((s) => s.refreshJavas)
  const patch = useApp((s) => s.patchSettings)
  const toast = useApp((s) => s.toast)
  const [runtimes, setRuntimes] = useState<JavaRuntimeManifest[]>([])
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    setLoading(true)
    window.rgl.java
      .runtimes()
      .then(setRuntimes)
      .catch((e) => toast(String(e), 'error'))
      .finally(() => setLoading(false))
  }, [])

  const install = async (major: number): Promise<void> => {
    try {
      await window.rgl.java.install(major)
      toast(`开始下载 Java ${major}`, 'success')
    } catch (e) {
      toast(String(e), 'error')
    }
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h2 className="page-title">运行环境</h2>
          <p className="page-desc">自动匹配版本所需 Java；也可以下载启动器托管的 Temurin JRE</p>
        </div>
        <Btn icon="refresh" onClick={refresh}>
          重新检测
        </Btn>
      </div>

      <div className="card">
        <div className="card-title">
          已检测到的 Java <span className="hint">{javas.length} 个</span>
        </div>
        {javas.length === 0 ? (
          <Empty>没有检测到 Java，请先在下方下载一个运行时</Empty>
        ) : (
          <div className="list">
            {javas.map((j) => {
              const active = settings?.javaPath === j.path
              return (
                <div key={j.path} className={`list-item ${active ? 'selected' : ''}`} data-focusable="true">
                  <div className="thumb" style={{ display: 'grid', placeItems: 'center' }}>
                    <Icon name="coffee" />
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="title">
                      Java {j.major}
                      <span className="badge" style={{ marginLeft: 8 }}>
                        {j.vendor}
                      </span>
                      {j.managed && <span className="badge accent" style={{ marginLeft: 6 }}>托管</span>}
                      {active && <span className="badge gold" style={{ marginLeft: 6 }}>已指定</span>}
                    </div>
                    <div className="sub mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {j.path}
                    </div>
                  </div>
                  <Btn size="sm" onClick={() => patch({ javaPath: j.path })}>
                    使用此版本
                  </Btn>
                </div>
              )
            })}
          </div>
        )}
        {settings?.javaPath && (
          <div className="row" style={{ marginTop: 10 }}>
            <Btn size="sm" variant="ghost" onClick={() => patch({ javaPath: null })}>
              恢复自动选择
            </Btn>
          </div>
        )}
      </div>

      <div className="card">
        <div className="card-title">
          <Icon name="download" size={16} /> 下载 Java 运行时
          <span className="hint">Eclipse Temurin JRE · 自动匹配系统架构</span>
        </div>
        {loading ? (
          <Empty>正在获取版本列表…</Empty>
        ) : (
          <div className="java-rt-grid">
            {runtimes.map((r) => (
              <div key={r.major} className="card rt-card">
                <div className="rt-name">Java {r.major}</div>
                <div className="rt-sub">{r.name}</div>
                <Btn size="sm" icon="download" onClick={() => install(r.major)}>
                  安装
                </Btn>
              </div>
            ))}
          </div>
        )}
        <div className="hint-text" style={{ marginTop: 12 }}>
          提示：Minecraft 1.17+ 需要 Java 17，1.20.5+ 建议 Java 21，1.16 及更早使用 Java 8。启动器会读取版本 JSON
          中的 <span className="mono">javaVersion.majorVersion</span> 自动选择。
        </div>
      </div>
    </div>
  )
}
