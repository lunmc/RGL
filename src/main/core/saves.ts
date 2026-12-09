import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import AdmZip from 'adm-zip'
import type { SaveInfo } from '../../shared/types'
import { dirSizeAsync, readLevelDat } from './nbt'
import { mapLimit } from './zip-read'
import { log } from '../log'
import { ensureDir } from '../paths'

export function savesDir(contentDir: string): string {
  return path.join(contentDir, 'saves')
}

export async function listSaves(contentDir: string): Promise<SaveInfo[]> {
  const dir = savesDir(contentDir)
  let ents: fs.Dirent[]
  try {
    ents = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const folders = ents.filter((e) => e.isDirectory())
  const items = await mapLimit(folders, 8, async (ent): Promise<SaveInfo | null> => {
    const full = path.join(dir, ent.name)
    try {
      const dat = readLevelDat(path.join(full, 'level.dat'))
      const iconFile = path.join(full, 'icon.png')
      let icon: string | undefined
      try {
        icon = `data:image/png;base64,${(await fsp.readFile(iconFile)).toString('base64')}`
      } catch {
        icon = undefined
      }
      const stat = await fsp.stat(full)
      return {
        folder: ent.name,
        levelName: dat?.levelName ?? ent.name,
        version: dat?.versionName ?? '未知',
        lastPlayed: dat?.lastPlayed ?? stat.mtimeMs,
        size: dat?.sizeOnDisk || (await dirSizeAsync(full)),
        icon,
        gameMode: dat?.gameMode,
        cheats: dat?.cheats
      }
    } catch (e) {
      log.warn('读取存档失败', ent.name, String(e))
      return null
    }
  })
  return items.filter((x): x is SaveInfo => x !== null).sort((a, b) => b.lastPlayed - a.lastPlayed)
}

export function backupSave(contentDir: string, folder: string): string {
  const src = path.join(savesDir(contentDir), folder)
  if (!src.startsWith(savesDir(contentDir))) throw new Error('非法存档名')
  if (!fs.existsSync(src)) throw new Error('存档不存在')
  const backupDir = path.join(contentDir, 'backups')
  ensureDir(backupDir)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const dest = path.join(backupDir, `${folder}-${stamp}.zip`)
  const zip = new AdmZip()
  zip.addLocalFolder(src, folder)
  zip.writeZip(dest)
  return dest
}

export async function deleteSave(contentDir: string, folder: string): Promise<void> {
  const src = path.join(savesDir(contentDir), folder)
  if (path.dirname(src) !== path.resolve(savesDir(contentDir))) throw new Error('非法存档名')
  await fsp.rm(src, { recursive: true, force: true })
}
