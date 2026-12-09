/**
 * electron-builder afterPack 钩子
 *
 * 为什么不直接让 electron-builder 写图标：winCodeSign 压缩包里有符号链接，
 * 非管理员解压会失败，于是 signAndEditExecutable: false。
 * 这里在打包完成后用 rcedit 直接改写 exe 资源（图标 + 版本信息），
 * 不需要管理员权限，也不需要代码签名证书。
 */
const path = require('node:path')
const fs = require('node:fs/promises')
const { rcedit } = require('rcedit')

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return

  const projectDir = context.packager.projectDir || path.resolve(__dirname, '..')
  const ico = path.join(projectDir, 'build', 'icon.ico')
  const exe = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.exe`)

  try {
    await fs.access(exe)
  } catch {
    console.warn('[after-pack] 找不到 exe，跳过图标写入：', exe)
    return
  }

  const pkg = require(path.join(projectDir, 'package.json'))
  const hasIcon = await fs
    .access(ico)
    .then(() => true)
    .catch(() => false)

  try {
    await rcedit(exe, {
      ...(hasIcon ? { icon: ico } : {}),
      'file-version': pkg.version,
      'product-version': pkg.version,
      'version-string': {
        CompanyName: 'RGL Project',
        FileDescription: 'Rastar Group Launcher',
        ProductName: 'Rastar Group Launcher',
        LegalCopyright: 'MIT License',
        OriginalFilename: path.basename(exe)
      }
    })
    console.log('[after-pack] 已写入图标与版本信息：', path.basename(exe))
  } catch (e) {
    console.warn('[after-pack] rcedit 写入失败：', e)
  }
}
