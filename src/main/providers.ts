import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type {
  ClaudeProvider,
  ClaudeProviderInput,
  ClaudeProviderState
} from '@shared/types'

interface PersistedProviders {
  currentId: string | null
  providers: ClaudeProvider[]
  /** 上一次写入 settings.json env 的 key，切换时用于清理旧配置残留 */
  appliedEnvKeys: string[]
}

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Claude Code 会自行在 Base URL 后拼接 /v1/messages，末尾带 /v1 会导致 /v1/v1/messages 404 */
function normalizeBaseUrl(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, '')
  return trimmed.replace(/\/v1$/i, '')
}

function normalizeEnv(raw: Record<string, string>): Record<string, string> {
  const env = { ...raw }
  if (typeof env.ANTHROPIC_BASE_URL === 'string') {
    const normalized = normalizeBaseUrl(env.ANTHROPIC_BASE_URL)
    if (normalized) env.ANTHROPIC_BASE_URL = normalized
    else delete env.ANTHROPIC_BASE_URL
  }
  return env
}

function claudeConfigDir(): string {
  const custom = process.env.CLAUDE_CONFIG_DIR?.trim()
  return custom || path.join(os.homedir(), '.claude')
}

function atomicWrite(file: string, content: string): void {
  // 配置里可能包含 API Token，默认仅当前用户可读写；已有文件沿用原权限
  let mode = 0o600
  try {
    mode = fs.statSync(file).mode & 0o777
  } catch {
    // 新文件使用默认权限
  }
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode })
  try {
    fs.chmodSync(tmp, mode)
  } catch {
    // 某些文件系统不支持 chmod
  }
  fs.renameSync(tmp, file)
}

function normalizeInput(input: ClaudeProviderInput): { name: string; env: Record<string, string> } {
  const name = typeof input?.name === 'string' ? input.name.trim() : ''
  if (!name) throw new Error('请填写配置名称')
  if (name.length > 80) throw new Error('配置名称过长')
  const rawEnv = input?.env && typeof input.env === 'object' ? input.env : {}
  const env: Record<string, string> = {}
  for (const [rawKey, rawValue] of Object.entries(rawEnv)) {
    const key = String(rawKey).trim()
    if (!key) continue
    if (!ENV_KEY_PATTERN.test(key)) throw new Error(`环境变量名不合法：${key}`)
    if (rawValue === null || rawValue === undefined) continue
    const value = String(rawValue).trim()
    if (!value) continue
    env[key] = value
  }
  return { name, env: normalizeEnv(env) }
}

function isClaudeProvider(value: unknown): value is ClaudeProvider {
  if (!value || typeof value !== 'object') return false
  const p = value as Record<string, unknown>
  return (
    typeof p.id === 'string' &&
    typeof p.name === 'string' &&
    p.env !== null &&
    typeof p.env === 'object' &&
    typeof p.createdAt === 'number'
  )
}

/**
 * Claude 中转站配置管理（对齐 CC Switch 的 Claude provider 行为，但不读取其数据库）：
 * - 列表保存在应用数据目录 providers.json
 * - 切换时改写 ~/.claude/settings.json 的 env，保留其它设置字段
 */
export class ClaudeProviderManager {
  private readonly storeFile: string
  private readonly settingsFile: string
  private data: PersistedProviders

  constructor(userDataDir: string) {
    this.storeFile = path.join(userDataDir, 'providers.json')
    this.settingsFile = path.join(claudeConfigDir(), 'settings.json')
    this.data = this.readStore()
  }

