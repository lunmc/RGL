import { useEffect, useMemo, useState } from 'react'
import type { ExportFormat, InstalledVersion, PackProbe } from '@shared/types'
import { Btn, Empty, Field, Modal, Switch, formatDate } from '../components/ui'
import { Icon } from '../components/Icon'
import { useApp } from '../state/store'
import { loaderLabel, splitBaseVersions } from '../lib/labels'
import { cleanInstanceName, instanceNameError } from '@shared/instanceName'

type Tab = 'installed' | 'install'

const KIND_LABEL: Record<PackProbe['kind'], string> = {
  modrinth: 'Modrinth',
  curseforge: 'CurseForge',
  multimc: 'MultiMC/Prism',
  atlauncher: 'ATLauncher',
  plain: '普通 zip'
}

type AddonKind = 'vanilla' | 'forge' | 'neoforge' | 'fabric' | 'quilt' | 'optifine' | 'labymod'

/** 额外内容：原版是默认项（单独渲染在顶部），这里只列可加装的东西 */
const ADDONS: { kind: AddonKind; label: string; desc: string; loader?: 'forge' | 'neoforge' | 'fabric' | 'quilt' }[] = [
  { kind: 'forge', label: 'Forge', desc: '最广泛兼容的模组加载器（API 内置，无需另装）', loader: 'forge' },
  { kind: 'neoforge', label: 'NeoForge', desc: 'Forge 分叉，1.20.2 起的新版本主流（API 内置）', loader: 'neoforge' },
  { kind: 'fabric', label: 'Fabric', desc: '轻量、更新快，配套 Fabric API', loader: 'fabric' },
  { kind: 'quilt', label: 'Quilt', desc: 'Fabric 兼容的社区分支，配套 QFAPI 或 Fabric API', loader: 'quilt' },
  { kind: 'optifine', label: 'OptiFine', desc: '光影与优化（可单独装，也可叠加加载器）' },
  { kind: 'labymod', label: 'LabyMod (Laby Client)', desc: '整包客户端，自带 190+ 功能，独立成一个实例' }
]

/** 加载器配套：Fabric / Quilt 靠外置 API 才有完整模组接口 */
type CompanionKind = 'fabric-api' | 'qfapi'

interface CompanionDef {
  kind: CompanionKind
  label: string
  desc: string
}

const COMPANION_DEFS: Record<CompanionKind, CompanionDef> = {
  'fabric-api': { kind: 'fabric-api', label: 'Fabric API', desc: 'Fabric 官方 API，Quilt 也能加载' },
  qfapi: { kind: 'qfapi', label: 'QFAPI / QSL', desc: 'Quilt 官方标准库，内含 Fabric API 兼容层' }
}

interface OptiBuild {
  type: string
  patch: string
  filename: string
  preview: boolean
}

interface ApiBuild {
  id: string
  versionNumber: string
  fileSize: number
}

interface AddonSupport {
  fabric: boolean
  quilt: boolean
  forge: boolean
  neoforge: boolean
  optifine: boolean
  labymod: boolean
  fabricApi: boolean
  qfapi: boolean
}

/** QFAPI 8.x 要求 Quilt Loader ≥ 0.23.1，旧加载器会直接崩溃，选中 QFAPI 时过滤掉 */
function qfapiLoaderOk(v: string): boolean {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v)
  if (!m) return false
  const [a, b, c] = [Number(m[1]), Number(m[2]), Number(m[3])]
  return a > 0 || b > 23 || (b === 23 && c >= 1)
}

/**
 * OptiFine 能不能当模组和加载器一起跑：
 * 只有 Forge 1.8.9 ~ 1.16.5 的 OptiFine jar 自带 mods.toml / OptiFineForgeTweaker，可以直接丢进 mods
 * （装的时候还会再校验一次 jar）；1.17 之后官方不支持，Fabric 端要额外装 OptiFabric。
 */
function optifineOverlayOk(mc: string): boolean {
  const m = /^1\.(\d+)(?:\.(\d+))?/.exec(mc)
  if (!m) return false
  const minor = Number(m[1])
  const patch = Number(m[2] ?? 0)
  if (minor < 8) return false
  if (minor < 16) return true
  return minor === 16 && patch <= 5
}

