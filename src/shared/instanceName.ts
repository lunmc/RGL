/**
 * 实例名规则（文件夹名、版本号、json 里的 id 三者完全一致）
 *
 * 允许：英文字母、数字、`.`、`-`、`_`
 * 不允许：空格、中文、其它符号；不能以 `.` 开头或结尾（Windows 会吃掉结尾的点，
 * 目录名会跟版本号对不上）；不能是 `.` / `..`；至少要有 1 个字母或数字。
 *
 * 带点的名字是必须支持的：默认实例名就等于版本号（如 `1.20.1`、
 * `1.20.1-forge-47.4.29`），Minecraft 自己的版本号本来就带点。
 */

export const INSTANCE_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/

/** 去掉首尾空白、结尾多余的点（用户从别处粘过来时常带） */
export function cleanInstanceName(raw: string): string {
  return (raw ?? '').trim().replace(/\.+$/, '')
}

/** 校验实例名，返回错误提示；合法返回 null */
export function instanceNameError(raw: string): string | null {
  const name = cleanInstanceName(raw)
  if (!name) return '实例名不能为空'
  if (name.length > 64) return '实例名最多 64 个字符'
  if (!INSTANCE_NAME_RE.test(name)) return '只能用英文字母、数字、. - 和 _（不能有空格或中文）'
  if (name === '.' || name === '..') return '实例名不能是 . 或 ..'
  if (name.startsWith('.')) return '实例名不能以点开头'
  if (!/[A-Za-z0-9]/.test(name)) return '实例名里至少要有一个字母或数字'
  return null
}
