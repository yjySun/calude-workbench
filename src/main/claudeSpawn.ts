import { spawn } from 'node:child_process'
import type { SpawnOptions, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk'

/**
 * Windows 上 npm 全局安装的 claude 是 .cmd 包装脚本，Node 无法直接 spawn。
 * 对 .cmd / .bat 改由 cmd.exe /d /s /c 启动；其余平台与 .exe 走 SDK 默认 spawn。
 */
export function claudeSpawnOptions(
  claudePath: string
): { spawnClaudeCodeProcess?: (options: SpawnOptions) => SpawnedProcess } {
  if (process.platform !== 'win32') return {}
  if (!/\.(cmd|bat)$/i.test(claudePath)) return {}
  return {
    spawnClaudeCodeProcess: (options: SpawnOptions): SpawnedProcess => {
      const commandLine = [quoteCmdArg(options.command), ...options.args.map(quoteCmdArg)].join(' ')
      const comspec = process.env.ComSpec || 'cmd.exe'
      const child = spawn(comspec, ['/d', '/s', '/c', `"${commandLine}"`], {
        cwd: options.cwd,
        env: options.env,
        signal: options.signal,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: true
      })
      // cmd.exe 被终止时不会连带结束它启动的 node 子进程，改用 taskkill 结束整个进程树
      const originalKill = child.kill.bind(child)
      child.kill = ((signal?: NodeJS.Signals | number): boolean => {
        const pid = child.pid
        if (pid) {
          try {
            const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
              windowsHide: true,
              stdio: 'ignore'
            })
            killer.on('error', () => {})
            killer.unref()
            return true
          } catch {
            // 回退到原始 kill
          }
        }
        return originalKill(signal)
      }) as typeof child.kill
      return child as unknown as SpawnedProcess
    }
  }
}

function quoteCmdArg(arg: string): string {
  if (arg.length > 0 && !/[\s"&|<>^()]/.test(arg)) return arg
  const escaped = arg
    .replace(/(\\*)"/g, (_match, slashes: string) => `${slashes}${slashes}\\"`)
    .replace(/(\\+)$/, '$1$1')
  return `"${escaped}"`
}
