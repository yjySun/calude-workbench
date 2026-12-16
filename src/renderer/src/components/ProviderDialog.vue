<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  Copy,
  Eye,
  EyeOff,
  Globe,
  Loader2,
  Pencil,
  Plus,
  Server,
  Trash2,
  X,
  Zap
} from 'lucide-vue-next'
import type { ClaudeProvider, ClaudeProviderInput, ProviderTestResult } from '@shared/types'
import {
  clearProviderSelection,
  closeProviderDialog,
  removeProvider,
  saveProvider,
  state,
  switchProvider,
  testProvider
} from '../store'

type AuthField = 'ANTHROPIC_AUTH_TOKEN' | 'ANTHROPIC_API_KEY'
type RoleKey = 'sonnet' | 'opus' | 'fable' | 'haiku' | 'subagent'

interface RoleDef {
  key: RoleKey
  label: string
  modelEnv: string
  nameEnv: string | null
  placeholder: string
}

interface RoleForm {
  displayName: string
  model: string
  support1m: boolean
}

const ROLES: RoleDef[] = [
  {
    key: 'sonnet',
    label: 'Sonnet',
    modelEnv: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
    nameEnv: 'ANTHROPIC_DEFAULT_SONNET_MODEL_NAME',
    placeholder: '例如 claude-sonnet-4-6'
  },
  {
    key: 'opus',
    label: 'Opus',
    modelEnv: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
    nameEnv: 'ANTHROPIC_DEFAULT_OPUS_MODEL_NAME',
    placeholder: '例如 claude-opus-4-8'
  },
  {
    key: 'fable',
    label: 'Fable',
    modelEnv: 'ANTHROPIC_DEFAULT_FABLE_MODEL',
    nameEnv: 'ANTHROPIC_DEFAULT_FABLE_MODEL_NAME',
    placeholder: '例如 claude-fable-5'
  },
  {
    key: 'haiku',
    label: 'Haiku',
    modelEnv: 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    nameEnv: 'ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME',
    placeholder: '例如 claude-haiku-4-5'
  },
  {
    key: 'subagent',
    label: 'Subagent',
    modelEnv: 'CLAUDE_CODE_SUBAGENT_MODEL',
    nameEnv: null,
    placeholder: '例如 deepseek-v4-pro'
  }
]

const MANAGED_ENV_KEYS = new Set<string>([
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  ...ROLES.flatMap((role) => (role.nameEnv ? [role.modelEnv, role.nameEnv] : [role.modelEnv]))
])

function emptyRoles(): Record<RoleKey, RoleForm> {
  return {
    sonnet: { displayName: '', model: '', support1m: false },
    opus: { displayName: '', model: '', support1m: false },
    fable: { displayName: '', model: '', support1m: false },
    haiku: { displayName: '', model: '', support1m: false },
    subagent: { displayName: '', model: '', support1m: false }
  }
}

const formMode = ref<{ kind: 'create' } | { kind: 'edit'; id: string } | null>(null)
const saving = ref(false)
const switchingId = ref<string | null>(null)
const clearingSelection = ref(false)
const testingForm = ref(false)
const formTestResult = ref<ProviderTestResult | null>(null)
const testingId = ref<string | null>(null)
const listTestResults = reactive<Record<string, ProviderTestResult>>({})
const showToken = ref(false)
const formError = ref('')
const form = reactive({
  name: '',
  baseUrl: '',
  authField: 'ANTHROPIC_AUTH_TOKEN' as AuthField,
  token: '',
  extra: ''
})
const roles = reactive<Record<RoleKey, RoleForm>>(emptyRoles())
const quickModel = ref('')

const currentProvider = computed<ClaudeProvider | undefined>(() =>
  state.providers.find((p) => p.id === state.currentProviderId)
)

function envOf(provider: ClaudeProvider): Record<string, string> {
  return provider.env ?? {}
}

function baseUrlOf(provider: ClaudeProvider): string {
  return envOf(provider).ANTHROPIC_BASE_URL ?? ''
}

function tokenOf(provider: ClaudeProvider): string {
  return envOf(provider).ANTHROPIC_AUTH_TOKEN ?? envOf(provider).ANTHROPIC_API_KEY ?? ''
}

