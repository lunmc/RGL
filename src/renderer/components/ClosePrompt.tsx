import { useEffect, useState } from 'react'
import { Btn, Modal, Switch } from './ui'

/**
 * 点窗口关闭按钮时的选择框（主进程发 app:close-request 唤起）。
 * 勾选「记住」后写回设置，下次点 X 直接执行对应动作。
 */
export function ClosePrompt() {
  const [open, setOpen] = useState(false)
  const [remember, setRemember] = useState(false)

  useEffect(() => {
    return window.rgl.app.onCloseRequest(() => {
      setRemember(false)
      setOpen(true)
    })
  }, [])

  if (!open) return null

  const choose = (action: 'quit' | 'tray'): void => {
    setOpen(false)
    void window.rgl.app.closeChoice(action, remember)
  }

  return (
    <Modal title="关闭启动器" onClose={() => setOpen(false)}>
      <div className="hint-text" style={{ marginBottom: 12 }}>
        彻底关闭会结束启动器进程；最小化只是把窗口收进托盘，正在运行的下载不会中断。
      </div>
      <Switch on={remember} label="记住我的选择，下次不再询问" onChange={setRemember} />
      <div className="row" style={{ justifyContent: 'flex-end', gap: 10, marginTop: 16 }}>
        <Btn variant="ghost" onClick={() => setOpen(false)}>
          取消
        </Btn>
        <Btn icon="folder" onClick={() => choose('tray')}>
          最小化到托盘
        </Btn>
        <Btn variant="primary" icon="power" onClick={() => choose('quit')}>
          彻底关闭
        </Btn>
      </div>
    </Modal>
  )
}
