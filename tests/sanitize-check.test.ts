import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runSanitizeCheck, scanContent } from '../scripts/sanitize-check.ts'

const fake = 'a'.repeat(36)
const db = 'postgres' + '://tester:' + fake + '@'
const task = 'task' + '_' + fake.slice(0, 12)
test('sensitive strings are never returned in clear text', () => {
  for (const token of ['gh' + 'p_' + fake, 'gh' + 'o_' + fake, 'github' + '_pat_' + fake,
    'AK' + 'IA' + 'X'.repeat(16), 's' + 'k-' + fake, 'AI' + 'za' + fake, 'xo' + 'xb-' + fake,
    '-----BE' + 'GIN RSA PRIVATE KEY-----', db + 'db.invalid']) {
    const findings = scanContent('input.txt', `sample\n${token}`)
    assert.equal(findings[0].rule, 'SECRET_TOKEN')
    assert.equal(findings[0].line, 2)
    assert.equal(findings[0].severity, 'error')
    assert.ok(!JSON.stringify(findings).includes(token))
    assert.ok(!JSON.stringify(findings).includes(fake))
  }
})
test('user directories and tracked sensitive files block; placeholders and loopback do not', () => {
  for (const path of ['C:' + '\\Users\\tester\\', 'C:' + '/Users/' + 'tester/', '/Users/' + 'tester/', '/home/' + 'tester/']) {
    assert.equal(scanContent('input', path)[0].rule, 'LOCAL_ABSOLUTE_PATH')
  }
  for (const file of ['.env', 'keys/secret.pem', 'app.key', 'artifacts/output', '.local/data']) {
    assert.equal(scanContent(file, '')[0].rule, 'SENSITIVE_TRACKED_FILE')
  }
  const allowed = ['C:/Program Files/Google/Chrome/Application/chrome.exe', '/home/' + '<user>/',
    db + '127.0.0.1', db + 'localhost', db + '[::1]', ...['example.com', 'example.org', 'users.noreply.github.com', 'localhost'].map(d => 'user@' + d)]
  assert.deepEqual(scanContent('.env.example', allowed.join('\n')), [])
})
test('private email, task and RFC1918 addresses warn', () => {
  const findings = scanContent('sample', ['user@' + 'site.invalid', task, '10.' + '1.2.3', '172.' + '31.2.3', '192.' + '168.1.1'].join(' '))
  assert.equal(findings.length, 5)
  assert.ok(findings.every(f => f.severity === 'warn'))
  assert.equal(findings[0].rule, 'PERSONAL_EMAIL')
})
test('fallback excludes scratch folders; Git scans tracked files only, including tracked sensitive paths', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'sanitize-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  for (const name of ['.local', 'node_modules', 'artifacts']) {
    mkdirSync(join(cwd, name))
    writeFileSync(join(cwd, name, 'sample.key'), 'dummy')
  }
  writeFileSync(join(cwd, 'notes'), task)
  assert.equal(runSanitizeCheck({ cwd }).ok, true)
  assert.equal(runSanitizeCheck({ cwd, strict: true }).ok, false)
  execFileSync('git', ['init', '-q'], { cwd })
  execFileSync('git', ['add', '-f', 'artifacts/sample.key'], { cwd })
  const report = runSanitizeCheck({ cwd })
  assert.equal(report.scannedFiles, 1)
  assert.deepEqual(report.summary, { errors: 1, warnings: 0 })
})
function repository(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'sanitize-index-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q'], { cwd })
  return cwd
}
test('Git scan decodes UTF-16 LE/BE with or without BOM, UTF-8 BOM and isolated NUL', t => {
  const cwd = repository(t)
  const token = 'gh' + 'p_' + fake
  const text = `说明\n${token}`
  const encoded = [Buffer.from('\ufeff' + text, 'utf16le'), Buffer.from('\ufeff' + text, 'utf16le').swap16(),
    Buffer.from(text, 'utf16le'), Buffer.from(text, 'utf16le').swap16(), Buffer.from('\ufeff' + text), Buffer.from('a\0' + text)]
  encoded.forEach((bytes, i) => writeFileSync(join(cwd, `text-${i}.txt`), bytes))
  execFileSync('git', ['add', '-f', '.'], { cwd })
  const report = runSanitizeCheck({ cwd })
  assert.equal(report.summary.errors, encoded.length)
  assert.ok(report.findings.every(hit => hit.rule === 'SECRET_TOKEN' && hit.line === 2))
  assert.ok(!JSON.stringify(report).includes(token))
})
test('BOM-less alternating NUL prefixes never hide UTF-8 tokens or duplicate UTF-16 hits', () => {
  const token = 'gh' + 'p_' + fake
  for (const bigEndian of [false, true]) {
    const wide = (text: string) => {
      const bytes = Buffer.from(text, 'utf16le')
      return bigEndian ? bytes.swap16() : bytes
    }
    const prefix = wide('prefix'.repeat(8) + '\n')
    for (const suffix of [Buffer.from(token, 'utf8'), wide(token)]) {
      const hits = scanContent('mixed.txt', Buffer.concat([prefix, suffix]))
      assert.deepEqual(hits.map(hit => [hit.line, hit.rule]), [[2, 'SECRET_TOKEN']])
      assert.ok(!JSON.stringify(hits).includes(token))
    }
  }
})
test('UTF-16 low LF bytes do not create duplicate hits or shift real line numbers', () => {
  const token = 'gh' + 'p_' + fake
  for (const bigEndian of [false, true]) {
    for (const bom of ['', '\ufeff']) {
      const bytes = Buffer.from(bom + '上报\n' + token + '\n' + token, 'utf16le')
      const hits = scanContent('report.txt', bigEndian ? bytes.swap16() : bytes)
      assert.deepEqual(hits.map(hit => [hit.line, hit.rule]), [[2, 'SECRET_TOKEN'], [3, 'SECRET_TOKEN']])
    }
  }
})
test('UTF-16 BOM does not hide a subsequent UTF-8 credential', () => {
  const token = 'gh' + 'o_' + fake
  for (const bigEndian of [false, true]) {
    const prefix = Buffer.from('\ufeff说明\n', 'utf16le')
    const bytes = Buffer.concat([bigEndian ? prefix.swap16() : prefix, Buffer.from(token, 'utf8')])
    const hits = scanContent('appended.txt', bytes)
    assert.deepEqual(hits.map(hit => [hit.line, hit.rule]), [[2, 'SECRET_TOKEN']])
    assert.ok(!JSON.stringify(hits).includes(token))
  }
})
test('token in filename is itself a finding and never disclosed in JSON or text', t => {
  const cwd = repository(t)
  const token = 'gh' + 'o_' + fake
  writeFileSync(join(cwd, `backup-${token}.key`), 'dummy')
  execFileSync('git', ['add', '-f', '.'], { cwd })
  const report = runSanitizeCheck({ cwd })
  assert.ok(report.findings.some(f => f.rule === 'SECRET_TOKEN'))
  assert.ok(report.findings.every(f => f.file.includes('****')))
  assert.ok(!JSON.stringify(report).includes(token))
  for (const args of [[], ['--json']]) {
    const child = spawnSync(process.execPath, [join(process.cwd(), 'scripts/sanitize-check.ts'), ...args], { cwd, encoding: 'utf8' })
    assert.equal(child.status, 1)
    assert.ok(!`${child.stdout}${child.stderr}`.includes(token))
  }
})
test('index retains sensitive bytes after working copy is cleaned', t => {
  const cwd = repository(t)
  const token = 's' + 'k-' + fake
  const file = join(cwd, 'staged sample.txt')
  writeFileSync(file, Buffer.from('\ufeff' + token, 'utf16le'))
  execFileSync('git', ['add', '-f', '.'], { cwd })
  writeFileSync(file, 'clean')
  const report = runSanitizeCheck({ cwd })
  assert.equal(report.ok, false)
  assert.equal(report.summary.errors, 1)
  assert.match(report.findings[0].message, /index/)
  assert.ok(!JSON.stringify(report).includes(token))
  assert.equal(readFileSync(file, 'utf8'), 'clean')
})
test('scanner and its fixtures are clean even before staging', () => {
  for (const file of ['scripts/sanitize-check.ts', 'tests/sanitize-check.test.ts']) {
    assert.deepEqual(scanContent(file, readFileSync(file, 'utf8')), [])
  }
})