function maskToken(value: string): string {
  if (!value) return '未配置 Token'
  if (value.length <= 10) return `${value.slice(0, 2)}••••••`
  return `${value.slice(0, 5)}••••••${value.slice(-4)}`
}

function envCount(provider: ClaudeProvider): number {
  return Object.keys(envOf(provider)).length
}

/** Claude Code 会自行拼接 /v1/messages，Base URL 末尾不能带 /v1 */
function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, '').replace(/\/v1$/i, '')
}

function resetForm(): void {
  form.name = ''
  form.baseUrl = ''
  form.authField = 'ANTHROPIC_AUTH_TOKEN'
  form.token = ''
  form.extra = ''
  formError.value = ''
  showToken.value = false
  quickModel.value = ''
  formTestResult.value = null
  Object.assign(roles, emptyRoles())
}

function startCreate(): void {
  resetForm()
  formMode.value = { kind: 'create' }
}

function startEdit(provider: ClaudeProvider): void {
  resetForm()
  const env = envOf(provider)
  Object.assign(roles, emptyRoles())
  for (const role of ROLES) {
    const target = roles[role.key]
    const rawModel = env[role.modelEnv] ?? ''
    const oneM = /\[1m\]$/i.exec(rawModel)
    target.support1m = Boolean(oneM)
    target.model = oneM ? rawModel.slice(0, -oneM[0].length) : rawModel
    target.displayName = role.nameEnv ? env[role.nameEnv] ?? '' : ''
  }
  const extraLines = Object.entries(env)
    .filter(([key]) => !MANAGED_ENV_KEYS.has(key))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
  form.name = provider.name
  form.baseUrl = env.ANTHROPIC_BASE_URL ?? ''
  if (env.ANTHROPIC_AUTH_TOKEN) {
    form.authField = 'ANTHROPIC_AUTH_TOKEN'
    form.token = env.ANTHROPIC_AUTH_TOKEN
  } else if (env.ANTHROPIC_API_KEY) {
    form.authField = 'ANTHROPIC_API_KEY'
    form.token = env.ANTHROPIC_API_KEY
  }
  form.extra = extraLines.join('\n')
  formMode.value = { kind: 'edit', id: provider.id }
}

function cancelForm(): void {
  formMode.value = null
  formError.value = ''
}

/** 解析额外环境变量文本：每行 KEY=VALUE */
function parseExtra(raw: string): { env: Record<string, string>; error?: string } {
  const env: Record<string, string> = {}
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq < 0) return { env, error: `环境变量格式不正确（应为 KEY=VALUE）：${line}` }
    const key = line.slice(0, eq).trim()
    const value = line.slice(eq + 1).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      return { env, error: `环境变量名不合法：${key || '（空）'}` }
    }
    if (key === 'ANTHROPIC_BASE_URL') {
      return { env, error: 'ANTHROPIC_BASE_URL 请填写在上方的 Base URL 输入框中' }
    }
    if (key === 'ANTHROPIC_AUTH_TOKEN' || key === 'ANTHROPIC_API_KEY') {
      return { env, error: `${key} 请填写在上方的认证字段 / API Token 输入框中` }
    }
    if (MANAGED_ENV_KEYS.has(key)) {
      return { env, error: `${key} 请在「模型映射」中对应角色里填写` }
    }
    if (value) env[key] = value
  }
  return { env }
}

function buildInput(): ClaudeProviderInput | null {
  const name = form.name.trim()
  if (!name) {
    formError.value = '请填写配置名称'
    return null
  }
  const { env, error } = parseExtra(form.extra)
  if (error) {
    formError.value = error
    return null
  }
  const baseUrl = normalizeBaseUrl(form.baseUrl)
  const token = form.token.trim()
  if (baseUrl) env.ANTHROPIC_BASE_URL = baseUrl
  if (token) env[form.authField] = token
  for (const role of ROLES) {
    const target = roles[role.key]
    const displayName = role.nameEnv ? target.displayName.trim() : ''
    if (role.nameEnv && displayName) env[role.nameEnv] = displayName
    let model = target.model.trim()
    if (model) {
      if (target.support1m && !/\[1m\]$/i.test(model)) model = `${model}[1m]`
      env[role.modelEnv] = model
    }
  }
  return { name, env }
}

