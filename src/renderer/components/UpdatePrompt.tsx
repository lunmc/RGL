import { useEffect, useState } from 'react'
import type { UpdateInfo } from '@shared/types'
import { Btn, Modal, formatDate } from './ui'

/** 更新确认弹窗：只在版本号与仓库最新发行版不一致时出现 */
export function UpdateDialog({ info, onClose }: { info: UpdateInfo; onClose: () => void }) {
  const openDownload = (): void => {
    void window.rgl.app.openExternal(info.downloadUrl ?? info.pageUrl)
    onClose()
  }
  return (
    <Modal
      title={`发现新版本 ${info.latest}`}
      onClose={onClose}
      footer={
        <>
          <Btn variant="ghost" onClick={onClose}>
            以后再说
          </Btn>
          <Btn variant="primary" icon="download" onClick={openDownload}>
            去下载
          </Btn>
        </>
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
        <div className="hint-text">
          下载新的便携版 exe 后替换掉旧文件即可，配置与整合包都在启动器同级目录，不会被覆盖。
        </div>
      </div>
    </Modal>
  )
}

/**
 * 启动时的更新提示：
 * 每天第一次打开启动器时由主进程做一次网络检查（当天已查过则直接读缓存），
 * 发现版本号与仓库最新发行版不一致才弹窗，由用户决定是否去下载。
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
