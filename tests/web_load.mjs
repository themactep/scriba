/*
 * tests/web_load.mjs — load the built web UI in headless Chrome and fail
 * unless the WASM module loads and initializes.
 * Copyright (C) 2026 andylee77 <andylee77@users.noreply.github.com>
 * SPDX-License-Identifier: GPL-2.0-or-later
 *
 * Needs Node and Chrome or Chromium; no packages. Serve web/dist
 * (make web-serve, or python3 -m http.server), then:
 *   node tests/web_load.mjs [URL]        (default http://127.0.0.1:8080/)
 * CHROME names the browser binary (default google-chrome). Host names other
 * than the page's do not resolve, so the web fonts cannot affect the result.
 */

import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const url = new URL(process.argv[2] || 'http://127.0.0.1:8080/')
const chrome = process.env.CHROME || 'google-chrome'
const READY = 'Ready - click Connect to select your SPI programmer'
const FAILED = 'Failed to initialize'
const MODULE_FILES = ['wasm/scriba.js', 'wasm/scriba.wasm']
const TIMEOUT_MS = 30000

/* DevTools protocol over --remote-debugging-pipe: fd 3 in, fd 4 out. */
const profile = mkdtempSync(join(tmpdir(), 'scriba-web-load-'))
const browser = spawn(chrome, [
  '--headless=new', '--no-sandbox', '--no-first-run', '--no-default-browser-check',
  `--user-data-dir=${profile}`, '--remote-debugging-pipe',
  `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ${url.hostname}`, 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] })

let stderr = ''
browser.stderr.setEncoding('utf8')
browser.stderr.on('data', (s) => { stderr = (stderr + s).slice(-8192) })

let exitInfo = null
const pending = new Map()
const exited = new Promise((resolve) => {
  const gone = (info) => {
    if (exitInfo) return
    exitInfo = info
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer)
      reject(new Error(`Chrome exited (${info})`))
    }
    pending.clear()
    resolve()
  }
  browser.on('exit', (code, signal) => gone(signal || `exit code ${code}`))
  browser.on('error', (err) => gone(`cannot start ${chrome}: ${err.message}`))
})

const listeners = {}
let inbuf = ''
browser.stdio[4].setEncoding('utf8')
browser.stdio[4].on('data', (s) => {
  inbuf += s
  for (let end; (end = inbuf.indexOf('\0')) >= 0; inbuf = inbuf.slice(end + 1)) {
    const msg = JSON.parse(inbuf.slice(0, end))
    if (msg.id === undefined) { listeners[msg.method]?.(msg.params); continue }
    const call = pending.get(msg.id)
    if (!call) continue
    pending.delete(msg.id)
    clearTimeout(call.timer)
    if (msg.error) call.reject(new Error(`${call.method}: ${msg.error.message}`))
    else call.resolve(msg.result)
  }
})
browser.stdio[3].on('error', () => {})

let nextId = 0
function send(method, params = {}, sessionId) {
  if (exitInfo) return Promise.reject(new Error(`Chrome is not running (${exitInfo})`))
  const id = ++nextId
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`${method}: no answer from Chrome within ${TIMEOUT_MS} ms`))
    }, TIMEOUT_MS)
    pending.set(id, { method, resolve, reject, timer })
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0')
  })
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
  const { product } = await send('Browser.getVersion')
  console.log(`browser: ${product}`)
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
} catch (err) {
  console.log(`error: ${err.message}`)
} finally {
  send('Browser.close').catch(() => {})
  const kill = setTimeout(() => browser.kill(), 5000)
  await exited
  clearTimeout(kill)
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 })
}

if (!ok && stderr.trim()) console.log(`--- ${chrome} stderr ---\n${stderr.trimEnd()}`)
console.log(ok ? 'PASS: the WASM module loaded and the page is ready'
  : 'FAIL: the web UI did not load its WASM module')
process.exit(ok ? 0 : 1)
