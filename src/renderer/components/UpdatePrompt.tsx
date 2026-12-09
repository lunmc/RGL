import { useEffect, useState } from 'react'
import type { UpdateInfo, UpdateProgress } from '@shared/types'
import { Btn, Modal, ProgressBar, formatDate } from './ui'

function fmtMB(n: number): string {
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

/** 更新确认弹窗：下载新版本 → 覆盖当前 exe → 自动重启 */
export function UpdateDialog({ info, onClose }: { info: UpdateInfo; onClose: () => void }) {
  const [progress, setProgress] = useState<UpdateProgress | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState('')

  useEffect(() => {
    const off = window.rgl.update.onProgress(setProgress)
    return off
  }, [])

  const start = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const r = await window.rgl.update.apply()
      setDone(r.restarted ? '更新完成，正在重启到新版本…' : r.message)
    } catch (e) {
      setError(String(e).replace(/^Error:\s*/, '').slice(0, 200))
      setBusy(false)
      setProgress(null)
    }
  }

  const percent = progress?.percent ?? 0
  const downloading = busy && !done

  return (
    <Modal
      title={done ? '更新完成' : `发现新版本 ${info.latest}`}
      onClose={() => {
        if (busy && !done) return
        onClose()
      }}
      footer={
        done ? (
          <Btn variant="primary" onClick={onClose}>
            好
          </Btn>
        ) : (
          <>
            <Btn variant="ghost" disabled={busy} onClick={onClose}>
              以后再说
            </Btn>
            <Btn variant="primary" icon="download" disabled={busy} onClick={() => void start()}>
              {busy ? '更新中…' : '立即更新'}
            </Btn>
          </>
        )
      }
    >
      <div className="update-modal">
        <div className="update-versions">
          <span className="update-vtag">当前 v{info.current}</span>
          <span className="update-arrow">→</span>
          <span className="update-vtag new">最新 v{info.latest}</span>
          <span className="hint-text">检查于 {formatDate(info.checkedAt)}</span>
        </div>
        {info.notes && <div className="update-notes">{info.notes}</div>}

        {downloading && (
          <div className="update-progress">
            <ProgressBar value={percent} />
            <div className="hint-text">
              {progress?.phase === 'replace'
                ? '正在替换启动器文件…'
                : `正在下载 ${percent}%${progress?.total ? `（${fmtMB(progress.received)} / ${fmtMB(progress.total)}）` : ''}`}
            </div>
          </div>
        )}
        {done && <div className="update-done">{done}</div>}
        {error && <div className="update-error">{error}</div>}

        {!busy && !done && (
          <div className="hint-text">
            点「立即更新」会下载新的便携版并覆盖当前 exe，完成后启动器自动重启；配置、整合包都在同级目录，不受影响。
          </div>
        )}
      </div>
    </Modal>
  )
}

/**
 * 启动时的更新提示：
 * 每天第一次打开启动器时由主进程做一次网络检查（当天已查过则直接读缓存），
 * 发现版本号与仓库最新发行版不一致才弹窗，由用户决定是否更新。
 */
export function UpdatePrompt() {
  const [info, setInfo] = useState<UpdateInfo | null>(null)

  useEffect(() => {
    let alive = true
    window.rgl.update
      .check(false)
      .then((i) => {
        if (alive && i.hasUpdate) setInfo(i)
      })
      .catch(() => {
        /* 启动时静默失败：断网/仓库还没发版都不打扰用户 */
      })
    return () => {
      alive = false
    }
  }, [])

  if (!info) return null
  return <UpdateDialog info={info} onClose={() => setInfo(null)} />
}
