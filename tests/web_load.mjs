/*
 * tests/web_load.mjs — load the built web UI in headless Chrome and fail
 * unless the WASM module loads and initializes.
 * Copyright (C) 2026 andylee77 <andylee77@users.noreply.github.com>
 * SPDX-License-Identifier: GPL-2.0-or-later
 *
 * Needs Node 22+ (built-in WebSocket) and Chrome or Chromium; no packages.
 * Serve web/dist (make web-serve, or python3 -m http.server), then:
 *   node tests/web_load.mjs [URL]        (default http://127.0.0.1:8080/)
 * CHROME names the browser binary (default google-chrome). Host names other
 * than the page's do not resolve, so the web fonts cannot affect the result.
 */

import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const url = new URL(process.argv[2] || 'http://127.0.0.1:8080/')
const chrome = process.env.CHROME || 'google-chrome'
const READY = 'Ready - click Connect to select your SPI programmer'
const FAILED = 'Failed to initialize'
const MODULE_FILES = ['wasm/scriba.js', 'wasm/scriba.wasm']
const TIMEOUT_MS = 30000

const profile = mkdtempSync(join(tmpdir(), 'scriba-web-load-'))
const browser = spawn(chrome, [
  '--headless=new', '--no-sandbox', '--no-first-run', '--no-default-browser-check',
  `--user-data-dir=${profile}`, '--remote-debugging-port=0',
  `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ${url.hostname}`, 'about:blank',
], { stdio: 'ignore' })
const exited = new Promise((resolve) => browser.on('exit', resolve))
browser.on('error', (err) => {
  console.log(`cannot start ${chrome}: ${err.message}`)
  rmSync(profile, { recursive: true, force: true })
  process.exit(1)
})

async function devtoolsUrl() {
  for (let t = 0; t < 100; t++) {
    try {
      const [port, path] = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')
      if (path) return `ws://127.0.0.1:${port}${path}`
    } catch { /* not written yet */ }
    await sleep(100)
  }
  throw new Error('Chrome did not open its DevTools port')
}

const ws = new WebSocket(await devtoolsUrl())
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })

let nextId = 0
const pending = new Map()
const listeners = {}
ws.onmessage = ({ data }) => {
  const msg = JSON.parse(data)
  if (msg.id === undefined) return listeners[msg.method]?.(msg.params)
  const { resolve, reject } = pending.get(msg.id)
  pending.delete(msg.id)
  if (msg.error) reject(new Error(msg.error.message))
  else resolve(msg.result)
}
function send(method, params = {}, sessionId) {
  const id = ++nextId
  ws.send(JSON.stringify({ id, method, params, sessionId }))
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
}

const status = new Map()
const urls = new Map()
listeners['Network.requestWillBeSent'] = (p) => urls.set(p.requestId, p.request.url)
listeners['Network.responseReceived'] = ({ response }) => {
  const u = new URL(response.url)
  if (u.origin !== url.origin) return
  status.set(u.pathname, response.status)
  if (response.status !== 200) console.log(`HTTP ${response.status} ${u.pathname}${u.search}`)
}
listeners['Network.loadingFailed'] = (p) =>
  console.log(`request failed: ${urls.get(p.requestId)} (${p.errorText})`)
listeners['Runtime.consoleAPICalled'] = (p) =>
  console.log(`console.${p.type}: ${p.args.map((a) => a.value ?? a.description).join(' ')}`)
listeners['Runtime.exceptionThrown'] = ({ exceptionDetails: e }) =>
  console.log(`exception: ${e.exception?.description || e.text}`)

let ok = false
try {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  await send('Network.enable', {}, sessionId)
  await send('Runtime.enable', {}, sessionId)
  await send('Page.navigate', { url: url.href }, sessionId)

  let log = ''
  for (const end = Date.now() + TIMEOUT_MS; Date.now() < end; await sleep(250)) {
    const { result } = await send('Runtime.evaluate', {
      expression: "document.getElementById('log')?.innerText || ''", returnByValue: true,
    }, sessionId)
    log = result.value
    if (log.includes(READY) || log.includes(FAILED)) break
  }
  console.log(`--- page log ---\n${log}\n----------------`)

  ok = log.includes(READY) && !log.includes(FAILED)
  for (const file of MODULE_FILES) {
    const path = new URL(file, url).pathname
    const code = status.get(path)
    console.log(`${path}: ${code === undefined ? 'not requested' : `HTTP ${code}`}`)
    if (code !== 200) ok = false
  }
} finally {
  send('Browser.close').catch(() => {})
  const kill = setTimeout(() => browser.kill(), 5000)
  await exited
  clearTimeout(kill)
  ws.close()
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 })
}

console.log(ok ? 'PASS: the WASM module loaded and the page is ready'
  : 'FAIL: the web UI did not load its WASM module')
process.exit(ok ? 0 : 1)
