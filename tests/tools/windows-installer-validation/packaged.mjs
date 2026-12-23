// Fork-only disposable-Windows proof. Never execute against a development host.
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  watch,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  utimesSync,
  writeFileSync,
  unlinkSync
} from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

assert.equal(process.platform, 'win32')
assert.equal(process.env.GITHUB_ACTIONS, 'true')
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted')
assert.equal(process.env.GITHUB_REPOSITORY, 'galiniliev/orca')
assert.equal(process.env.GITHUB_REF, 'refs/heads/ci/windows-installer-busy-validation')
assert.equal(process.env.ORCA_BACKGROUND_LAUNCH, '1')
const arg = (key) => process.argv[process.argv.indexOf(key) + 1]
const root = path.resolve(arg('--source-root'))
const installer = path.resolve(arg('--installer'))
const legacyInstaller = path.resolve(arg('--legacy-installer'))
const expected = process.env.VALIDATION_LABEL
assert.ok(['before', 'head'].includes(expected))
assert.equal(
  execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
  process.env.EXPECTED_SOURCE
)
const load = (name) =>
  import(pathToFileURL(path.join(root, 'tests/tools/win-update-e2e', name)).href)
const driver = await load('app-driver.mjs')
const { createSeededRepo, buildFreshProfile } = await load('onboarding-profile.mjs')
const { readDaemonPidFiles, findDaemonProcesses } = await load('daemon-processes.mjs')
const { probeHeartbeatAdvancing } = await load('interactivity-probes.mjs')
const { silentInstall } = await load('installer-steps.mjs')
const out = path.join(root, '.cache/windows-installer-proof')
mkdirSync(out, { recursive: true })
const sandbox = path.join(process.env.RUNNER_TEMP, 'orca-installer-proof')
const installDir = path.join(sandbox, 'installed')
const exe = path.join(installDir, 'Orca.exe')
const coordinationDir = path.join(process.env.LOCALAPPDATA, 'Orca')
const lock = path.join(coordinationDir, 'install.lock')
assert.ok(!existsSync(exe), 'clean runner must not already have our installation')
assert.ok(
  !existsSync(path.join(process.env.LOCALAPPDATA, 'Programs/Orca/Orca.exe')),
  'refuse pre-existing real installation'
)
mkdirSync(sandbox, { recursive: true })
mkdirSync(coordinationDir, { recursive: true })
const cases = []
let firstFailure = null
let session = null
const owned = new Set()
const liveSessions = []
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === 'ESRCH') {
      return false
    }
    throw error
  }
}
const digest = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
function tree(dir, prefix = '') {
  const result = {}
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const relative = path.join(prefix, entry.name)
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      Object.assign(result, tree(file, relative))
    } else {
      const info = statSync(file)
      result[relative] = { sha256: digest(file), size: info.size, mtimeMs: info.mtimeMs }
    }
  }
  return result
}
function save() {
  writeFileSync(
    path.join(out, 'cases.json'),
    JSON.stringify(
      {
        source: process.env.EXPECTED_SOURCE,
        label: expected,
        installerSha256: digest(installer),
        legacySource: process.env.LEGACY_SOURCE,
        legacyInstallerSha256: digest(legacyInstaller),
        knownContractFailures: cases
          .filter((item) => item.evidence?.contractSatisfied === false)
          .map((item) => item.name),
        firstFailure,
        cases
      },
      null,
      2
    )
  )
}
async function record(name, fn) {
  const item = { name, startedAt: new Date().toISOString(), status: 'running' }
  cases.push(item)
  save()
  try {
    item.evidence = await fn()
    item.status = 'passed'
  } catch (error) {
    item.status = 'failed'
    item.error = error.stack ?? String(error)
    firstFailure ??= { name, error: item.error }
    console.error(`[FAIL] ${name}: ${item.error}`)
  }
  item.finishedAt = new Date().toISOString()
  save()
  console.log(JSON.stringify(item))
  return item.status === 'passed'
}
async function install(args, setup = installer) {
  const started = Date.now()
  const child = spawn(setup, [...args, `/D=${installDir}`], {
    windowsHide: true,
    env: { ...process.env, ORCA_BACKGROUND_LAUNCH: '1' },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let stdout = '',
    stderr = ''
  child.stdout.on('data', (data) => (stdout += data))
  child.stderr.on('data', (data) => (stderr += data))
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('installer timed out after 180s'))
    }, 180_000)
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('exit', (value) => {
      clearTimeout(timer)
      resolve(value)
    })
  })
  return { code, args, durationMs: Date.now() - started, stdout, stderr }
}
async function close() {
  if (session) {
    await driver.closeApp(session.app, 45_000, { allowForceKill: false })
    session = null
  }
}
async function launch(label) {
  await close()
  const data = path.join(sandbox, label)
  const seed = buildFreshProfile({ repo: createSeededRepo(path.join(data, 'repo')) })
  session = await driver.launchInstalledApp({ exePath: exe, userDataDir: data, seedProfile: seed })
  const pid = await driver.resolveElectronMainPid(session.app, { allowLauncherFallback: false })
  assert.ok(pid && alive(pid), 'authoritative app PID must be live before test')
  owned.add(pid)
  await driver.ensureTerminal(session.page, { allowCreate: true })
  await driver.dismissOverlays(session.page)
  const heartbeat = path.join(data, 'heartbeat.txt')
  const marker = path.join(data, 'marker.pid')
  await driver.startMarker(session.page, {
    canary: 'INSTALLER-VALIDATION',
    pidFile: marker,
    heartbeatFile: heartbeat
  })
  const readyDeadline = Date.now() + 30_000
  let heartbeatReady = false
  while (Date.now() < readyDeadline && !heartbeatReady) {
    heartbeatReady = await probeHeartbeatAdvancing(heartbeat)
  }
  assert.equal(heartbeatReady, true, 'terminal session must be active before test')
  const markerPid = Number(readFileSync(marker, 'utf8').trim())
  assert.ok(Number.isInteger(markerPid) && markerPid > 0 && alive(markerPid))
  owned.add(markerPid)
  const daemonRecord = readDaemonPidFiles(data).find((entry) => Number.isInteger(entry.pid))
  const daemon = findDaemonProcesses(data).find((entry) => entry.pid === daemonRecord?.pid)
  assert.ok(daemon && alive(daemon.pid), 'real daemon PID required')
  assert.match(
    daemon.commandLine,
    /\\Orca\\(?:rust-)?daemon-host(?:-profiles)?\\/i,
    'daemon must be outside installation'
  )
  owned.add(daemon.pid)
  const sidecar = path.join(installDir, 'ci-sidecar.exe')
  copyFileSync(process.execPath, sidecar)
  const child = spawn(sidecar, ['-e', 'setInterval(() => {}, 1000)'], {
    windowsHide: true,
    stdio: 'ignore'
  })
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve)
    child.once('error', reject)
  })
  await delay(500)
  assert.equal(alive(child.pid), true, 'sidecar must be live before test')
  owned.add(child.pid)
  const state = { pid, sidecar: child, daemonPid: daemon.pid, markerPid, heartbeat }
  liveSessions.push(state)
  return state
}
async function sessionsSurvive() {
  const evidence = []
  assert.ok(liveSessions.length > 0)
  for (const state of liveSessions) {
    const row = {
      daemonPid: state.daemonPid,
      sessionPid: state.markerPid,
      daemonSurvived: alive(state.daemonPid),
      sessionSurvived: alive(state.markerPid),
      heartbeatAdvancing: await probeHeartbeatAdvancing(state.heartbeat)
    }
    evidence.push(row)
    assert.equal(row.daemonSurvived, true)
    assert.equal(row.sessionSurvived, true)
    assert.equal(row.heartbeatAdvancing, true)
  }
  return evidence
}

