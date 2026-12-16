/** 规范化聊天文本中的文件路径，便于与工作区文件列表、磁盘路径匹配 */
export function normalizeFilePath(raw: string): string {
  let file = raw.trim().replace(/^["'`]|["'`]$/g, '').replace(/^\.\//, '').replace(/\\/g, '/')
  // 去掉行号后缀，如 src/foo.ts:42 或 src/foo.ts:42:7
  file = file.replace(/:\d+(?::\d+)?$/, '')
  return file
}

const KNOWN_EXT =
  /\.(md|mdx|txt|json|jsonc|ts|tsx|mts|cts|js|jsx|mjs|cjs|vue|svelte|css|scss|less|html|htm|xml|yml|yaml|toml|ini|env|sh|bash|zsh|py|rb|go|rs|java|kt|swift|c|h|cpp|cc|hpp|cs|php|sql|graphql|gql|lock|diff|patch)$/i

const KNOWN_FILE_NAME = /^(README|LICENSE|Makefile|Dockerfile|CHANGELOG|CONTRIBUTING)$/i

/** 判断是否是常见的本机绝对路径（允许预览工作区之外的文件） */
export function looksLikeAbsolutePath(file: string): boolean {
  if (file.startsWith('~/') || file.startsWith('~\\')) return true
  if (/^[a-zA-Z]:[\\/]/.test(file)) return true
  if (file.startsWith('\\\\') || file.startsWith('//')) return true
  return /^\/(Users|home|private|tmp|var|opt|Volumes)\//.test(file)
}

/**
 * 判断文本是否像工作区内相对文件路径。
 * 用于文件列表未覆盖的场景（如 git 子模块、被忽略的文件）。
 */
export function looksLikeRelativeFilePath(file: string): boolean {
  if (!file || /\s/.test(file)) return false
  if (file.startsWith('/') || file.startsWith('~') || file.startsWith('.')) return false
  if (file.startsWith('@') || file.startsWith('-')) return false
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(file)) return false
  const parts = file.split('/')
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return false
  const base = parts[parts.length - 1]
  if (parts.length === 1) {
    return KNOWN_EXT.test(base) || KNOWN_FILE_NAME.test(base)
  }
  return KNOWN_EXT.test(base) || KNOWN_FILE_NAME.test(base)
}

/** 去掉句子尾部的标点，如 "README.md，" / "index.ts." */
export function stripTrailingPunctuation(text: string): string {
  return text.replace(/[,，。；;：:！!？?、)）\]】]+$/, '').replace(/\.+$/, '')
}
