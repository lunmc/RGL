/**
 * 打包前把 build/portable.nsi 覆盖到 electron-builder 的模板目录。
 * 目的：让便携版复用已解压的程序（只在版本变化时解压），保证「单文件分发 + 秒开」。
 * 用法：node scripts/patch-nsis-template.cjs
 */
const fs = require('fs')
const path = require('path')

const src = path.join(__dirname, '..', 'build', 'portable.nsi')
const dst = path.join(__dirname, '..', 'node_modules', 'app-builder-lib', 'templates', 'nsis', 'portable.nsi')

if (!fs.existsSync(path.dirname(dst))) {
  console.log('[patch-nsis] 未找到 electron-builder 模板目录，跳过')
  process.exit(0)
}
fs.copyFileSync(src, dst)
console.log('[patch-nsis] 已覆盖便携版引导脚本：', dst)