/** 加载器 + 配套模组：两段都能选版本（PCL2 的两行式布局），Quilt 的配套是二选一 */
function LoaderInstaller(props: {
  loaderLabel: string
  loaders: { version: string; stable: boolean }[]
  companions: CompanionDef[]
  apiLists: Partial<Record<CompanionKind, ApiBuild[]>>
  picking: boolean
  apiPicking: boolean
  onInstall: (loaderVersion: string, companion: CompanionKind | null, versionId: string | null) => void
}) {
  const [loader, setLoader] = useState('')
  const [choice, setChoice] = useState<CompanionKind | 'none'>(props.companions[0]?.kind ?? 'none')
  const [api, setApi] = useState<string>('')

  useEffect(() => {
    if (!loader && props.loaders.length) setLoader(props.loaders[0].version)
  }, [props.loaders])
  useEffect(() => {
    const list = choice === 'none' ? [] : (props.apiLists[choice] ?? [])
    if (list.length && !list.some((a) => a.id === api)) setApi(list[0].id)
  }, [choice, props.apiLists])

  const list = choice === 'none' ? [] : (props.apiLists[choice] ?? [])
  const apiLabel = list.find((a) => a.id === api)?.versionNumber
  const companionLabel = choice === 'none' ? '' : COMPANION_DEFS[choice].label
  const multi = props.companions.length > 1
  const shownLoaders = choice === 'qfapi' ? props.loaders.filter((l) => qfapiLoaderOk(l.version)) : props.loaders

  useEffect(() => {
    if (shownLoaders.some((l) => l.version === loader)) return
    if (shownLoaders.length) setLoader(shownLoaders[0].version)
  }, [choice, props.loaders])

  return (
    <>
      <div className="addon-sub">加载器版本 · {props.loaderLabel} Loader</div>
      {props.picking && <div className="hint-text">加载版本列表…</div>}
      {!props.picking && props.loaders.length === 0 && (
        <div className="hint-text">这个版本没有可用的 {props.loaderLabel} 加载器</div>
      )}
      <div className="chip-list">
        {shownLoaders.slice(0, 24).map((lv) => (
          <button
            key={lv.version}
            data-focusable="true"
            className={`chip ${loader === lv.version ? 'on' : ''}`}
            onClick={() => setLoader(lv.version)}
          >
            {lv.version}
            {lv.stable ? <span className="chip-tag">推荐</span> : null}
          </button>
        ))}
      </div>

      <div className="addon-sub">
        {multi ? '配套 API · 二选一（也可以都不装）' : `${props.companions[0]?.label ?? 'API'} · 模组本体，多数模组都需要它`}
      </div>
      <div className="chip-list">
        <button data-focusable="true" className={`chip ${choice === 'none' ? 'on' : ''}`} onClick={() => setChoice('none')}>
          不装
        </button>
        {props.companions.map((c) => (
          <button
            key={c.kind}
            data-focusable="true"
            className={`chip ${choice === c.kind ? 'on' : ''}`}
            onClick={() => setChoice(c.kind)}
          >
            {c.label}
            {c.kind === props.companions[0].kind ? <span className="chip-tag">推荐</span> : null}
          </button>
        ))}
      </div>
      {multi && choice !== 'none' && (
        <div className="hint-text" style={{ marginBottom: 6 }}>
          {COMPANION_DEFS[choice].desc}
        </div>
      )}

      {choice !== 'none' && (
        <>
          {props.apiPicking && <div className="hint-text">加载 {companionLabel} 版本…</div>}
          {!props.apiPicking && list.length === 0 && (
            <div className="hint-text">这个版本没有可用的 {companionLabel}</div>
          )}
          <div className="chip-list">
            {list.map((v, i) => (
              <button
                key={v.id}
                data-focusable="true"
                className={`chip ${api === v.id ? 'on' : ''}`}
                onClick={() => setApi(v.id)}
              >
                {v.versionNumber}
                {i === 0 ? <span className="chip-tag">最新</span> : null}
              </button>
            ))}
          </div>
        </>
      )}

      <div className="row" style={{ marginTop: 12, gap: 10 }}>
        <Btn
          size="sm"
          variant="primary"
          icon="download"
          onClick={() => props.onInstall(loader, choice === 'none' ? null : choice, choice === 'none' ? null : api || null)}
          disabled={!loader || (choice !== 'none' && !!apiLabel === false)}
        >
          安装 {props.loaderLabel} {loader}
          {choice !== 'none' && apiLabel ? ` + ${companionLabel} ${apiLabel}` : ''}
        </Btn>
        <span className="hint-text">
          会先补原版，再装加载器，最后把{choice === 'none' ? '' : ` ${companionLabel}`}放进实例的 mods
        </span>
      </div>
    </>
  )
}

