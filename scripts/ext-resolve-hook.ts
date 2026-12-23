import * as modules from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export function resolveEngineSpecifier(specifier: string, engineRoot: string): string | null {
  if (specifier === 'aiqa/runtime') return pathToFileURL(path.resolve(engineRoot, 'scripts/ext-runtime.ts')).href
  if (!['e2e', '@e2e-dev/web', 'pg'].includes(specifier)) return null
  const require = modules.createRequire(path.resolve(engineRoot, 'package.json'))
  return pathToFileURL(require.resolve(specifier)).href
}

const registered = new Set<string>()
export function registerExternalHooks(engineRoot = process.env.AIQA_ENGINE_ROOT): void {
  if (!engineRoot || registered.has(engineRoot)) return
  if (!modules.registerHooks) throw Error('Node >=24.12 required for external hooks')
  modules.registerHooks({ resolve(specifier, context, nextResolve) {
    // Let CommonJS resolve against the engine normally (including createRequire above).
    if (context.conditions.includes('require')) return nextResolve(specifier, context)
    const url = resolveEngineSpecifier(specifier, engineRoot)
    return url ? { url, shortCircuit: true } : nextResolve(specifier, context)
  } })
  registered.add(engineRoot)
}
if (process.env.AIQA_ENGINE_ROOT) registerExternalHooks()