  private readStore(): PersistedProviders {
    try {
      const raw = fs.readFileSync(this.storeFile, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedProviders>
      let normalized = false
      const providers = Array.isArray(parsed.providers)
        ? parsed.providers.filter(isClaudeProvider).map((p) => {
            const env = normalizeEnv({ ...p.env })
            if (JSON.stringify(env) !== JSON.stringify(p.env)) normalized = true
            return {
              id: p.id,
              name: p.name,
              env,
              createdAt: p.createdAt,
              updatedAt: typeof p.updatedAt === 'number' ? p.updatedAt : p.createdAt
            }
          })
        : []
      const currentId =
        typeof parsed.currentId === 'string' && providers.some((p) => p.id === parsed.currentId)
          ? parsed.currentId
          : null
      const appliedEnvKeys = Array.isArray(parsed.appliedEnvKeys)
        ? parsed.appliedEnvKeys.filter((k): k is string => typeof k === 'string')
        : []
      const result: PersistedProviders = { currentId, providers, appliedEnvKeys }
      if (normalized) {
        atomicWrite(this.storeFile, JSON.stringify(result, null, 2))
      }
      return result
    } catch {
      // 文件不存在或损坏：从当前 settings.json 初始化一条配置
      return this.seedFromSettings()
    }
  }

  private seedFromSettings(): PersistedProviders {
    let env: Record<string, string> = {}
    try {
      const settings = this.readSettings()
      if (settings.env && typeof settings.env === 'object') {
        for (const [key, value] of Object.entries(settings.env)) {
          if (typeof value === 'string' && value) env[key] = value
        }
      }
    } catch {
      env = {}
    }
    if (Object.keys(env).length === 0) {
      return { currentId: null, providers: [], appliedEnvKeys: [] }
    }
    env = normalizeEnv(env)
    const now = Date.now()
    const provider: ClaudeProvider = {
      id: randomUUID(),
      name: '当前配置',
      env,
      createdAt: now,
      updatedAt: now
    }
    const seeded: PersistedProviders = {
      currentId: provider.id,
      providers: [provider],
      appliedEnvKeys: Object.keys(env)
    }
    this.writeStore(seeded)
    return seeded
  }

  private writeStore(data: PersistedProviders = this.data): void {
    atomicWrite(this.storeFile, JSON.stringify(data, null, 2))
  }

  private readSettings(): Record<string, unknown> {
    let raw: string
    try {
      raw = fs.readFileSync(this.settingsFile, 'utf8')
    } catch {
      return {}
    }
    if (!raw.trim()) return {}
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error(`无法解析 ${this.settingsFile}，请先修复该文件后再切换`)
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${this.settingsFile} 格式不正确，应为 JSON 对象`)
    }
    return parsed as Record<string, unknown>
  }

  private writeSettings(settings: Record<string, unknown>): void {
    try {
      fs.mkdirSync(path.dirname(this.settingsFile), { recursive: true })
      atomicWrite(this.settingsFile, `${JSON.stringify(settings, null, 2)}\n`)
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      throw new Error(`写入 ${this.settingsFile} 失败：${detail}`)
    }
  }

  private applyProviderEnv(provider: ClaudeProvider): void {
    const settings = this.readSettings()
    const existingEnv: Record<string, unknown> =
      settings.env && typeof settings.env === 'object' && !Array.isArray(settings.env)
        ? { ...(settings.env as Record<string, unknown>) }
        : {}
    for (const key of this.data.appliedEnvKeys) delete existingEnv[key]
    for (const [key, value] of Object.entries(provider.env)) existingEnv[key] = value
    if (Object.keys(existingEnv).length > 0) settings.env = existingEnv
    else delete settings.env
    this.writeSettings(settings)
  }

  private providerMatchesSettings(provider: ClaudeProvider): boolean {
    let settingsEnv: Record<string, unknown>
    try {
      const settings = this.readSettings()
      settingsEnv =
        settings.env && typeof settings.env === 'object' && !Array.isArray(settings.env)
          ? (settings.env as Record<string, unknown>)
          : {}
    } catch {
      return false
    }
    const entries = Object.entries(provider.env)
    if (!entries.every(([key, value]) => settingsEnv[key] === value)) return false
    // 之前由我们写入、但当前配置不再包含的 key 应已被清理
    return !this.data.appliedEnvKeys.some(
      (key) => !(key in provider.env) && key in settingsEnv
    )
  }

  private toState(): ClaudeProviderState {
    return {
      providers: this.data.providers.map((p) => ({ ...p, env: { ...p.env } })),
      currentId: this.data.currentId,
      settingsPath: this.settingsFile
    }
  }

  list(): ClaudeProviderState {
    // 外部（如 CC Switch）改过 settings.json 时不再宣称某个配置是当前生效的
    if (this.data.currentId) {
      const current = this.data.providers.find((p) => p.id === this.data.currentId)
      if (!current || !this.providerMatchesSettings(current)) {
        this.data.currentId = null
        this.writeStore()
      }
    }
    return this.toState()
  }

  create(input: ClaudeProviderInput): ClaudeProviderState {
    const { name, env } = normalizeInput(input)
    const now = Date.now()
    const provider: ClaudeProvider = {
      id: randomUUID(),
      name,
      env,
      createdAt: now,
      updatedAt: now
    }
    this.data.providers.push(provider)
    this.writeStore()
    return this.toState()
  }

  update(id: string, input: ClaudeProviderInput): ClaudeProviderState {
    const provider = this.data.providers.find((p) => p.id === id)
    if (!provider) throw new Error('配置不存在')
    const { name, env } = normalizeInput(input)
    provider.name = name
    provider.env = env
    provider.updatedAt = Date.now()
    if (this.data.currentId === id) {
      this.applyProviderEnv(provider)
      this.data.appliedEnvKeys = Object.keys(env)
    }
    this.writeStore()
    return this.toState()
  }

  remove(id: string): ClaudeProviderState {
    const idx = this.data.providers.findIndex((p) => p.id === id)
    if (idx < 0) throw new Error('配置不存在')
    this.data.providers.splice(idx, 1)
    if (this.data.currentId === id) this.data.currentId = null
    this.writeStore()
    return this.toState()
  }

  switch(id: string): ClaudeProviderState {
    const provider = this.data.providers.find((p) => p.id === id)
    if (!provider) throw new Error('配置不存在')
    this.applyProviderEnv(provider)
    this.data.currentId = id
    this.data.appliedEnvKeys = Object.keys(provider.env)
    this.writeStore()
    return this.toState()
  }
}
