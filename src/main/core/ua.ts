import { app } from 'electron'

/**
 * 对外请求统一身份：`名称/版本号`（MCIM 要求，见 mcimirror.top/docs「接入登记」）
 *
 * 镜像会开 User-Agent 白名单，格式固定为「启动器名/版本号」，例如 HMCL/3.6.0。
 * 名称写成启动器缩写 RGL，版本号跟随 package.json（打包后由 app.getVersion() 读）。
 */
function version(): string {
  try {
    return app.getVersion() || '0.1.18'
  } catch {
    return '0.1.18'
  }
}

export const RGL_UA = `RGL/${version()}`
