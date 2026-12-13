import { useEffect, useRef, useState } from 'react'
import type { ModFile, PackFile, PackFilterMeta, PackSearchResult, PackSort, PackSource } from '@shared/types'
import { Btn, Empty, Modal, formatBytes } from '../components/ui'
import { Icon } from '../components/Icon'
import { useApp } from '../state/store'
import { loaderLabel } from '../lib/labels'

const PAGE = 20

const SOURCE_LABEL: Record<PackSource, string> = {
  modrinth: 'Modrinth',
  curseforge: 'CurseForge'
}

const SORTS: { key: PackSort; label: string }[] = [
  { key: 'default', label: '默认' },
  { key: 'downloads', label: '下载量' },
  { key: 'newest', label: '最新发布' },
  { key: 'updated', label: '最近更新' }
]

const LOADER_LABEL: Record<string, string> = {
  forge: 'Forge',
  neoforge: 'NeoForge',
  fabric: 'Fabric',
  quilt: 'Quilt'
}

function loaderFacet(loader?: string): string | undefined {
  if (!loader) return undefined
  if (loader === 'quilt') return 'quilt'
  if (loader === 'forge') return 'forge'
  if (loader === 'neoforge') return 'neoforge'
  if (loader === 'fabric') return 'fabric'
  return undefined
}

function compactNumber(n: number): string {
  if (n >= 1e8) return `${(n / 1e8).toFixed(1)} 亿`
  if (n >= 1e4) return `${(n / 1e4).toFixed(1)} 万`
  return String(n)
}

interface QueryState {
  source: 'all' | PackSource
  tag: string
  sort: PackSort
  gameVersion: string
  loader: string
  query: string
}

