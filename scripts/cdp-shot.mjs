// Developer test tool: saves a picture of one SlimCap window's own content (nothing else on screen).
// Usage: node scripts/cdp-shot.mjs <port> <index|panel> <output.png>
import { writeFile } from 'node:fs/promises'

const [port = '9333', match = 'index', out = 'shot.png'] = process.argv.slice(2)
const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
const target = targets.find((t) => t.type === 'page' && t.url.includes(match))
if (!target) {
  console.error('No window matching', match)
  process.exit(2)
}
const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((resolve, reject) => {
  ws.onopen = resolve
  ws.onerror = reject
})
ws.send(JSON.stringify({ id: 1, method: 'Page.captureScreenshot', params: { format: 'png' } }))
const msg = await new Promise((resolve) => {
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data)
    if (m.id === 1) resolve(m)
  }
})
ws.close()
if (!msg.result?.data) {
  console.error('No picture:', JSON.stringify(msg.error ?? msg))
  process.exit(1)
}
await writeFile(out, Buffer.from(msg.result.data, 'base64'))
console.log('saved', out)
