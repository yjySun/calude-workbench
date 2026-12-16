#!/usr/bin/env node
/**
 * 构建前准备语音组件：
 * - macOS：编译 Swift SpeechHelper.app（与原 build:speech 行为一致）
 * - Windows：下载/校验 whisper.cpp 二进制与本地语音模型
 */
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function run(command, args) {
  const result = spawnSync(command, args, { cwd: ROOT, stdio: 'inherit' })
  if (result.error) {
    console.error(result.error.message)
    process.exit(1)
  }
  if (result.status !== 0) process.exit(result.status ?? 1)
}

if (process.platform === 'darwin') {
  run('bash', [path.join(ROOT, 'scripts', 'build-speech-helper.sh')])
} else if (process.platform === 'win32') {
  run(process.execPath, [path.join(ROOT, 'scripts', 'fetch-whisper-win.mjs')])
} else {
  console.log(`当前平台 ${process.platform} 无需准备语音组件`)
}
