import type { SlimCapApi } from '../shared/api'

declare global {
  interface Window {
    slimcap: SlimCapApi
  }
}

export {}
