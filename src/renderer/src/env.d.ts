/// <reference types="vite/client" />
import type { ElectronApi } from '@shared/api'

declare global {
  interface Window {
    api: ElectronApi
  }
}

declare module '*.vue' {
  import type { DefineComponent } from 'vue'
  const component: DefineComponent<Record<string, unknown>, Record<string, unknown>, unknown>
  export default component
}

export {}
