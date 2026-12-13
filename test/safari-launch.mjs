// Safari launch path for the engine tests: drives /usr/bin/safaridriver (the
// WebDriver implementation macOS ships with Safari) over the WebDriver protocol
// and exposes the small Playwright page API subset the engine tests use:
// newPage, goto, waitForFunction, evaluate and close.
//
// WebDriver requires http(s), so the harness directory is served over a
// loopback HTTP port and a file:// URL that points into the harness directory
// is rewritten to the matching http://127.0.0.1 URL. The harness HTTP port and
// the safaridriver port are picked free per launch by default (overridable
// through NM_SAFARI_HTTP_PORT / NM_SAFARI_DRIVER_PORT), so consecutive test
// launches never collide with a previous instance that is shutting down. The
// harness server also injects a page-error recorder into the served index.html
// before any page script runs, so page errors from the whole document
// lifetime — including page load — are captured and asserted empty.
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import net from 'node:net'
import { extname, dirname, join, resolve as resolvePath, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { INDEX_HTML, ROOT } from '../parity/render-candidate.mjs'

const HARNESS_DIR = dirname(INDEX_HTML)
const HTTP_PORT = Number(process.env.NM_SAFARI_HTTP_PORT || 0)
const DRIVER_PORT = Number(process.env.NM_SAFARI_DRIVER_PORT || 0)
const SAFARIDRIVER = process.env.NM_SAFARIDRIVER || '/usr/bin/safaridriver'

// The qualified host runtime permits loopback binds only inside a small port
// range, so scan that range for a bindable port that no launch holds before
// falling back to the OS default. Each launch takes one HTTP port and one
// driver port; skipping held and already-bound ports also keeps consecutive
// test launches clear of a previous instance that is shutting down.
const PORT_RANGE = [43117, 43126]
const portsHeld = new Set()

function canBind (port) {
  return new Promise(resolve => {
    const probe = net.createServer()
    probe.once('error', () => resolve(false))
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)))
  })
}

async function freePort (preferred) {
  if (preferred) return preferred
  for (let port = PORT_RANGE[0]; port <= PORT_RANGE[1]; port++) {
    if (portsHeld.has(port) || !(await canBind(port))) continue
    portsHeld.add(port)
    return port
  }
  return 0
}

// Runs before every other script on the page: records page errors from the
// whole document lifetime, including page load.
const ERROR_RECORDER = '<script>window.__pageErrors = [];' +
  'window.addEventListener("error", e => window.__pageErrors.push(String(e.message)));' +
  'window.addEventListener("unhandledrejection", e => window.__pageErrors.push(String(e.reason)));' +
  '</script>'

const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.json': 'application/json',
  '.css': 'text/css',
  '.png': 'image/png',
  '.wasm': 'application/wasm'
}

class SafariBrowser {
  constructor () {
    if (process.platform !== 'darwin') {
      throw new Error('NM_BROWSER=safari requires macOS: /usr/bin/safaridriver and Safari exist only there')
    }
    this.server = null
    this.httpPort = 0
    this.driver = null
    this.driverLog = ''
    this.sessionId = null
  }

