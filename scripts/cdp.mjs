// Developer test tool: runs JavaScript inside a running SlimCap window.
// Start SlimCap with:  npx electron-vite dev --remoteDebuggingPort 9333
// Then:                node scripts/cdp.mjs 9333 index "await window.slimcap.getRecordingState()"
// The second argument picks the window by a piece of its address (index or recorder).
// Only for development: the installed app never opens this port unless started with that flag.

const [port = '9333', match = 'index', expression = 'document.title'] = process.argv.slice(2)

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
const target = targets.find((t) => t.type === 'page' && t.url.includes(match))
if (!target) {
  console.error('No window matching', match, '\n', targets.map((t) => `${t.type} ${t.url}`).join('\n'))
  process.exit(2)
}

const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((resolve, reject) => {
  ws.onopen = resolve
  ws.onerror = reject
})

let nextId = 1
function send(method, params) {
  const id = nextId++
  ws.send(JSON.stringify({ id, method, params }))
  return new Promise((resolve) => {
    const onMessage = (event) => {
      const msg = JSON.parse(event.data)
      if (msg.id === id) {
        ws.removeEventListener('message', onMessage)
        resolve(msg)
      }
    }
    ws.addEventListener('message', onMessage)
  })
}

const res = await send('Runtime.evaluate', {
  expression: `(async () => { return (${expression}) })()`,
  awaitPromise: true,
  returnByValue: true,
  userGesture: true
})
ws.close()

if (res.result?.exceptionDetails) {
  console.error('ERROR:', res.result.exceptionDetails.exception?.description ?? res.result.exceptionDetails.text)
  process.exit(1)
}
const value = res.result?.result?.value
console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2))
