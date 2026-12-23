import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { assertSafeSubpath, assertNoSymlinkChain, assertNoPlaintextSecrets, buildIsolatedEnv, isValidId, readJsonSafe, redactText, validateTargetUrl, writeAtomic, writeExclusive } from '../scripts/ext-safety.ts'

test('portable IDs and reserved devices', () => {
  assert.ok(isValidId('rel1', 'delivery'))
  assert.ok(isValidId(randomUUID(), 'run'))
  assert.ok(isValidId('AC-01', 'acceptance'))
  for (const id of ['nul', 'prn', 'com1', '..', 'bad/', 'A']) assert.equal(isValidId(id, 'target'), false)
})
test('rejects traversal, junctions, devices and alternate streams; permits safe atomic updates', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const root = path.join(tmp, 'root')
  fs.mkdirSync(root)
  for (const input of ['../x', 'a/../b', '..\\x', 'D:relative', 'D:/bad', 'test:stream', 'con.txt', 'a/LPT9', 'dir./x', tmp]) {
    assert.throws(() => assertSafeSubpath(root, input, { allowMissing: true }))
  }
  const file = assertSafeSubpath(root, 'dir/file', { allowMissing: true })
  assertNoSymlinkChain(file, root)
  writeExclusive(file, '1')
  assert.throws(() => writeExclusive(file, '2'))
  writeAtomic(file, '3')
  assert.equal(readJsonSafe(file), 3)
  const link = path.join(root, 'link')
  fs.symlinkSync(tmp, link, 'junction')
  assert.throws(() => assertSafeSubpath(root, 'link/missing', { allowMissing: true }))
  assert.throws(() => writeAtomic(path.join(link, 'out'), 'bad'))
  assert.equal(fs.existsSync(path.join(tmp, 'out')), false)
})
test('loopback, double consent, exact hosts and unconditional production veto', () => {
  const security = { allowNonLoopback: true, allowedHosts: ['qa.example.org', 'prod.example.org'] }
  for (const host of ['localhost', '127.0.0.1', '[::1]']) assert.ok(validateTargetUrl(`http://${host}`, security).ok)
  const qa = 'https://qa.example.org'
  assert.equal(validateTargetUrl(qa, security).code, 'NON_LOOPBACK_DENIED')
  assert.equal(validateTargetUrl(qa, { ...security, allowNonLoopback: false }, true).ok, false)
  assert.ok(validateTargetUrl(qa, security, true).ok)
  assert.equal(validateTargetUrl(qa + '.net', security, true).code, 'HOST_NOT_ALLOWED')
  assert.equal(validateTargetUrl('https://prod.example.org', security, true).code, 'BLOCKED_HOST')
  assert.equal(validateTargetUrl(qa, { ...security, blockedHostPatterns: ['qa'] }, true).code, 'BLOCKED_HOST')
  for (const value of ['invalid', 'file:///tmp', 'http://user' + '@localhost']) assert.equal(validateTargetUrl(value, security).code, 'INVALID_URL')
})
test('denylist always takes priority over allowlist', () => {
  const keys = ['pgPort', 'PGHOST', 'DATABASE_URL', 'Db_Url', 'Git_dir', 'GIT_WORK_TREE', 'ReadUrl', 'PORT']
  const env = { Path: 'bin', NODE_OPTIONS: 'ignored', ...Object.fromEntries(keys.map(k => [k, '1'])) }
  assert.deepEqual(buildIsolatedEnv(env, keys, ['READURL']), { Path: 'bin', PORT: '1' })
})
test('redacts malformed URI userinfo and standalone tokens without masking evidence identifiers', () => {
  const prefix = 'postgresql' + '://'
  for (const delimiter of ['/', '?', '#', "'", "/?#'"]) {
    const uri = prefix + 'reader:p' + delimiter + 'word' + '@' + 'localhost/db'
    assert.equal(redactText(`'${uri}'`), `'${prefix}[REDACTED]@localhost/db'`)
  }
  const tokens = ['sk-', 'ghp_', 'gho_', 'github_pat_', 'AKIA'].map(prefix => prefix + 'A'.repeat(16))
  tokens.push(['eyJ' + 'a'.repeat(12), 'b'.repeat(12), 'c'.repeat(12)].join('.'))
  const ids = `${randomUUID()} ${'0123456789abcdef'.repeat(4)}`
  for (const value of tokens) assert.equal(redactText(`${value} ${ids}`), `[REDACTED] ${ids}`)
})
test('redaction preserves IDs and digests but strips URI, authorization and key values', () => {
  const id = randomUUID(), sha = 'ab'.repeat(32)
  const uri = 'postgres' + "://reader:p'a!s" + '@' + 'localhost/db'
  const message = `${uri} Bearer ${'abc'} Basic ${'xyz'} password="hi there" token=value secret=private apiKey=key ${id} ${sha}`
  const clean = redactText(message)
  assert.doesNotMatch(clean, /reader|p'a!s|Bearer abc|Basic xyz|hi there|value|private|=key/)
  assert.ok(clean.endsWith(`${id} ${sha}`))
  for (const input of [{ url: uri }, { apiKey: 'a' }, { nested: [{ connectionString: 'private' }] }, { value: 'gh' + 'p_' + 'a'.repeat(24) }]) {
    assert.throws(() => assertNoPlaintextSecrets(input), /Plaintext/)
  }
  assert.doesNotThrow(() => assertNoPlaintextSecrets({ id, sha }))
})
