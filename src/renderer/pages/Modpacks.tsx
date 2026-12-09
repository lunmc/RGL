import { useEffect, useState } from 'react'
import type { PackFile, PackFilterMeta, PackSearchResult, PackSort, PackSource } from '@shared/types'
import { Btn, Empty, Modal, formatBytes } from '../components/ui'
import { Icon } from '../components/Icon'
import { useApp } from '../state/store'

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

function timeAgo(ts: number): string {
  if (!ts) return '—'
  const diff = Date.now() - ts
  if (diff < 0) return '刚刚'
  const min = Math.floor(diff / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const hour = Math.floor(min / 60)
  if (hour < 24) return `${hour} 小时前`
  const day = Math.floor(hour / 24)
  if (day < 31) return `${day} 天前`
  const month = Math.floor(day / 30)
  if (month < 12) return `${month} 个月前`
  return `${Math.floor(month / 12)} 年前`
}

function compactNumber(n: number): string {
  if (n >= 1e8) return `${(n / 1e8).toFixed(1)} 亿`
  if (n >= 1e4) return `${(n / 1e4).toFixed(1)} 万`
  return String(n)
}

interface PackQueryState {
  source: 'all' | PackSource
  tag: string
  sort: PackSort
  gameVersion: string
  loader: string
  query: string
}

const LOADER_LABEL: Record<string, string> = {
  forge: 'Forge',
  neoforge: 'NeoForge',
  fabric: 'Fabric',
  quilt: 'Quilt'
}

export function ModpacksPage() {
  const toast = useApp((s) => s.toast)
  const refreshVersions = useApp((s) => s.refreshVersions)
  const [query, setQuery] = useState('')
  const [source, setSource] = useState<'all' | PackSource>('all')
  const [tag, setTag] = useState('')
  const [sort, setSort] = useState<PackSort>('default')
  const [gameVersion, setGameVersion] = useState('')
  const [loader, setLoader] = useState('')
  const [results, setResults] = useState<PackSearchResult[]>([])
  const [total, setTotal] = useState(0)
  const [searching, setSearching] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [meta, setMeta] = useState<PackFilterMeta | null>(null)
  const [detail, setDetail] = useState<PackSearchResult | null>(null)
  const [files, setFiles] = useState<PackFile[]>([])
  const [filesLoading, setFilesLoading] = useState(false)
  const [installing, setInstalling] = useState<string | null>(null)
  const [linkOpen, setLinkOpen] = useState(false)
  const [cfInput, setCfInput] = useState('')
  const [cfMc, setCfMc] = useState('')
  const [cfBusy, setCfBusy] = useState(false)

  const buildQuery = (offset: number, cur?: Partial<PackQueryState>) => {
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

  const runSearch = async (offset = 0, cur?: Partial<PackQueryState>): Promise<void> => {
    const append = offset > 0
    if (append) setLoadingMore(true)
    else setSearching(true)
    try {
      const r = await window.rgl.modpacks.search(buildQuery(offset, cur))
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

  // 首屏直接拉一页热门整合包，避免进来是空页面
  useEffect(() => {
    window.rgl.modpacks
      .filterMeta()
      .then(setMeta)
      .catch(() => setMeta(null))
    void runSearch(0)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 改筛选条件立即重新搜索
  const apply = (patch: Partial<PackQueryState>): void => {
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
      setFiles(await window.rgl.modpacks.files({ source: r.source, projectId: r.id, gameVersion: gameVersion || undefined }))
    } catch (e) {
      toast(String(e instanceof Error ? e.message : e), 'error')
    } finally {
      setFilesLoading(false)
    }
  }

  const install = async (f: PackFile): Promise<void> => {
    setInstalling(f.id)
    try {
      if (f.source === 'modrinth' && f.version) {
        await window.rgl.modpacks.install({ version: f.version })
      } else {
        await window.rgl.modpacks.installCfFile({
          projectId: f.projectId,
          fileId: Number(f.id),
          fileName: f.fileName,
          fileSize: f.size,
          title: detail?.title
        })
      }
      toast('整合包开始安装，可在左下角查看进度', 'success')
      setDetail(null)
      setTimeout(refreshVersions, 1500)
    } catch (e) {
      toast(String(e instanceof Error ? e.message : e), 'error')
    } finally {
      setInstalling(null)
    }
  }

  const installLocal = async (): Promise<void> => {
    const taskId = await window.rgl.modpacks.installFile()
    if (taskId) toast('已开始安装本地整合包', 'success')
  }

  const installLink = async (): Promise<void> => {
    if (!cfInput.trim()) return
    setCfBusy(true)
    try {
      await window.rgl.modpacks.installCurse({ input: cfInput.trim(), gameVersion: cfMc || undefined })
      toast('已开始安装 CurseForge 整合包', 'success')
      setCfInput('')
      setLinkOpen(false)
    } catch (e) {
      toast(String(e instanceof Error ? e.message : e), 'error')
    } finally {
      setCfBusy(false)
    }
  }

  const canMore = results.length > 0 && results.length < total

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h2 className="page-title">整合包</h2>
          <p className="page-desc">
            一个搜索框同时检索 Modrinth 与 CurseForge，支持按来源、标签、版本、加载器筛选
          </p>
        </div>
        <div className="row" style={{ gap: 10 }}>
          <Btn icon="link" onClick={() => setLinkOpen(true)}>
            链接安装
          </Btn>
          <Btn icon="folder" onClick={installLocal}>
            本地文件
          </Btn>
        </div>
      </div>

      <div className="card">
        <div className="row" style={{ gap: 10, marginBottom: 12 }}>
          <input
            data-focusable="true"
            data-testid="pack-search"
            className="input"
            placeholder="搜索整合包，例如 All the Mods / Better MC / RLCraft"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && runSearch(0)}
          />
          <Btn icon="search" variant="primary" onClick={() => runSearch(0)} disabled={searching}>
            {searching ? '搜索中' : '搜索'}
          </Btn>
        </div>

        <div className="row wrap" style={{ gap: 10 }}>
          <span className="hint-text">来源</span>
          <select
            data-focusable="true"
            data-testid="pack-source"
            className="select"
            style={{ width: 130 }}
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
            style={{ width: 130 }}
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
            style={{ width: 130 }}
            value={sort}
            onChange={(e) => apply({ sort: e.target.value as PackSort })}
          >
            {SORTS.map((s) => (
              <option key={s.key} value={s.key}>
                {s.label}
              </option>
            ))}
          </select>

          <span className="hint-text">版本</span>
          <select
            data-focusable="true"
            data-testid="pack-version"
            className="select"
            style={{ width: 130 }}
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
            data-testid="pack-loader"
            className="select"
            style={{ width: 130 }}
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
        </div>
      </div>

      <div className="card">
        <div className="card-title">
          搜索结果
          <span className="hint">
            {searching ? '检索中…' : results.length ? `${results.length} / ${total} 个整合包` : '暂无结果'}
          </span>
        </div>
        {searching && results.length === 0 ? (
          <Empty>正在检索整合包…</Empty>
        ) : results.length === 0 ? (
          <Empty>没有匹配的整合包，换个关键词或放宽筛选条件试试</Empty>
        ) : (
          <div className="list">
            {results.map((r) => (
              <div
                key={`${r.source}:${r.id}`}
                className="list-item"
                data-focusable="true"
                style={{ alignItems: 'flex-start' }}
                onClick={() => openDetail(r)}
              >
                <div className="thumb" style={{ width: 52, height: 52, display: 'grid', placeItems: 'center', overflow: 'hidden' }}>
                  {r.iconUrl ? (
                    <img src={r.iconUrl} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                  ) : (
                    <Icon name="package" />
                  )}
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="row" style={{ gap: 8 }}>
                    <span className="title" style={{ fontSize: 15 }}>{r.title}</span>
                    <span className={`badge ${r.source === 'modrinth' ? 'accent' : 'gold'}`}>{SOURCE_LABEL[r.source]}</span>
                  </div>
                  <div className="row wrap" style={{ gap: 6, marginTop: 4 }}>
                    {r.categories.slice(0, 4).map((c) => (
                      <span key={c} className="badge">{c}</span>
                    ))}
                    {r.loaders.map((l) => (
                      <span key={l} className="badge">{LOADER_LABEL[l] ?? l}</span>
                    ))}
                  </div>
                  <div className="sub" style={{ marginTop: 5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {r.description || '—'}
                  </div>
                  <div className="sub" style={{ marginTop: 3, display: 'flex', gap: 14, flexWrap: 'wrap' }}>
                    <span>{r.gameVersions.slice(0, 1).join('') || '版本未知'}</span>
                    <span>{compactNumber(r.downloads)} 次下载</span>
                    <span>{timeAgo(r.updated)}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
        {canMore && (
          <div className="row" style={{ justifyContent: 'center', marginTop: 12 }}>
            <Btn onClick={() => runSearch(results.length)} disabled={loadingMore}>
              {loadingMore ? '加载中…' : '加载更多'}
            </Btn>
          </div>
        )}
      </div>

      {detail && (
        <Modal title={detail.title} onClose={() => setDetail(null)}>
          <div className="row wrap" style={{ gap: 6, marginBottom: 10 }}>
            <span className={`badge ${detail.source === 'modrinth' ? 'accent' : 'gold'}`}>{SOURCE_LABEL[detail.source]}</span>
            {detail.categories.map((c) => (
              <span key={c} className="badge">{c}</span>
            ))}
            <span className="badge">{compactNumber(detail.downloads)} 次下载</span>
          </div>
          <div className="hint-text" style={{ marginBottom: 12 }}>{detail.description}</div>
          {filesLoading ? (
            <Empty>加载可用版本…</Empty>
          ) : files.length === 0 ? (
            <Empty>该整合包没有可安装的文件</Empty>
          ) : (
            <div className="list" style={{ maxHeight: 360, overflow: 'auto' }}>
              {files.slice(0, 60).map((f) => (
                <div key={f.id} className="list-item" data-focusable="true">
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="title" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {f.label}
                    </div>
                    <div className="sub">
                      {[f.gameVersions.slice(0, 3).join('/'), f.loaders.map((l) => LOADER_LABEL[l] ?? l).join('/'), f.releaseType, formatBytes(f.size)]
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
        <Modal title="通过链接安装 CurseForge 整合包" onClose={() => setLinkOpen(false)}>
          <div className="row" style={{ gap: 10, marginBottom: 10 }}>
            <input
              data-focusable="true"
              data-testid="cf-link"
              className="input"
              placeholder="粘贴链接或数字 ID，例如 curseforge.com/minecraft/modpacks/better-mc-forge-bmc4"
              value={cfInput}
              onChange={(e) => setCfInput(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && installLink()}
            />
            <input
              data-focusable="true"
              className="input"
              style={{ width: 150 }}
              placeholder="MC 版本(可选)"
              value={cfMc}
              onChange={(e) => setCfMc(e.target.value)}
            />
          </div>
          <div className="hint-text">
            会解析 manifest 中每个 projectID/fileID，用 ForgeCDN 直链下载全部模组，并自动装好对应加载器。
          </div>
          <div className="row" style={{ justifyContent: 'flex-end', marginTop: 14 }}>
            <Btn variant="primary" icon="download" onClick={installLink} disabled={cfBusy || !cfInput.trim()}>
              {cfBusy ? '解析中' : '开始安装'}
            </Btn>
          </div>
        </Modal>
      )}
    </div>
  )
}