function applyQuickModel(): void {
  const raw = quickModel.value.trim()
  if (!raw) return
  const oneM = /\[1m\]$/i.exec(raw)
  const model = oneM ? raw.slice(0, -oneM[0].length).trim() : raw
  if (!model) return
  for (const role of ROLES) {
    roles[role.key].model = model
    if (oneM) roles[role.key].support1m = true
  }
  quickModel.value = ''
}

async function onSubmit(): Promise<void> {
  if (saving.value) return
  formError.value = ''
  const input = buildInput()
  if (!input) return
  saving.value = true
  try {
    const id = formMode.value?.kind === 'edit' ? formMode.value.id : null
    const ok = await saveProvider(id, input)
    if (ok) formMode.value = null
  } finally {
    saving.value = false
  }
}

async function onSwitch(provider: ClaudeProvider): Promise<void> {
  if (switchingId.value || state.currentProviderId === provider.id) return
  switchingId.value = provider.id
  try {
    await switchProvider(provider.id)
  } finally {
    switchingId.value = null
  }
}

async function onTestForm(): Promise<void> {
  if (testingForm.value || saving.value) return
  formError.value = ''
  formTestResult.value = null
  const input = buildInput()
  if (!input) return
  testingForm.value = true
  try {
    formTestResult.value = await testProvider(input)
  } finally {
    testingForm.value = false
  }
}

async function onTestProvider(provider: ClaudeProvider): Promise<void> {
  if (testingId.value) return
  testingId.value = provider.id
  delete listTestResults[provider.id]
  try {
    listTestResults[provider.id] = await testProvider({
      name: provider.name,
      env: { ...provider.env }
    })
  } finally {
    testingId.value = null
  }
}

async function onClearSelection(): Promise<void> {
  if (clearingSelection.value || !state.currentProviderId) return
  clearingSelection.value = true
  try {
    await clearProviderSelection()
  } finally {
    clearingSelection.value = false
  }
}

function onDelete(provider: ClaudeProvider): void {
  const ok = window.confirm(`删除中转站配置「${provider.name}」？\n已写入的 Claude 设置不会被改动。`)
  if (!ok) return
  if (formMode.value?.kind === 'edit' && formMode.value.id === provider.id) formMode.value = null
  void removeProvider(provider.id)
}

const duplicatingId = ref<string | null>(null)

/** 生成不与现有配置重名的副本名称：xxx 副本、xxx 副本 2 … */
function duplicateNameOf(baseName: string): string {
  const names = new Set(state.providers.map((p) => p.name))
  const base = `${baseName} 副本`
  if (!names.has(base)) return base
  let index = 2
  while (names.has(`${base} ${index}`)) index += 1
  return `${base} ${index}`
}

async function onDuplicate(provider: ClaudeProvider): Promise<void> {
  if (duplicatingId.value) return
  duplicatingId.value = provider.id
  try {
    await saveProvider(null, {
      name: duplicateNameOf(provider.name),
      env: { ...provider.env }
    })
  } finally {
    duplicatingId.value = null
  }
}
</script>

