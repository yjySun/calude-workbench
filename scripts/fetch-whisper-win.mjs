#!/usr/bin/env node
/**
 * 准备 Windows 本地语音识别资源（whisper.cpp 预编译二进制 + ggml-small-q5_1 模型）。
 * 可重复执行：已就绪时直接跳过。
 *
 * 可通过环境变量覆盖：
 *   WHISPER_BIN_URL    whisper.cpp Windows x64 压缩包地址
 *   WHISPER_MODEL_URL  模型下载地址（默认先试 HuggingFace，失败回退 hf-mirror）
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TARGET_DIR = path.join(ROOT, 'resources', 'whisper', 'win-x64')
const MODELS_DIR = path.join(TARGET_DIR, 'models')

const WHISPER_TAG = 'b5907'
const WHISPER_ZIP = {
  name: 'whisper-bin-x64.zip',
  size: 9_168_428,
  sha256: 'ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b',
  urls: [
    process.env.WHISPER_BIN_URL,
    `https://github.com/ggml-org/whisper.cpp/releases/download/${WHISPER_TAG}/whisper-bin-x64.zip`
  ].filter(Boolean)
}

const MODEL = {
  name: 'ggml-small-q5_1.bin',
  size: 190_085_487,
  sha256: 'ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb',
  urls: [
    process.env.WHISPER_MODEL_URL,
    'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin',
    'https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin'
  ].filter(Boolean)
}

const CLI_EXE = path.join(TARGET_DIR, 'whisper-cli.exe')
const MODEL_PATH = path.join(MODELS_DIR, MODEL.name)

function isReady() {
  for (const name of ['whisper-cli.exe', 'whisper.dll', 'ggml.dll']) {
    if (!fs.existsSync(path.join(TARGET_DIR, name))) return false
  }
  if (!fs.existsSync(MODEL_PATH)) return false
  try {
    return fs.statSync(MODEL_PATH).size === MODEL.size
  } catch {
    return false
  }
}

async function downloadToFile(url, dest, label, expectedSize) {
  const controller = new AbortController()
  const IDLE_TIMEOUT_MS = 120_000
  let timer = setTimeout(() => controller.abort(), IDLE_TIMEOUT_MS)
  const reset = () => {
    clearTimeout(timer)
    timer = setTimeout(() => controller.abort(), IDLE_TIMEOUT_MS)
  }
  const tmp = `${dest}.download`
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    const res = await fetch(url, { redirect: 'follow', signal: controller.signal })
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
    reset()
    const total = Number(res.headers.get('content-length') || 0) || expectedSize
    const hash = crypto.createHash('sha256')
    let received = 0
    let lastPct = -1
    const tap = new Transform({
      transform(chunk, _encoding, callback) {
        reset()
        const buf = Buffer.from(chunk)
        hash.update(buf)
        received += buf.length
        if (total > 0) {
          const pct = Math.floor((received / total) * 10) * 10
          if (pct !== lastPct) {
            lastPct = pct
            console.log(`  ${label}: ${Math.min(pct, 100)}%`)
          }
        }
        callback(null, buf)
      }
    })
    await pipeline(Readable.fromWeb(res.body), tap, fs.createWriteStream(tmp))
    return { tmp, size: received, sha256: hash.digest('hex') }
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  } finally {
    clearTimeout(timer)
  }
}

async function downloadWithFallback(spec, dest, label) {
  const errors = []
  for (const url of spec.urls) {
    try {
      console.log(`下载 ${label}：${url}`)
      const result = await downloadToFile(url, dest, label, spec.size)
      if (result.size !== spec.size) {
        fs.rmSync(result.tmp, { force: true })
        throw new Error(`大小不符（期望 ${spec.size}，实际 ${result.size}）`)
      }
      if (result.sha256 !== spec.sha256) {
        fs.rmSync(result.tmp, { force: true })
        throw new Error(`SHA-256 校验失败（${result.sha256}）`)
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.rmSync(dest, { force: true })
      fs.renameSync(result.tmp, dest)
      return
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      errors.push(`${url}: ${message}`)
      console.warn(`  ${label} 下载失败：${message}`)
    }
  }
  throw new Error(`${label} 下载失败：\n  ${errors.join('\n  ')}`)
}

function extractZip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true })
  const viaTar = spawnSync('tar', ['-xf', zipPath, '-C', destDir], { stdio: 'ignore' })
  if (viaTar.status === 0) return
  if (process.platform === 'win32') {
    const quote = (p) => `'${p.replace(/'/g, "''")}'`
    const script = `Expand-Archive -LiteralPath ${quote(zipPath)} -DestinationPath ${quote(destDir)} -Force`
    const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: 'inherit'
    })
    if (res.status === 0) return
  }
  throw new Error('解压 whisper.cpp 压缩包失败（需要系统自带 tar 或 PowerShell）')
}

function findFileRecursive(dir, fileName) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      const found = findFileRecursive(full, fileName)
      if (found) return found
    } else if (entry.name.toLowerCase() === fileName.toLowerCase()) {
      return full
    }
  }
  return null
}

async function installWhisperBinary() {
  const zipPath = path.join(os.tmpdir(), `claude-workbench-${WHISPER_ZIP.name}`)
  await downloadWithFallback(WHISPER_ZIP, zipPath, WHISPER_ZIP.name)

  const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-workbench-whisper-'))
  try {
    extractZip(zipPath, extractDir)
    const cli = findFileRecursive(extractDir, 'whisper-cli.exe')
    if (!cli) throw new Error('压缩包内未找到 whisper-cli.exe')
    const sourceDir = path.dirname(cli)
    fs.mkdirSync(TARGET_DIR, { recursive: true })
    // 复制 whisper-cli.exe 及同目录全部 DLL（ggml 会按 CPU 特性动态加载对应 DLL）
    for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      const lower = entry.name.toLowerCase()
      if (lower === 'whisper-cli.exe' || lower.endsWith('.dll')) {
        fs.copyFileSync(path.join(sourceDir, entry.name), path.join(TARGET_DIR, entry.name))
      }
    }
    for (const required of ['whisper-cli.exe', 'whisper.dll', 'ggml.dll']) {
      if (!fs.existsSync(path.join(TARGET_DIR, required))) {
        throw new Error(`whisper.cpp 资源不完整，缺少 ${required}`)
      }
    }
  } finally {
    fs.rmSync(extractDir, { recursive: true, force: true })
    fs.rmSync(zipPath, { force: true })
  }
}

async function main() {
  if (isReady()) {
    console.log(`Windows 语音资源已就绪，跳过：${TARGET_DIR}`)
    return
  }
  fs.mkdirSync(TARGET_DIR, { recursive: true })
  if (!fs.existsSync(CLI_EXE)) {
    await installWhisperBinary()
  }
  if (!fs.existsSync(MODEL_PATH) || fs.statSync(MODEL_PATH).size !== MODEL.size) {
    await downloadWithFallback(MODEL, MODEL_PATH, MODEL.name)
  }
  if (!isReady()) throw new Error('语音资源准备失败，请检查网络后重试')
  console.log(`Windows 语音资源准备完成：${TARGET_DIR}`)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exitCode = 1
})
