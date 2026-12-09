import { useEffect, useRef, useState } from 'react'
import type { PackProbe } from '@shared/types'
import { Btn, Field, Modal } from './ui'
import { useApp } from '../state/store'

const KIND_LABEL: Record<PackProbe['kind'], string> = {
  modrinth: 'Modrinth',
  curseforge: 'CurseForge',
  multimc: 'MultiMC/Prism',
  atlauncher: 'ATLauncher',
  plain: '普通 zip'
}

/** 允许拖入的整合包扩展名 */
const PACK_EXTS = ['.mrpack', '.zip']

/** 支持拖入导入的页面（首页 / 版本管理 / 整合包） */
const ACTIVE_PAGES = new Set(['home', 'versions', 'modpacks'])

type Loader = '' | 'forge' | 'neoforge' | 'fabric' | 'quilt'

const extOf = (p: string): string => {
  const i = p.lastIndexOf('.')
  return i >= 0 ? p.slice(i).toLowerCase() : ''
}

/** IPC 抛出来的消息带 "Error invoking remote method 'x': Error:" 前缀，展示给用户前剥掉 */
const cleanErr = (e: unknown): string =>
  (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')

/**
 * 拖入整合包 → 识别 → 导入为实例。
 * 首页 / 版本管理 / 整合包三页都生效；不支持的文件（例如 .jar、.rar、文件夹）直接提示。
 */
export function PackDrop() {
  const page = useApp((s) => s.page)
  const toast = useApp((s) => s.toast)
  const refresh = useApp((s) => s.refreshVersions)
  const manifest = useApp((s) => s.manifest)

  const [hover, setHover] = useState(false)
  const [probe, setProbe] = useState<PackProbe | null>(null)
  const [name, setName] = useState('')
  const [mc, setMc] = useState('')
  const [loader, setLoader] = useState<Loader>('')
  const [loaderVer, setLoaderVer] = useState('')
  const [loaderList, setLoaderList] = useState<{ version: string; stable: boolean }[]>([])
  const [busy, setBusy] = useState(false)
  const depth = useRef(0)


  const doImport = async (
    archive: string,
    extra?: { mc?: string; loader?: Loader; loaderVersion?: string; name?: string }
  ): Promise<void> => {
    setBusy(true)
    try {
      await window.rgl.modpacks.importArchive({ archive, ...extra })
      toast('已开始导入整合包，可在左下角查看进度', 'success')
      setProbe(null)
      // 导入是后台任务，结束后由 progress 事件刷新；这里再兜底刷一次
      setTimeout(() => void refresh(), 1500)
    } catch (e) {
      toast(cleanErr(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  const handlePath = async (archive: string): Promise<void> => {
    let pr: PackProbe
    try {
      pr = await window.rgl.modpacks.probeArchive(archive)
    } catch (e) {
      toast(cleanErr(e), 'error')
      return
    }
    // 一律先确认：包里有版本信息就预填，没有就让用户手动选/填
    setProbe(pr)
    setName(pr.name)
    setMc(pr.mc || manifest.find((v) => v.type === 'release')?.id || '')
    setLoader((pr.loader as Loader) ?? '')
    setLoaderVer(pr.loaderVersion ?? '')
    setLoaderList([])
  }

  // 拖拽生命周期：整窗监听，只在支持的页面响应
  useEffect(() => {
    const active = ACTIVE_PAGES.has(page)
    const hasFiles = (e: DragEvent): boolean => {
      const dt = e.dataTransfer
      if (!dt) return false
      if (dt.types.includes('Files')) return true
      return Array.from(dt.types).includes('Files')
    }

    const onEnter = (e: DragEvent): void => {
      if (!hasFiles(e)) return
      e.preventDefault()
      if (!active) return
      depth.current += 1
      setHover(true)
    }
    const onOver = (e: DragEvent): void => {
      if (!hasFiles(e)) return
      // 任何页面都要拦住默认行为，否则 Electron 会直接把窗口导航到本地文件
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = active ? 'copy' : 'none'
      if (active && !hover) setHover(true)
    }
    const onLeave = (e: DragEvent): void => {
      if (!active) return
      depth.current = Math.max(0, depth.current - 1)
      if (depth.current === 0 || (e.clientX === 0 && e.clientY === 0)) {
        depth.current = 0
        setHover(false)
      }
    }
    const onDrop = (e: DragEvent): void => {
      e.preventDefault()
      depth.current = 0
      setHover(false)
      const files = Array.from(e.dataTransfer?.files ?? [])
      if (!files.length) return
      if (!active) {
        toast('整合包请拖到「首页 / 版本管理 / 整合包」页面导入', 'info')
        return
      }
      if (files.length > 1) toast('一次只能导入一个整合包，已取第一个文件', 'info')

      const file = files[0]
      const p = window.rgl.drop.pathForFile(file)
      if (!p) {
        toast('读不到这个文件的磁盘路径，请改用「导入整合包」按钮选择文件', 'error')
        return
      }
      if (!PACK_EXTS.includes(extOf(p))) {
        const ext = extOf(p)
        toast(
          ext
            ? `不支持 ${ext} 文件，整合包请用 .mrpack 或 .zip`
            : '这是文件夹或无法识别的文件，请拖入 .mrpack / .zip 整合包',
          'error'
        )
        return
      }
      void handlePath(p)
    }
    // 拖到窗口外松手时收掉遮罩
    const onDragEnd = (): void => {
      depth.current = 0
      setHover(false)
    }

    window.addEventListener('dragenter', onEnter)
    window.addEventListener('dragover', onOver)
    window.addEventListener('dragleave', onLeave)
    window.addEventListener('drop', onDrop)
    window.addEventListener('dragend', onDragEnd)
    window.addEventListener('blur', onDragEnd)
    return () => {
      window.removeEventListener('dragenter', onEnter)
      window.removeEventListener('dragover', onOver)
      window.removeEventListener('dragleave', onLeave)
      window.removeEventListener('drop', onDrop)
      window.removeEventListener('dragend', onDragEnd)
      window.removeEventListener('blur', onDragEnd)
    }
  }, [page, hover])

  // 换 MC 版本 / 加载器 → 拉加载器版本列表
  useEffect(() => {
    if (!probe || !mc || !loader) {
      setLoaderList([])
      return
    }
    let alive = true
    window.rgl.versions
      .loaderVersions({ loader, mc })
      .then((list) => {
        if (!alive) return
        setLoaderList(list)
        setLoaderVer((cur) => (cur && list.some((l) => l.version === cur) ? cur : list[0]?.version ?? ''))
      })
      .catch(() => alive && setLoaderList([]))
    return () => {
      alive = false
    }
  }, [probe, mc, loader])

  // 拖到其他页面：提示去哪儿放
  useEffect(() => {
    if (ACTIVE_PAGES.has(page)) return
    setHover(false)
  }, [page])

  return (
    <>
      {hover && (
        <div className="drop-layer">
          <div className="drop-card">
            <div className="drop-icon">↓</div>
            <div className="drop-title">松开即可导入整合包</div>
            <div className="drop-sub">
              支持 .mrpack / .zip（Modrinth、CurseForge、FTB、MultiMC/Prism、ATLauncher）
            </div>
          </div>
        </div>
      )}

      {probe && (
        <Modal title={`导入整合包：${probe.name}`} onClose={() => setProbe(null)}>
          <div className="row wrap" style={{ gap: 8, marginBottom: 10 }}>
            <span className="badge accent">{KIND_LABEL[probe.kind]}</span>
            {probe.mods ? <span className="badge">{probe.mods} 个模组</span> : null}
            <span className="badge">{probe.needsVersion ? '包内缺少版本信息' : '版本信息来自包内'}</span>
          </div>
          <div className="hint-text" style={{ marginBottom: 12 }}>
            {probe.needsVersion
              ? '这个包里没有声明 Minecraft 版本，确认实例名、版本与加载器后开始导入（加载器版本留空会自动挑最新稳定版）。'
              : `已从包内读到 Minecraft ${probe.mc}${
                  probe.loader ? ` · ${probe.loader} ${probe.loaderVersion ?? ''}` : ''
                }，确认无误后开始导入。`}
            导入结束时会自动补齐缺失的版本文件、依赖库与资源。
          </div>
          <Field label="实例名">
            <input data-focusable="true" className="input" value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <div className="row wrap" style={{ gap: 10, marginTop: 10, alignItems: 'flex-start' }}>
            <Field label="Minecraft 版本（可手填）">
              <input
                data-focusable="true"
                className="input"
                style={{ width: 170 }}
                list="rgl-drop-mc"
                value={mc}
                placeholder="1.20.1"
                onChange={(e) => setMc(e.target.value)}
              />
              <datalist id="rgl-drop-mc">
                {manifest
                  .filter((v) => v.type === 'release' || v.type === 'snapshot')
                  .slice(0, 120)
                  .map((v) => (
                    <option key={v.id} value={v.id} />
                  ))}
              </datalist>
            </Field>
            <Field label="加载器">
              <select
                data-focusable="true"
                className="select"
                style={{ width: 150 }}
                value={loader}
                onChange={(e) => setLoader(e.target.value as Loader)}
              >
                <option value="">原版</option>
                <option value="neoforge">NeoForge</option>
                <option value="forge">Forge</option>
                <option value="fabric">Fabric</option>
                <option value="quilt">Quilt</option>
              </select>
            </Field>
            {loader && (
              <Field label={loaderList.length ? '加载器版本' : '加载器版本（可手填）'}>
                <input
                  data-focusable="true"
                  className="input"
                  style={{ width: 200 }}
                  list="rgl-drop-loader"
                  value={loaderVer}
                  placeholder="如 21.1.268"
                  onChange={(e) => setLoaderVer(e.target.value)}
                />
                <datalist id="rgl-drop-loader">
                  {loaderList.map((l) => (
                    <option key={l.version} value={l.version}>
                      {l.stable ? `${l.version}（推荐）` : l.version}
                    </option>
                  ))}
                </datalist>
              </Field>
            )}
          </div>
          <div className="row" style={{ justifyContent: 'flex-end', gap: 10, marginTop: 16 }}>
            <Btn variant="ghost" onClick={() => setProbe(null)}>
              取消
            </Btn>
            <Btn
              variant="primary"
              icon="package"
              disabled={busy || !mc || (!!loader && !loaderVer)}
              onClick={() =>
                void doImport(probe.archive, {
                  mc,
                  loader,
                  loaderVersion: loader ? loaderVer : undefined,
                  name: name.trim() || probe.name
                })
              }
            >
              {busy ? '导入中…' : '开始导入'}
            </Btn>
          </div>
        </Modal>
      )}    </>
  )
}