<template>
  <div class="overlay" @click.self="closeProviderDialog">
    <div class="dialog" role="dialog" aria-modal="true" aria-label="Claude 中转站">
      <div class="dialog-header">
        <div class="dialog-icon">
          <Server :size="18" />
        </div>
        <div class="dialog-title-wrap">
          <div class="dialog-title">Claude 中转站</div>
          <div class="dialog-sub">仅管理 Claude 配置 · 切换会写入本地 settings.json</div>
        </div>
        <button class="close-btn" title="关闭" aria-label="关闭" @click="closeProviderDialog">
          <X :size="15" />
        </button>
      </div>

      <template v-if="!formMode">
        <div class="toolbar">
          <div class="current-hint">
            <template v-if="currentProvider">
              当前使用：<strong>{{ currentProvider.name }}</strong>
            </template>
            <template v-else>当前未选择中转站（使用 Claude 默认配置 / 本机登录态）</template>
          </div>
          <button class="btn primary" @click="startCreate">
            <Plus :size="14" />
            <span>新增配置</span>
          </button>
        </div>

        <div class="provider-list">
          <div
            class="provider-card none-card"
            :class="{ current: !state.currentProviderId }"
          >
            <div class="provider-main">
              <div class="provider-name-row">
                <span class="provider-name">不使用任何中转站</span>
                <span v-if="!state.currentProviderId" class="current-badge muted">未选择</span>
              </div>
              <div class="provider-meta">
                <span class="meta-item">
                  清除中转站环境变量，使用 Claude 默认配置 / 本机登录态
                </span>
              </div>
            </div>
            <div class="provider-actions">
              <button
                class="btn secondary"
                :disabled="!state.currentProviderId || clearingSelection"
                @click="onClearSelection"
              >
                {{ state.currentProviderId ? (clearingSelection ? '处理中…' : '不使用') : '已不使用' }}
              </button>
            </div>
          </div>

          <div v-if="state.providers.length === 0" class="empty-state">
            <Globe :size="26" class="empty-icon" />
            <p>还没有中转站配置。</p>
            <p class="empty-sub">点击「新增配置」填写 Base URL 与 API Token，即可随时切换。</p>
          </div>

          <div
            v-for="provider in state.providers"
            :key="provider.id"
            class="provider-card"
            :class="{ current: state.currentProviderId === provider.id }"
          >
            <div class="provider-main">
              <div class="provider-name-row">
                <span class="provider-name">{{ provider.name }}</span>
                <span v-if="state.currentProviderId === provider.id" class="current-badge">
                  <Check :size="11" :stroke-width="2.6" />
                  当前使用
                </span>
              </div>
              <div class="provider-meta">
                <span class="meta-item" :title="baseUrlOf(provider)">
                  {{ baseUrlOf(provider) || '未填写 Base URL' }}
                </span>
                <span class="meta-sep">·</span>
                <span class="meta-item">{{ maskToken(tokenOf(provider)) }}</span>
                <span class="meta-sep">·</span>
                <span class="meta-item">{{ envCount(provider) }} 项环境变量</span>
              </div>
              <div
                v-if="listTestResults[provider.id]"
                class="test-result compact"
                :class="listTestResults[provider.id].ok ? 'ok' : 'fail'"
              >
                <CheckCircle2 v-if="listTestResults[provider.id].ok" :size="12" />
                <AlertTriangle v-else :size="12" />
                <span>{{ listTestResults[provider.id].message }}</span>
              </div>
            </div>
            <div class="provider-actions">
              <button
                class="btn secondary"
                :disabled="state.currentProviderId === provider.id || switchingId !== null"
                @click="onSwitch(provider)"
              >
                {{ state.currentProviderId === provider.id ? '使用中' : switchingId === provider.id ? '切换中…' : '切换' }}
              </button>
              <button
                class="icon-action"
                :disabled="duplicatingId !== null"
                :title="duplicatingId === provider.id ? '复制中…' : '复制配置'"
                :aria-label="`复制「${provider.name}」配置`"
                @click="onDuplicate(provider)"
              >
                <Loader2 v-if="duplicatingId === provider.id" :size="13" class="spin" />
                <Copy v-else :size="13" />
              </button>
              <button
                class="icon-action"
                :disabled="testingId !== null"
                :title="testingId === provider.id ? '测试中…' : '测试连接'"
                @click="onTestProvider(provider)"
              >
                <Loader2 v-if="testingId === provider.id" :size="13" class="spin" />
                <Zap v-else :size="13" />
              </button>
              <button class="icon-action" title="编辑" @click="startEdit(provider)">
                <Pencil :size="13" />
              </button>
              <button class="icon-action danger" title="删除" @click="onDelete(provider)">
                <Trash2 :size="13" />
              </button>
            </div>
          </div>
        </div>
      </template>

      <template v-else>
        <div class="form-head">
          <button class="back-btn" title="返回列表" @click="cancelForm">
            <ArrowLeft :size="14" />
          </button>
          <span>{{ formMode.kind === 'create' ? '新增中转站配置' : '编辑中转站配置' }}</span>
        </div>

        <div class="form-body">
          <label class="field">
            <span class="field-label">名称</span>
            <input
              v-model="form.name"
              class="text-input"
              type="text"
              placeholder="例如：公司专用"
              spellcheck="false"
              autocomplete="off"
            />
          </label>

          <label class="field">
            <span class="field-label">Base URL</span>
            <input
              v-model="form.baseUrl"
              class="text-input"
              type="text"
              placeholder="https://api.example.com"
              spellcheck="false"
              autocomplete="off"
            />
            <span class="field-hint">
              对应 ANTHROPIC_BASE_URL，不要带末尾 /v1（Claude Code 会自动拼接 /v1/messages）；留空则使用 Claude 官方地址
            </span>
          </label>

          <div class="field">
            <span class="field-label">认证字段</span>
            <select v-model="form.authField" class="text-input select-input">
              <option value="ANTHROPIC_AUTH_TOKEN">ANTHROPIC_AUTH_TOKEN（默认）</option>
              <option value="ANTHROPIC_API_KEY">ANTHROPIC_API_KEY</option>
            </select>
            <span class="field-hint">选择写入配置的认证环境变量名</span>
          </div>

          <label class="field">
            <span class="field-label">API Token</span>
            <div class="token-input-wrap">
              <input
                v-model="form.token"
                class="text-input token-input"
                :type="showToken ? 'text' : 'password'"
                placeholder="sk-..."
                spellcheck="false"
                autocomplete="off"
              />
              <button
                class="token-toggle"
                type="button"
                :title="showToken ? '隐藏 Token' : '显示 Token'"
                @click="showToken = !showToken"
              >
                <EyeOff v-if="showToken" :size="14" />
                <Eye v-else :size="14" />
              </button>
            </div>
            <span class="field-hint">写入到上方选择的认证字段（{{ form.authField }}）</span>
          </label>

          <div class="mapping-section">
            <div class="mapping-head">
              <span class="field-label">模型映射</span>
              <span class="field-hint">
                留空表示沿用默认；显示名称只影响 /model 菜单；1M 会以 [1m] 后缀写入实际请求模型
              </span>
            </div>
            <div class="quick-row">
              <span class="quick-label">一键设置</span>
              <input
                v-model="quickModel"
                class="text-input quick-input"
                type="text"
                placeholder="统一填写所有角色的实际请求模型"
                spellcheck="false"
                autocomplete="off"
                @keydown.enter.prevent="applyQuickModel"
              />
              <button class="btn secondary" type="button" @click="applyQuickModel">应用到全部</button>
            </div>
            <table class="mapping-table">
              <thead>
                <tr>
                  <th class="role-col">角色</th>
                  <th>显示名称（/model 菜单）</th>
                  <th>实际请求模型</th>
                  <th class="center-col">1M</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="role in ROLES" :key="role.key">
                  <td class="role-cell">{{ role.label }}</td>
                  <td>
                    <input
                      v-if="role.nameEnv"
                      v-model="roles[role.key].displayName"
                      class="text-input cell-input"
                      type="text"
                      placeholder="可选"
                      spellcheck="false"
                      autocomplete="off"
                    />
                    <span v-else class="no-display">不显示在 /model 菜单</span>
                  </td>
                  <td>
                    <input
                      v-model="roles[role.key].model"
                      class="text-input cell-input"
                      type="text"
                      :placeholder="role.placeholder"
                      spellcheck="false"
                      autocomplete="off"
                    />
                  </td>
                  <td class="center-col">
                    <input
                      v-model="roles[role.key].support1m"
                      type="checkbox"
                      class="checkbox"
                      :aria-label="`${role.label} 声明支持 1M`"
                    />
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <label class="field">
            <span class="field-label">额外环境变量（可选）</span>
            <textarea
              v-model="form.extra"
              class="text-area"
              rows="4"
              spellcheck="false"
              placeholder="ANTHROPIC_MODEL=claude-sonnet-4-6&#10;其他未在上方列出的环境变量"
            ></textarea>
            <span class="field-hint">每行一条 KEY=VALUE，可用于配置未涵盖的其余环境变量</span>
          </label>

          <p v-if="formError" class="form-error">{{ formError }}</p>
          <div
            v-if="formTestResult"
            class="test-result"
            :class="formTestResult.ok ? 'ok' : 'fail'"
          >
            <CheckCircle2 v-if="formTestResult.ok" :size="14" />
            <AlertTriangle v-else :size="14" />
            <span>{{ formTestResult.message }}</span>
          </div>
        </div>

        <div class="dialog-footer">
          <button class="btn secondary" :disabled="saving || testingForm" @click="onTestForm">
            <Loader2 v-if="testingForm" :size="13" class="spin" />
            <Zap v-else :size="13" />
            <span>{{ testingForm ? '测试中…' : '测试连接' }}</span>
          </button>
          <div class="footer-right">
            <button class="btn ghost" :disabled="saving" @click="cancelForm">取消</button>
            <button class="btn primary" :disabled="saving || testingForm" @click="onSubmit">
              {{ saving ? '保存中…' : '保存' }}
            </button>
          </div>
        </div>
      </template>

      <div class="settings-path" :title="state.providersSettingsPath">
        配置文件：{{ state.providersSettingsPath || '~/.claude/settings.json' }}
      </div>
    </div>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  z-index: 100;
  background: var(--overlay);
  backdrop-filter: blur(3px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
}

