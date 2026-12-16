import type { SpeechEvent, SpeechStartResult } from '@shared/types'

export type SpeechEventSender = (event: SpeechEvent) => void

export interface SpeechBackend {
  start(): SpeechStartResult
  stop(): void
  dispose(): void
  handleAudio?(token: string, pcm: Uint8Array): void
  handleAudioEnd?(token: string): void
}