export function ModsPage() {
  const versions = useApp((s) => s.versions)
  const selected = useApp((s) => s.selectedVersion)
  const setSelected = useApp((s) => s.setSelectedVersion)
  const toast = useApp((s) => s.toast)

  const [mods, setMods] = useState<ModFile[]>([])
  const [loadingMods, setLoadingMods] = useState(false)
  const [modsProgress, setModsProgress] = useState<{ done: number; total: number } | null>(null)
  const loadSeq = useRef(0)
  const [query, setQuery] = useState('')
  const [source, setSource] = useState<'all' | PackSource>('all')
  const [tag, setTag] = useState('')
  const [sort, setSort] = useState<PackSort>('default')
  const [gameVersion, setGameVersion] = useState('')
  const [loader, setLoader] = useState('')
  const [meta, setMeta] = useState<PackFilterMeta | null>(null)
  const [results, setResults] = useState<PackSearchResult[]>([])
  const [total, setTotal] = useState(0)
  const [searching, setSearching] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [detail, setDetail] = useState<PackSearchResult | null>(null)
  const [files, setFiles] = useState<PackFile[]>([])
  const [filesLoading, setFilesLoading] = useState(false)
  const [installing, setInstalling] = useState<string | null>(null)
  const [linkOpen, setLinkOpen] = useState(false)
  const [cfInput, setCfInput] = useState('')
  const [cfBusy, setCfBusy] = useState(false)
  const [cnBusy, setCnBusy] = useState(false)
  const [cnProgress, setCnProgress] = useState<{ done: number; total: number; name: string } | null>(null)

  const version = versions.find((v) => v.id === selected)
  const mcVersion = version?.mcVersion ?? version?.inheritedFrom ?? version?.id
  const instLoader = loaderFacet(version?.loader)

  const loadMods = async (): Promise<void> => {
    if (!selected) {
      setMods([])
      return
    }
    // 快速切换实例时，只认最后一次请求的结果
    const seq = ++loadSeq.current
    setLoadingMods(true)
    setModsProgress(null)
    try {
      const list = await window.rgl.mods.list(selected)
      if (seq === loadSeq.current) setMods(list)
    } catch (e) {
      toast(String(e), 'error')
    } finally {
      if (seq === loadSeq.current) {
        setLoadingMods(false)
        setModsProgress(null)
      }
    }
  }

  useEffect(() => {
    loadMods()
  }, [selected])

  // 读取进度（整合包几百个模组时用来告诉用户“在读第几个”）
  useEffect(() => {
    const off = window.rgl.mods.onProgress((p) => {
      if (p.versionId === selected) setModsProgress({ done: p.done, total: p.total })
    })
    return off
  }, [selected])

  // 中文核对进度
  useEffect(() => {
    const off = window.rgl.mods.onChineseProgress((p) => {
      if (p.versionId === selected) setCnProgress({ done: p.done, total: p.total, name: p.name })
    })
    return off
  }, [selected])

  // 换实例时把版本/加载器筛选重置成当前实例（仍可手动改成任意）
  useEffect(() => {
    setGameVersion(mcVersion ?? '')
    setLoader(instLoader ?? '')
    setResults([])
    setTotal(0)
  }, [selected, mcVersion, instLoader])

  useEffect(() => {
    window.rgl.mods
      .filterMeta()
      .then(setMeta)
      .catch(() => setMeta(null))
  }, [])

  const buildQuery = (offset: number, cur?: Partial<QueryState>) => {
    const s = { source, tag, sort, gameVersion, loader, query, ...(cur ?? {}) }
    return {
      query: s.query.trim(),
      sources: s.source === 'all' ? undefined : [s.source as PackSource],
      tag: s.tag || undefined,
      sort: s.sort,
      gameVersion: s.gameVersion || undefined,
      loader: s.loader || undefined,
      offset,
      limit: PAGE
    }
  }

  const runSearch = async (offset = 0, cur?: Partial<QueryState>): Promise<void> => {
    const append = offset > 0
    if (append) setLoadingMore(true)
    else setSearching(true)
    try {
      const r = await window.rgl.mods.searchUnified(buildQuery(offset, cur))
      setTotal(r.total)
      setResults((prev) => {
        if (!append) return r.results
        const seen = new Set(prev.map((x) => `${x.source}:${x.id}`))
        return [...prev, ...r.results.filter((x) => !seen.has(`${x.source}:${x.id}`))]
      })
    } catch (e) {
      toast(String(e instanceof Error ? e.message : e), 'error')
    } finally {
      setSearching(false)
      setLoadingMore(false)
    }
  }

  const apply = (patch: Partial<QueryState>): void => {
    if (patch.source !== undefined) setSource(patch.source)
    if (patch.tag !== undefined) setTag(patch.tag)
    if (patch.sort !== undefined) setSort(patch.sort)
    if (patch.gameVersion !== undefined) setGameVersion(patch.gameVersion)
    if (patch.loader !== undefined) setLoader(patch.loader)
    void runSearch(0, patch)
  }

  const openDetail = async (r: PackSearchResult): Promise<void> => {
    setDetail(r)
    setFiles([])
    setFilesLoading(true)
    try {
      setFiles(
        await window.rgl.mods.files({
          source: r.source,
          projectId: r.id,
          gameVersion: gameVersion || undefined,
          loader: loader || undefined
        })
      )
    } catch (e) {
      toast(String(e instanceof Error ? e.message : e), 'error')
    } finally {
      setFilesLoading(false)
    }
  }

  const install = async (f: PackFile): Promise<void> => {
    if (!selected) {
      toast('请先选择一个版本', 'error')
      return
    }
    setInstalling(f.id)
    try {
      if (f.source === 'modrinth' && f.version) {
        const r = await window.rgl.mods.install({
          versionId: selected,
          version: f.version,
          gameVersion: gameVersion || mcVersion,
          loader: loader || instLoader,
          projectId: detail?.id
        })
        const extra = Math.max(0, r.installed.length - 1)
        const bits: string[] = []
        if (extra) bits.push(`前置 ${extra} 个`)
        if (r.replaced?.length) bits.push(`替换旧版本 ${r.replaced.length} 个`)
        if (r.skippedInstalled?.length) bits.push(`跳过已装前置 ${r.skippedInstalled.length} 个`)
        const tail = bits.length ? `（${bits.join('，')}）` : ''
        if (r.missing.length) {
          toast(`已安装 ${f.fileName}${tail}，${r.missing.length} 个前置需手动处理`, 'error')
        } else {
          toast(`已安装 ${f.fileName}${tail}`, 'success')
        }
      } else {
        const r = await window.rgl.mods.installCfFile({
          versionId: selected,
          fileId: Number(f.id),
          fileName: f.fileName,
          fileSize: f.size,
          title: detail?.title
        })
        const tail = r.replaced?.length ? `（替换旧版本 ${r.replaced.length} 个）` : ''
        toast(`已安装 ${detail?.title ?? f.fileName}${tail}`, 'success')
      }
      setDetail(null)
      loadMods()
    } catch (e) {
      toast(String(e instanceof Error ? e.message : e), 'error')
    } finally {
      setInstalling(null)
    }
  }

  const installFromCurseLink = async (): Promise<void> => {    if (!selected || !cfInput.trim()) return
    setCfBusy(true)
    try {
      const r = await window.rgl.mods.installCurse({
        versionId: selected,
        input: cfInput.trim(),
        gameVersion: mcVersion,
        loader: instLoader
      })
      toast(`已安装 ${r.title} · ${r.fileName}`, 'success')
      setCfInput('')
      setLinkOpen(false)
      loadMods()
    } catch (e) {
      toast(String(e instanceof Error ? e.message : e), 'error')
    } finally {
      setCfBusy(false)
    }
  }

  // 中文核对：走 mcmod 查译名，已核对过的模组直接跳过
  const checkChinese = async (): Promise<void> => {
    if (!selected || cnBusy) return
    setCnBusy(true)
    setCnProgress(null)
    try {
      const r = await window.rgl.mods.checkChinese(selected)
      if (r.checked === 0) {
        toast(r.skipped ? `没有待核对的模组（${r.skipped} 个已核对过）` : '没有可核对的模组', 'success')
      } else {
        toast(`核对 ${r.checked} 个，查到中文名 ${r.found} 个`, r.found ? 'success' : 'info')
      }
      await loadMods()
    } catch (e) {
      toast(String(e instanceof Error ? e.message : e), 'error')
    } finally {
      setCnBusy(false)
      setCnProgress(null)
    }
  }

  const dupCount = mods.filter((m) => m.duplicate).length
  const canMore = results.length > 0 && results.length < total

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h2 className="page-title">模组管理</h2>
          <p className="page-desc">
            当前版本：{selected ?? '未选择'}
            {mcVersion ? ` · MC ${mcVersion}` : ''}
            {version ? ` · ${loaderLabel(version.loader)}` : ''}
          </p>
        </div>
        <div className="row" style={{ gap: 10 }}>
          <select
            data-focusable="true"
            data-testid="mod-instance"
            className="select"
            value={selected ?? ''}
            onChange={(e) => setSelected(e.target.value)}
          >
            {versions.map((v) => (
              <option key={v.id} value={v.id}>
                {v.id}
              </option>
            ))}
          </select>
          <Btn icon="link" onClick={() => setLinkOpen(true)}>
            链接安装
          </Btn>
          <Btn icon="folder" onClick={() => selected && window.rgl.mods.openFolder(selected)}>
            模组目录
          </Btn>
        </div>
      </div>

      <div className="grid cols-2">
        <div className="card">
          <div className="row" style={{ gap: 10, alignItems: 'center', marginBottom: 8 }}>
            <div className="card-title" style={{ margin: 0 }}>
              已安装模组{' '}
              <span className="hint">
                {mods.length} 个
                {loadingMods && modsProgress ? ` · 读取中 ${modsProgress.done}/${modsProgress.total}` : ''}
              </span>
            </div>
            <div style={{ flex: 1 }} />
            {dupCount > 0 ? (
              <span className="badge danger" title="同一个模组存在多个版本，已自动禁用多余的">
                重复 {dupCount} 个 · 已禁用
              </span>
            ) : null}
            <Btn
              size="sm"
              icon="search"
              data-testid="mod-cn-check"
              onClick={checkChinese}
              disabled={cnBusy || loadingMods || mods.length === 0}
            >
              {cnBusy ? `核对中 ${cnProgress ? `${cnProgress.done}/${cnProgress.total}` : '…'}` : '中文核对'}
            </Btn>
          </div>
          {mods.length === 0 ? (
            loadingMods ? (
              <Empty>
                正在读取模组信息{modsProgress ? ` ${modsProgress.done}/${modsProgress.total}` : '…'}
              </Empty>
            ) : (
              <Empty>暂无模组，右侧搜索并安装</Empty>
            )
          ) : (
            <div className="list virtual" style={{ maxHeight: 620, overflow: 'auto' }}>
              {mods.map((m) => (
                <div
                  key={m.fileName}
                  className={`list-item${m.duplicate ? ' mod-dup' : ''}`}
                  data-focusable="true"
                  style={{ opacity: m.enabled ? 1 : 0.55 }}
                >
                  {m.icon ? (
                    <img src={m.icon} className="thumb" alt="" />
                  ) : (
                    <div className="thumb" style={{ display: 'grid', placeItems: 'center' }}>
                      <Icon name="puzzle" />
                    </div>
                  )}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="title" style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {m.cnName ? <span className="mod-cn">[{m.cnName}]</span> : null}
                      <span className={m.cnName ? 'mod-name' : undefined}>{m.name}</span>
                      {m.version ? (
                        <span className="badge" style={{ marginLeft: 8 }}>
                          {m.version}
                        </span>
                      ) : null}
                      {m.duplicate ? (
                        <span className="badge danger" style={{ marginLeft: 8 }} title={`与 ${m.duplicateOf ?? '另一份'} 重复，已自动禁用`}>
                          重复
                        </span>
                      ) : m.duplicates && m.duplicates > 1 ? (
                        <span className="badge" style={{ marginLeft: 8 }} title="其它重复版本已自动禁用">
                          {m.duplicates} 份
                        </span>
                      ) : null}
                    </div>
                    <div className="sub">
                      {formatBytes(m.size)} · {m.fileName}
                      {m.duplicateOf ? ` · 与 ${m.duplicateOf} 重复` : ''}
                    </div>
                  </div>
                  <div
                    className={`switch ${m.enabled ? 'on' : ''}`}
                    data-focusable="true"
                    onClick={async () => {
                      await window.rgl.mods.toggle(selected!, m.fileName)
                      loadMods()
                    }}
                  />
                  <Btn
                    size="sm"
                    variant="danger"
                    onClick={async () => {
                      if (!confirm(`删除 ${m.fileName}？`)) return
                      await window.rgl.mods.remove(selected!, m.fileName)
                      loadMods()
                    }}
                  >
                    <Icon name="trash" size={14} />
                  </Btn>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="card">
          <div className="row" style={{ gap: 10, marginBottom: 12 }}>
            <input
              data-focusable="true"
              data-testid="mod-search"
              className="input"
              placeholder="搜索模组，例如 Sodium / JEI / Create"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && runSearch(0)}
            />
            <Btn icon="search" variant="primary" onClick={() => runSearch(0)} disabled={searching}>
              {searching ? '搜索中' : '搜索'}
            </Btn>
          </div>

          <div className="row wrap" style={{ gap: 10, marginBottom: 12 }}>
            <span className="hint-text">来源</span>
            <select
              data-focusable="true"
              data-testid="mod-source"
              className="select"
              style={{ width: 120 }}
              value={source}
              onChange={(e) => apply({ source: e.target.value as 'all' | PackSource })}
            >
              <option value="all">全部</option>
              <option value="modrinth">Modrinth</option>
              <option value="curseforge">CurseForge</option>
            </select>

            <span className="hint-text">标签</span>
            <select
              data-focusable="true"
              className="select"
              style={{ width: 120 }}
              value={tag}
              onChange={(e) => apply({ tag: e.target.value })}
            >
              <option value="">全部</option>
              {(meta?.tags ?? []).map((t) => (
                <option key={t.key} value={t.key}>
                  {t.label}
                </option>
              ))}
            </select>

            <span className="hint-text">排序</span>
            <select
              data-focusable="true"
              className="select"
              style={{ width: 120 }}
              value={sort}
              onChange={(e) => apply({ sort: e.target.value as PackSort })}
            >
              {SORTS.map((s) => (
                <option key={s.key} value={s.key}>
                  {s.label}
                </option>
              ))}
            </select>
          </div>

          <div className="row wrap" style={{ gap: 10, marginBottom: 12 }}>
            <span className="hint-text">版本</span>
            <select
              data-focusable="true"
              data-testid="mod-version"
              className="select"
              style={{ width: 120 }}
              value={gameVersion}
              onChange={(e) => apply({ gameVersion: e.target.value })}
            >
              <option value="">任意</option>
              {(meta?.versions ?? []).map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>

            <span className="hint-text">加载器</span>
            <select
              data-focusable="true"
              data-testid="mod-loader"
              className="select"
              style={{ width: 120 }}
              value={loader}
              onChange={(e) => apply({ loader: e.target.value })}
            >
              <option value="">任意</option>
              {(meta?.loaders ?? []).map((l) => (
                <option key={l.key} value={l.key}>
                  {l.label}
                </option>
              ))}
            </select>
            <span className="hint-text">默认按当前实例的 MC 版本与加载器过滤</span>
          </div>

          {searching && results.length === 0 ? (
            <Empty>正在检索模组…</Empty>
          ) : results.length === 0 ? (
            <Empty>输入关键词搜索，结果会同时来自 Modrinth 与 CurseForge</Empty>
          ) : (
            <div className="list virtual" style={{ maxHeight: 560, overflow: 'auto' }}>
              {results.map((r) => (
                <div key={`${r.source}:${r.id}`} className="list-item" data-focusable="true" onClick={() => openDetail(r)}>
                  {r.iconUrl ? (
                    <img src={r.iconUrl} className="thumb" alt="" />
                  ) : (
                    <div className="thumb" style={{ display: 'grid', placeItems: 'center' }}>
                      <Icon name="puzzle" />
                    </div>
                  )}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="row" style={{ gap: 8 }}>
                      <span className="title">{r.title}</span>
                      <span className={`badge ${r.source === 'modrinth' ? 'accent' : 'gold'}`}>{SOURCE_LABEL[r.source]}</span>
                    </div>
                    <div className="row wrap" style={{ gap: 6, marginTop: 3 }}>
                      {r.categories.slice(0, 3).map((c) => (
                        <span key={c} className="badge">{c}</span>
                      ))}
                      {r.loaders.map((l) => (
                        <span key={l} className="badge">{LOADER_LABEL[l] ?? l}</span>
                      ))}
                    </div>
                    <div className="sub" style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {r.description}
                    </div>
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--muted)', textAlign: 'right' }}>
                    {compactNumber(r.downloads)} 下载
                    <div>{gameVersion || r.gameVersions[0] || ''}</div>
                  </div>
                </div>
              ))}
            </div>
          )}

          {canMore && (
            <div className="row" style={{ justifyContent: 'center', marginTop: 10 }}>
              <Btn size="sm" onClick={() => runSearch(results.length)} disabled={loadingMore}>
                {loadingMore ? '加载中…' : '加载更多'}
              </Btn>
            </div>
          )}
        </div>
      </div>

      {detail && (
        <Modal title={detail.title} onClose={() => setDetail(null)}>
          <div className="row wrap" style={{ gap: 6, marginBottom: 10 }}>
            <span className={`badge ${detail.source === 'modrinth' ? 'accent' : 'gold'}`}>{SOURCE_LABEL[detail.source]}</span>
            {detail.categories.map((c) => (
              <span key={c} className="badge">{c}</span>
            ))}
            <span className="badge">{compactNumber(detail.downloads)} 次下载</span>
            {detail.author ? <span className="badge">{detail.author}</span> : null}
          </div>
          <div className="hint-text" style={{ marginBottom: 12 }}>{detail.description}</div>
          {filesLoading ? (
            <Empty>加载可用文件…</Empty>
          ) : files.length === 0 ? (
            <Empty>没有匹配当前版本/加载器的文件，可在筛选器里改成「任意」再试</Empty>
          ) : (
            <div className="list" style={{ maxHeight: 340, overflow: 'auto' }}>
              {files.slice(0, 60).map((f) => (
                <div key={f.id} className="list-item" data-focusable="true">
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="title" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {f.label}
                    </div>
                    <div className="sub">
                      {[
                        f.gameVersions.slice(0, 3).join('/'),
                        f.loaders.map((l) => LOADER_LABEL[l] ?? l).join('/'),
                        f.releaseType,
                        formatBytes(f.size)
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </div>
                  </div>
                  <Btn size="sm" variant="primary" icon="download" disabled={installing === f.id} onClick={() => install(f)}>
                    {installing === f.id ? '安装中' : '安装'}
                  </Btn>
                </div>
              ))}
            </div>
          )}
        </Modal>
      )}

      {linkOpen && (
        <Modal title="通过链接安装 CurseForge 模组" onClose={() => setLinkOpen(false)}>
          <div className="row" style={{ gap: 10 }}>
            <input
              data-focusable="true"
              data-testid="cf-link"
              className="input"
              placeholder="粘贴 curseforge.com 项目链接，或填数字 ID"
              value={cfInput}
              onChange={(e) => setCfInput(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && installFromCurseLink()}
            />
            <Btn icon="download" variant="primary" onClick={installFromCurseLink} disabled={cfBusy || !cfInput.trim()}>
              {cfBusy ? '安装中' : '安装'}
            </Btn>
          </div>
          <div className="hint-text" style={{ marginTop: 10 }}>
            自动挑选匹配 MC {mcVersion ?? '—'} / {instLoader ?? '任意加载器'} 的最新文件，装进当前实例的 mods 目录。
          </div>
        </Modal>
      )}
    </div>
  )
}
