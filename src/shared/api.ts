// The bridge between the SlimCap window and the rest of the app.
// Everything the window is allowed to ask for is listed here, and nothing else.

export interface AppInfo {
  name: string
  version: string
  platform: string
}

export interface SlimCapApi {
  getAppInfo(): Promise<AppInfo>
}

export const IPC = {
  getAppInfo: 'app:get-info'
} as const