export function VersionsPage() {
  const versions = useApp((s) => s.versions)
  const manifest = useApp((s) => s.manifest)
  const toast = useApp((s) => s.toast)
  const refresh = useApp((s) => s.refreshVersions)
  const setSelected = useApp((s) => s.setSelectedVersion)
  const setPage = useApp((s) => s.setPage)

  const [tab, setTab] = useState<Tab>('installed')
  const [query, setQuery] = useState('')
  const [type, setType] = useState<'release' | 'snapshot' | 'all'>('release')

  /* 二级安装流程 */
  const [flowMc, setFlowMc] = useState<string | null>(null)
  const [openAddon, setOpenAddon] = useState<AddonKind | null>(null)
  const [loaderVersions, setLoaderVersions] = useState<{ version: string; stable: boolean }[]>([])
  const [ofBuilds, setOfBuilds] = useState<OptiBuild[]>([])
  /** 新建 Forge 实例时附加的 OptiFine 构建（`type_patch`，'' = 不附加） */
  const [forgeOf, setForgeOf] = useState('')
  const [labyBuilds, setLabyBuilds] = useState<
    { channel: 'production' | 'snapshot'; label: string; version: string; mcVersion: string }[]
  >([])
  const [apiLists, setApiLists] = useState<Partial<Record<CompanionKind, ApiBuild[]>>>({})
  const [apiPicking, setApiPicking] = useState(false)
  const [picking, setPicking] = useState(false)
  /* 这个 MC 版本支持哪些加载器 / 组件：不支持的直接不显示入口 */
  const [support, setSupport] = useState<AddonSupport | null>(null)
  const [supporting, setSupporting] = useState(false)

  /* 版本隔离 */
  const [iso, setIso] = useState<Record<string, { isolated: boolean; custom: boolean; dir: string }>>({})

  /* 整合包导入 / 导出 */
  const [impProbe, setImpProbe] = useState<PackProbe | null>(null)
  const [impMc, setImpMc] = useState('')
  const [impLoader, setImpLoader] = useState<'' | 'forge' | 'neoforge' | 'fabric' | 'quilt'>('')
  const [impLoaderVer, setImpLoaderVer] = useState('')
  const [impLoaderList, setImpLoaderList] = useState<{ version: string; stable: boolean }[]>([])
  const [impName, setImpName] = useState('')
  const [impBusy, setImpBusy] = useState(false)
  const [expFor, setExpFor] = useState<string | null>(null)
  const [expFormat, setExpFormat] = useState<ExportFormat>('mrpack')
  const [expSaves, setExpSaves] = useState(false)
  const [expBusy, setExpBusy] = useState(false)

  /** 安装前确认：可改实例名（文件夹名同步） */
  const [ask, setAsk] = useState<{ title: string; name: string; run: (name: string) => Promise<void> } | null>(null)
  const [askName, setAskName] = useState('')
  const [askErr, setAskErr] = useState('')

  const openAsk = (v: { title: string; name: string; run: (name: string) => Promise<void> }): void => {
    setAsk(v)
    setAskName(v.name)
    setAskErr('')
  }

  /* 被实例继承的基础版本默认折叠，避免「装一个 Forge 出现两个版本」 */
  const [showBases, setShowBases] = useState(() => localStorage.getItem('rgl.showBases') === '1')
  const { playable, bases } = useMemo(() => splitBaseVersions(versions), [versions])
  const baseIds = useMemo(() => new Set(bases.map((b) => b.id)), [bases])
  const visible = showBases ? [...playable, ...bases] : playable

  const releases = useMemo(() => manifest.filter((v) => v.type === 'release'), [manifest])

  // 每次回到「已安装」都重新扫一遍磁盘：安装/删除/外部改动都能立刻反映出来
  useEffect(() => {
    if (tab === 'installed' && !flowMc) void refresh()
  }, [tab, flowMc])

  const loadIso = async (ids: string[]): Promise<void> => {
    const entries = await Promise.all(
      ids.map(async (id) => [id, await window.rgl.versions.isolationInfo(id)] as const)
    )
    setIso(Object.fromEntries(entries))
  }

  const toggleIso = async (id: string, on: boolean): Promise<void> => {
    try {
      const r = await window.rgl.versions.setIsolated(id, on)
      setIso((prev) => ({ ...prev, [id]: r }))
      toast(on ? '已开启版本隔离' : '已关闭版本隔离，内容目录改为游戏根目录', 'success')
    } catch (e) {
      toast(String(e), 'error')
    }
  }

  /* ------------------------- 整合包导入 / 导出 ------------------------- */

  const runImport = async (probe: PackProbe, extra?: { mc?: string; loader?: '' | 'forge' | 'neoforge' | 'fabric' | 'quilt'; loaderVersion?: string; name?: string }): Promise<void> => {
    setImpBusy(true)
    try {
      await window.rgl.modpacks.importArchive({ archive: probe.archive, ...extra })
      toast('已开始导入整合包，可在左下角查看进度', 'success')
      setImpProbe(null)
      setTimeout(() => void refresh(), 1500)
    } catch (e) {
      toast(String(e instanceof Error ? e.message : e), 'error')
    } finally {
      setImpBusy(false)
    }
  }

  /** 打开导入确认框：包里有版本就预填，没有就让用户补 */
  const openImport = (probe: PackProbe): void => {
    setImpProbe(probe)
    setImpName(probe.name)
    setImpMc(probe.mc || manifest.find((v) => v.type === 'release')?.id || '')
    setImpLoader((probe.loader as 'forge' | 'neoforge' | 'fabric' | 'quilt') ?? '')
    setImpLoaderVer(probe.loaderVersion ?? '')
    setImpLoaderList([])
  }

  const startImport = async (): Promise<void> => {
    try {
      const probe = await window.rgl.modpacks.probeFile()
      if (!probe) return
      // 一律先确认：与拖入导入走同一个确认框
      openImport(probe)
    } catch (e) {
      toast(String(e instanceof Error ? e.message : e), 'error')
    }
  }

  // 导入弹窗里换了 MC 版本 / 加载器 → 拉可用加载器版本
  useEffect(() => {
    if (!impProbe || !impMc || !impLoader) {
      setImpLoaderList([])
      return
    }
    let alive = true
    window.rgl.versions
      .loaderVersions({ loader: impLoader, mc: impMc })
      .then((list) => {
        if (!alive) return
        setImpLoaderList(list)
        setImpLoaderVer((cur) => (cur && list.some((l) => l.version === cur) ? cur : list[0]?.version ?? ''))
      })
      .catch(() => alive && setImpLoaderList([]))
    return () => {
      alive = false
    }
  }, [impProbe, impMc, impLoader])

  const startExport = (versionId: string): void => {
    setExpFor(versionId)
    setExpFormat('mrpack')
    setExpSaves(false)
  }

  const doExport = async (): Promise<void> => {
    if (!expFor) return
    setExpBusy(true)
    try {
      const taskId = await window.rgl.modpacks.exportInstance({
        versionId: expFor,
        format: expFormat,
        includeSaves: expSaves
      })
      if (!taskId) return
      toast('开始导出整合包，可在左下角查看进度', 'success')
      setExpFor(null)
    } catch (e) {
      toast(String(e instanceof Error ? e.message : e), 'error')
    } finally {
      setExpBusy(false)
    }
  }

  useEffect(() => {
    if (versions.length) loadIso(versions.map((v) => v.id))
  }, [versions.length])

  useEffect(() => {
    if (!flowMc) {
      setSupport(null)
      return
    }
    setSupport(null)
    setSupporting(true)
    window.rgl.versions
      .addonSupport({ mc: flowMc })
      .then(setSupport)
      .catch((e) => toast(String(e), 'error'))
      .finally(() => setSupporting(false))
  }, [flowMc])

  useEffect(() => {
    if (!flowMc || !openAddon) return
    setPicking(true)
    setLoaderVersions([])
    setOfBuilds([])
    setForgeOf('')
    setLabyBuilds([])
    setApiLists({})
    const addon = ADDONS.find((a) => a.kind === openAddon)
    const job = addon?.loader
      ? window.rgl.versions.loaderVersions({ loader: addon.loader, mc: flowMc }).then(setLoaderVersions)
      : openAddon === 'optifine'
        ? window.rgl.versions.optifineVersions(flowMc).then(setOfBuilds)
        : openAddon === 'labymod'
          ? window.rgl.versions.labymodVersions({ mc: flowMc }).then(setLabyBuilds)
          : Promise.resolve()
    job.catch((e) => toast(String(e), 'error')).finally(() => setPicking(false))

    // Forge 面板里的「附加 OptiFine」也要一份构建列表
    if (openAddon === 'forge' && optifineOverlayOk(flowMc)) {
      window.rgl.versions
        .optifineVersions(flowMc)
        .then(setOfBuilds)
        .catch(() => setOfBuilds([]))
    }

    // Fabric / Quilt 还要拉配套 API 的版本列表（完整安装 = 加载器 + API）
    const kinds: CompanionKind[] =
      openAddon === 'fabric' ? ['fabric-api'] : openAddon === 'quilt' ? ['qfapi', 'fabric-api'] : []
    if (kinds.length) {
      setApiPicking(true)
      Promise.all(
        kinds.map(async (kind) => {
          const list = await window.rgl.versions.companionVersions({ kind, mc: flowMc })
          setApiLists((m) => ({ ...m, [kind]: list }))
        })
      )
        .catch((e) => toast(String(e), 'error'))
        .finally(() => setApiPicking(false))
    }
  }, [flowMc, openAddon])

  const filteredManifest = useMemo(() => {
    return manifest
      .filter((v) => (type === 'all' ? true : v.type === type))
      .filter((v) => !query || v.id.toLowerCase().includes(query.toLowerCase()))
      .slice(0, 160)
  }, [manifest, query, type])

  const installedFor = (mc: string, kind: AddonKind): InstalledVersion | undefined => {
    if (kind === 'vanilla') return versions.find((v) => v.id === mc)
    if (kind === 'optifine') return versions.find((v) => v.id.startsWith(`${mc}-OptiFine`))
    if (kind === 'labymod') return versions.find((v) => /^labymod/i.test(v.id))
    return versions.find((v) => v.id.startsWith(`${mc}-${kind}`))
  }

  const installVanilla = async (mc: string, name?: string): Promise<void> => {
    if (name === undefined) {
      openAsk({ title: `安装原版 ${mc}`, name: mc, run: (n) => installVanilla(mc, n) })
      return
    }
    try {
      await window.rgl.versions.installVanilla(mc, name)
      toast(`已开始安装 ${name}`, 'success')
    } catch (e) {
      toast(String(e), 'error')
    }
  }

  const installLoader = async (
    mc: string,
    loader: 'forge' | 'neoforge' | 'fabric' | 'quilt',
    v: string,
    optifine: OptiBuild | null = null,
    name?: string
  ): Promise<void> => {
    if (name === undefined) {
      const label =
        loader === 'forge' ? 'Forge' : loader === 'neoforge' ? 'NeoForge' : loader === 'fabric' ? 'Fabric' : 'Quilt'
      openAsk({
        title: `安装 ${label} ${v}`,
        name: `${mc}-${loader}-${v}`,
        run: (n) => installLoader(mc, loader, v, optifine, n)
      })
      return
    }
    try {
      if (loader === 'forge' && optifine) {
        await window.rgl.versions.installForge({
          mc,
          loaderVersion: v,
          optifine: { type: optifine.type, patch: optifine.patch, filename: optifine.filename },
          name
        })
        toast(`已开始安装 ${name}（Forge ${v} + OptiFine ${optifine.type}_${optifine.patch}）`, 'success')
        return
      }
      await window.rgl.versions.installLoader({ mc, loader, loaderVersion: v, name })
      toast(`已开始安装 ${name}`, 'success')
    } catch (e) {
      toast(String(e), 'error')
    }
  }

  const installOptifine = async (mc: string, b: OptiBuild, name?: string): Promise<void> => {
    if (name === undefined) {
      openAsk({
        title: `安装 OptiFine ${b.type}_${b.patch}`,
        name: `${mc}-OptiFine_${b.type}_${b.patch}`,
        run: (n) => installOptifine(mc, b, n)
      })
      return
    }
    try {
      await window.rgl.versions.installOptifine({ mc, type: b.type, patch: b.patch, filename: b.filename, name })
      toast(`已开始安装 ${name}`, 'success')
    } catch (e) {
      toast(String(e), 'error')
    }
  }

  const installWithCompanion = async (
    mc: string,
    loader: 'fabric' | 'quilt',
    loaderVersion: string,
    companion: CompanionKind | null,
    companionVersionId: string | null,
    name?: string
  ): Promise<void> => {
    if (name === undefined) {
      openAsk({
        title: `安装 ${loader === 'fabric' ? 'Fabric' : 'Quilt'} ${loaderVersion}`,
        name: `${mc}-${loader}-${loaderVersion}`,
        run: (n) => installWithCompanion(mc, loader, loaderVersion, companion, companionVersionId, n)
      })
      return
    }
    try {
      await window.rgl.versions.installLoaderWithCompanion({
        mc,
        loader,
        loaderVersion,
        companion,
        companionVersionId,
        name
      })
      const extra = companion ? ` + ${COMPANION_DEFS[companion].label}` : ''
      toast(`已开始安装 ${name}${extra}`, 'success')
    } catch (e) {
      toast(String(e), 'error')
    }
  }

  const installLabyModBuild = async (
    mc: string,
    b: { channel: 'production' | 'snapshot'; label: string; version?: string },
    name?: string
  ): Promise<void> => {
    if (name === undefined) {
      openAsk({
        title: `安装 LabyMod ${b.label}`,
        name: `LabyMod-${b.version ?? b.channel}-${mc}`,
        run: (n) => installLabyModBuild(mc, b, n)
      })
      return
    }
    try {
      await window.rgl.versions.installLabyMod({ mc, channel: b.channel, name })
      toast(`已开始安装 ${name}`, 'success')
    } catch (e) {
      toast(String(e), 'error')
    }
  }

  const openLabyMod = async (): Promise<void> => {
    try {
      await window.rgl.versions.labymodDownload()
      toast('已打开 LabyMod 官方下载页', 'success')
    } catch (e) {
      toast(String(e), 'error')
    }
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h2 className="page-title">版本管理</h2>
          <p className="page-desc">每个版本都是一个完整实例（<span className="mono">versions/&lt;版本&gt;</span>），加载器 / OptiFine 可选加装</p>
        </div>
        <div className="row" style={{ gap: 10 }}>
          <Btn icon="package" onClick={() => void startImport()}>
            导入整合包
          </Btn>
          <Btn icon="refresh" onClick={() => refresh()}>
            刷新
          </Btn>
        </div>
      </div>

      <div className="tabs">
        {(
          [
            ['installed', `已安装 (${playable.length})`],
            ['install', '安装游戏']
          ] as [Tab, string][]
        ).map(([k, label]) => (
          <button key={k} data-focusable="true" className={`tab ${tab === k ? 'active' : ''}`} onClick={() => setTab(k)}>
            {label}
          </button>
        ))}
      </div>

      {/* -------------------------------- 已安装 -------------------------------- */}
      {tab === 'installed' &&
        (visible.length === 0 ? (
          <Empty>还没有安装任何版本，切到「安装游戏」开始</Empty>
        ) : (
          <>
            <div className="list">
              {visible.map((v) => {
              const info = iso[v.id]
              const isBase = baseIds.has(v.id)
              return (
                <div
                  key={v.id}
                  className="list-item version-row"
                  data-focusable="true"
                  style={isBase ? { opacity: 0.72 } : undefined}
                  onClick={() => setSelected(v.id)}
                >
                  <div className="thumb" style={{ display: 'grid', placeItems: 'center' }}>
                    <Icon name="cube" />
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="title">
                      {v.id}
                      {v.instance && (
                        <span className="badge" style={{ marginLeft: 8 }}>
                          实例
                        </span>
                      )}
                      {isBase && (
                        <span className="badge" style={{ marginLeft: 8 }}>
                          基础版本
                        </span>
                      )}
                      {info?.isolated === false ? (
                        <span className="badge" style={{ marginLeft: 8 }}>共用目录</span>
                      ) : (
                        <span className="badge accent" style={{ marginLeft: 8 }}>完整实例</span>
                      )}
                    </div>
                    <div className="sub">
                      {loaderLabel(v.loader)}
                      {v.loaderVersion ? ` ${v.loaderVersion}` : ''}
                      {v.inheritedFrom ? ` · 基于 ${v.inheritedFrom}` : ''}
                      {v.javaMajor ? ` · Java ${v.javaMajor}` : ''}
                    </div>
                    <div className="sub mono ellipsis" title={info?.dir}>
                      {info?.dir ?? '…'}
                    </div>
                  </div>
                  <span
                    onClick={(e) => e.stopPropagation()}
                    title="版本隔离：开启后 mods/存档/config 都在 versions/<版本> 里；关闭后回到游戏根目录共用"
                  >
                    <Switch
                      on={info?.isolated !== false}
                      label="隔离"
                      onChange={(on) => void toggleIso(v.id, on)}
                    />
                  </span>
                  <Btn
                    size="sm"
                    onClick={(e) => {
                      e.stopPropagation()
                      setSelected(v.id)
                      setPage('home')
                    }}
                  >
                    <Icon name="play" size={14} /> 启动
                  </Btn>
                  <Btn
                    size="sm"
                    variant="ghost"
                    title="导出为整合包（可选 Modrinth / CurseForge / MultiMC 方案）"
                    onClick={(e) => {
                      e.stopPropagation()
                      startExport(v.id)
                    }}
                  >
                    <Icon name="upload" size={14} />
                  </Btn>
                  <Btn
                    size="sm"
                    variant="ghost"
                    onClick={(e) => {
                      e.stopPropagation()
                      window.rgl.versions.openFolder(v.id)
                    }}
                  >
                    <Icon name="folder" size={14} />
                  </Btn>
                  <Btn
                    size="sm"
                    variant="danger"
                    onClick={async (e) => {
                      e.stopPropagation()
                      const extra = '\n\n这个版本是完整实例，文件夹里的存档、模组、配置会一起删除。'
                      if (!confirm(`确定删除版本 ${v.id}？${extra}`)) return
                      await window.rgl.versions.remove(v.id)
                      refresh()
                      toast('已删除', 'success')
                    }}
                  >
                    <Icon name="trash" size={14} />
                  </Btn>
                </div>
              )
              })}
            </div>
            {bases.length > 0 && (
              <button
                className="base-toggle"
                data-focusable="true"
                onClick={() => {
                  const next = !showBases
                  setShowBases(next)
                  localStorage.setItem('rgl.showBases', next ? '1' : '0')
                }}
              >
                <span className="chevron">{showBases ? '⌃' : '⌄'}</span>
                {showBases ? '隐藏基础版本' : `显示 ${bases.length} 个基础版本`}
                <span className="hint-text">
                  {showBases
                    ? '基础版本只提供 jar，不用单独启动'
                    : `（${bases.map((b) => b.id).join('、')} 仅提供 jar，不用单独启动）`}
                </span>
              </button>
            )}
          </>
        ))}

      {/* ------------------------------- 安装游戏 ------------------------------- */}
      {tab === 'install' && !flowMc && (
        <>
          <div className="row" style={{ marginBottom: 12 }}>
            <input
              data-focusable="true"
              className="input"
              placeholder="搜索版本号，例如 1.20.1"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              style={{ maxWidth: 320 }}
            />
            <select
              data-focusable="true"
              className="select"
              style={{ maxWidth: 160 }}
              value={type}
              onChange={(e) => setType(e.target.value as typeof type)}
            >
              <option value="release">正式版</option>
              <option value="snapshot">快照</option>
              <option value="all">全部</option>
            </select>
          </div>
          {filteredManifest.length === 0 ? (
            <Empty>没有匹配的版本</Empty>
          ) : (
            <div className="grid auto">
              {filteredManifest.map((v) => {
                const installed = versions.some((x) => x.id === v.id || x.inheritedFrom === v.id)
                return (
                  <div
                    key={v.id}
                    className="card selectable"
                    data-focusable="true"
                    style={{ padding: 14, cursor: 'pointer' }}
                    onClick={() => {
                      setFlowMc(v.id)
                      setOpenAddon(null)
                    }}
                  >
                    <div className="row between">
                      <div>
                        <div style={{ fontWeight: 650 }}>{v.id}</div>
                        <div style={{ fontSize: 11, color: 'var(--muted)' }}>{formatDate(Date.parse(v.releaseTime))}</div>
                      </div>
                      <span className="chevron">›</span>
                    </div>
                    {installed && <div className="hint-text" style={{ marginTop: 6 }}>已安装</div>}                  </div>
                )
              })}
            </div>
          )}
        </>
      )}

      {tab === 'install' && flowMc && (
        <div className="install-flow">
          <div className="flow-head">
            <button
              className="icon-btn"
              data-focusable="true"
              data-focus-skip="true"
              onClick={() => {
                setFlowMc(null)
                setOpenAddon(null)
              }}
              title="返回版本列表"
            >
              <Icon name="back" />
            </button>
            <div className="flow-icon">
              <Icon name="cube" />
            </div>
            <div style={{ flex: 1 }}>
              <div className="flow-title">{flowMc}</div>
              <div className="hint-text">默认安装原版；需要模组或光影时，再从下面的额外内容里加装</div>
            </div>
          </div>

          {/* 默认项：原版 */}
          {(() => {
            const base = installedFor(flowMc, 'vanilla')
            return (
              <div className={`flow-vanilla ${base ? 'ok' : ''}`}>
                <div className="row" style={{ gap: 10, minWidth: 0, flex: 1 }}>
                  <div className="flow-icon" style={{ width: 32, height: 32 }}>
                    <Icon name="cube" />
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <div className="addon-name">
                      原版{' '}
                      <span className="badge accent">默认</span>
                    </div>
                    <div className="addon-desc">Mojang 官方 {flowMc}，额外内容都装在它之上</div>
                  </div>
                </div>
                <span className={`addon-status ${base ? 'ok' : ''}`}>{base ? `已安装 ${base.id}` : '未安装'}</span>
                <Btn
                  size="sm"
                  variant="primary"
                  icon="download"
                  data-focus-first={base ? undefined : 'true'}
                  onClick={() => installVanilla(flowMc)}
                >
                  {base ? '重新安装' : '安装原版'}
                </Btn>
              </div>
            )
          })()}

          <div className="section-label">
            额外内容 <span className="hint-text">可选 · 不选就只装原版</span>
          </div>

          {supporting && !support && <div className="hint-text">正在核对该版本支持哪些加载器…</div>}

          <div className="addon-list">
            {ADDONS.filter((a) => {
              if (!support) return false
              if (a.kind === 'optifine') return support.optifine
              if (a.kind === 'labymod') return support.labymod
              return support[a.kind as 'forge' | 'neoforge' | 'fabric' | 'quilt']
            }).map((a, idx) => {
              const has = installedFor(flowMc, a.kind)
              const open = openAddon === a.kind
              return (
                <div key={a.kind} className={`addon ${open ? 'open' : ''}`}>
                  <div
                    className="addon-row"
                    data-focusable="true"
                    data-focus-first={idx === 0 ? 'true' : undefined}
                    onClick={() => setOpenAddon(open ? null : a.kind)}
                  >
                    <div style={{ flex: 1 }}>
                      <div className="addon-name">{a.label}</div>
                      <div className="addon-desc">{a.desc}</div>
                    </div>
                    <span className={`addon-status ${has ? 'ok' : ''}`}>
                      {has ? `已安装 ${has.id}` : '可以添加'}
                    </span>
                    <span className="chevron">{open ? '⌄' : '›'}</span>
                  </div>

                  {open && (
                    <div className="addon-body">
                      {a.kind === 'fabric' || a.kind === 'quilt' ? (
                        <LoaderInstaller
                          loaderLabel={a.kind === 'fabric' ? 'Fabric' : 'Quilt'}
                          loaders={loaderVersions}
                          companions={
                            a.kind === 'quilt'
                              ? [
                                  ...(support?.qfapi === false ? [] : [COMPANION_DEFS.qfapi]),
                                  ...(support?.fabricApi === false ? [] : [COMPANION_DEFS['fabric-api']])
                                ]
                              : [COMPANION_DEFS['fabric-api']]
                          }
                          apiLists={apiLists}
                          picking={picking}
                          apiPicking={apiPicking}
                          onInstall={(lv, companion, apiId) =>
                            installWithCompanion(flowMc, a.kind as 'fabric' | 'quilt', lv, companion, apiId)
                          }
                        />
                      ) : a.loader ? (
                        <>
                          {picking && <div className="hint-text">加载版本列表…</div>}
                          {!picking && loaderVersions.length === 0 && (
                            <div className="hint-text">这个版本没有可用的 {a.label} 构建</div>
                          )}
                          {/* Forge 新建实例时可以直接勾上 OptiFine（1.8.9~1.16.5，jar 里带 mods.toml） */}
                          {a.kind === 'forge' && optifineOverlayOk(flowMc) && (
                            <>
                              <div className="addon-sub">附加 OptiFine（可选，装进新实例的 mods）</div>
                              <div className="chip-list">
                                <button
                                  data-focusable="true"
                                  className={`chip ${forgeOf === '' ? 'on' : ''}`}
                                  onClick={() => setForgeOf('')}
                                >
                                  不附加
                                </button>
                                {ofBuilds.slice(0, 8).map((b) => {
                                  const key = `${b.type}_${b.patch}`
                                  return (
                                    <button
                                      key={key}
                                      data-focusable="true"
                                      className={`chip ${forgeOf === key ? 'on' : ''}`}
                                      onClick={() => setForgeOf(key)}
                                    >
                                      {key}
                                      {b.preview ? <span className="chip-tag">预览</span> : null}
                                    </button>
                                  )
                                })}
                              </div>
                            </>
                          )}
                          <div className="addon-sub" style={{ marginTop: 10 }}>
                            加载器版本 · {a.label}
                          </div>
                          <div className="chip-list">
                            {loaderVersions.slice(0, 24).map((lv) => (
                              <button
                                key={lv.version}
                                data-focusable="true"
                                className="chip"
                                onClick={() =>
                                  installLoader(
                                    flowMc,
                                    a.loader!,
                                    lv.version,
                                    a.kind === 'forge'
                                      ? (ofBuilds.find((b) => `${b.type}_${b.patch}` === forgeOf) ?? null)
                                      : null
                                  )
                                }
                              >
                                {lv.version}
                                {lv.stable ? <span className="chip-tag">推荐</span> : null}
                              </button>
                            ))}
                          </div>
                          <div className="hint-text" style={{ marginTop: 8 }}>
                            {forgeOf
                              ? `点版本号就装 Forge + OptiFine 到同一个实例（OptiFine 进 mods，自动先装原版）。`
                              : '点击版本号开始安装（会自动先装原版）。'}
                          </div>
                        </>
                      ) : null}

                      {a.kind === 'optifine' && (
                        <>
                          {picking && <div className="hint-text">加载 OptiFine 版本…</div>}
                          {!picking && ofBuilds.length === 0 && <div className="hint-text">这个版本没有可用的 OptiFine</div>}
                          <div className="addon-sub">OptiFine 版本</div>
                          <div className="chip-list">
                            {ofBuilds.slice(0, 16).map((b) => (
                              <button
                                key={`${b.type}_${b.patch}`}
                                data-focusable="true"
                                className="chip"
                                onClick={() => installOptifine(flowMc, b)}
                              >
                                {b.type}_{b.patch}
                                {b.preview ? <span className="chip-tag">预览</span> : null}
                              </button>
                            ))}
                          </div>
                          <div className="hint-text" style={{ marginTop: 8 }}>
                            静默调用官方安装器，装完会多出一个 <span className="mono">{flowMc}-OptiFine_…</span> 版本。
                            {optifineOverlayOk(flowMc) && ' 想和 Forge 一起跑，就在上面 Forge 里勾「附加 OptiFine」新建一个实例。'}
                          </div>
                        </>
                      )}

                      {a.kind === 'labymod' && (
                        <>
                          {picking && <div className="hint-text">加载 LabyMod 版本…</div>}
                          {!picking && labyBuilds.length === 0 && (
                            <div className="hint-text">LabyMod 官方清单里没有 {flowMc} 的构建</div>
                          )}
                          <div className="chip-list">
                            {labyBuilds.map((b) => (
                              <button
                                key={b.channel}
                                data-focusable="true"
                                className="chip"
                                onClick={() => void installLabyModBuild(flowMc, b)}
                              >
                                {b.label}
                                <span className="chip-tag">开始下载</span>
                              </button>
                            ))}
                          </div>
                          <div className="hint-text" style={{ marginTop: 8 }}>
                            LabyMod 是整包客户端，会单独成为一个实例{' '}
                            <span className="mono">versions/LabyMod-{labyBuilds[0]?.version ?? '…'}-{flowMc}</span>，
                            装完直接启动即可。
                          </div>
                          <div className="chip-list" style={{ marginTop: 8 }}>
                            <button data-focusable="true" className="chip" onClick={() => void openLabyMod()}>
                              打开 LabyMod 官网
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>

          {support && (
            <div className="hint-text" style={{ marginTop: 10 }}>
              {(() => {
                const missing = [
                  !support.forge && 'Forge',
                  !support.neoforge && 'NeoForge',
                  !support.fabric && 'Fabric',
                  !support.quilt && 'Quilt',
                  !support.optifine && 'OptiFine',
                  !support.labymod && 'LabyMod'
                ].filter(Boolean) as string[]
                return missing.length
                  ? `${flowMc} 不支持 ${missing.join('、')}，对应入口已隐藏`
                  : `${flowMc} 支持全部加载器与组件`
              })()}
            </div>
          )}
        </div>
      )}

      {/* --------------------------- 导入整合包（补版本） --------------------------- */}
      {impProbe && (
        <Modal title={`导入整合包：${impProbe.name}`} onClose={() => setImpProbe(null)}>
          <div className="row wrap" style={{ gap: 8, marginBottom: 10 }}>
            <span className="badge accent">{KIND_LABEL[impProbe.kind]}</span>
            {impProbe.mods ? <span className="badge">{impProbe.mods} 个模组</span> : null}
            <span className="badge">{impProbe.needsVersion ? '包内缺少版本信息' : '版本信息来自包内'}</span>
          </div>
          <div className="hint-text" style={{ marginBottom: 12 }}>
            {impProbe.needsVersion
              ? '这个压缩包里没有声明 Minecraft 版本，选好版本与加载器后即可导入。'
              : `已从包内读到 Minecraft ${impProbe.mc}${
                  impProbe.loader ? ` · ${impProbe.loader} ${impProbe.loaderVersion ?? ''}` : ''
                }，确认无误后开始导入。`}
            缺失的版本文件、依赖库会在导入结束时自动补齐。
          </div>
          <Field label="实例名">
            <input
              data-focusable="true"
              className="input"
              value={impName}
              onChange={(e) => setImpName(e.target.value)}
            />
          </Field>
          <div className="row wrap" style={{ gap: 10, marginTop: 10, alignItems: 'flex-start' }}>
            <Field label="Minecraft 版本（可手填）">
              <input
                data-focusable="true"
                className="input"
                style={{ width: 170 }}
                list="rgl-import-mc"
                value={impMc}
                placeholder="1.20.1"
                onChange={(e) => setImpMc(e.target.value)}
              />
              <datalist id="rgl-import-mc">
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
                value={impLoader}
                onChange={(e) => setImpLoader(e.target.value as typeof impLoader)}
              >
                <option value="">原版</option>
                <option value="neoforge">NeoForge</option>
                <option value="forge">Forge</option>
                <option value="fabric">Fabric</option>
                <option value="quilt">Quilt</option>
              </select>
            </Field>
            {impLoader && (
              <Field label={impLoaderList.length ? '加载器版本' : '加载器版本（可手填）'}>
                <input
                  data-focusable="true"
                  className="input"
                  style={{ width: 200 }}
                  list="rgl-import-loader"
                  value={impLoaderVer}
                  placeholder="如 21.1.268"
                  onChange={(e) => setImpLoaderVer(e.target.value)}
                />
                <datalist id="rgl-import-loader">
                  {impLoaderList.map((l) => (
                    <option key={l.version} value={l.version}>
                      {l.stable ? `${l.version}（推荐）` : l.version}
                    </option>
                  ))}
                </datalist>
              </Field>
            )}
          </div>
          <div className="row" style={{ justifyContent: 'flex-end', gap: 10, marginTop: 16 }}>
            <Btn variant="ghost" onClick={() => setImpProbe(null)}>
              取消
            </Btn>
            <Btn
              variant="primary"
              icon="package"
              disabled={impBusy || !impMc || (!!impLoader && !impLoaderVer)}
              onClick={() =>
                void runImport(impProbe, {
                  mc: impMc,
                  loader: impLoader,
                  loaderVersion: impLoader ? impLoaderVer : undefined,
                  name: impName.trim() || impProbe.name
                })
              }
            >
              {impBusy ? '导入中…' : '开始导入'}
            </Btn>
          </div>
        </Modal>
      )}

      {/* ----------------------------- 安装确认（可改实例名） ----------------------------- */}
      {ask && (
        <Modal title={ask.title} onClose={() => setAsk(null)}>
          <div className="hint-text" style={{ marginBottom: 12 }}>
            实例文件夹名与版本名一致：<span className="mono">{`{游戏目录}/versions/${askName || '…'}`}</span>
            <br />
            改名后实例里的模组、存档、配置都在新文件夹下，互不影响。
          </div>
          <Field label="实例名（字母、数字、. - 和 _）">
            <input
              data-focusable="true"
              className="input"
              value={askName}
              autoFocus
              onChange={(e) => {
                setAskName(e.target.value)
                setAskErr('')
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  const bad = instanceNameError(askName)
                  if (bad) {
                    setAskErr(bad)
                    return
                  }
                  const name = cleanInstanceName(askName)
                  setAsk(null)
                  void ask.run(name)
                }
              }}
            />
          </Field>
          {askErr && (
            <div className="hint-text" style={{ color: 'var(--danger, #f87171)', marginTop: 6 }}>
              {askErr}
            </div>
          )}
          <div className="row" style={{ justifyContent: 'flex-end', gap: 10, marginTop: 16 }}>
            <Btn variant="ghost" onClick={() => setAsk(null)}>
              取消
            </Btn>
            <Btn
              variant="primary"
              icon="download"
              onClick={() => {
                const bad = instanceNameError(askName)
                if (bad) {
                  setAskErr(bad)
                  return
                }
                const name = cleanInstanceName(askName)
                setAsk(null)
                void ask.run(name)
              }}
            >
              开始安装
            </Btn>
          </div>
        </Modal>
      )}

      {/* ----------------------------- 导出为整合包 ----------------------------- */}
      {expFor && (
        <Modal title={`导出整合包：${expFor}`} onClose={() => setExpFor(null)}>
          <div className="hint-text" style={{ marginBottom: 12 }}>
            选择导出方案。Modrinth 与 CurseForge 的清单只记录模组来源，配置与资源包放在 overrides 里；
            查不到元数据的模组会直接打进 overrides，保证换台机器也能装回来。
          </div>
          <Field label="导出方案">
            <select
              data-focusable="true"
              className="select"
              value={expFormat}
              onChange={(e) => setExpFormat(e.target.value as ExportFormat)}
            >
              <option value="mrpack">Modrinth（.mrpack，官方客户端/启动器通用）</option>
              <option value="curseforge">CurseForge（.zip，manifest.json + overrides）</option>
              <option value="multimc">MultiMC / Prism（实例 zip，含 .minecraft 全部文件）</option>
            </select>
          </Field>
          <div className="row" style={{ gap: 8, marginTop: 10 }}>
            <Switch on={expSaves} label="包含存档（saves）" onChange={setExpSaves} />
          </div>
          <div className="hint-text" style={{ marginTop: 8 }}>
            {expFormat === 'mrpack'
              ? '按 sha1 反查 Modrinth 官方文件，能查到就写进清单（安装时自动下载），查不到的打进 overrides。'
              : expFormat === 'curseforge'
                ? '按文件指纹反查 projectID/fileID：有 API Key 走官方接口，没 Key 自动走 MCIM 社区镜像；反查不到的模组放进 overrides。'
                : '最通用：mmc-pack.json + instance.cfg + .minecraft/，不依赖任何在线清单。'}
          </div>
          <div className="row" style={{ justifyContent: 'flex-end', gap: 10, marginTop: 16 }}>
            <Btn variant="ghost" onClick={() => setExpFor(null)}>
              取消
            </Btn>
            <Btn variant="primary" icon="download" disabled={expBusy} onClick={() => void doExport()}>
              {expBusy ? '准备中…' : '选择保存位置'}
            </Btn>
          </div>
        </Modal>
      )}
    </div>
  )
}
