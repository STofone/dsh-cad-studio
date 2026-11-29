/**
 * Prints the effective data directory and what a boot found there, so the
 * harness can verify the "no more tmpdir" contract in a fresh process:
 *   env: TMPDIR (legacy location), CAD_STUDIO_DATA_DIR (new location), DSH_HOME
 */
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const tools = new Map()
const ctx = {
  effect(fn) { fn(); return () => {} },
  get() { return null },
  logger: { info() {}, warn() {}, error() {} },
  tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name) } },
  webServer: { register() { return () => {} } },
  on() { return () => {} },
}
const HERE = dirname(fileURLToPath(import.meta.url))
const { apply, resolveDataDir } = await import(pathToFileURL(join(dirname(HERE), 'index.js')).href)
await apply(ctx, process.env.CAD_STUDIO_DATA_DIR ? { dataDir: process.env.CAD_STUDIO_DATA_DIR } : {})
const env = await tools.get('cad_studio_env').execute({}, {})
console.log(JSON.stringify({
  dataDir: resolveDataDir(process.env.CAD_STUDIO_DATA_DIR ? { dataDir: process.env.CAD_STUDIO_DATA_DIR } : {}),
  defaultDir: resolveDataDir({}),
  scenes: env.scenes,
  latest: env.latest,
}))