.dialog {
  width: 780px;
  max-width: 100%;
  max-height: 88vh;
  display: flex;
  flex-direction: column;
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  border-radius: 16px;
  box-shadow: var(--shadow-dialog);
  padding: 20px 20px 14px;
}

.dialog-header {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  flex-shrink: 0;
}

.dialog-icon {
  width: 34px;
  height: 34px;
  border-radius: 10px;
  background: var(--accent-soft);
  color: var(--accent);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.dialog-title-wrap {
  min-width: 0;
  flex: 1;
}

.dialog-title {
  font-size: 15px;
  font-weight: 600;
  line-height: 1.45;
}

.dialog-sub {
  margin-top: 2px;
  font-size: 12px;
  color: var(--text-muted);
}

.close-btn,
.back-btn {
  width: 28px;
  height: 28px;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  flex-shrink: 0;
  transition: background 0.12s, color 0.12s;
}

.close-btn:hover,
.back-btn:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--border);
  flex-shrink: 0;
}

.current-hint {
  font-size: 12.5px;
  color: var(--text-muted);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.current-hint strong {
  color: var(--text);
  font-weight: 600;
}

.provider-list {
  margin-top: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  overflow-y: auto;
  min-height: 120px;
  padding-right: 2px;
}

.empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 34px 16px;
  color: var(--text-muted);
  font-size: 13px;
  text-align: center;
  border: 1px dashed var(--border-strong);
  border-radius: 12px;
}