async function busy(stale) {
  const state = await launch(stale ? 'stale-lock' : 'busy')
  if (existsSync(lock)) {
    throw new Error('unexpected lock before case')
  }
  if (stale) {
    writeFileSync(lock, '2147483647')
    utimesSync(lock, new Date(0), new Date(0))
  }
  const beforeLock = existsSync(lock)
    ? { content: readFileSync(lock, 'utf8'), mtimeMs: statSync(lock).mtimeMs }
    : null
  const before = tree(installDir)
  const events = []
  const watcher = watch(coordinationDir, (event, name) => {
    if (String(name).startsWith('install.lock')) {
      events.push({ event, name: String(name), at: Date.now() })
    }
  })
  let result
  try {
    result = await install(['/S', '--updated'])
    await delay(500)
  } finally {
    watcher.close()
  }
  const after = tree(installDir)
  const observed = {
    ...result,
    originalPids: {
      main: state.pid,
      sidecar: state.sidecar.pid,
      daemon: state.daemonPid,
      session: state.markerPid
    },
    sidecarExitCode: state.sidecar.exitCode,
    appSurvived: alive(state.pid),
    sidecarSurvived: alive(state.sidecar.pid),
    daemonSurvived: alive(state.daemonPid),
    sessionPidSurvived: alive(state.markerPid),
    heartbeatAdvancing: await probeHeartbeatAdvancing(state.heartbeat),
    installationUnchanged: JSON.stringify(before) === JSON.stringify(after),
    lockEvents: events,
    lockUnchanged:
      JSON.stringify(beforeLock) ===
      JSON.stringify(
        existsSync(lock)
          ? { content: readFileSync(lock, 'utf8'), mtimeMs: statSync(lock).mtimeMs }
          : null
      )
  }
  writeFileSync(
    path.join(out, `${stale ? 'stale' : 'busy'}-observation.json`),
    JSON.stringify(observed, null, 2)
  )
  writeFileSync(
    path.join(out, `${stale ? 'stale' : 'busy'}-before-tree.json`),
    JSON.stringify(before, null, 2)
  )
  writeFileSync(
    path.join(out, `${stale ? 'stale' : 'busy'}-after-tree.json`),
    JSON.stringify(after, null, 2)
  )
  assert.equal(result.code, 1618, 'external busy installer must return exact retry status')
  assert.equal(observed.appSurvived, true)
  assert.equal(observed.sidecarSurvived, true)
  assert.equal(state.sidecar.exitCode, null, 'original child handle must not have exited')
  assert.equal(
    await session.app.evaluate(() => process.pid),
    state.pid,
    'original main still responds'
  )
  assert.equal(observed.installationUnchanged, true)
  assert.equal(observed.lockUnchanged, true)
  assert.deepEqual(events, [], 'no stop-sidecar lock may be published even transiently')
  assert.equal(observed.daemonSurvived, true)
  assert.equal(observed.sessionPidSurvived, true)
  assert.equal(observed.heartbeatAdvancing, true)
  state.sidecar.kill()
  await close()
  if (existsSync(lock)) {
    unlinkSync(lock)
  }
  return observed
}

