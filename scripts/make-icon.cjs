/**
 * 用 Electron 的 nativeImage 把 build/icon.png 转成多尺寸 build/icon.ico
 * 运行：npx electron scripts/make-icon.cjs
 * 手写 ICO 容器（PNG 压缩格式），不依赖额外图像库。
 */
const fs = require('node:fs')
const path = require('node:path')
const { app, nativeImage } = require('electron')

const SIZES = [16, 24, 32, 48, 64, 128, 256]

app.whenReady().then(() => {
  const root = path.resolve(__dirname, '..')
  const src = path.join(root, 'build', 'icon.png')
  const out = path.join(root, 'build', 'icon.ico')
  const img = nativeImage.createFromPath(src)
  if (img.isEmpty()) throw new Error(`无法读取 ${src}`)

  const pngs = SIZES.map((size) => img.resize({ width: size, height: size, quality: 'best' }).toPNG())

  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2) // type: icon
  header.writeUInt16LE(pngs.length, 4)

  const entries = []
  let offset = 6 + 16 * pngs.length
  for (let i = 0; i < pngs.length; i++) {
    const size = SIZES[i]
    const e = Buffer.alloc(16)
    e.writeUInt8(size >= 256 ? 0 : size, 0)
    e.writeUInt8(size >= 256 ? 0 : size, 1)
    e.writeUInt8(0, 2)
    e.writeUInt8(0, 3)
    e.writeUInt16LE(1, 4) // planes
    e.writeUInt16LE(32, 6) // bpp
    e.writeUInt32LE(pngs[i].length, 8)
    e.writeUInt32LE(offset, 12)
    offset += pngs[i].length
    entries.push(e)
  }

  fs.writeFileSync(out, Buffer.concat([header, ...entries, ...pngs]))
  console.log(`已生成 ${out}（${SIZES.join('/')}，${(fs.statSync(out).size / 1024).toFixed(0)} KB）`)
  app.quit()
})