.empty-icon {
  color: var(--text-faint);
  margin-bottom: 6px;
}

.empty-sub {
  font-size: 12px;
  color: var(--text-faint);
}

.provider-card {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 11px 12px;
  border: 1px solid var(--border);
  border-radius: 11px;
  background: var(--bg);
  transition: border-color 0.12s, background 0.12s;
}

.provider-card:hover {
  border-color: var(--border-hover);
}

.provider-card.current {
  border-color: var(--accent-border);
  background: var(--accent-soft);
}

.provider-main {
  flex: 1;
  min-width: 0;
}

.provider-name-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.provider-name {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.current-badge {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--accent);
  color: var(--on-accent);
  font-size: 10.5px;
  font-weight: 600;
  flex-shrink: 0;
}

.current-badge.muted {
  background: var(--bg-active);
  color: var(--text-muted);
}

.none-card .provider-meta {
  white-space: normal;
}

.provider-meta {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-top: 4px;
  font-size: 11.5px;
  color: var(--text-muted);
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
}

.meta-item {
  overflow: hidden;
  text-overflow: ellipsis;
}

.meta-item:first-child {
  min-width: 0;
}

.meta-sep {
  color: var(--text-faint);
  flex-shrink: 0;
}

.provider-actions {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
}

.icon-action {
  width: 28px;
  height: 28px;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  transition: background 0.12s, color 0.12s;
}

.icon-action:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.icon-action:disabled {
  opacity: 0.5;
  cursor: default;
}

.icon-action.danger:hover {
  background: var(--danger-soft);
  color: var(--danger);
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 30px;
  padding: 0 12px;
  border-radius: 8px;
  font-size: 12.5px;
  font-weight: 500;
  white-space: nowrap;
  transition: background 0.12s, color 0.12s, opacity 0.12s;
}

.btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.btn.primary {
  background: var(--accent);
  color: var(--on-accent);
}

.btn.primary:hover:not(:disabled) {
  background: var(--accent-hover);
}

.btn.secondary {
  background: var(--bg-elevated);
  color: var(--text-secondary);
  border: 1px solid var(--border-strong);
}

.btn.secondary:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--border-hover);
}

.btn.ghost {
  color: var(--text-muted);
}

.btn.ghost:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text);
}

.form-head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
  font-size: 13px;
  font-weight: 600;
  color: var(--text-secondary);
  flex-shrink: 0;
}

.form-body {
  margin-top: 12px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  overflow-y: auto;
  padding-right: 2px;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.field-label {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-secondary);
}

.field-hint {
  font-size: 11.5px;
  color: var(--text-faint);
}

.text-input,
.text-area,
.select-input {
  width: 100%;
  border: 1px solid var(--border-strong);
  border-radius: 9px;
  background: var(--bg);
  color: var(--text);
  font-size: 13px;
  padding: 8px 10px;
  outline: none;
  transition: border-color 0.12s, box-shadow 0.12s;
}

.text-input:focus,
.text-area:focus,
.select-input:focus {
  border-color: var(--accent-ring);
  box-shadow: 0 0 0 3px var(--accent-soft);
}

.select-input {
  appearance: auto;
}

.text-area {
  resize: vertical;
  min-height: 82px;
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.55;
}

.token-input-wrap {
  position: relative;
}

.token-input {
  padding-right: 34px;
}

.token-toggle {
  position: absolute;
  top: 50%;
  right: 5px;
  transform: translateY(-50%);
  width: 26px;
  height: 26px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
}

.token-toggle:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.mapping-section {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 11px;
  background: var(--bg-subtle);
}

.mapping-head {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.quick-row {
  display: flex;
  align-items: center;
  gap: 7px;
}

.quick-label {
  font-size: 12px;
  color: var(--text-muted);
  flex-shrink: 0;
}

.quick-input {
  flex: 1;
  min-width: 0;
  padding: 6px 9px;
  font-size: 12px;
}

.quick-row .btn {
  height: 28px;
  flex-shrink: 0;
}

.mapping-table {
  width: 100%;
  border-collapse: collapse;
  table-layout: fixed;
}

.mapping-table th {
  text-align: left;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-muted);
  padding: 2px 4px 5px;
}

.mapping-table td {
  padding: 3px 4px;
  vertical-align: middle;
}

.role-col {
  width: 72px;
}

.center-col {
  width: 40px;
  text-align: center !important;
}

.role-cell {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-secondary);
}

.cell-input {
  padding: 6px 8px;
  font-size: 12px;
  border-radius: 7px;
}

.no-display {
  display: block;
  font-size: 11.5px;
  color: var(--text-faint);
  padding: 0 2px;
}

.checkbox {
  width: 15px;
  height: 15px;
  accent-color: var(--accent);
  cursor: pointer;
}

.form-error {
  margin: 0;
  font-size: 12px;
  color: var(--danger);
}

.test-result {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 7px 9px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.5;
  word-break: break-word;
}

.test-result.compact {
  margin-top: 5px;
  padding: 4px 7px;
  font-size: 11.5px;
  width: fit-content;
  max-width: 100%;
}

.test-result svg {
  flex-shrink: 0;
  margin-top: 2px;
}

.test-result.ok {
  color: var(--success);
  background: rgba(77, 154, 107, 0.1);
  border: 1px solid rgba(77, 154, 107, 0.3);
}

.test-result.fail {
  color: var(--danger);
  background: var(--danger-soft);
  border: 1px solid var(--danger-border);
}

.spin {
  animation: dialog-spin 0.9s linear infinite;
}

@keyframes dialog-spin {
  to {
    transform: rotate(360deg);
  }
}

.dialog-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 14px;
  flex-shrink: 0;
}

.footer-right {
  display: flex;
  align-items: center;
  gap: 8px;
}

.settings-path {
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--border);
  font-size: 11px;
  color: var(--text-faint);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex-shrink: 0;
}
</style>
