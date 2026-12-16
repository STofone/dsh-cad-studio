// #57 resident-worker lifecycle: a hung job is killed with a clear error, a
// crashing job falls back to one-shot and reports failure, and the next call
// boots a fresh kernel that succeeds. Runs standalone (own bridge + timeout).
import { FreeCadBridge } from '../index.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'

const PRELUDE = readFileSync(new URL('../py/common.py', import.meta.url), 'utf8')
const quiet = { info() {}, warn() {}, error() {} }
const bridge = new FreeCadBridge(() => ({ timeoutMs: 1500 }), quiet)
if (!process.env.CAD_STUDIO_DATA_DIR) process.env.CAD_STUDIO_DATA_DIR = join(tmpdir(), 'bridge-worker-data')
const out = {}

const warm = await bridge.run(PRELUDE + '\nscene = Part.makeBox(4, 4, 4)', { publish: false })
out.warmOk = Boolean(warm.ok)
out.warmPid = bridge.worker?.child?.pid ?? null

const t0 = Date.now()
const timed = await bridge.run(PRELUDE + '\nimport time\ntime.sleep(30)', { publish: false })
out.timeoutOk = Boolean(timed.ok)
out.timeoutError = timed.error ?? ''
out.timeoutMs = Date.now() - t0
out.workerAfterTimeout = Boolean(bridge.worker)

let dead = false
const pid = out.warmPid
for (let i = 0; i < 30 && !dead; i++) {
  try { process.kill(pid, 0); await new Promise((r) => setTimeout(r, 100)) } catch { dead = true }
}
out.killedPidDead = dead

const again = await bridge.run(PRELUDE + '\nscene = Part.makeBox(5, 5, 5)', { publish: false })
out.restartOk = Boolean(again.ok)
out.restartedPid = bridge.worker?.child?.pid ?? null

const crash = await bridge.run(PRELUDE + '\nimport os\nos._exit(9)', { publish: false })
out.crashOk = Boolean(crash.ok)
const afterCrash = await bridge.run(PRELUDE + '\nscene = Part.makeBox(6, 6, 6)', { publish: false })
out.afterCrashOk = Boolean(afterCrash.ok)
out.afterCrashPid = bridge.worker?.child?.pid ?? null
out.warmPidAfterRestart = out.restartedPid

console.log(JSON.stringify(out))
bridge.killWorker()
