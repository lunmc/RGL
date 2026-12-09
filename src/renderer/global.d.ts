import type { RglApi } from '../preload/index'

declare global {
  interface Window {
    rgl: RglApi
  }
}

export {}