  async startServer () {
    this.httpPort = await freePort(HTTP_PORT)
    const server = createServer((req, res) => {
      const rel = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname).replace(/^\/+/, '')
      const file = resolvePath(HARNESS_DIR, rel === '' ? 'index.html' : rel)
      // Only files inside the harness directory are served: a decoded path such
      // as ../.. must never escape into other readable files.
      if (!file.startsWith(resolvePath(HARNESS_DIR) + sep)) {
        res.writeHead(404)
        res.end('not found')
        return
      }
      let body
      try {
        body = readFileSync(file)
      } catch {
        res.writeHead(404)
        res.end('not found')
        return
      }
      const type = MIME[extname(file)] || 'application/octet-stream'
      // The harness page records its own page errors from load time onward.
      if (file === INDEX_HTML) {
        const html = String(body)
        const injected = html.includes('<head>')
          ? html.replace('<head>', '<head>' + ERROR_RECORDER)
          : ERROR_RECORDER + html
        res.writeHead(200, { 'content-type': type })
        res.end(injected)
        return
      }
      res.writeHead(200, { 'content-type': type })
      res.end(body)
    })
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.httpPort, '127.0.0.1', () => resolve())
    })
    this.server = server
  }

  async #call (method, path, body) {
    const res = await fetch(`http://127.0.0.1:${this.driverPort}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    const text = await res.text()
    let json
    try {
      json = JSON.parse(text)
    } catch {
      throw new Error(`safaridriver returned a bad response ${res.status}: ${text.slice(0, 200)}`)
    }
    if (!res.ok || (json.error !== undefined)) {
      const message = (json.value && json.value.message) || json.error || text.slice(0, 300)
      throw new Error(`safaridriver ${method} ${path} failed (${res.status}): ${message}`)
    }
    return json
  }

  async #waitReady () {
    for (let i = 0; i < 60; i++) {
      try {
        const status = await this.#call('GET', '/status')
        if (status.value && status.value.ready === true) return
      } catch { /* driver not up yet */ }
      await new Promise(r => setTimeout(r, 1000))
    }
    // A driver that exited its own port never reports: say so before the log.
    const code = this.driver?.exitCode
    const exited = code === null || code === undefined ? '' : ` (driver exited with ${code})`
    throw new Error('safaridriver did not become ready' + exited + ': ' + this.driverLog.slice(-400))
  }

  async newPage () {
    await this.#waitReady()
    const session = await this.#call('POST', '/session', {
      capabilities: { alwaysMatch: { browserName: 'safari' } }
    })
    const id = session.value && session.value.sessionId
    if (!id) throw new Error('safaridriver session failed: ' + JSON.stringify(session).slice(0, 300))
    this.sessionId = id
    const wrap = {
      goto: async url => {
        const filePrefix = pathToFileURL(HARNESS_DIR + '/').href
        const target = url.startsWith('file://') && url.startsWith(filePrefix)
          ? `http://127.0.0.1:${this.httpPort}/${url.slice(filePrefix.length)}`
          : url
        await this.#call('POST', `/session/${id}/url`, { url: target })
      },
      waitForFunction: async (fn, { timeout = 30000 } = {}) => {
        const script = `return (${fn.toString()})()`
        const deadline = Date.now() + timeout
        for (;;) {
          const ready = await this.#call('POST', `/session/${id}/execute/sync`, { script, args: [] })
          if (ready.value === true) return
          if (Date.now() > deadline) {
            throw new Error(`waitForFunction timed out after ${timeout}ms: ${fn.toString()}`)
          }
          await new Promise(r => setTimeout(r, 250))
        }
      },
      evaluate: async (fn, arg) => {
        const callArg = arg === undefined ? '' : JSON.stringify(arg)
        const script = `return (${fn.toString()})(${callArg})`
        const result = await this.#call('POST', `/session/${id}/execute/sync`, { script, args: [] })
        const pageErrors = await this.#call('POST', `/session/${id}/execute/sync`, {
          script: 'return window.__pageErrors || []',
          args: []
        })
        if (Array.isArray(pageErrors.value) && pageErrors.value.length > 0) {
          throw new Error('page errors captured: ' + JSON.stringify(pageErrors.value).slice(0, 300))
        }
        return result.value
      }
    }
    return wrap
  }

  async close () {
    if (this.sessionId) {
      try { await this.#call('DELETE', `/session/${this.sessionId}`) } catch { /* already gone */ }
      this.sessionId = null
    }
    if (this.driver) {
      this.driver.kill('SIGTERM')
      this.driver = null
      if (this.driverPort !== undefined) portsHeld.delete(this.driverPort)
    }
    if (this.server) {
      this.server.close()
      this.server.closeAllConnections?.()
      this.server = null
      portsHeld.delete(this.httpPort)
    }
  }

  async ensureDriver () {
    if (!this.driver) {
      this.driverPort = await freePort(DRIVER_PORT)
      this.driver = spawn(SAFARIDRIVER, ['-p', String(this.driverPort)], { stdio: ['ignore', 'pipe', 'pipe'] })
      // The engine tests opt into Safari through node --test, which may abort
      // without close(): make sure the driver never outlives the runner.
      process.once('exit', () => this.driver?.kill('SIGTERM'))
      this.driver.stdout.on('data', d => { this.driverLog += d })
      this.driver.stderr.on('data', d => { this.driverLog += d })
      await new Promise(r => setTimeout(r, 500))
    }
  }
}

export async function launchSafari () {
  const browser = new SafariBrowser()
  await browser.startServer()
  await browser.ensureDriver()
  return browser
}

export { ROOT }
