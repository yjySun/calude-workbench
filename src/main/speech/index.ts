import { ipcMain } from 'electron'
import type { SpeechAudioPayload, SpeechStartResult } from '@shared/types'
import { MacSpeechBackend } from './mac'
import { WinSpeechBackend } from './win'
import type { SpeechBackend, SpeechEventSender } from './types'

let backend: SpeechBackend | null = null

export function registerSpeechIpc(emit: SpeechEventSender): void {
  backend = process.platform === 'win32' ? new WinSpeechBackend(emit) : new MacSpeechBackend(emit)
  const active = backend

  ipcMain.handle('speech:start', (): SpeechStartResult => active.start())
  ipcMain.handle('speech:stop', (): void => active.stop())
  // 仅 Windows 渲染层使用：流式推送 16k 单声道 PCM16
  ipcMain.on('speech:audio', (_event, payload: SpeechAudioPayload) => {
    if (!payload || typeof payload.token !== 'string') return
    if (!(payload.pcm instanceof Uint8Array)) return
    active.handleAudio?.(payload.token, payload.pcm)
  })
  ipcMain.on('speech:audioEnd', (_event, token: unknown) => {
    if (typeof token === 'string') active.handleAudioEnd?.(token)
  })
}

export function disposeSpeech(): void {
  backend?.dispose()
  backend = null
}
