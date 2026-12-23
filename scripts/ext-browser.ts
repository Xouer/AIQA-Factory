import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { isIP } from 'node:net'
import { setTimeout as wait } from 'node:timers/promises'
import { assertSafeSubpath, buildIsolatedEnv } from './ext-safety.ts'

type Env = Record<string, string | undefined>
export function discoverChromeBinary(configuredPath?: string, env: Env = process.env): string | null {
  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA, 'C:/Program Files', 'C:/Program Files (x86)']
  const paths = [configuredPath, env.AIQA_CHROME_PATH, ...roots.filter(Boolean).flatMap(root => [
    path.join(root!, 'Google/Chrome/Application/chrome.exe'), path.join(root!, 'Microsoft/Edge/Application/msedge.exe')
  ])]
  return paths.find(p => p && fs.statSync(p, { throwIfNoEntry: false })?.isFile()) ?? null
}

export function buildHostResolverRules(allowedHosts: string[]): string {
  const hosts = allowedHosts.map(host => {
    const raw = host.replace(/^\[(.+)\]$/, '$1')
    if (isIP(raw) === 6) return `[${raw}]`
    if (!/^[\w.-]+$/.test(host)) throw Error('Invalid host resolver rule')
    return host
  })
  return ['--host-resolver-rules=MAP * ~NOTFOUND', ...Array.from(new Set(hosts), h => `EXCLUDE ${h}`)].join(', ')
}

export async function launchExternalBrowser(scratchDir: string, options: {
  chromePath?: string; allowedHosts: string[]; headless?: boolean; env?: Env
}) {
  const env = options.env ?? process.env
  const exe = discoverChromeBinary(options.chromePath, env)
  if (!exe) throw Error('Missing Chrome or Edge binary')
  const profile = assertSafeSubpath(scratchDir, 'profile', { allowMissing: true })
  fs.mkdirSync(profile)
  const child = spawn(exe, [
    ...(options.headless === false ? [] : ['--headless']), '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-sync', '--disable-extensions', '--no-proxy-server',
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    buildHostResolverRules(options.allowedHosts), 'about:blank'
  ], { env: buildIsolatedEnv(env), stdio: 'ignore', windowsHide: true })
  let closed = false, endpoint = ''
  const ended = new Promise<void>(resolve => {
    const done = () => { closed = true; resolve() }
    child.once('error', done).once('close', done)
  })
  async function stop() {
    if (closed) return
    if (endpoint) {
      const ws = new WebSocket(endpoint)
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }))
      await Promise.race([ended, wait(3000, null, { ref: false })])
      ws.close()
    }
    if (!closed) child.kill('SIGKILL')
    await Promise.race([ended, wait(3000, null, { ref: false })])
    if (!closed) throw Error('Browser cleanup timeout')
  }
  try {
    const deadline = Date.now() + 15000
    while (!closed && Date.now() < deadline) {
      await wait(100)
      const file = assertSafeSubpath(profile, 'DevToolsActivePort', { allowMissing: true })
      if (!fs.existsSync(file)) continue
      const [port, route] = fs.readFileSync(file, 'utf8').split(/\r?\n/)
      if (!/^\d+$/.test(port) || !/^\/devtools\/browser\/[\da-f-]+$/.test(route)) continue
      const host = `127.0.0.1:${port}`
      const response = await fetch(`http://${host}/json/version`, { redirect: 'error', signal: AbortSignal.timeout(1000) }).catch(() => null)
      if (response?.ok && (await response.json()).webSocketDebuggerUrl === `ws://${host}${route}`) {
        endpoint = `ws://${host}${route}`
        return { endpoint, stop }
      }
    }
    throw Error('Browser exited or CDP unavailable')
  } catch (error) { await stop(); throw error }
}