async function observeUpdate(label, run) {
  const before = tree(installDir)
  const beforeLock = existsSync(lock)
    ? { content: readFileSync(lock, 'utf8'), mtimeMs: statSync(lock).mtimeMs }
    : null
  const lockEvents = []
  const watcher = watch(coordinationDir, (event, name) => {
    if (String(name).startsWith('install.lock')) {
      lockEvents.push({ event, name: String(name), at: Date.now() })
    }
  })
  let result
  try {
    result = await run()
    await delay(500)
  } finally {
    watcher.close()
  }
  const after = tree(installDir)
  const observation = {
    result,
    installationUnchanged: JSON.stringify(before) === JSON.stringify(after),
    lockEvents,
    lockUnchanged:
      JSON.stringify(beforeLock) ===
      JSON.stringify(
        existsSync(lock)
          ? { content: readFileSync(lock, 'utf8'), mtimeMs: statSync(lock).mtimeMs }
          : null
      )
  }
  for (const [suffix, data] of Object.entries({ observation, before, after })) {
    writeFileSync(path.join(out, `${label}-${suffix}.json`), JSON.stringify(data, null, 2))
  }
  return observation
}
async function startMainChild(state, label) {
  const heartbeat = path.join(sandbox, `${label}-orphan-heartbeat.txt`)
  const script = path.join(sandbox, `${label}-orphan.cjs`)
  writeFileSync(
    script,
    `const fs = require('node:fs'); setInterval(() => fs.writeFileSync(${JSON.stringify(heartbeat)}, String(Date.now())), 200)\n`
  )
  const child = await session.app.evaluate((_electron, script) => {
    const child = process.getBuiltinModule('node:child_process').spawn(process.execPath, [script], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    })
    child.unref()
    return { pid: child.pid, parentPid: process.pid, image: process.execPath }
  }, script)
  assert.equal(child.parentPid, state.pid)
  assert.equal(
    child.image.toLowerCase(),
    exe.toLowerCase(),
    'helper deliberately shares main image'
  )
  owned.add(child.pid)
  const deadline = Date.now() + 15_000
  while (!existsSync(heartbeat) && Date.now() < deadline) {
    await delay(200)
  }
  assert.ok(existsSync(heartbeat) && alive(child.pid), 'real main child must start before quit')
  return { ...child, heartbeat }
}
async function legacyQuit() {
  await close()
  const old = await install(['/S', '--updated', '--orca-update-handoff'], legacyInstaller)
  assert.equal(old.code, 0, 'install actual unpatched source on the disposable runner')
  const oldAsar = digest(path.join(installDir, 'resources/app.asar'))
  const sentinel = path.join(installDir, 'legacy-old-payload.txt')
  writeFileSync(sentinel, 'legacy replacement required')
  const state = await launch('legacy-unmarked')
  const helper = await startMainChild(state, 'legacy')
  await close()
  assert.equal(alive(state.pid), false, 'old main has fully exited, not just hidden its window')
  assert.equal(
    alive(helper.pid),
    true,
    'actual old-main child lingers with the same executable image'
  )
  const observed = await observeUpdate('legacy-unmarked', () => install(['/S', '--updated']))
  const evidence = {
    ...observed,
    mainExited: !alive(state.pid),
    helperSurvived: alive(helper.pid),
    helperHeartbeatAdvancing: await probeHeartbeatAdvancing(helper.heartbeat),
    sidecarSurvived: alive(state.sidecar.pid),
    contractSatisfied: false,
    knownRegression:
      'Legacy unmarked quit cannot complete while helpers linger; no consent inferred from absence of main',
    legacySource: process.env.LEGACY_SOURCE,
    helper,
    sessions: await sessionsSurvive(),
    boundary:
      'Actual old source app and child, then direct legacy installer argv; not updater download/UI/onQuit execution'
  }
  writeFileSync(path.join(out, 'legacy-result.json'), JSON.stringify(evidence, null, 2))
  assert.equal(observed.result.code, 1618)
  assert.equal(evidence.mainExited, true)
  assert.equal(evidence.helperSurvived, true)
  assert.equal(evidence.helperHeartbeatAdvancing, true)
  assert.equal(evidence.sidecarSurvived, true)
  assert.equal(observed.installationUnchanged, true)
  assert.equal(observed.lockUnchanged, true)
  assert.deepEqual(observed.lockEvents, [])
  process.kill(helper.pid)
  state.sidecar.kill()
  for (
    let attempt = 0;
    attempt < 50 && (alive(helper.pid) || alive(state.sidecar.pid));
    attempt++
  ) {
    await delay(100)
  }
  assert.equal(alive(helper.pid), false)
  assert.equal(alive(state.sidecar.pid), false)
  const retry = await install(['/S', '--updated'])
  assert.equal(
    retry.code,
    0,
    'old-to-new unmarked update succeeds when the installation is truly idle'
  )
  assert.equal(existsSync(sentinel), false)
  assert.notEqual(digest(path.join(installDir, 'resources/app.asar')), oldAsar)
  evidence.closedAppRetry = {
    ...retry,
    legacyPayloadReplaced: true,
    sessions: await sessionsSurvive()
  }
  writeFileSync(path.join(out, 'legacy-result.json'), JSON.stringify(evidence, null, 2))
  return evidence
}
async function nativeMode() {
  const state = await launch('native-mode')
  const helper = await startMainChild(state, 'native')
  await close()
  assert.equal(alive(state.pid), false)
  assert.equal(alive(helper.pid), true)
  const sentinel = path.join(installDir, 'native-mode-old-payload.txt')
  writeFileSync(sentinel, 'replacement required')
  const observed = await observeUpdate('silent-install-native-mode', () =>
    silentInstall(installer, { installDir, updated: true })
  )
  const evidence = {
    ...observed,
    helperSurvived: alive(helper.pid),
    sidecarSurvived: alive(state.sidecar.pid),
    oldPayloadRemoved: !existsSync(sentinel),
    contractSatisfied: expected === 'head',
    helper,
    sessions: await sessionsSurvive(),
    boundary:
      'Actual silentInstall helper from exact source invokes real installer, not product updater UI/IPC'
  }
  writeFileSync(path.join(out, 'silent-install-result.json'), JSON.stringify(evidence, null, 2))
  if (expected === 'head') {
    assert.equal(evidence.helperSurvived, false)
    assert.equal(evidence.sidecarSurvived, false)
    assert.equal(evidence.oldPayloadRemoved, true)
    assert.equal(existsSync(lock), false)
  } else {
    // Preserve the first causal regression: unmarked native-mode argv gets 1618, but the old helper reports the existing same-version app as success.
    assert.equal(evidence.helperSurvived, true)
    assert.equal(evidence.sidecarSurvived, true)
    assert.equal(evidence.oldPayloadRemoved, false)
    assert.equal(observed.installationUnchanged, true)
    assert.equal(observed.lockUnchanged, true)
    assert.deepEqual(observed.lockEvents, [])
    process.kill(helper.pid)
    state.sidecar.kill()
  }
  return evidence
}

