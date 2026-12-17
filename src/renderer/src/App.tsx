import { useEffect, useState } from 'react'
import type { AppInfo } from '../../shared/api'

export default function App(): React.JSX.Element {
  const [info, setInfo] = useState<AppInfo | null>(null)

  useEffect(() => {
    window.slimcap.getAppInfo().then(setInfo).catch(() => setInfo(null))
  }, [])

  return (
    <main className="shell">
      <div className="mark" aria-hidden="true">
        <span className="dot" />
      </div>
      <h1>SlimCap</h1>
      <p className="lede">Recording arrives in the next phase.</p>
      <p className="meta">{info ? `Version ${info.version} · ${info.platform}` : ' '}</p>
    </main>
  )
}