try {
  const fresh = await record('closed-app fresh installation', async () => {
    const result = await install(['/S'])
    assert.equal(result.code, 0)
    assert.equal(existsSync(exe), true)
    assert.equal(existsSync(path.join(installDir, 'resources/app.asar')), true)
    assert.equal(existsSync(lock), false)
    return result
  })
  if (fresh) {
    await record('external live busy update: unmarked retry without mutation', () => busy(false))
    await record('stale lock does not admit external live update', () => busy(true))
    await record('closed-app external update positive control', async () => {
      await close()
      for (const pid of owned) {
        if (alive(pid)) {
          // Only fixture sidecars under the installation need closing; leave real daemon/session alive.
          try {
            const image = execFileSync(
              'powershell.exe',
              [
                '-NoProfile',
                '-NonInteractive',
                '-Command',
                `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).Path`
              ],
              { encoding: 'utf8', windowsHide: true }
            ).trim()
            if (image.toLowerCase().startsWith(`${installDir.toLowerCase()}\\`)) {
              process.kill(pid)
            }
          } catch {
            /* process already ended */
          }
        }
      }
      const sentinel = path.join(installDir, 'upgrade-positive.txt')
      writeFileSync(sentinel, 'old installation')
      const result = await install(['/S', '--updated'])
      assert.equal(result.code, 0)
      assert.equal(existsSync(exe), true)
      assert.equal(
        existsSync(sentinel),
        false,
        'old installation must have been replaced, not skipped'
      )
      assert.equal(existsSync(lock), false)
      return { ...result, oldPayloadRemoved: true, sessions: await sessionsSurvive() }
    })

    await record('native silentInstall mode: actual before/after source helper', nativeMode)

    await record('admitted native installer handoff without force-run', async () => {
      const state = await launch('native-handoff')
      await close()
      assert.equal(alive(state.pid), false, 'native handoff starts after graceful main exit')
      assert.equal(
        alive(state.sidecar.pid),
        true,
        'leftover in-install helper must make an unadmitted probe busy'
      )
      const result = await install(['/S', '--updated', '--orca-update-handoff'])
      assert.equal(result.code, 0, 'admitted handoff must retain normal install behavior')
      assert.equal(
        alive(state.sidecar.pid),
        false,
        'admitted installer must finish replacing a busy old payload'
      )
      assert.equal(existsSync(exe), true)
      assert.equal(existsSync(lock), false)
      return {
        ...result,
        originalPids: { main: state.pid, sidecar: state.sidecar.pid },
        helperExited: true,
        sessions: await sessionsSurvive(),
        boundary:
          'Direct native installer argv; actual production installer, not updater download/UI/IPC or observed relaunch'
      }
    })
    await record('old-to-new unmarked legacy quit: unresolved safe deferral', legacyQuit)
  }
} catch (error) {
  firstFailure ??= { name: 'harness', error: error.stack ?? String(error) }
  console.error(error)
} finally {
  if (session) {
    await driver.captureFailureDiagnostics(session.page, out, 'final-state').catch(() => {})
  }
  // Scoped CI teardown only; do not uninstall or touch any development installation.
  for (const pid of owned) {
    try {
      if (alive(pid)) {
        execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore'
        })
      }
    } catch {
      /* already exited */
    }
  }
  save()
}
assert.equal(cases.length, 7, 'all required cases must execute')
assert.equal(
  firstFailure,
  null,
  'see cases.json for first failure; never report green on missing cases'
)
console.log(
  'ALL SEVEN PACKAGED CASES EXECUTED; LEGACY COMPATIBILITY REMAINS OPEN (SEE knownContractFailures)'
)
