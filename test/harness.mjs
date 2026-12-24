/**
 * Minimal end-to-end harness for dsh-cad-studio.
 * Stubs the cordis context, then exercises every public surface:
 * tools (env/run/open), persistence, and the three HTTP routes.
 * Run inside the container that has freecadcmd:
 *   node /workspace/cad-studio/test/harness.mjs
 */
import { readFile, writeFile } from 'node:fs/promises'
import { inflateSync as zlibInflateSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { homedir } from 'node:os'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { apply, __binSearch } from '../index.js'

const tools = new Map()
let handler = null
let disposed = []
const ctx = {
  logger: { info: () => {}, warn: (...a) => console.log('  [plugin warn]', ...a) },
  effect(fn) { const d = fn(); if (typeof d === 'function') disposed.push(d); return d },
  tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name) } },
  webServer: { register({ path, handler: h }) { if (path !== '/cad-studio') throw new Error('bad path ' + path); handler = h; return () => { handler = null } } },
  get() { return undefined },
}

// Fixtures follow the platform: /tmp does not exist on Windows and a hardcoded
// POSIX path made every file-based case fail there.
const TMPROOT = tmpdir().replace(/\\/g, '/')
// The plugin's own files must be located relative to this file: a hardcoded
// /workspace/... made the worker-spawning cases fail on Windows.
const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = dirname(HERE)
const GLOBAL_MODELS = process.platform === 'win32' ? join(homedir(), 'cad-models') : '/workspace/cad-models'
// The plugin defaults its scene/journal directory to ~/.dsh/cad-studio; the
// harness must not touch a developer's real profile, so point it at TMPDIR.
const DATA_DIR = join(TMPROOT, 'data')

apply(ctx, { dataDir: DATA_DIR })

let pass = 0
const fail = []
// Windows joins with backslashes and compares case-insensitively; POSIX does
// neither. Every workspace-path assertion goes through this.
const round = (n) => Math.round(n * 100) / 100
const norm = (p) => (process.platform === 'win32' ? String(p).replace(/\\/g, '/').toLowerCase() : String(p))
const samePath = (a, b) => norm(a) === norm(b)

const ok = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`PASS  ${name}${detail ? '  ' + detail : ''}`) }
  else { fail.push(name); console.log(`FAIL  ${name}  ${detail}`) }
}
const near = (a, b, eps = 0.01) => typeof a === 'number' && Math.abs(a - b) <= eps

/** Reject -0 / NaN / Infinity anywhere in a tool result (DSH's lossless-JSON gate). */
function lossless(v, path = 'value') {
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return `${path} is ${v}`
    if (Object.is(v, -0)) return `${path} is -0`
    return null
  }
  if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) { const e = lossless(v[i], `${path}[${i}]`); if (e) return e } return null }
  if (v && typeof v === 'object') { for (const k of Object.keys(v)) { const e = lossless(v[k], `${path}.${k}`); if (e) return e } return null }
  if (v === undefined) return `${path} is undefined`
  return null
}

const call = async (name, args, exec) => {
  const def = tools.get(name)
  if (!def) throw new Error('tool not registered: ' + name)
  const value = await def.execute(args ?? {}, exec)
  const bad = lossless(value)
  if (bad) throw new Error(`${name} returns non-lossless JSON: ${bad}`)
  def.output?.schema // schema presence checked below
  return value
}

// ---- 0. registration surface -------------------------------------------
ok('registers 3 tools', ['cad_studio_env', 'cad_studio_open', 'cad_studio_run'].every((n) => tools.has(n)), [...tools.keys()].join(','))
ok('mounts /cad-studio route', typeof handler === 'function')
ok('every tool has an output schema', [...tools.values()].every((d) => d.output?.schema && typeof d.output.render === 'function'))

// ---- 1. env -------------------------------------------------------------
const env = await call('cad_studio_env')
ok('env.available', env.available === true, JSON.stringify(env))
ok('env.binary is freecadcmd', /freecadcmd(\.exe)?$/i.test(env.binary), env.binary)
ok('env strings never null', typeof env.latest === 'string' && typeof env.binary === 'string')

// ---- 2. run: primitive + scene publish ----------------------------------
const box = await call('cad_studio_run', {
  code: 's = Part.makeBox(30,20,10)\n__out = {"ok": True, "volume": s.Volume, "scene": {"parts": [{"id":"p1","verts":[c for v in s.Vertexes for c in (v.X,v.Y,v.Z)],"tris":[],"color":[0.8,0.5,0.2],"volume":s.Volume}], "instances": [{"name":"box","part":"p1","rot":[1,0,0,0,1,0,0,0,1],"translate":[0,0,0]}]}}',
  title: 'harness-box',
})
ok('run returns ok', box.ok === true, JSON.stringify(box).slice(0, 160))
ok('run volume 6000', near(box.volume, 6000, 0.5), String(box.volume))
ok('run publishes scene-1', box.sceneId === 'scene-1', String(box.sceneId))
ok('run has no stderr leak', !('stderr' in box) || typeof box.stderr === 'string')


// ---- 3. run: boolean cut (the exact number verified earlier) ------------
const cut = await call('cad_studio_run', {
  code: [
    'b = Part.makeBox(60,40,20)',
    'c = Part.makeCylinder(8,20,Vector(30,20,0))',
    'r = b.cut(c)',
    'm = _mesh(r)',
    '__out = {"ok": True, "volume": r.Volume, "scene": {"parts":[{"id":"p1","verts":m["verts"],"tris":m["tris"],"color":[0.4,0.6,0.8],"volume":r.Volume}],"instances":[{"name":"cut","part":"p1","rot":[1,0,0,0,1,0,0,0,1],"translate":[0,0,0]}]}}',
  ].join('\n'),
  title: 'harness-cut',
})
ok('cut ok', cut.ok === true)
ok('cut volume 43978.76', near(cut.volume, 43978.76, 1), String(cut.volume))
ok('cut publishes scene-2', cut.sceneId === 'scene-2', String(cut.sceneId))

// ---- 4. STEP export then open ------------------------------------------
const partPath = `${TMPROOT}/harness_part.step`
await call('cad_studio_run', {
  code: 's = Part.makeBox(40,30,10)\ns.exportStep(' + JSON.stringify(partPath) + ")\n__out = {'ok': True, 'path': " + JSON.stringify(partPath) + '}',
  title: 'harness-export',
})
const opened = await call('cad_studio_open', { path: `${TMPROOT}/harness_part.step` })
ok('open ok', opened.ok === true, JSON.stringify(opened).slice(0, 200))
ok('open volume 12000', near(opened.volume, 12000, 1), String(opened.volume))
ok('open triangles > 0', opened.triangles > 0, String(opened.triangles))
ok('open publishes next scene id', opened.sceneId === 'scene-3', String(opened.sceneId))

// ---- 5. failure paths must not crash the bridge ------------------------
const badPy = await call('cad_studio_run', { code: 'raise RuntimeError("boom")\n__out = {"ok": True}' })
ok('python error returns ok:false', badPy.ok === false && badPy.code === 'kernel_failed', JSON.stringify(badPy).slice(0, 160))
ok('python error carries stderr', typeof badPy.stderr === 'string' && badPy.stderr.includes('boom'))

// ---- 4c. #46 item 46.3: the run allowlist is an allowlist ----------------
const runBad = await call('cad_studio_run', { code: 'import os\nscene = Part.makeBox(1,1,1)', publish: false })
ok('run: import os is refused by the allowlist', runBad.ok === false && /被拒[\s\S]*os/.test(String(runBad.error)), JSON.stringify(runBad).slice(0, 160))
ok('run: the rejection hint names Part.export, not the silent Import.export (#73)',
  /Part\.export/.test(String(runBad.error)) && !/Import\.export/.test(String(runBad.error)), String(runBad.error).slice(-90))
const runDyn = await call('cad_studio_run', { code: 'x = __import__("os")\nscene = Part.makeBox(1,1,1)', publish: false })
ok('run: __import__ is refused', runDyn.ok === false && /__import__/.test(String(runDyn.error)), JSON.stringify(runDyn).slice(0, 160))
const runGood = await call('cad_studio_run', { code: 'import math\nscene = Part.makeBox(1, 1, math.sqrt(4))', publish: false })
ok('run: math is still allowed', runGood.ok === true && near(runGood.volume, 2, 0.01), JSON.stringify(runGood).slice(0, 160))

// ---- 4d. #46 item 46.4: minWall is opt-in and flags a 0.4 mm plate -------
const thin = await call('cad_studio_check', { code: 'scene = Part.makeBox(20, 20, 0.4)', minWall: 1.0 })
ok('check: minWall flags a 0.4 mm plate', thin.ok === false && thin.problems.some((p) => /薄壁/.test(p)), JSON.stringify(thin.problems))
ok('check: thinWalls carries the gap', thin.solids?.[0]?.thinWalls?.some((g) => near(g, 0.4, 0.01)), JSON.stringify(thin.solids?.[0]?.thinWalls))
const thick = await call('cad_studio_check', { code: 'scene = Part.makeBox(20, 20, 2)', minWall: 1.0 })
ok('check: minWall stays quiet on a 2 mm plate', thick.ok === true, JSON.stringify(thick.problems))
const noWall = await call('cad_studio_check', { code: 'scene = Part.makeBox(20, 20, 0.4)' })
ok('check: minWall is off by default', noWall.ok === true, JSON.stringify(noWall.problems))

const badOpen = await call('cad_studio_open', { path: `${TMPROOT}/does-not-exist.step` })
ok('missing file returns ok:false', badOpen.ok === false && badOpen.code === 'file_missing', JSON.stringify(badOpen).slice(0, 160))

// env must still work after failures (bridge not wedged)
const env2 = await call('cad_studio_env')
ok('bridge alive after failures', env2.available === true)

// ---- 6. HTTP routes -----------------------------------------------------
const mkRes = () => {
  const out = { status: 0, headers: null, body: '' }
  const res = {
    writeHead(s, h) { out.status = s; out.headers = h },
    end(b) { out.body = typeof b === 'string' ? b : JSON.stringify(b); return out },
  }
  return { res, out }
}
const hit = async (url, host = '127.0.0.1:3180', post = null) => {
  const { res, out } = mkRes()
  const req = { url, method: post ? 'POST' : 'GET', headers: { host } }
  if (post) {
    const raw = JSON.stringify(post)
    // Minimal request stream: the route reads the body through 'data'/'end'.
    req.on = (name, fn) => {
      if (name === 'data') fn(Buffer.from(raw))
      if (name === 'end') fn()
      if (name === 'error') { /* never fires for an in-memory body */ }
      return req
    }
    req.destroy = () => {}
  }
  await handler(req, res)
  return out
}

/** Fetch a scene and decode its .dcs companion, so tests can read geometry. */
const loadSceneGeom = async (id) => {
  const res = await hit(`/cad-studio/scene/${encodeURIComponent(id)}`)
  const scene = JSON.parse(res.body)
  if (!scene.bin) return scene
  const dir = join(DATA_DIR, 'scenes')
  const dcs = await readFile(join(dir, scene.bin.file))
  const dv = new DataView(dcs.buffer, dcs.byteOffset, dcs.byteLength)
  const headerLen = dv.getUint32(4, true)
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(dcs.buffer, dcs.byteOffset + 8, headerLen)))
  const payload = new DataView(dcs.buffer, dcs.byteOffset + 8 + headerLen)
  for (const part of scene.parts || []) {
    const meta = (header.parts || []).find((p) => p.id === part.id)
    if (!meta || !meta.vcount) continue
    const verts = new Float32Array(meta.vcount * 3)
    for (let i = 0; i < verts.length; i += 1) verts[i] = meta.min[i % 3] + payload.getUint16(meta.posOff + i * 2, true) * meta.step[i % 3]
    const tris = new Uint32Array(meta.tcount * 3)
    for (let i = 0; i < tris.length; i += 1) tris[i] = payload.getUint32(meta.idxOff + i * 4, true)
    part.verts = verts
    part.tris = tris
  }
  for (const part of scene.parts || []) {
    if (!part.verts) console.log('  [dbg] part without geometry', JSON.stringify({ id: part.id, binFile: scene.bin && scene.bin.file, ids: (header.parts || []).map((x) => x.id), vcounts: (header.parts || []).map((x) => x.vcount) }))
  }
  return scene
}

const st = await hit('/cad-studio/state')
const stJson = JSON.parse(st.body)
ok('route /state 200', st.status === 200 && st.body.length > 2, String(st.status))
ok('route /state runtime live', stJson.runtime.available === true && /freecadcmd(\.exe)?$/i.test(stJson.runtime.binary), JSON.stringify(stJson.runtime))
ok('route /state latest tracked', stJson.latest && stJson.latest.id === 'scene-3', JSON.stringify(stJson.latest))

const sc = await hit('/cad-studio/scene/scene-3')
const scJson = JSON.parse(sc.body)
ok('route /scene/<id> 200', sc.status === 200)
ok('scene has parts+instances', Array.isArray(scJson.parts) && scJson.parts.length === 1 && Array.isArray(scJson.instances), `parts=${scJson.parts?.length}`)
// Since 0.33.0 the scene JSON is metadata only; geometry lives in the .dcs
// companion (docs/DESIGN-SCENE-BINARY.md). Decode it here the same way the
// panel does, so the mesh assertions below still test real numbers.
ok('scene json carries no geometry', !scJson.parts[0].verts && !scJson.parts[0].tris, JSON.stringify(Object.keys(scJson.parts[0])))
ok('scene has bin table', Boolean(scJson.bin && scJson.bin.file === 'scene-3.dcs'), JSON.stringify(scJson.bin?.file))
const dcsPath = join(DATA_DIR, 'scenes', scJson.bin.file)
const dcs = await readFile(dcsPath)
const dview = new DataView(dcs.buffer, dcs.byteOffset, dcs.byteLength)
const headerLen = dview.getUint32(4, true)
const binHeader = JSON.parse(new TextDecoder().decode(new Uint8Array(dcs.buffer, dcs.byteOffset + 8, headerLen)))
const bmeta = binHeader.parts[0]
ok('dcs header ok', dcs.subarray(0, 4).toString('latin1') === 'DCS2' && bmeta.vcount > 0, `v=${bmeta.vcount} t=${bmeta.tcount}`)
const payloadView = new DataView(dcs.buffer, dcs.byteOffset + 8 + headerLen)
const decVerts = new Float32Array(bmeta.vcount * 3)
for (let i = 0; i < decVerts.length; i += 1) {
  const k = i % 3
  decVerts[i] = bmeta.min[k] + payloadView.getUint16(bmeta.posOff + i * 2, true) * bmeta.step[k]
}
const decTris = new Uint32Array(bmeta.tcount * 3)
for (let i = 0; i < decTris.length; i += 1) decTris[i] = payloadView.getUint32(bmeta.idxOff + i * 4, true)
const verts = decVerts
const tris = decTris
ok('scene mesh sane', verts.length % 3 === 0 && verts.length >= 9 && tris.length % 3 === 0 && tris.every((i) => i >= 0 && i < verts.length / 3), `verts=${verts.length} tris=${tris.length}`)
ok('scene numbers lossless', lossless(scJson) === null, String(lossless(scJson)))
ok('dcs quantisation within step', [0, 1, 2].every((k) => bmeta.step[k] >= 0), `step=${bmeta.step.map((v) => v.toFixed(5)).join(',')}`)

const badId = await hit('/cad-studio/scene/..%2Fetc%2Fpasswd')
ok('bad scene id rejected', badId.status === 400, String(badId.status))

const dcsRoute = await hit('/cad-studio/scene/scene-3.dcs')
ok('route /scene/<id>.dcs 200', dcsRoute.status === 200 && dcsRoute.body.length > 100, `${dcsRoute.status} ${dcsRoute.body.length}B`)
const dcsBad = await hit('/cad-studio/scene/..%2Fetc%2Fpasswd.dcs')
ok('bad dcs id rejected', dcsBad.status === 400, String(dcsBad.status))

const asset = await hit('/cad-studio/assets/three.min.js')
ok('asset three.min.js 200', asset.status === 200 && asset.body.length > 100000, `bytes=${asset.body.length} type=${asset.headers?.['content-type']}`)
const badAsset = await hit('/cad-studio/assets/../index.js')
ok('asset traversal rejected', badAsset.status === 400 || badAsset.status === 404, String(badAsset.status))

const forbidden = await hit('/cad-studio/state', 'evil.example.com')
ok('non-loopback host 403', forbidden.status === 403, String(forbidden.status))

// ---- 6b. POST /open (sidebar file viewer path) --------------------------
const post = async (url, bodyObj, host = '127.0.0.1:3180') => {
  const { res, out } = mkRes()
  const listeners = {}
  const req = {
    method: 'POST',
    url,
    headers: { host },
    on(ev, fn) { (listeners[ev] ||= []).push(fn); return req },
    destroy() {},
  }
  const done = handler(req, res)
  const payload = JSON.stringify(bodyObj)
  for (const fn of listeners.data || []) fn(payload)
  for (const fn of listeners.end || []) fn()
  await done
  return out
}

const openedRoute = await post('/cad-studio/open', { path: `${TMPROOT}/harness_part.step` })
const openedJson = JSON.parse(openedRoute.body || '{}')
ok('POST /open 200', openedRoute.status === 200, `status=${openedRoute.status} body=${openedRoute.body.slice(0, 120)}`)
ok('POST /open publishes scene', openedJson.ok === true && /^scene-\d+$/.test(String(openedJson.sceneId)), JSON.stringify(openedJson).slice(0, 160))
ok('POST /open result lossless', lossless(openedJson) === null, String(lossless(openedJson)))

const relPath = await post('/cad-studio/open', { path: 'relative/x.step' })
ok('POST /open relative path 400', relPath.status === 400, String(relPath.status))
const missing = await post('/cad-studio/open', { path: `${TMPROOT}/nope-xyz.step` })
ok('POST /open missing file 404', missing.status === 404, String(missing.status))
const notFile = await post('/cad-studio/open', { path: '/tmp' })
ok('POST /open directory 400', notFile.status === 400, String(notFile.status))

// ---- 7. persistence -----------------------------------------------------
const stateFile = join(DATA_DIR, 'state.json')
const persisted = JSON.parse(await readFile(stateFile, 'utf8'))
const liveLatest = JSON.parse((await hit('/cad-studio/state')).body).latest
ok('state.json persisted', persisted.latest?.id === liveLatest?.id, `${persisted.latest?.id} vs ${liveLatest?.id}`)
const sceneFile = join(DATA_DIR, 'scenes', 'scene-3.json')
const onDisk = JSON.parse(await readFile(sceneFile, 'utf8'))
ok('scene file persisted', Array.isArray(onDisk.parts) && onDisk.parts.length === 1)

// ---- 7b. natural contract: `scene = <shape>` publishes automatically ----
const auto = await call('cad_studio_run', {
  code: 'scene = Part.makeBox(120,60,20)\n__out = {"ok": True, "volume_mm3": scene.Volume}',
  title: 'harness-auto',
})
ok('auto scene published', /^scene-\d+$/.test(String(auto.sceneId)), String(auto.sceneId))
ok('auto published flag', auto.published === true, String(auto.published))
ok('auto volume 144000', near(auto.volume, 144000, 1), String(auto.volume))
const autoSceneRes = await hit(`/cad-studio/scene/${auto.sceneId}`)
ok('auto scene served over http', autoSceneRes.status === 200 && JSON.parse(autoSceneRes.body).parts.length === 1, String(autoSceneRes.status))

// a script that publishes nothing must say so instead of looking like a success
const noScene = await call('cad_studio_run', { code: 'x = 1\n__out = {"ok": True, "note": "no geometry"}', title: 'harness-noscene' })
ok('no-scene published=false', noScene.published === false, String(noScene.published))
ok('no-scene carries hint', typeof noScene.hint === 'string' && noScene.hint.length > 10, String(noScene.hint))

// ---- 7f. unsupported file type + decoded FreeCAD errors -----------------
{
  const bad = await call('cad_studio_open', { path: `${TMPROOT}/whatever.FCStd` })
  ok('open rejects .FCStd before spawning', bad.ok === false && bad.code === 'unsupported' && /unsupported file type: \.fcstd/i.test(String(bad.error)), JSON.stringify(bad).slice(0, 200))
  ok('rejection carries supported-format hint', /step/.test(String(bad.hint)) && /stl/.test(String(bad.hint)), String(bad.hint).slice(0, 120))

  const junk = `${TMPROOT}/harness_unknown_ext.unknown`
  await writeFile(junk, 'not a cad file')
  const decoded = await call('cad_studio_run', {
    code: `import Part\ns = Part.Shape()\ns.read(${JSON.stringify(junk)})\nscene = s`,
    title: 'decode_unknown_extension',
  })
  ok('unknown extension surfaces as decoded error', decoded.ok === false && decoded.error === 'Unknown extension', JSON.stringify({ error: decoded.error, stderr: String(decoded.stderr).slice(0, 80) }))
  ok('unknown extension carries hint naming formats', /扩展名/.test(String(decoded.hint)) && /stl/.test(String(decoded.hint)), String(decoded.hint).slice(0, 120))

  const raised = await call('cad_studio_run', { code: 'raise RuntimeError("boom-demo")', title: 'decode_raise' })
  ok('python raise is decoded, not the wrapper line', raised.ok === false && raised.error === 'boom-demo', JSON.stringify({ error: raised.error }))
  ok('no wrapper text leaks into error', !/Exception while processing file/.test(String(raised.error)), String(raised.error).slice(0, 80))
}

// ---- 7g. STL goes through the Mesh module (Part.read rejects .stl) ------
{
  const tmpDir = mkdtempSync(join(tmpdir(), 'cad-harness-'))
  const tetra = `${tmpDir}/harness_tetra.stl`
  await writeFile(tetra, `solid t
facet normal 0 0 -1
 outer loop
  vertex 0 0 0
  vertex 0 1 0
  vertex 1 0 0
 endloop
endfacet
facet normal 0 -1 0
 outer loop
  vertex 0 0 0
  vertex 1 0 0
  vertex 0 0 1
 endloop
endfacet
facet normal -1 0 0
 outer loop
  vertex 0 0 0
  vertex 0 0 1
  vertex 0 1 0
 endloop
endfacet
facet normal 1 1 1
 outer loop
  vertex 1 0 0
  vertex 0 1 0
  vertex 0 0 1
 endloop
endfacet
endsolid t
`)
  const stl = await call('cad_studio_open', { path: tetra })
  ok('open reads STL through Mesh', stl.ok === true && stl.kind === 'mesh', JSON.stringify({ ok: stl.ok, kind: stl.kind, error: stl.error }))
  ok('STL reports 4 triangles', stl.triangles === 4, String(stl.triangles))
  ok('STL volume computed', near(stl.volume, 1 / 6, 0.01), String(stl.volume))
  ok('STL publishes a scene', typeof stl.sceneId === 'string' && stl.sceneId.startsWith('scene-'), String(stl.sceneId))

  const real = '/workspace/fish/多合一进水模块.stl'
  if (existsSync(real)) {
    const one = await call('cad_studio_open', { path: real })
    ok('opens the real 多合一进水模块.stl', one.ok === true && one.triangles === 104, JSON.stringify({ ok: one.ok, tris: one.triangles, vol: one.volume, error: one.error }))
  }
}

// ---- 7h. artifact tools: export / drawing / measure / assembly -----------
{
  const dir = mkdtempSync(join(tmpdir(), 'cad-harness-art-'))
  const step = `${dir}/box.step`
  const exported = await call('cad_studio_export', {
    target: step,
    code: 'import Part\nscene = Part.makeBox(60, 40, 20)',
  })
  ok('export writes STEP', exported.ok === true && exported.bytes > 1000, JSON.stringify({ ok: exported.ok, bytes: exported.bytes }))
  ok('exported STEP is readable', (await call('cad_studio_open', { path: step })).triangles === 12, 'tris')

  const stl = `${dir}/box.stl`
  const stlOut = await call('cad_studio_export', { target: stl, source: step })
  ok('export writes STL', stlOut.ok === true && stlOut.bytes > 500, JSON.stringify({ bytes: stlOut.bytes }))
  const stlBack = await call('cad_studio_open', { path: stl })
  ok('exported STL reopens', stlBack.ok === true && stlBack.triangles === 12, String(stlBack.triangles))

  const badFormat = await call('cad_studio_export', { target: `${dir}/x.xyz`, source: step })
  ok('export rejects unknown format as unsupported', badFormat.ok === false && badFormat.code === 'unsupported'
    && /不支持的导出格式/.test(String(badFormat.error)) && Array.isArray(badFormat.allowed) && badFormat.allowed.includes('.stl'),
    `${badFormat.code} ${String(badFormat.error).slice(0, 70)} allowed=${JSON.stringify(badFormat.allowed)}`)

  const svg = `${dir}/box.svg`
  const drawing = await call('cad_studio_sheet', { frame: false, target: svg, source: step })
  ok('drawing writes SVG', drawing.ok === true && drawing.bytes > 300, JSON.stringify({ bytes: drawing.bytes, views: drawing.views }))
  ok('drawing lays out three views', Array.isArray(drawing.views) && drawing.views.length === 3, String(drawing.views))

  const measured = await call('cad_studio_measure', { source: step, from: [0, 0, 0], to: [60, 40, 20] })
  ok('measure reports volume', near(measured.volume, 48000, 1), String(measured.volume))
  ok('measure reports size', Array.isArray(measured.size) && near(measured.size[0], 60, 0.01), JSON.stringify(measured.size))
  ok('measure reports point distance', near(measured.distance, Math.hypot(60, 40, 20), 0.01), String(measured.distance))
}

// ---- 7i. assembly by file reference -------------------------------------
{
  const dir = mkdtempSync(join(tmpdir(), 'cad-harness-asm-'))
  const post = `${dir}/post.step`
  const made = await call('cad_studio_export', { target: post, code: 'import Part\nscene = Part.makeBox(20, 20, 100, FreeCAD.Vector(0, 0, 0))' })
  ok('assembly: part exported', made.ok === true, JSON.stringify({ bytes: made.bytes }))

  const asm = await call('cad_studio_assembly', {
    parts: [{ name: 'post', path: post }],
    instances: [
      { name: 'left', part: 'post', at: [0, 0, 0] },
      { name: 'right', part: 'post', at: [120, 0, 0], rot: [0, 0, 45] },
    ],
    target: `${dir}/asm.step`,
    title: 'harness_assembly',
  })
  ok('assembly publishes two instances', asm.ok === true && asm.instances === 2, JSON.stringify({ ok: asm.ok, inst: asm.instances }))
  ok('assembly exports STEP', typeof asm.exported === 'string' && asm.bytes > 1000, JSON.stringify({ bytes: asm.bytes }))
  const scene = await loadSceneGeom(asm.sceneId)
  ok('assembly scene has 1 part / 2 instances', scene.parts?.length === 1 && scene.instances?.length === 2, `${scene.parts?.length}/${scene.instances?.length}`)
  ok('assembly instances rotate independently', JSON.stringify(scene.instances[1].rot) !== JSON.stringify(scene.instances[0].rot), 'rot differs')
}

// ---- 7j. parametric model documents (chat-and-draw layer) ----------------
{
  const name = 'harness_模型'
  const script = 'import Part\nL = P.get("长", 100)\nscene = Part.makeBox(L, 20, 10)'
  const created = await call('cad_studio_doc', { action: 'create', name, script, params: { 长: 100 } })
  ok('doc create publishes', created.ok === true && created.published === true, JSON.stringify({ run: created.run, vol: created.volume }))
  ok('doc create volume', near(created.volume, 20000, 1), String(created.volume))

  const updated = await call('cad_studio_doc', { action: 'update', name, params: { 长: 250 }, note: '加长' })
  ok('doc update reruns with new param', near(updated.volume, 50000, 1), String(updated.volume))
  ok('doc update bumps run', updated.run === 2, String(updated.run))

  const shown = await call('cad_studio_doc', { action: 'show', name })
  ok('doc show returns script+params', typeof shown.script === 'string' && shown.params['长'] === 250, JSON.stringify(shown.params))
  ok('doc show keeps history', Array.isArray(shown.history) && shown.history.length >= 1, String(shown.history?.length))

  const reverted = await call('cad_studio_doc', { action: 'revert', name })
  ok('doc revert restores previous params', near(reverted.volume, 20000, 1), String(reverted.volume))

  const bad = await call('cad_studio_doc', { action: 'update', name, script: 'raise RuntimeError("boom")' })
  ok('doc failed rebuild reverts the doc', bad.ok === false && bad.reverted === true, String(bad.error).slice(0, 60))
  const afterBad = await call('cad_studio_doc', { action: 'show', name })
  ok('doc survives a failed rebuild', afterBad.ok === true && near(afterBad.stats.volume, 20000, 1), String(afterBad.stats.volume))

  const listed = await call('cad_studio_doc', { action: 'list' })
  ok('doc list includes the model', listed.ok === true && listed.items.some((m) => m.name === name), String(listed.models))
  const removed = await call('cad_studio_doc', { action: 'delete', name })
  ok('doc delete', removed.deleted === true, JSON.stringify(removed))
  const gone = await call('cad_studio_doc', { action: 'show', name })
  ok('doc show after delete fails cleanly', gone.ok === false && /没有这个模型/.test(String(gone.error)), String(gone.error).slice(0, 40))
  const badName = await call('cad_studio_doc', { action: 'create', name: '../evil', script })
  ok('doc rejects path traversal in the name', badName.ok === false && /模型名/.test(String(badName.error)), String(badName.error).slice(0, 40))
}

// ---- 7j1b. feature-list documents (edit one feature at a time) ----------
{
  const model = 'harness_特征'
  // Idempotent: a previous aborted run may have left the document behind.
  await call('cad_studio_doc', { action: 'delete', name: model })
  const made = await call('cad_studio_doc', {
    action: 'create',
    kind: 'features',
    name: model,
    features: [
      { kind: 'box', label: '底板', size: [60, 40, 20] },
      { kind: 'cut', label: '通孔', with: { kind: 'cylinder', r: 8, h: 30, at: [30, 20, -5] } },
    ],
  })
  ok('feature doc creates and publishes', made.ok === true && made.published === true, JSON.stringify({ ok: made.ok, err: made.error }))
  ok('feature doc volume after cut', near(made.volume, 43978.76, 2), String(made.volume))
  ok('feature doc keeps ids', Array.isArray(made.features) && made.features.map((f) => f.id).join(',') === 'f1,f2', JSON.stringify(made.features?.map((f) => f.id)))

  // The whole point: change one number, nothing else moves.
  const wider = await call('cad_studio_edit', {
    model, action: 'update', feature: { id: 'f2', params: { with: { kind: 'cylinder', r: 9, h: 30, at: [30, 20, -5] } } },
  })
  ok('feature update rebuilds', wider.ok === true && near(wider.volume, 42910.44, 2), String(wider.volume))

  const added = await call('cad_studio_edit', { model, action: 'add', feature: { kind: 'fillet', label: '圆角', r: 2 } })
  // A fillet rounds the edges, so the volume goes DOWN from the sharp body.
  ok('feature add appends and rebuilds', added.ok === true && added.features.length === 3 && added.volume < 42910 && added.volume > 41000, String(added.volume))

  const off = await call('cad_studio_edit', { model, action: 'toggle', feature: { id: 'f3', enabled: false } })
  ok('feature toggle suppresses a step', off.ok === true && off.features.find((f) => f.id === 'f3').enabled === false && near(off.volume, 42910.62, 2), String(off.volume))

  const moved = await call('cad_studio_edit', { model, action: 'move', id: 'f3', to: 0 })
  ok('feature move reorders', moved.ok === true && moved.features[0].id === 'f3', JSON.stringify(moved.features?.map((f) => f.id)))

  // Every rebuild must reuse one row in the models list, not stack new ones.
  const modelRows = JSON.parse((await hit('/cad-studio/scenes')).body).scenes.filter((s) => s.title === model)
  ok('feature rebuilds keep one row in the models list', modelRows.length === 1, `rows=${modelRows.length} ids=${modelRows.map((r) => r.id).join(',')}`)

  const listed = await call('cad_studio_edit', { model, action: 'list' })
  ok('feature list action', listed.ok === true && listed.features.length === 3 && listed.kind === 'features', String(listed.features?.length))

  // A bad edit is *saved and flagged*, not silently rolled back: the document
  // answers "accepted", the graph answers "this node failed, the rest is blocked".
  const shown = await call('cad_studio_doc', { action: 'show', name: model })
  ok('feature doc survives edits and a bad value', shown.ok === true && Array.isArray(shown.features) && shown.features.length === 3, String(shown.features?.length))
  const removedFeature = await call('cad_studio_edit', { model, action: 'remove', id: 'f3' })
  ok('feature remove', removedFeature.ok === true && removedFeature.features.length === 2, String(removedFeature.features?.length))

  // ---- Phase 1: graph semantics on a model of its own -------------------
  const gModel = 'harness_图'
  await call('cad_studio_doc', { action: 'delete', name: gModel })
  const gMade = await call('cad_studio_doc', {
    action: 'create', name: gModel, kind: 'features',
    features: [
      { kind: 'box', label: '底板', size: [60, 40, 20] },
      { kind: 'cut', label: '通孔', with: { kind: 'cylinder', r: 8, h: 30, at: [30, 20, -5] } },
      { kind: 'fillet', label: '圆角', r: 2 },
    ],
  })
  ok('graph model builds', gMade.ok === true && gMade.volume > 42000 && gMade.volume < 43978, String(gMade.volume))

  // Failure isolation: a node that throws is named, kept, and blocks the rest.
  const bad = await call('cad_studio_edit', { model: gModel, action: 'add', feature: { kind: 'fillet', label: '太大', r: 5000 } })
  ok('a failing node is saved as failed, not rejected', bad.ok === true && bad.evaluated === false, JSON.stringify({ ok: bad.ok, evaluated: bad.evaluated }))
  const badNode = (bad.graph?.nodes || []).find((n) => n.status === 'failed')
  ok('graph names the failing node', badNode?.id === 'f4' && Boolean(badNode?.message), JSON.stringify(badNode || {}))
  const after = await call('cad_studio_edit', { model: gModel, action: 'list' })
  ok('a failed node stays in the document', after.features.length === 4, String(after.features?.length))

  const undoBad = await call('cad_studio_edit', { model: gModel, action: 'undo' })
  ok('undo removes the failed node', undoBad.ok === true && undoBad.features.length === 3 && undoBad.evaluated !== false, JSON.stringify({ n: undoBad.features?.length, v: undoBad.volume }))
  const redoBad = await call('cad_studio_edit', { model: gModel, action: 'redo' })
  ok('redo brings it back', redoBad.ok === true && redoBad.features.length === 4, String(redoBad.features?.length))
  await call('cad_studio_edit', { model: gModel, action: 'undo' })

  // Tip = evaluate only up to this feature (FreeCAD Tip / Onshape rollback bar).
  const tipped = await call('cad_studio_edit', { model: gModel, action: 'tip', id: 'f1' })
  ok('tip evaluates only up to the chosen feature', tipped.ok === true && near(tipped.volume, 48000, 1), String(tipped.volume))
  ok('nodes past the tip are skipped', (tipped.graph?.nodes || []).filter((n) => n.status === 'skipped').length === 2, JSON.stringify((tipped.graph?.nodes || []).map((n) => n.id + ':' + n.status)))
  await call('cad_studio_edit', { model: gModel, action: 'tip' })
  const untipped = await call('cad_studio_doc', { action: 'show', name: gModel })
  ok('clearing the tip brings the whole tree back', untipped.ok === true && untipped.stats.volume > 42000 && untipped.stats.volume < 43978, String(untipped.stats?.volume))

  // Suppress is an alias of toggle and shows as skipped, not as an error.
  const sup = await call('cad_studio_edit', { model: gModel, action: 'suppress', id: 'f3', value: true })
  ok('suppress aliases toggle', sup.ok === true && sup.features.find((f) => f.id === 'f3').enabled === false, JSON.stringify(sup.features?.map((f) => f.id + ':' + f.enabled)))
  ok('a suppressed node is skipped in the graph', (sup.graph?.nodes || []).find((n) => n.id === 'f3')?.status === 'skipped', JSON.stringify((sup.graph?.nodes || []).map((n) => n.id + ':' + n.status)))
  await call('cad_studio_edit', { model: gModel, action: 'suppress', id: 'f3', value: false })

  // schema 2 on disk: graph is the canonical store, features is the mirror.
  const rawDoc = JSON.parse(readFileSync(join(gMade.dir, gModel + '.json'), 'utf8'))
  ok('doc is written as schema 2 with a graph', rawDoc.schema === 2 && Array.isArray(rawDoc.graph?.nodes) && rawDoc.graph.nodes.length === 3, JSON.stringify({ schema: rawDoc.schema, nodes: rawDoc.graph?.nodes?.length }))

  const scriptDoc = await call('cad_studio_doc', { action: 'create', name: 'harness_脚本', script: 'import Part\nscene = Part.makeBox(10,10,10)' })
  const wrong = await call('cad_studio_edit', { model: 'harness_脚本', action: 'list' })
  ok('feature tool rejects a script document', wrong.ok === false && /脚本模型/.test(String(wrong.error)), String(wrong.error).slice(0, 40))
  await call('cad_studio_doc', { action: 'delete', name: 'harness_脚本' })
  await call('cad_studio_doc', { action: 'delete', name: model })
}

// ---- 7j2. assembly without an export target (publish only) ---------------
{
  const asm2 = await call('cad_studio_assembly', {
    parts: [{ name: 'p1', path: `${TMPROOT}/harness_part.step` }],
    instances: [{ name: 'p1', part: 'p1', at: [0, 0, 0] }, { name: 'p2', part: 'p1', at: [50, 0, 0], rot: [0, 0, 45] }],
    title: 'no-target',
  })
  ok('assembly without a target still publishes', asm2.ok === true && asm2.instances === 2 && typeof asm2.sceneId === 'string', JSON.stringify({ ok: asm2.ok, sceneId: asm2.sceneId }))
}

// ---- 7j3. assembly only reads the parts its instances place -------------
{
  const asm3 = await call('cad_studio_assembly', {
    parts: [
      { name: 'used', path: `${TMPROOT}/harness_part.step` },
      { name: 'unused', path: `${TMPROOT}/does-not-exist.step` },
    ],
    instances: [{ name: 'a', part: 'used', at: [0, 0, 0] }],
    title: 'prune',
  })
  ok('assembly ignores unreferenced parts', asm3.ok === true && asm3.parts === 1, JSON.stringify({ ok: asm3.ok, parts: asm3.parts, err: asm3.error }))
  const asm4 = await call('cad_studio_assembly', {
    parts: [{ name: 'p1', path: `${TMPROOT}/harness_part.step` }],
    instances: [{ name: 'a', part: 'nope', at: [0, 0, 0] }],
  })
  ok('assembly names the unknown part', asm4.ok === false && /unknown parts: nope/.test(String(asm4.error)), String(asm4.error).slice(0, 50))
}

// ---- 7j4. colours: host must not force one blue on every part -----------
{
  const opened = await call('cad_studio_open', { path: `${TMPROOT}/harness_part.step` })
  const scene = await loadSceneGeom(opened.sceneId)
  const part = (scene.parts || [])[0]
  ok('open() leaves part colour to the client palette', part && part.color === undefined, JSON.stringify(part && part.color))
  const asmC = await call('cad_studio_assembly', {
    parts: [{ name: 'p1', path: `${TMPROOT}/harness_part.step`, color: [1, 0, 0] }],
    instances: [{ name: 'a', part: 'p1', at: [0, 0, 0] }],
    title: 'colour',
  })
  const sc2 = await loadSceneGeom(asmC.sceneId)
  ok('explicit part colour survives', JSON.stringify(sc2.parts[0].color) === '[1,0,0]', JSON.stringify(sc2.parts[0].color))
}

// ---- 7j5. declarative features (common jobs without Python) -------------
{
  const feat = await call('cad_studio_build', {
    ops: [
      { kind: 'box', size: [60, 40, 20] },
      { kind: 'cut', with: { kind: 'cylinder', r: 8, h: 40, at: [30, 20, -10], axis: [0, 0, 1] } },
    ],
    title: 'harness_feature',
  })
  ok('feature builds and publishes', feat.ok === true && /^scene-\d+$/.test(String(feat.sceneId)), JSON.stringify({ ok: feat.ok, err: feat.error, vol: feat.volume }))
  ok('feature volume = box minus through hole', near(feat.volume, 48000 - Math.PI * 64 * 20, 80), String(feat.volume))
  const rounded = await call('cad_studio_build', {
    ops: [{ kind: 'box', size: [60, 40, 20] }, { kind: 'fillet', r: 2 }],
    title: 'harness_fillet',
  })
  ok('feature fillet shaves volume', rounded.ok === true && rounded.volume < 48000 && rounded.volume > 47000, JSON.stringify({ ok: rounded.ok, vol: rounded.volume, err: rounded.error }))
  const bad = await call('cad_studio_build', { ops: [{ kind: 'nope' }] })
  ok('feature rejects an unknown kind', bad.ok === false && /不支持的特征/.test(String(bad.error)), String(bad.error).slice(0, 40))
  const empty = await call('cad_studio_build', { ops: [] })
  ok('feature rejects empty ops', empty.ok === false, String(empty.error).slice(0, 40))
}

// ---- 7j6. joints, motion and exploded views ----------------------------
{
  const dir = mkdtempSync(join(tmpdir(), 'cad-harness-motion-'))
  const postStep = `${dir}/post.step`
  await call('cad_studio_export', { target: postStep, code: 'import Part\nscene = Part.makeBox(20, 20, 100)' })
  const asm = await call('cad_studio_assembly', {
    parts: [{ name: 'post', path: postStep }],
    instances: [
      { name: 'base', part: 'post', at: [0, 0, 0] },
      { name: 'arm', part: 'post', at: [100, 0, 0] },
    ],
    title: 'harness_motion',
    assembly: 'motion',
    joints: [{ id: 'hinge', instance: 'arm', type: 'revolute', axis: [0, 0, 1], origin: [100, 0, 0], min: -90, max: 90, value: 0 }],
  })
  ok('assembly declares joints', asm.ok === true && asm.joints === 1, JSON.stringify({ ok: asm.ok, joints: asm.joints, warn: asm.jointWarning }))
  const scenesBeforeMotion = JSON.parse((await hit('/cad-studio/scenes')).body).scenes.length
  const listed = await call('cad_studio_joint', { action: 'list', assembly: asm.assembly })
  ok('joint list reports the hinge', listed.ok === true && listed.joints?.[0]?.id === 'hinge', JSON.stringify(listed.joints))
  const before = await loadSceneGeom(asm.sceneId)
  const armBefore = before.instances.find((i) => i.name === 'arm')
  const driven = await call('cad_studio_drive', { assembly: asm.assembly, joint: 'hinge', value: 90 })
  // A parameter change updates the model in place: same scene id, same row.
  ok('drive updates the assembly scene in place', driven.ok === true && driven.sceneId === asm.sceneId, JSON.stringify({ ok: driven.ok, id: driven.sceneId, first: asm.sceneId, err: driven.error }))
  const after = await loadSceneGeom(driven.sceneId)
  const armAfter = after.instances.find((i) => i.name === 'arm')
  ok('drive rotates the driven instance', JSON.stringify(armAfter.rot) !== JSON.stringify(armBefore.rot), `${JSON.stringify(armBefore.rot)} -> ${JSON.stringify(armAfter.rot)}`)
  ok('drive leaves the other instance fixed', JSON.stringify(after.instances.find((i) => i.name === 'base')) === JSON.stringify(before.instances.find((i) => i.name === 'base')), 'base unchanged')
  const clamped = await call('cad_studio_drive', { assembly: asm.assembly, joint: 'hinge', value: 999 })
  ok('drive clamps to the joint range', clamped.ok === true && clamped.value === 90, String(clamped.value))
  const scenario = await loadSceneGeom(clamped.sceneId)
  const exploded = await call('cad_studio_explode', { assembly: asm.assembly, factor: 1 })
  ok('explode publishes', exploded.ok === true && exploded.explode === 1, JSON.stringify({ ok: exploded.ok, ex: exploded.explode, err: exploded.error }))
  const exScene = await loadSceneGeom(exploded.sceneId)
  ok('explode separates the instances', JSON.stringify(exScene.instances.map((i) => i.translate)) !== JSON.stringify(scenario.instances.map((i) => i.translate)), 'moved')
  const routeList = JSON.parse((await hit('/cad-studio/assembly')).body)
  ok('route /assembly lists joints', Array.isArray(routeList.assemblies) && routeList.assemblies.some((a) => a.joints.length === 1), String(routeList.assemblies?.length))
  const routeDrive = await post('/cad-studio/drive', { assembly: asm.assembly, joint: 'hinge', value: 30 })
  ok('route /drive republishes', routeDrive.status === 200 && JSON.parse(routeDrive.body).value === 30, String(routeDrive.status) + ' ' + routeDrive.body.slice(0, 80))
  // #41: a drag is many values but must not be many republishes. Mid-drag
  // replies carry placements only; the scene is written once, on the final one.
  const beforeDrag = JSON.parse((await hit('/cad-studio/assembly')).body).assemblies.find((a) => a.id === asm.assembly)
  const preDragScene = await loadSceneGeom(asm.sceneId)
  const mid = await post('/cad-studio/drive', { assembly: asm.assembly, joint: 'hinge', value: 45, final: false })
  const midBody = JSON.parse(mid.body)
  ok('route /drive mid-drag sends placements, not a scene', mid.status === 200 && midBody.pending === true && Array.isArray(midBody.placements) && !midBody.sceneId, JSON.stringify(midBody).slice(0, 120))
  const midArm = (midBody.placements || []).find((p) => p.name === 'arm')
  ok('mid-drag placements move the driven instance', Boolean(midArm) && JSON.stringify(midArm.rot) !== JSON.stringify(before.instances.find((i) => i.name === 'arm').rot), JSON.stringify(midArm))
  const staleScene = await loadSceneGeom(asm.sceneId)
  ok('mid-drag does not rewrite the scene', JSON.stringify(staleScene.instances.find((i) => i.name === 'arm').rot) === JSON.stringify(preDragScene.instances.find((i) => i.name === 'arm').rot), 'scene pose changed mid-drag')
  const fin = await post('/cad-studio/drive', { assembly: asm.assembly, joint: 'hinge', value: 45 })
  const finBody = JSON.parse(fin.body)
  ok('final drive republishes once', fin.status === 200 && typeof finBody.sceneId === 'string' && finBody.pending === undefined, JSON.stringify(finBody).slice(0, 120))
  const finScene = await loadSceneGeom(finBody.sceneId)
  ok('final drive writes the new pose', JSON.stringify(finScene.instances.find((i) => i.name === 'arm').rot) !== JSON.stringify(before.instances.find((i) => i.name === 'arm').rot), 'pose not in scene')
  const undoneDrag = await call('cad_studio_undo')
  const undoJoints = JSON.parse((await hit('/cad-studio/assembly')).body).assemblies.find((a) => a.id === asm.assembly).joints
  ok('one undo entry per drag returns to the pre-drag pose', undoneDrag.ok === true && undoJoints[0].value === beforeDrag.joints[0].value, `undo=${JSON.stringify(undoneDrag).slice(0, 80)} value=${undoJoints[0]?.value}`)
  await post('/cad-studio/drive', { assembly: asm.assembly, joint: 'hinge', value: 30 })
  const routeEx = await post('/cad-studio/explode', { assembly: asm.assembly, factor: 0 })
  ok('route /explode collapses again', routeEx.status === 200 && JSON.parse(routeEx.body).explode === 0, String(routeEx.status))
  // The models list must not grow when a joint or the explode slider moves:
  // every republish rewrote the assembly's own scene instead of adding one.
  const sceneCount = async () => JSON.parse((await hit('/cad-studio/scenes')).body).scenes.length
  const afterMotion = await sceneCount()
  ok('driving and exploding add no new scenes', afterMotion === scenesBeforeMotion, `before=${scenesBeforeMotion} after=${afterMotion}`)
  const noJoint = await call('cad_studio_drive', { assembly: 'motion', joint: 'nope', value: 1 })
  ok('drive rejects an unknown joint', noJoint.ok === false && /没有这个关节/.test(String(noJoint.error)), String(noJoint.error).slice(0, 30))
  const unknownAsm = await call('cad_studio_joint', { action: 'list', assembly: 'asm-999' })
  ok('joint names an unknown assembly', unknownAsm.ok === false && /没有这个装配/.test(String(unknownAsm.error)), String(unknownAsm.error).slice(0, 30))
}

// ---- 7j7. model switcher: list + select published scenes -----------------
{
  await call('cad_studio_run', { code: 'import Part\nscene = Part.makeBox(30, 30, 30)', title: 'switch-b' })
  const list = JSON.parse((await hit('/cad-studio/scenes')).body)
  ok('route /scenes lists published scenes', Array.isArray(list.scenes) && list.scenes.length >= 2, String(list.scenes && list.scenes.length))
  ok('route /scenes is newest-first', list.scenes[0] && list.scenes[0].title === 'switch-b', JSON.stringify(list.scenes[0] && list.scenes[0].title))
  const older = list.scenes[1] && list.scenes[1].id
  const before = JSON.parse((await hit('/cad-studio/state')).body)
  const picked = await post('/cad-studio/select', { id: older })
  const pickedBody = picked.status === 200 ? JSON.parse(picked.body) : {}
  ok('route /select resolves a scene', picked.status === 200 && pickedBody.scene && pickedBody.scene.id === older, String(picked.status))
  const after = JSON.parse((await hit('/cad-studio/state')).body)
  // Reading a model is a view, not a modelling event: the live pointer must not move.
  ok('reading a model leaves the live pointer alone', after.latest && before.latest && after.latest.id === before.latest.id, JSON.stringify([before.latest && before.latest.id, after.latest && after.latest.id]))
  ok('published scenes carry their session', 'session' in (list.scenes[0] || {}), JSON.stringify(Object.keys(list.scenes[0] || {})))
  const unknown = await post('/cad-studio/select', { id: 'scene-9999' })
  ok('select rejects unknown scene', unknown.status === 404, String(unknown.status))
  const bad = await post('/cad-studio/select', { id: '../../etc/passwd' })
  ok('select rejects a bad id', bad.status === 400, String(bad.status))
}

// ---- 7k. model documents default to the calling session's workspace -----
{
  const ws = `${TMPROOT}/cad-studio-ws-test`
  rmSync(join(ws, 'cad-models'), { recursive: true, force: true })
  const sessionExec = { agent: { session: { header: { cwd: ws } } } }
  const script = 'import Part\nscene = Part.makeBox(10, 10, 10)'
  const inWs = await call('cad_studio_doc', { action: 'create', name: 'ws_模型', script }, sessionExec)
  ok('doc create lands in the session workspace', inWs.ok === true && samePath(inWs.dir, join(ws, 'cad-models')), String(inWs.dir))
  ok('doc file exists under the workspace', existsSync(join(ws, 'cad-models', 'ws_模型.json')), join(ws, 'cad-models', 'ws_模型.json'))
  const listedInWs = await call('cad_studio_doc', { action: 'list' }, sessionExec)
  ok('doc list reads the workspace dir', samePath(listedInWs.dir, join(ws, 'cad-models')) && listedInWs.items.some((m) => m.name === 'ws_模型'), JSON.stringify({ dir: listedInWs.dir, items: (listedInWs.items || []).map((m) => m.name) }))
  const withoutExec = await call('cad_studio_doc', { action: 'list' })
  ok('doc falls back to the global dir without a session', samePath(withoutExec.dir, GLOBAL_MODELS), String(withoutExec.dir))

  // An explicit modelsDir in the row config still wins over the session.
  const tools2 = new Map()
  const ctx2 = { logger: ctx.logger, effect: (fn) => fn(), get: () => undefined, tools: { register: (d) => { tools2.set(d.name, d); return () => {} } }, webServer: { register: () => () => {} } }
  apply(ctx2, { modelsDir: `${TMPROOT}/cad-studio-explicit`, dataDir: DATA_DIR })
  const explicit = await tools2.get('cad_studio_doc').execute({ action: 'list' }, sessionExec)
  ok('explicit modelsDir beats the session workspace', samePath(explicit.dir, join(TMPROOT, 'cad-studio-explicit')), String(explicit.dir))
}

// ---- 7l. setup: report the binary, and install is a no-op when present --
{
  const check = await call('cad_studio_setup', {})
  ok('setup reports an available binary', check.available === true && /freecadcmd(\.exe)?$/i.test(check.binary), JSON.stringify(check))
  ok('setup reports a version string', /^\d+\.\d+/.test(check.version), check.version)
  ok('setup knows the package manager', typeof check.packageManager === 'string', check.packageManager)
  const again = await call('cad_studio_setup', { action: 'install' })
  ok('install short-circuits when already installed', again.alreadyInstalled === true && again.ok === true, JSON.stringify({ ok: again.ok, ai: again.alreadyInstalled }))
  ok('install does not run the package manager twice', again.installed === false, String(again.installed))

  // ---- issue #2: per-user install is found, and install does not block ----
  {
    const local = mkdtempSync(join(tmpdir(), 'loc-'))
    mkdirSync(join(local, 'Programs', 'FreeCAD 1.1', 'bin'), { recursive: true })
    const dirs = __binSearch.freeCadDirsUnder(join(local, 'Programs'), (...p) => p.join('\\'))
    ok('issue#2: per-user FreeCAD 1.1 install is discovered', dirs.some((d) => /FreeCAD 1\.1/.test(d)), JSON.stringify(dirs))
    const status = await call('cad_studio_setup', { action: 'status' })
    ok('issue#2: setup has a status action', status && typeof status.available === 'boolean', JSON.stringify(status.install))
    const t0 = Date.now()
    const started = await call('cad_studio_setup', { action: 'install' })
    const ms = Date.now() - t0
    ok('issue#2: install returns immediately instead of blocking the loop', ms < 2000, `${ms}ms`)
    ok('issue#2: a present kernel is not reinstalled', started.alreadyInstalled === true && started.started === false, JSON.stringify({ ai: started.alreadyInstalled, st: started.started }))
  }
}

// ---- 7m. field feedback: export accounting, run checks, scene upkeep -----
// Every case here comes from the fish-tank session: a 1.6 KB STEP that
// "exported fine", probe runs filling the model list, no way to measure an
// assembly, and no way to see the old dsh-cad documents at all.
{
  const dir = mkdtempSync(join(tmpdir(), 'cad-harness-fb-'))
  const two = `${dir}/two.step`
  const exported = await call('cad_studio_export', {
    target: two,
    code: 'import Part\nexport_shapes = [Part.makeBox(10,10,10), Part.makeBox(5,5,5, FreeCAD.Vector(100,0,0))]',
  })
  ok('export counts the solids it wrote', exported.ok === true && exported.solids === 2, JSON.stringify({ solids: exported.solids, filtered: exported.filtered }))
  ok('export volume is the written set', near(exported.volume, 1125, 1), String(exported.volume))
  ok('export keeps source volume separate', near(exported.sourceVolume, 1125, 1) && exported.sourceSolids === 2, JSON.stringify({ s: exported.sourceVolume }))

  const kept = await call('cad_studio_export', { target: `${dir}/kept.step`, source: two, minVolume: 200, alsoStl: true })
  ok('minVolume drops the dust', kept.ok === true && kept.solids === 1 && kept.filtered === 1, JSON.stringify({ solids: kept.solids, filtered: kept.filtered }))
  ok('minVolume keeps the big solid', near(kept.volume, 1000, 1), String(kept.volume))
  ok('alsoStl writes a companion file', Boolean(kept.stl?.path) && kept.stl.bytes > 100, JSON.stringify(kept.stl))

  // run: a probe must not become a model row, and a check must catch a shell.
  const scenesBefore = (await call('cad_studio_scene', { action: 'list' })).scenes
  const probe = await call('cad_studio_run', {
    code: 'import Part\nscene = Part.makeBox(30,30,30)',
    title: 'probe must not publish',
    publish: false,
  })
  const scenesAfter = (await call('cad_studio_scene', { action: 'list' })).scenes
  ok('run publish:false leaves the list alone', probe.published === false && scenesAfter === scenesBefore, JSON.stringify({ before: scenesBefore, after: scenesAfter }))

  const shell = `${dir}/shell.step`
  await writeFile(shell, 'ISO-10303-21;\nHEADER;\n', 'utf8')
  const checked = await call('cad_studio_run', {
    code: 'import Part\nprint("noop")',
    check: [two, shell],
    publish: false,
  })
  const files = checked.files ?? []
  ok('run check reports every file', files.length === 2, JSON.stringify(files.map((f) => f.path)))
  ok('run check accepts a real STEP', files[0]?.valid === true && files[0].solids === 2, JSON.stringify(files[0]))
  ok('run check flags a 33-byte shell', files[1]?.valid === false, JSON.stringify(files[1]))

  // scene maintenance
  const published = await call('cad_studio_run', { code: 'import Part\nscene = Part.makeBox(12,12,12)', title: 'upkeep_probe' })
  const renamed = await call('cad_studio_scene', { action: 'rename', id: published.sceneId, title: 'renamed probe' })
  ok('scene rename works', renamed.ok === true && renamed.title === 'renamed probe', JSON.stringify(renamed))
  const dropped = await call('cad_studio_scene', { action: 'delete', id: published.sceneId })
  ok('scene delete works', dropped.ok === true && dropped.removed === published.sceneId, JSON.stringify(dropped))
  const gone = (await call('cad_studio_scene', { action: 'list' })).items.some((r) => r.id === published.sceneId)
  ok('deleted scene leaves the list', gone === false, '')
  const afterDrop = await call('cad_studio_scene', { action: 'list' })
  ok('deleting the newest scene hands the pointer to the next row',
    afterDrop.latest !== '' && afterDrop.items.some((r) => r.id === afterDrop.latest),
    JSON.stringify({ latest: afterDrop.latest }))

  // assembly measurements: two 20mm cubes, the second offset by 10mm in X
  const cubeA = await call('cad_studio_export', { target: `${dir}/cube.step`, code: 'import Part\nscene = Part.makeBox(20,20,20)' })
  const asm = await call('cad_studio_assembly', {
    parts: [{ name: 'cube', path: cubeA.path }],
    instances: [{ name: 'a', part: 'cube', at: [0, 0, 0] }, { name: 'b', part: 'cube', at: [10, 0, 0] }],
    title: 'measure demo',
    measure: true,
    interference: true,
  })
  ok('assembly measures each instance', asm.measure?.instances?.length === 2 && near(asm.measure.instances[0].volume, 8000, 1), JSON.stringify(asm.measure?.instances?.[0]))
  ok('assembly reports the total volume', near(asm.measure?.totalVolume, 16000, 1), String(asm.measure?.totalVolume))
  ok('assembly finds the overlapping pair', Array.isArray(asm.interference) && asm.interference.length === 1 && near(asm.interference[0].volume, 4000, 5), JSON.stringify(asm.interference))

  // legacy store: read-only, and it must not throw when the store is absent
  const legacy = await call('cad_studio_legacy', { action: 'list' })
  ok('legacy list answers', legacy.ok === true && typeof legacy.documents === 'number', JSON.stringify({ docs: legacy.documents, dir: legacy.dir }))
}

// ---- 7n. second round of reviewer feedback ------------------------------
// A feature model could only reach STEP by re-implementing the emitter; the
// validation lived in FreeCAD and named a step number instead of the row; a
// boolean took one tool; extrude only knew +Z; and a pruned row came back on
// the next publish.
{
  const dir = mkdtempSync(join(tmpdir(), 'cad-harness-fb2-'))
  const model = `fb_特征_${Date.now() % 100000}`
  await call('cad_studio_doc', { action: 'delete', name: model }).catch(() => {})

  const made = await call('cad_studio_doc', {
    action: 'create',
    name: model,
    kind: 'features',
    features: [
      { kind: 'box', size: [160, 100, 12] },
      { kind: 'cut', with: [{ kind: 'cylinder', r: 8, h: 40, at: [40, 50, -10] }, { kind: 'cylinder', r: 8, h: 40, at: [120, 50, -10] }] },
    ],
  })
  ok('a boolean takes a list of tools', made.ok === true && near(made.volume, 160 * 100 * 12 - 2 * Math.PI * 64 * 12, 2), JSON.stringify({ volume: made.volume }))
  ok('feature rebuild reports triangles', typeof made.triangles === 'number' && made.triangles > 0, JSON.stringify({ triangles: made.triangles }))

  const stepFromModel = `${dir}/from-model.step`
  const viaExport = await call('cad_studio_export', { target: stepFromModel, model })
  ok('export accepts a model name', viaExport.ok === true && viaExport.valid === true, JSON.stringify({ bytes: viaExport.bytes, source: viaExport.source }))
  const back = await call('cad_studio_open', { path: stepFromModel })
  ok('the exported STEP carries the same volume', near(back.volume, made.volume, 2), JSON.stringify({ step: back.volume, model: made.volume }))

  const stepFromDoc = `${dir}/from-doc.step`
  const withExport = await call('cad_studio_doc', { action: 'show', name: model, export: stepFromDoc })
  ok('doc export writes the STEP in one call', withExport.exported?.ok === true && withExport.exported.valid === true, JSON.stringify(withExport.exported))

  // validation must name the row, before FreeCAD ever runs
  const rejected = await call('cad_studio_doc', {
    action: 'create',
    name: `${model}_bad`,
    kind: 'features',
    features: [{ kind: 'box', size: [50, 50, 10] }, { kind: 'cut', label: '忘了 with' }],
  })
  const bad = String(rejected.error ?? '')
  ok('a cut without with is rejected early', /f2/.test(bad) && /with/.test(bad), bad.slice(0, 160))
  await call('cad_studio_doc', { action: 'delete', name: `${model}_bad` }).catch(() => {})

  // extrude in an arbitrary direction, from 3D points
  const prism = await call('cad_studio_build', {
    ops: [
      { kind: 'extrude', points: [[0, 0, 0], [40, 0, 0], [0, 30, 0]], dir: [0, 0, 20] },
    ],
    title: 'prism probe',
  })
  ok('extrude honours dir', prism.ok === true && near(prism.volume, 0.5 * 40 * 30 * 20, 1), JSON.stringify({ volume: prism.volume }))

  // a pruned row must stay pruned across the next publish
  const first = await call('cad_studio_run', { code: 'import Part\nscene = Part.makeBox(9,9,9)', title: 'prune_probe_a' })
  await call('cad_studio_scene', { action: 'delete', id: first.sceneId })
  await call('cad_studio_run', { code: 'import Part\nscene = Part.makeBox(8,8,8)', title: 'prune_probe_b' })
  const rows = (await call('cad_studio_scene', { action: 'list' })).items.map((r) => r.id)
  ok('a deleted row is not resurrected by the next publish', rows.includes(first.sceneId) === false, JSON.stringify(rows.slice(0, 4)))

  await call('cad_studio_doc', { action: 'delete', name: model }).catch(() => {})

  // ---- 7o. sub-shape selectors (Phase 2a) --------------------------------
  // A predicate, not a persistent id: OCCT renumbers topology on every rebuild,
  // so "the 4 vertical edges" is the only honest way to say it.
  const sModel = 'harness_选择器'
  await call('cad_studio_doc', { action: 'delete', name: sModel })
  const sRun = async (features, note) => {
    await call('cad_studio_doc', { action: 'delete', name: sModel })
    const made = await call('cad_studio_doc', { action: 'create', name: sModel, kind: 'features', features })
    return { ...made, note }
  }
  const sAll = await sRun([{ kind: 'box', size: [60, 40, 20] }, { kind: 'fillet', r: 2 }])
  const sZ = await sRun([{ kind: 'box', size: [60, 40, 20] }, { kind: 'fillet', r: 2, edges: { axis: 'Z', mode: 'parallel', type: 'line' } }])
  const sOne = await sRun([{ kind: 'box', size: [60, 40, 20] }, { kind: 'fillet', r: 2, edges: { axis: 'Z', mode: 'parallel', pick: 'max', one: true } }])
  ok('fillet on every edge is the widest cut', sAll.volume < sZ.volume && sZ.volume < sOne.volume && sOne.volume < 48000,
    JSON.stringify({ all: sAll.volume, z: sZ.volume, one: sOne.volume }))

  const sMiss = await sRun([{ kind: 'box', size: [60, 40, 20] }, { kind: 'fillet', r: 2, edges: { axis: 'Z', type: 'circle' } }])
  ok('an empty match fails the node, with the spec in the message', sMiss.evaluated === false && /选择器没有选中任何边/.test(JSON.stringify(sMiss.errors)), JSON.stringify(sMiss.errors?.[0]?.message || ''))
  ok('a failed selector keeps the geometry it could build', near(sMiss.volume, 48000, 1), String(sMiss.volume))

  const sAmb = await sRun([{ kind: 'box', size: [60, 40, 20] }, { kind: 'fillet', r: 2, edges: { axis: 'Z', mode: 'parallel', one: true } }])
  ok('one:true rejects an ambiguous match', sAmb.evaluated === false && /要求恰好 1 个/.test(JSON.stringify(sAmb.errors)), JSON.stringify(sAmb.errors?.[0]?.message || ''))

  const sShell = await sRun([
    { kind: 'box', size: [60, 40, 20] },
    { kind: 'shell', t: 2, faces: { axis: 'Z', mode: 'aligned', dir: '+', type: 'plane' } },
  ])
  const sClosed = await sRun([{ kind: 'box', size: [60, 40, 20] }, { kind: 'shell', t: 2 }])
  ok('shell opens exactly the selected face', sShell.volume < sClosed.volume && sShell.volume > 0,
    JSON.stringify({ open: sShell.volume, closed: sClosed.volume }))
  await call('cad_studio_doc', { action: 'delete', name: sModel }).catch(() => {})

  // ---- 7p. incremental recompute (Phase 2) ------------------------------
  // BREP prefixes are content-addressed by the op chain, so an edit only
  // recomputes from the first changed feature onward.
  const iModel = 'harness_增量'
  const iFeats = [{ kind: 'box', size: [120, 80, 16] }, { kind: 'cut', with: { kind: 'cylinder', r: 8, h: 40, at: [30, 30, -5] } }, { kind: 'fillet', r: 2, edges: { axis: 'Z', mode: 'parallel' } }]
  await call('cad_studio_doc', { action: 'delete', name: iModel })
  const i0 = await call('cad_studio_doc', { action: 'create', name: iModel, kind: 'features', features: iFeats })
  ok('a fresh build computes every step', i0.cached === 0 && i0.computed === 3, JSON.stringify({ cached: i0.cached, computed: i0.computed }))

  const iNoop = await call('cad_studio_edit', { model: iModel, action: 'update', id: 'f1', feature: { params: { size: [120, 80, 16] } } })
  ok('an unchanged rebuild does not run the kernel', iNoop.revalidated === true && iNoop.computed === 0 && near(iNoop.volume, i0.volume, 0.001),
    JSON.stringify({ revalidated: iNoop.revalidated, computed: iNoop.computed }))

  const iLast = await call('cad_studio_edit', { model: iModel, action: 'update', id: 'f3', feature: { params: { r: 4 } } })
  ok('editing the last feature resumes from a 2-step prefix', iLast.cached === 2 && iLast.computed === 1 && iLast.volume < i0.volume,
    JSON.stringify({ cached: iLast.cached, computed: iLast.computed, before: i0.volume, after: iLast.volume }))

  const iFirst = await call('cad_studio_edit', { model: iModel, action: 'update', id: 'f1', feature: { params: { size: [140, 80, 16] } } })
  ok('editing the first feature recomputes everything', iFirst.cached === 0 && iFirst.computed === 3 && iFirst.volume > iLast.volume,
    JSON.stringify({ cached: iFirst.cached, computed: iFirst.computed }))

  const iHash = await call('cad_studio_doc', { action: 'show', name: iModel })
  ok('the doc remembers the chain hash for the next no-op', typeof iHash.stats?.hash === 'string' && iHash.stats.hash.length === 16, String(iHash.stats?.hash))
  const iAgain = await call('cad_studio_edit', { model: iModel, action: 'update', id: 'f1', feature: { params: { size: [140, 80, 16] } } })
  ok('suppressing nothing still short-circuits', iAgain.revalidated === true, JSON.stringify({ revalidated: iAgain.revalidated }))
  await call('cad_studio_doc', { action: 'delete', name: iModel }).catch(() => {})

  // ---- 7o1. five declared joint kinds --------------------------------------
  {
    const mkPart = async (name, size) => {
      // The feature tool returns the run result; the export path is the one we
      // asked for (it writes it through writeShapeFile).
      await call('cad_studio_build', { ops: [{ kind: 'box', size }], title: name, export: `${dir}/joint-${name}.step` })
      return `${dir}/joint-${name}.step`
    }
    const base = await mkPart('jbase', [80, 60, 10])
    const arm = await mkPart('jarm', [20, 20, 60])
    const asm = await call('cad_studio_assembly', {
      parts: [{ id: 'base', name: 'base', path: base }, { id: 'arm', name: 'arm', path: arm }],
      instances: [{ name: 'base', part: 'base', at: [0, 0, 0] }, { name: 'arm', part: 'arm', at: [30, 0, 10] }],
      title: 'harness_关节',
      joints: [
        { id: 'cyl', instance: 'arm', type: 'cylindrical', axis: [0, 0, 1], value: 45 },
        { id: 'pl', instance: 'base', type: 'planar', axis: [1, 0, 0], value: 5 },
      ],
    })
    ok('cylindrical and planar joints are accepted', asm.ok === true && asm.joints === 2, `${asm.joints} joints ${asm.error || ''}`.trim())
    const rows = await call('cad_studio_joint', { action: 'list', assembly: asm.assembly })
    const cyl = (rows.joints || []).find((j) => j.id === 'cyl')
    ok('cylindrical is listed with its own type', cyl && cyl.type === 'cylindrical', JSON.stringify(cyl))
    const driven = await call('cad_studio_drive', { assembly: asm.assembly, joint: 'cyl', value: 90 })
    ok('a cylindrical joint drives its rotation', driven.ok === true, String(driven.error || ''))
    const badKind = await call('cad_studio_joint', { action: 'set', assembly: asm.assembly, joint: 'x', instance: 'arm', type: 'screw' })
    ok('an unknown joint kind is bad-input before Python with allowed', badKind.ok === false && badKind.code === 'bad-input'
      && Array.isArray(badKind.allowed) && badKind.allowed.includes('revolute'), JSON.stringify(badKind).slice(0, 140))
  }

  // ---- 7o2. vars + expressions, and the three extra joint kinds ----------
  {
    const m = 'harness_表达式'
    await call('cad_studio_doc', { action: 'delete', name: m })
    const mk = (w) => [{ kind: 'box', size: ['w', 'd', 't'] }, { kind: 'cut', with: { kind: 'cylinder', r: 'w/10', h: 't*3', at: ['w/2', 'd/2', '-t'] } }]
    const c1 = await call('cad_studio_doc', { action: 'create', name: m, kind: 'features', vars: { w: 100, d: 80, t: 10 }, features: mk(100) })
    const c2 = await call('cad_studio_doc', { action: 'update', name: m, vars: { w: 200 } })
    const shown = await call('cad_studio_doc', { action: 'show', name: m })
    // 160000 − π·20²·10 = 147433.63
    ok('expressions over vars build geometry', c1.evaluated === true && near(c1.volume, 76858.41, 1), String(c1.volume))
    ok('changing a var moves every dependent dimension', near(c2.volume, 147433.63, 1), String(c2.volume))
    ok('the document keeps its vars', shown.vars && shown.vars.w === 200 && shown.vars.d === 80, JSON.stringify(shown.vars))
    const bad = await call('cad_studio_edit', { model: m, action: 'add', feature: { kind: 'box', size: ['nope', 1, 1] } })
    ok('an undefined var never silently becomes 0', bad.ok === false && /size|变量/.test(String(bad.error)), String(bad.error).slice(0, 70))
    const hostile = await call('cad_studio_edit', { model: m, action: 'add', feature: { kind: 'box', size: ['__import__("os")', 1, 1] } })
    ok('a non-arithmetic string is rejected, never evaluated', hostile.ok === false, String(hostile.error).slice(0, 60))
    await call('cad_studio_doc', { action: 'delete', name: m })
  }

  // ---- 7p. at.ref: a feature anchored to a face follows that face ----------
  {
    const m = 'harness_锚定'
    const feats = (t) => [
      { kind: 'box', size: [100, 80, t] },
      { kind: 'fuse', with: { kind: 'cylinder', r: 10, h: 12, at: { ref: { axis: 'Z', mode: 'aligned', dir: '+', type: 'plane' }, offset: [0, 0, -6] } } },
    ]
    await call('cad_studio_doc', { action: 'delete', name: m })
    const thin = await call('cad_studio_doc', { action: 'create', name: m, kind: 'features', features: feats(16) })
    await call('cad_studio_doc', { action: 'update', name: m, features: feats(30) })
    const thick = await call('cad_studio_doc', { action: 'show', name: m })
    const grew = thick.stats?.volume - thin.volume
    // 100×80×14 thicker plate = 112000 mm³ extra; the boss rides along.
    ok('at.ref follows the face it names', near(grew, 112000, 5), `${thin.volume} → ${thick.stats?.volume} (Δ${Math.round(grew)})`)
    ok('graph marks the anchored node', Boolean(thick.graph?.nodes?.some((n) => n.anchored)), JSON.stringify(thick.graph?.nodes?.map((n) => n.anchored)))
    ok('graph exposes the evaluation chain', (thick.graph?.nodes || []).every((n) => Array.isArray(n.dependsOn)), JSON.stringify(thick.graph?.nodes?.[1]?.dependsOn))
    const miss = await call('cad_studio_edit', { model: m, action: 'add', feature: { kind: 'cut', with: { kind: 'cylinder', r: 4, h: 8, at: { ref: { axis: 'Z', type: 'circle' } } } } })
    ok('a selector that matches nothing fails loudly', miss.evaluated === false && /没有选中任何面/.test(JSON.stringify(miss.errors || [])), JSON.stringify(miss.errors?.[0]?.message || '').slice(0, 80))
    await call('cad_studio_doc', { action: 'delete', name: m })
  }

  // ---- 7q. install-and-run: the doctor must answer "why can't I use this?" --
  const doc = await call('cad_studio_doctor', {})
  ok('doctor reports a ready or a fixed-able state', typeof doc.ready === 'boolean', JSON.stringify(doc.ready))
  ok('doctor lists the kernel check first', Array.isArray(doc.checks) && /内核|FreeCAD/.test(doc.checks[0]), JSON.stringify(doc.checks.slice(0, 2)))
  ok('doctor exposes per-capability flags', doc.capabilities && typeof doc.capabilities.modeling === 'boolean' && typeof doc.capabilities.drawing === 'boolean', JSON.stringify(doc.capabilities))
  ok('a check that fails always carries a fix', (doc.checks || []).every((c) => !/^FAIL/.test(c) || /—/.test(c)), JSON.stringify(doc.checks))
}

// ---- undo journal: documents and assembly joints ------------------------
{
  const model = 'harness_建撤'
  await call('cad_studio_doc', { action: 'delete', name: model }).catch(() => {})
  const made = await call('cad_studio_doc', { action: 'create', name: model, kind: 'features', features: [{ kind: 'box', label: '板', size: [50, 40, 10] }] })
  ok('journal: create ok', made.ok === true, JSON.stringify(made).slice(0, 120))
  const undone = await call('cad_studio_undo', { scope: 'auto' })
  ok('journal: undo removes a new model', undone.ok === true && undone.scope === 'doc', JSON.stringify(undone).slice(0, 140))
  const gone = await call('cad_studio_doc', { action: 'show', name: model })
  ok('journal: model is gone after undo', gone.ok === false, JSON.stringify(gone).slice(0, 120))
  const redone = await call('cad_studio_redo', { scope: 'auto' })
  const back = await call('cad_studio_doc', { action: 'show', name: model })
  ok('journal: redo brings it back', redone.ok === true && back.ok === true, `redo=${redone.ok} back=${back.ok}`)
  await call('cad_studio_doc', { action: 'delete', name: model }).catch(() => {})
}

{
  const model = 'harness_删撤'
  await call('cad_studio_doc', { action: 'delete', name: model }).catch(() => {})
  await call('cad_studio_doc', { action: 'create', name: model, kind: 'features', features: [{ kind: 'box', label: '板', size: [40, 30, 8] }] })
  const del = await call('cad_studio_doc', { action: 'delete', name: model })
  const undone = await call('cad_studio_undo', { scope: 'auto' })
  const back = await call('cad_studio_doc', { action: 'show', name: model })
  ok('journal: undo restores a deleted model', del.ok === true && undone.ok === true && back.ok === true, `del=${del.ok} undo=${undone.ok} back=${back.ok}`)
  await call('cad_studio_doc', { action: 'delete', name: model }).catch(() => {})
}

{
  const jdir = mkdtempSync(join(tmpdir(), 'cad-harness-journal-'))
  const jstep = `${jdir}/post.step`
  await call('cad_studio_export', { target: jstep, code: 'import Part\nscene = Part.makeBox(20, 20, 100, FreeCAD.Vector(0, 0, 0))' })
  const asm = await call('cad_studio_assembly', {
    parts: [{ name: 'post', path: jstep }],
    instances: [{ name: 'left', part: 'post', at: [0, 0, 0] }, { name: 'right', part: 'post', at: [120, 0, 0] }],
    joints: [{ id: 'j1', instance: 'right', type: 'revolute', axis: [0, 0, 1], origin: [120, 0, 0], min: -90, max: 90, value: 20 }],
  })
  const rm = await call('cad_studio_joint', { assembly: asm.assembly, action: 'remove', joint: 'j1' })
  const undone = await call('cad_studio_undo', { scope: 'assembly' })
  const after = await call('cad_studio_joint', { assembly: asm.assembly, action: 'list' })
  ok('journal: undo restores a removed joint', asm.ok === true && rm.ok === true && undone.ok === true && Array.isArray(after.joints) && after.joints.length === 1, `asm=${asm.ok} err=${asm.error ?? ''} rm=${rm.ok} undo=${undone.ok} joints=${after.joints?.length}`)
}


// ---- 7r. sketches: geometry + constraints, solved by FreeCAD -----------
{
  const rect = (w, h) => ({
    geometry: [
      { id: 'g1', type: 'line', p1: [0, 0, 0], p2: [50, 0, 0] },
      { id: 'g2', type: 'line', p1: [50, 0, 0], p2: [50, 30, 0] },
      { id: 'g3', type: 'line', p1: [50, 30, 0], p2: [0, 30, 0] },
      { id: 'g4', type: 'line', p1: [0, 30, 0], p2: [0, 0, 0] },
    ],
    constraints: [
      { id: 'c1', type: 'coincident', a: 'g1', pa: 2, b: 'g2', pb: 1 },
      { id: 'c2', type: 'coincident', a: 'g2', pa: 2, b: 'g3', pb: 1 },
      { id: 'c3', type: 'coincident', a: 'g3', pa: 2, b: 'g4', pb: 1 },
      { id: 'c4', type: 'coincident', a: 'g4', pa: 2, b: 'g1', pb: 1 },
      { id: 'c5', type: 'horizontal', a: 'g1' }, { id: 'c6', type: 'vertical', a: 'g2' },
      { id: 'c7', type: 'horizontal', a: 'g3' }, { id: 'c8', type: 'vertical', a: 'g4' },
      { id: 'd1', type: 'distance', a: 'g1', pa: 1, b: 'g1', pb: 2, value: w },
      { id: 'd2', type: 'distance', a: 'g2', pa: 1, b: 'g2', pb: 2, value: h },
    ],
  })
  const box = await call('cad_studio_build', { ops: [{ kind: 'extrude', sketch: 'S1', h: 10 }], sketches: { S1: rect(80, 40) } })
  ok('sketch: a constrained rectangle extrudes to w*h*h', box.ok === true && near(box.volume ?? 0, 32000, 1), `ok=${box.ok} volume=${Math.round(box.volume ?? 0)} err=${box.error ?? ''}`)
  const wide = await call('cad_studio_build', { ops: [{ kind: 'extrude', sketch: 'S1', h: 10 }], sketches: { S1: rect(120, 40) } })
  ok('sketch: changing one dimension drives the shape', wide.ok === true && near(wide.volume ?? 0, 48000, 1), `volume=${Math.round(wide.volume ?? 0)}`)
  const clash = rect(80, 40)
  clash.constraints.push({ id: 'd3', type: 'distance', a: 'g1', pa: 1, b: 'g1', pb: 2, value: 20 })
  const bad = await call('cad_studio_build', { ops: [{ kind: 'extrude', sketch: 'S1', h: 10 }], sketches: { S1: clash } })
  ok('sketch: contradictory dimensions fail loudly', bad.ok === false && /conflict|failed/i.test(String(bad.error ?? '')), String(bad.error ?? '').slice(0, 120))
}

// ---- 7s. sketches drive revolve too -------------------------------------
{
  const ring = {
    geometry: [
      { id: 'g1', type: 'line', p1: [20, 0, 0], p2: [30, 0, 0] },
      { id: 'g2', type: 'line', p1: [30, 0, 0], p2: [30, 10, 0] },
      { id: 'g3', type: 'line', p1: [30, 10, 0], p2: [20, 10, 0] },
      { id: 'g4', type: 'line', p1: [20, 10, 0], p2: [20, 0, 0] },
    ],
    constraints: [
      { id: 'c1', type: 'coincident', a: 'g1', pa: 2, b: 'g2', pb: 1 },
      { id: 'c2', type: 'coincident', a: 'g2', pa: 2, b: 'g3', pb: 1 },
      { id: 'c3', type: 'coincident', a: 'g3', pa: 2, b: 'g4', pb: 1 },
      { id: 'c4', type: 'coincident', a: 'g4', pa: 2, b: 'g1', pb: 1 },
      { id: 'c5', type: 'horizontal', a: 'g1' }, { id: 'c6', type: 'vertical', a: 'g2' },
      { id: 'c7', type: 'horizontal', a: 'g3' }, { id: 'c8', type: 'vertical', a: 'g4' },
    ],
  }
  // Profile 10x10 centred at x=25, revolved about the in-plane Y axis:
  // area 100 x 2*pi*r(25) = 15707.96 mm3 (measured on 0.20.2).
  const made = await call('cad_studio_build', { ops: [{ kind: 'revolve', sketch: 'R1', origin: [0, 0, 0], axis: 'Y', angle: 360 }], sketches: { R1: ring } })
  ok('sketch: revolve about an in-plane axis yields a solid', made.ok === true && near(made.volume ?? 0, 15707.96, 1), `ok=${made.ok} vol=${made.volume} err=${String(made.error ?? '').slice(0, 80)}`)

  const perp = await call('cad_studio_build', { ops: [{ kind: 'revolve', sketch: 'R1', origin: [0, 0, 0], axis: 'Z', angle: 360 }], sketches: { R1: ring } })
  ok('sketch: perpendicular axis is refused instead of silently giving 0 mm3', perp.ok === false && /零体积|零厚度|平面内/.test(String(perp.error ?? '')), `ok=${perp.ok} err=${String(perp.error ?? '').slice(0, 100)}`)

  const noAxis = await call('cad_studio_build', { ops: [{ kind: 'revolve', sketch: 'R1', angle: 360 }], sketches: { R1: ring } })
  ok('sketch: revolve demands an explicit axis', noAxis.ok === false && /显式给 axis/.test(String(noAxis.error ?? '')), `ok=${noAxis.ok} err=${String(noAxis.error ?? '').slice(0, 90)}`)
}

// ---- 7t. standard holes -------------------------------------------------
{
  const plate = { ops: [{ kind: 'box', size: [60, 40, 20] },
    { kind: 'cut', with: { kind: 'hole', d: 10, at: [30, 20, 20] } }] }
  const thru = await call('cad_studio_build', plate)
  // 48000 - pi*25*20 = 46429.20
  ok('hole: simple through hole subtracts a cylinder', thru.ok === true && near(thru.volume ?? 0, 46429.2, 1), `vol=${Math.round((thru.volume ?? 0) * 100) / 100} err=${thru.error ?? ''}`)

  const cb = { ops: [{ kind: 'box', size: [60, 40, 20] },
    { kind: 'cut', with: { kind: 'hole', d: 10, type: 'counterbore', cb_d: 16, cb_depth: 6, at: [30, 20, 20] } }] }
  const cbore = await call('cad_studio_build', cb)
  // 46429.20 - pi*(64-25)*6 = 45694.07
  ok('hole: counterbore adds the wider seat', cbore.ok === true && near(cbore.volume ?? 0, 45694.07, 2), `vol=${Math.round((cbore.volume ?? 0) * 100) / 100} err=${cbore.error ?? ''}`)

  const bad = await call('cad_studio_build', { ops: [{ kind: 'box', size: [10, 10, 10] }, { kind: 'cut', with: { kind: 'hole', at: [5, 5, 10] } }] })
  {
    const text = JSON.stringify(bad.errors ?? bad.error ?? '')
    ok('hole: missing diameter is refused with a readable message', (bad.ok === false || (bad.errors ?? []).length > 0) && /hole|直径|图元/.test(text), `ok=${bad.ok} errors=${text.slice(0, 120)}`)
  }
}

// ---- 7u. mass from density ----------------------------------------------
{
  const massDir = mkdtempSync(join(tmpdir(), 'cad-harness-mass-'))
  const path = join(massDir, 'mass.step')
  await call('cad_studio_build', { ops: [{ kind: 'box', size: [60, 40, 20] }], export: path })
  const m = await call('cad_studio_measure', { source: path, density: 2.7 })
  // 48000 mm3 = 48 cm3, x2.7 g/cm3 = 129.6 g
  ok('measure: density turns volume into grams', m.ok === true && near(m.mass_g ?? 0, 129.6, 0.01), `mass=${m.mass_g} vol=${m.volume}`)
  const noRho = await call('cad_studio_measure', { source: path })
  ok('measure: no density means no mass field', noRho.mass_g === undefined, `mass=${noRho.mass_g}`)
}

// ---- 7v. cross-section -------------------------------------------------
{
  const secDir = mkdtempSync(join(tmpdir(), 'cad-harness-sec-'))
  const blk = join(secDir, 'blk.step')
  await call('cad_studio_build', { ops: [{ kind: 'box', size: [60, 40, 20] }], export: blk })
  const svg = join(secDir, 'cut.svg')
  const mid = await call('cad_studio_section', { source: blk, axis: 'Z', at: 10, target: svg })
  ok('section: area and perimeter of a 60x40 box', mid.ok === true && near(mid.area ?? 0, 2400, 0.5) && near(mid.perimeter ?? 0, 200, 0.5), `area=${mid.area} per=${mid.perimeter}`)
  ok('section: writes an SVG outline', mid.ok === true && existsSync(svg) && readFileSync(svg, 'utf8').includes('<svg'), `svg=${mid.svg}`)

  const dxf = join(secDir, 'cut.dxf')
  const asDxf = await call('cad_studio_section', { source: blk, axis: 'Z', at: 10, target: dxf })
  ok('section: writes DXF when the target ends with .dxf', asDxf.ok === true && existsSync(dxf) && readFileSync(dxf, 'utf8').includes('SECTION'), `dxf=${asDxf.dxf} bytes=${existsSync(dxf) ? readFileSync(dxf).length : 0}`)

  const miss = await call('cad_studio_section', { source: blk, axis: 'Z', at: 500 })
  ok('section: a plane outside the solid yields zero loops', miss.ok === true && miss.loops === 0 && miss.area === 0, `loops=${miss.loops} area=${miss.area}`)
}

// ---- 7w. rename / duplicate ---------------------------------------------
{
  const base = `harness_改名_${process.pid}`
  const copy = `${base}_副本`
  const next = `${base}_新`
  for (const n of [base, copy, next]) { try { await call('cad_studio_doc', { action: 'delete', name: n }) } catch {} }
  const made = await call('cad_studio_doc', { action: 'create', name: base, kind: 'features', features: [{ kind: 'box', size: [40, 30, 20] }] })
  ok('doc rename: baseline model builds', made.ok === true && near(made.volume ?? 0, 24000, 1), `vol=${made.volume}`)

  const dup = await call('cad_studio_doc', { action: 'duplicate', name: base, to: copy })
  ok('doc duplicate: copy builds its own scene with the same volume', dup.ok === true && dup.copiedFrom === base && near(dup.volume ?? 0, 24000, 1), JSON.stringify(dup).slice(0, 160))

  const ren = await call('cad_studio_doc', { action: 'rename', name: base, to: next })
  ok('doc rename: renames in place', ren.ok === true && ren.renamed === true && ren.to === next, JSON.stringify(ren).slice(0, 140))

  const list = await call('cad_studio_doc', { action: 'list' })
  const names = (list.items ?? []).map((i) => i.name)
  ok('doc rename: list shows the new name only', names.includes(next) && !names.includes(base), names.join(','))

  const back = await call('cad_studio_undo', { scope: 'auto' })
  const afterUndo = (await call('cad_studio_doc', { action: 'list' })).items.map((i) => i.name)
  ok('doc rename: undo brings the old name back', back.ok === true && afterUndo.includes(base) && !afterUndo.includes(next), JSON.stringify(back).slice(0, 120))

  for (const n of [base, copy, next]) { try { await call('cad_studio_doc', { action: 'delete', name: n }) } catch {} }
}

// ---- 7w2. groove by composition (cut + revolved profile) ----------------
{
  // A groove is not a separate op: cut a revolved profile out of a body. This
  // pins the composition so a revolve regression cannot hide behind it.
  const ring = {
    geometry: [
      { id: 'g1', type: 'line', p1: [20, 0, 0], p2: [32, 0, 0] },
      { id: 'g2', type: 'line', p1: [32, 0, 0], p2: [32, 12, 0] },
      { id: 'g3', type: 'line', p1: [32, 12, 0], p2: [20, 12, 0] },
      { id: 'g4', type: 'line', p1: [20, 12, 0], p2: [20, 0, 0] },
    ],
    constraints: [
      { id: 'c1', type: 'coincident', a: 'g1', pa: 2, b: 'g2', pb: 1 },
      { id: 'c2', type: 'coincident', a: 'g2', pa: 2, b: 'g3', pb: 1 },
      { id: 'c3', type: 'coincident', a: 'g3', pa: 2, b: 'g4', pb: 1 },
      { id: 'c4', type: 'coincident', a: 'g4', pa: 2, b: 'g1', pb: 1 },
      { id: 'c5', type: 'horizontal', a: 'g1' }, { id: 'c6', type: 'vertical', a: 'g2' },
      { id: 'c7', type: 'horizontal', a: 'g3' }, { id: 'c8', type: 'vertical', a: 'g4' },
    ],
  }
  const g = await call('cad_studio_build', {
    ops: [
      { kind: 'cylinder', r: 30, h: 40 },
      { kind: 'cut', with: { kind: 'revolve', sketch: 'G1', axis: 'Y', origin: [0, 0, 20], angle: 360 } },
    ],
    sketches: { G1: ring },
  })
  ok('groove: cutting a revolved profile removes material and stays valid', g.ok === true && (g.volume ?? 0) > 0 && (g.volume ?? 0) < Math.PI * 900 * 40, `ok=${g.ok} vol=${g.volume} err=${String(g.error ?? '').slice(0, 80)}`)
}

// ---- 7x. geometry self-check --------------------------------------------
{
  const chkDir = mkdtempSync(join(tmpdir(), 'cad-harness-chk-'))
  const boxPath = join(chkDir, 'box.step')
  await call('cad_studio_build', { ops: [{ kind: 'box', size: [60, 40, 20] }], export: boxPath })
  const good = await call('cad_studio_check', { source: boxPath })
  ok('check: a clean box reports no problems', good.ok === true && (good.problems ?? []).length === 0 && near(good.volume ?? 0, 48000, 1), `ok=${good.ok} vol=${good.volume} p=${JSON.stringify(good.problems ?? []).slice(0, 120)}`)

  // A lone face is a shape that opens fine but is not a solid: the check has to
  // say so instead of letting it go to the printer.
  const faceCode = "export_shapes = [Part.Face(Part.makePolygon([Vector(0,0,0), Vector(10,0,0), Vector(10,10,0), Vector(0,10,0), Vector(0,0,0)]))]"
  const face = await call('cad_studio_check', { code: faceCode })
  const faceText = (face.problems ?? []).join(' | ')
  ok('check: a lone face is flagged as not a solid', face.ok === false && /没有实体/.test(faceText), `ok=${face.ok} p=${faceText.slice(0, 140)}`)
}

// ---- 7y. mesh repair / decimate -----------------------------------------
{
  const mDir = mkdtempSync(join(tmpdir(), 'cad-harness-mesh-'))
  const src = join(mDir, 'box.step')
  await call('cad_studio_build', { ops: [{ kind: 'box', size: [60, 40, 20] }], export: src })
  const stl = join(mDir, 'box.stl')
  const m = await call('cad_studio_mesh', { source: src, target: stl })
  ok('mesh: box meshes to 12 facets and writes an STL', m.ok === true && m.facets === 12 && existsSync(stl) && (m.bytes ?? 0) > 0, `facets=${m.facets} pts=${m.points} bytes=${m.bytes}`)

  const small = join(mDir, 'small.stl')
  const d = await call('cad_studio_mesh', { source: src, target: small, targetSize: 6 })
  ok('mesh: targetSize decimates instead of ignoring the budget', d.ok === true && (d.facets ?? 99) <= 12 && d.decimated === true, `facets=${d.facets} dec=${d.decimated}`)
}

// ---- 7z. sketches in documents, loft, sweep ------------------------------
{
  const rectSketch = (w, h) => ({
    geometry: [
      { id: 'g1', type: 'line', p1: [0, 0, 0], p2: [w, 0, 0] },
      { id: 'g2', type: 'line', p1: [w, 0, 0], p2: [w, h, 0] },
      { id: 'g3', type: 'line', p1: [w, h, 0], p2: [0, h, 0] },
      { id: 'g4', type: 'line', p1: [0, h, 0], p2: [0, 0, 0] },
    ],
    constraints: [
      { id: 'c1', type: 'coincident', a: 'g1', pa: 2, b: 'g2', pb: 1 },
      { id: 'c2', type: 'coincident', a: 'g2', pa: 2, b: 'g3', pb: 1 },
      { id: 'c3', type: 'coincident', a: 'g3', pa: 2, b: 'g4', pb: 1 },
      { id: 'c4', type: 'coincident', a: 'g4', pa: 2, b: 'g1', pb: 1 },
      { id: 'c5', type: 'horizontal', a: 'g1' }, { id: 'c6', type: 'vertical', a: 'g2' },
      { id: 'c7', type: 'horizontal', a: 'g3' }, { id: 'c8', type: 'vertical', a: 'g4' },
    ],
  })
  const skName = `harness_草图_${process.pid}`
  try { await call('cad_studio_doc', { action: 'delete', name: skName }) } catch {}
  const made = await call('cad_studio_doc', {
    action: 'create', name: skName, kind: 'features',
    sketches: { S1: rectSketch(80, 40) },
    features: [{ kind: 'extrude', sketch: 'S1', h: 10 }],
  })
  ok('document sketches: a stored sketch drives extrude', made.ok === true && near(made.volume ?? 0, 32000, 1), `ok=${made.ok} vol=${made.volume} err=${String(made.error ?? '').slice(0, 90)}`)

  const wider = await call('cad_studio_doc', { action: 'update', name: skName, sketches: { S1: rectSketch(120, 40) } })
  ok('document sketches: editing the sketch rebuilds the model', wider.ok === true && near(wider.volume ?? 0, 48000, 1), `ok=${wider.ok} vol=${wider.volume} err=${String(wider.error ?? '').slice(0, 90)}`)

  const lofted = await call('cad_studio_build', {
    ops: [{ kind: 'loft', sections: [{ sketch: 'A' }, { sketch: 'B', at: [0, 0, 40] }] }],
    sketches: { A: rectSketch(20, 20), B: rectSketch(20, 20) },
  })
  ok('loft: two sections 40 mm apart give a prism', lofted.ok === true && near(lofted.volume ?? 0, 16000, 2), `ok=${lofted.ok} vol=${lofted.volume} err=${String(lofted.error ?? '').slice(0, 90)}`)

  const swept = await call('cad_studio_build', {
    ops: [{ kind: 'sweep', sketch: 'A', path: [[0, 0, 0], [0, 0, 30], [0, 30, 30], [0, 30, 60]] }],
    sketches: { A: rectSketch(20, 20) },
  })
  // 400 mm2 profile along ~90 mm of path: corner rounding eats a few percent.
  ok('sweep: a sketch profile follows the path', swept.ok === true && (swept.volume ?? 0) > 30000 && (swept.volume ?? 0) < 36000, `ok=${swept.ok} vol=${swept.volume} err=${String(swept.error ?? '').slice(0, 90)}`)

  try { await call('cad_studio_doc', { action: 'delete', name: skName }) } catch {}
}

// ---- 7aa. equal / angle sketch constraints -------------------------------
{
  const pin = (id, pa, v) => ({ id, type: 'distance_x', a: 'g1', pa, value: v })
  const square = {
    geometry: [
      { id: 'g1', type: 'line', p1: [0, 0, 0], p2: [80, 0, 0] },
      { id: 'g2', type: 'line', p1: [80, 0, 0], p2: [80, 40, 0] },
      { id: 'g3', type: 'line', p1: [80, 40, 0], p2: [0, 40, 0] },
      { id: 'g4', type: 'line', p1: [0, 40, 0], p2: [0, 0, 0] },
    ],
    constraints: [
      { id: 'c1', type: 'coincident', a: 'g1', pa: 2, b: 'g2', pb: 1 },
      { id: 'c2', type: 'coincident', a: 'g2', pa: 2, b: 'g3', pb: 1 },
      { id: 'c3', type: 'coincident', a: 'g3', pa: 2, b: 'g4', pb: 1 },
      { id: 'c4', type: 'coincident', a: 'g4', pa: 2, b: 'g1', pb: 1 },
      { id: 'c5', type: 'horizontal', a: 'g1' }, { id: 'c6', type: 'vertical', a: 'g2' },
      { id: 'c7', type: 'horizontal', a: 'g3' }, { id: 'c8', type: 'vertical', a: 'g4' },
      // g1 is pinned to x=0..50; equal(g1,g2) then forces the height to 50 too.
      { id: 'c9', type: 'equal', a: 'g1', b: 'g2' },
      pin('c10', 1, 0), pin('c11', 2, 50),
    ],
  }
  const eq = await call('cad_studio_build', { ops: [{ kind: 'extrude', sketch: 'E1', h: 10 }], sketches: { E1: square } })
  ok('sketch equal: equal(g1,g2) plus a pinned side gives 50x50x10', eq.ok === true && near(eq.volume ?? 0, 25000, 1), `ok=${eq.ok} vol=${eq.volume} err=${String(eq.error ?? '').slice(0, 90)}`)

  const tri = {
    geometry: [
      { id: 'g1', type: 'line', p1: [0, 0, 0], p2: [80, 0, 0] },
      { id: 'g2', type: 'line', p1: [80, 0, 0], p2: [40, 60, 0] },
      { id: 'g3', type: 'line', p1: [40, 60, 0], p2: [0, 0, 0] },
    ],
    constraints: [
      { id: 't1', type: 'coincident', a: 'g1', pa: 2, b: 'g2', pb: 1 },
      { id: 't2', type: 'coincident', a: 'g2', pa: 2, b: 'g3', pb: 1 },
      { id: 't3', type: 'coincident', a: 'g3', pa: 2, b: 'g1', pb: 1 },
      { id: 't4', type: 'horizontal', a: 'g1' },
      // 60 deg is documented in degrees; the emitter converts and then re-measures
      // the angle after solve, so a silent "solved but wrong" would fail here.
      { id: 't5', type: 'angle', a: 'g1', b: 'g2', value: 60 },
      pin('t6', 1, 0), pin('t7', 2, 80),
    ],
  }
  const ang = await call('cad_studio_build', { ops: [{ kind: 'extrude', sketch: 'T1', h: 10 }], sketches: { T1: tri } })
  ok('sketch angle: 60 deg constraint solves and passes its own re-measure', ang.ok === true && (ang.volume ?? 0) > 0, `ok=${ang.ok} vol=${ang.volume} err=${String(ang.error ?? '').slice(0, 100)}`)
}

// ---- 7aa. a second process must not wipe the rows it never loaded --------
{
  const { execFileSync } = await import('node:child_process')
  const worker = join(HERE, 'scene-worker.mjs')
  const before = await call('cad_studio_scene', { action: 'list' })
  const rowsOf = (out) => out.items || out.rows || []
  const beforeCount = rowsOf(before).length
  const beforeNewest = rowsOf(before)[0]?.id ?? ''
  const raw = execFileSync(process.execPath, [worker, 'merge'], { encoding: 'utf8', env: { ...process.env, CAD_STUDIO_DATA_DIR: DATA_DIR } })
  const published = JSON.parse(raw.trim().split('\n').pop() || '{}')
  // The union happens when this process persists: a publish must carry the
  // worker's row along instead of overwriting the file with memory's view.
  const mine = await call('cad_studio_run', { code: 'import Part\nscene = Part.makeSphere(4)', title: 'after worker' })
  const after = await call('cad_studio_scene', { action: 'list' })
  const rows = rowsOf(after)
  const ids = rows.map((r) => r.id)
  ok('persist: a second process publishing one scene keeps the earlier rows',
    published.ok === true && mine.ok === true && rows.length >= Math.min(beforeCount + 2, 30)
      && ids.includes(published.sceneId) && ids.includes(mine.sceneId),
    `before=${beforeCount} after=${rows.length} worker=${published.sceneId}(in=${ids.includes(published.sceneId)}) mine=${mine.sceneId}(in=${ids.includes(mine.sceneId)}) head=${ids.slice(0,4).join(',')}`)
}

// ---- 7ab. the journal survives a restart ---------------------------------
{
  const { execFileSync } = await import('node:child_process')
  const worker = join(HERE, 'journal-worker.mjs')
  const stamp = Date.now().toString(36)
  const name = `jr_${stamp}`
  const runWorker = (mode) => {
    const raw = execFileSync(process.execPath, [worker, mode, name], { encoding: 'utf8', env: { ...process.env, CAD_STUDIO_DATA_DIR: DATA_DIR } })
    const line = raw.trim().split('\n').pop() || '{}'
    return JSON.parse(line)
  }
  const pluginDataDir = DATA_DIR
  const seeded = runWorker('seed')
  ok('journal: a document create writes a replayable journal entry', seeded.ok === true, `seed=${JSON.stringify(seeded)}`)
  let entries = []
  try {
    const raw = JSON.parse(readFileSync(`${pluginDataDir}/journal.json`, 'utf8'))
    entries = Array.isArray(raw.entries) ? raw.entries : []
  } catch { entries = [] }
  ok('journal: journal.json holds the doc-create record', entries.some((e) => e.record && e.record.op === 'doc-create' && e.record.model === name), `entries=${entries.map((e) => e.record && e.record.op).join(',')}`)
  // A second process has no in-memory stack: only the file can make undo work.
  const undone = runWorker('undo')
  ok('journal: undo still works in a fresh process (restored from disk)', undone.ok === true && String(undone.undone || '').includes(name), `undo=${JSON.stringify(undone)}`)
  ok('journal: undoing the restored create removed the model file', !existsSync(join(GLOBAL_MODELS, `${name}.json`)), 'dir=/workspace/cad-models')
}

// ---- 7k. mates: 装配约束求解 -------------------------------------------
{
  const dir = tmpdir()
  const part = `${dir}/mate_box.step`
  const madePart = await call('cad_studio_export', { target: part, code: 'scene = Part.makeBox(20, 20, 20)' })
  ok('mate: 20 mm cube exported', madePart.ok === true, JSON.stringify({ bytes: madePart.bytes }))
  const asm = await call('cad_studio_assembly', {
    parts: [{ name: 'cube', path: part }],
    instances: [
      { name: 'base', part: 'cube', at: [0, 0, 0] },
      { name: 'a', part: 'cube', at: [50, 7, 3] },
      { name: 'b', part: 'cube', at: [0, 0, 40] },
    ],
    title: 'harness_mates',
  })
  ok('mate: three instances published', asm.ok === true && asm.instances === 3, JSON.stringify({ ok: asm.ok }))
  const box = (centre) => centre.map((c) => Math.round(c * 1000) / 1000)

  // concentric: `a` must end up on the base cube's axis (centre x=y=10), axial
  // distance 30 above it (base centre z=10 → a centre z=40).
  const con = await call('cad_studio_mate', {
    assembly: asm.assembly, a: 'a', b: 'base', type: 'concentric', axis: [0, 0, 1], offset: 30,
  })
  ok('mate: concentric accepted', con.ok === true, JSON.stringify(con).slice(0, 200))
  let scene = await loadSceneGeom(con.sceneId)
  const centreOf = (name) => {
    const inst = scene.instances.find((i) => i.name === name)
    const part = scene.parts.find((p) => p.id === inst.part)
    const v = part.verts
    const mn = [Infinity, Infinity, Infinity]; const mx = [-Infinity, -Infinity, -Infinity]
    for (let i = 0; i + 2 < v.length; i += 3) {
      for (let k = 0; k < 3; k += 1) { if (v[i + k] < mn[k]) mn[k] = v[i + k]; if (v[i + k] > mx[k]) mx[k] = v[i + k] }
    }
    const m = inst.rot // row-major
    const t = inst.translate
    // AABB of the rotated box: transform the 8 corners.
    const bmn = [Infinity, Infinity, Infinity]; const bmx = [-Infinity, -Infinity, -Infinity]
    for (let i = 0; i < 8; i += 1) {
      const p = [i & 1 ? mx[0] : mn[0], i & 2 ? mx[1] : mn[1], i & 4 ? mx[2] : mn[2]]
      const w = [m[0] * p[0] + m[1] * p[1] + m[2] * p[2] + t[0], m[3] * p[0] + m[4] * p[1] + m[5] * p[2] + t[1], m[6] * p[0] + m[7] * p[1] + m[8] * p[2] + t[2]]
      for (let k = 0; k < 3; k += 1) { if (w[k] < bmn[k]) bmn[k] = w[k]; if (w[k] > bmx[k]) bmx[k] = w[k] }
    }
    return { mn: bmn, mx: bmx, c: bmn.map((v2, k) => (v2 + bmx[k]) / 2) }
  }
  const ca = centreOf('a'); const cbase = centreOf('base')
  ok('mate: 同心后 a 与 base 轴心对齐（x=y=10）', near(ca.c[0], 10, 1e-6) && near(ca.c[1], 10, 1e-6), JSON.stringify(ca.c))
  ok('mate: 同心 offset=30 让 a 的中心落在 base 中心上方 30', near(ca.c[2] - cbase.c[2], 30, 1e-6), JSON.stringify([ca.c[2], cbase.c[2]]))

  // distance: put `b` beside the base, 5 mm gap along +X.
  const dst = await call('cad_studio_mate', { assembly: asm.assembly, a: 'b', b: 'base', type: 'distance', axis: [1, 0, 0], offset: 5 })
  ok('mate: distance accepted', dst.ok === true, JSON.stringify(dst).slice(0, 200))
  scene = await loadSceneGeom(dst.sceneId)
  const cb = centreOf('b')
  ok('mate: distance 5 后 b 与 base 沿 X 的间隙是 5', near(cb.mn[0] - cbase.mx[0], 5, 1e-6), JSON.stringify([cb.mn[0], cbase.mx[0]]))

  ok('mate: list 返回两条约束', Array.isArray(dst.mates) && dst.mates.length === 2, JSON.stringify(dst.mates))
  const rm = await call('cad_studio_mate', { assembly: asm.assembly, action: 'remove', id: 'mate-1' })
  ok('mate: remove 后只剩一条', rm.ok === true && rm.mates.length === 1, JSON.stringify(rm.mates))
  const bad = await call('cad_studio_mate', { assembly: asm.assembly, a: 'a', b: 'nope', type: 'concentric' })
  ok('mate: 未知实例被拒绝', bad.ok === false && /没有这个实例/.test(String(bad.error)), String(bad.error))
  const badFlush = await call('cad_studio_mate', { assembly: asm.assembly, a: 'a', b: 'base', type: 'flush', offset: 3 })
  ok('mate: flush 带 offset 被拒绝（要留缝用 distance）', badFlush.ok === false && /flush/.test(String(badFlush.error)), String(badFlush.error))
}

// ---- 7l. appearance: 外观随模型保存 -------------------------------------
{
  const dir = tmpdir()
  const part = `${dir}/look_box.step`
  await call('cad_studio_export', { target: part, code: 'scene = Part.makeBox(10, 10, 10)' })
  const asm = await call('cad_studio_assembly', {
    parts: [{ name: 'cube', path: part }],
    instances: [{ name: 'base', part: 'cube', at: [0, 0, 0] }],
    title: 'harness_look',
  })
  const docKey = `asm:${asm.assembly}`
  const res = await hit('/cad-studio/appearance', '127.0.0.1:3180', {
    docKey,
    look: {
      visibility: { base: false, junk: 'yes' },
      overrides: { inst: { base: '#FF8800' }, part: { cube: 'red' } },
      opacities: { base: 0.42, bad: 'x' },
      wireframes: { base: true },
    },
  })
  const saved = JSON.parse(res.body)
  ok('appearance: 保存成功并回读归一化结果', res.status === 200 && saved.ok === true, res.body.slice(0, 200))
  ok('appearance: 颜色小写化、非法值被丢弃',
    saved.appearance.overrides.inst.base === '#ff8800' && !('cube' in saved.appearance.overrides.part)
    && saved.appearance.visibility.base === false && !('junk' in saved.appearance.visibility)
    && saved.appearance.opacities.base === 0.42 && !('bad' in saved.appearance.opacities),
    JSON.stringify(saved.appearance))
  // The scene file itself must carry it: a reload fetches /scene/<id>, not /state.
  const scene = await loadSceneGeom(asm.sceneId)
  ok('appearance: 场景文件里带着保存的外观', scene.docKey === docKey && scene.appearance && scene.appearance.overrides.inst.base === '#ff8800', JSON.stringify(scene.appearance))
  // A republish of the same model keeps the look: it is keyed by the model, not
  // by the scene id that changes on every rebuild.
  const again = await call('cad_studio_assembly', {
    parts: [{ name: 'cube', path: part }],
    instances: [{ name: 'base', part: 'cube', at: [5, 0, 0] }],
    title: 'harness_look',
    assembly: asm.assembly,
  })
  const scene2 = await loadSceneGeom(again.sceneId)
  ok('appearance: 重新发布同一模型仍带着外观', scene2.appearance && scene2.appearance.wireframes.base === true, JSON.stringify(scene2.appearance))
  const empty = await hit('/cad-studio/appearance', '127.0.0.1:3180', { look: {} })
  ok('appearance: 缺 docKey 被拒', empty.status === 400, String(empty.status))
  // 0.43.2: the panel used to post its compact snapshot keys ({v,o,a,w}). The
  // host must accept both spellings — a compact-only payload used to normalize
  // to an empty look, so every opacity/colour edit was wiped on the next open.
  const compact = await hit('/cad-studio/appearance', '127.0.0.1:3180', {
    docKey,
    look: { v: { base: false }, o: { inst: { base: '#00AAFF' } }, a: { base: 0.3 }, w: { base: true } },
  })
  const compactSaved = JSON.parse(compact.body)
  ok('appearance: 紧凑键 {v,o,a,w} 与长键等价',
    compact.status === 200
    && compactSaved.appearance.visibility.base === false
    && compactSaved.appearance.overrides.inst.base === '#00aaff'
    && compactSaved.appearance.opacities.base === 0.3
    && compactSaved.appearance.wireframes.base === true,
    JSON.stringify(compactSaved.appearance))
  const afterCompact = await loadSceneGeom(asm.sceneId)
  ok('appearance: 紧凑键写进去后场景里读得回同一份',
    Boolean(afterCompact.appearance) && afterCompact.appearance.opacities.base === 0.3
    && afterCompact.appearance.overrides.inst.base === '#00aaff',
    JSON.stringify(afterCompact.appearance))
}

// ---- 7m. dependencies: list the source files, relink a moved one ---------
{
  const dir = mkdtempSync(join(tmpdir(), 'cad-harness-deps-'))
  const src = `${dir}/orig.step`
  const moved = `${dir}/moved.step`
  await call('cad_studio_export', { target: src, code: 'scene = Part.makeBox(20, 20, 20)' })
  const asm = await call('cad_studio_assembly', {
    parts: [{ name: 'blk', path: src }],
    instances: [{ name: 'one', part: 'blk', at: [0, 0, 0] }],
    title: 'harness_deps',
  })
  const list = await call('cad_studio_deps', { assembly: asm.assembly })
  ok('deps: 列出该模型的来源文件', list.ok === true && list.models.length === 1 && list.models[0].assembly === asm.assembly
    && list.models[0].files[0].part === 'blk' && list.models[0].files[0].exists === true && list.models[0].missingParts.length === 0,
    JSON.stringify(list.models?.[0]?.files))
  ok('deps: 记录实例到哪里去用', list.models[0].files[0].instances?.includes('one') === true, JSON.stringify(list.models?.[0]?.files[0]?.instances))
  // A moved file is what breaks a rebuild; relink repoints it and rebuilds in
  // place, so the assembly keeps its id.
  copyFileSync(src, moved)
  rmSync(src)
  const broken = await call('cad_studio_deps', { assembly: asm.assembly })
  ok('deps: 文件被移走后能看出来', broken.models[0].missingParts?.includes('blk') === true && broken.missing === 1, JSON.stringify(broken.models[0].missingParts))
  const bad = await call('cad_studio_deps', { action: 'relink', assembly: asm.assembly, part: 'blk', path: `${dir}/nope.step` })
  ok('deps: relink 到不存在的文件被拒', bad.ok === false && /不存在/.test(bad.error ?? ''), String(bad.error))
  const out = await call('cad_studio_deps', { action: 'relink', assembly: asm.assembly, part: 'blk', path: moved })
  ok('deps: relink 重新读到文件并原地重建', out.ok === true && out.assembly === asm.assembly && out.to === moved && out.partVolume === 8000,
    JSON.stringify({ ok: out.ok, vol: out.partVolume, err: out.error }))
  const after = await call('cad_studio_deps', { assembly: asm.assembly })
  ok('deps: relink 后不再缺文件', after.missing === 0 && after.models[0].files[0].path === moved, JSON.stringify(after.models[0].files[0]))
  // The panel route reports the same thing as the tool.
  const route = JSON.parse((await hit('/cad-studio/deps')).body)
  ok('deps: /deps 路由与工具一致', route.ok === true && route.models.some((m) => m.assembly === asm.assembly && m.missingParts.length === 0), JSON.stringify(route.models?.length))
}

// ---- 7o. draft: extruded wall leans by the requested angle ---------------
{
  const rect = (w, h) => ({
    geometry: [
      { id: 'g1', type: 'line', p1: [0, 0, 0], p2: [50, 0, 0] },
      { id: 'g2', type: 'line', p1: [50, 0, 0], p2: [50, 30, 0] },
      { id: 'g3', type: 'line', p1: [50, 30, 0], p2: [0, 30, 0] },
      { id: 'g4', type: 'line', p1: [0, 30, 0], p2: [0, 0, 0] },
    ],
    constraints: [
      { id: 'c1', type: 'coincident', a: 'g1', pa: 2, b: 'g2', pb: 1 },
      { id: 'c2', type: 'coincident', a: 'g2', pa: 2, b: 'g3', pb: 1 },
      { id: 'c3', type: 'coincident', a: 'g3', pa: 2, b: 'g4', pb: 1 },
      { id: 'c4', type: 'coincident', a: 'g4', pa: 2, b: 'g1', pb: 1 },
      { id: 'c5', type: 'horizontal', a: 'g1' }, { id: 'c6', type: 'vertical', a: 'g2' },
      { id: 'c7', type: 'horizontal', a: 'g3' }, { id: 'c8', type: 'vertical', a: 'g4' },
      { id: 'd1', type: 'distance', a: 'g1', pa: 1, b: 'g1', pb: 2, value: w },
      { id: 'd2', type: 'distance', a: 'g2', pa: 1, b: 'g2', pb: 2, value: h },
    ],
  })
  const drafted = await call('cad_studio_build', {
    ops: [{ kind: 'extrude', sketch: 'S1', h: 20, draft: 3 }], sketches: { S1: rect(60, 40) },
  })
  // 60x40 shrinks to (60-2d)x(40-2d) with d = 20*tan(3deg) = 1.0478.
  const d = 20 * Math.tan((3 * Math.PI) / 180)
  const a1 = (60 - 2 * d) * (40 - 2 * d)
  const want = (20 * (2400 + a1 + Math.sqrt(2400 * a1))) / 3
  ok('draft: 拔模挤出体积符合截锥公式', drafted.ok === true && near(drafted.volume ?? 0, want, 2),
    `ok=${drafted.ok} got=${Math.round(drafted.volume ?? 0)} want=${Math.round(want)} err=${String(drafted.error ?? '').slice(0, 90)}`)
  const straight = await call('cad_studio_build', {
    ops: [{ kind: 'extrude', sketch: 'S1', h: 20 }], sketches: { S1: rect(60, 40) },
  })
  ok('draft: 不给角度时仍是直壁', near(straight.volume ?? 0, 48000, 1), String(Math.round(straight.volume ?? 0)))
  const tooMuch = await call('cad_studio_build', {
    ops: [{ kind: 'extrude', sketch: 'S1', h: 20, draft: 60 }], sketches: { S1: rect(60, 40) },
  })
  ok('draft: 缩到没有面积时大声失败', tooMuch.ok === false, String(tooMuch.error ?? '').slice(0, 90))
}

// ---- 7n. unfold: flat net of a plate, holes included --------------------
{
  const dir = mkdtempSync(join(tmpdir(), 'cad-harness-unfold-'))
  const dxf = `${dir}/net.dxf`
  const svg = `${dir}/net.svg`
  const box = await call('cad_studio_unfold', { code: 'scene = Part.makeBox(60, 40, 20)', target: dxf })
  ok('unfold: 六个面全部摊平，面积与模型一致',
    box.ok === true && box.unfolded === 6 && near(box.areaModel, 8800, 0.5) && near(box.areaFlat, 8800, 5),
    JSON.stringify({ flat: box.areaFlat, model: box.areaModel, n: box.unfolded }))
  ok('unfold: 写出 DXF', box.target === dxf && box.bytes > 500, `${box.bytes} bytes`)
  // A bracket: the hole must come along as its own outline, or the blank is wrong.
  const holed = await call('cad_studio_unfold', {
    code: 'scene = Part.makeBox(40, 30, 2).cut(Part.makeCylinder(6, 10, FreeCAD.Vector(20, 15, -4)))',
    target: svg,
  })
  ok('unfold: 板件带孔也能摊开', holed.ok === true && holed.unfolded === 6, JSON.stringify({ n: holed.unfolded, err: holed.error }))
  ok('unfold: SVG 里有孔的轮廓', holed.bytes > 200 && holed.target === svg, `${holed.bytes} bytes`)
  const png = readFileSync(svg, 'utf8')
  ok('unfold: SVG 是闭合多边形', (png.match(/<polygon/g) || []).length >= 7, String((png.match(/<polygon/g) || []).length))
  const tube = await call('cad_studio_unfold', { code: 'scene = Part.makeCylinder(10, 30)' })
  ok('unfold: 曲面如实报告跳过，而不是瞎编', tube.curvedSkipped === 1, JSON.stringify({ skipped: tube.curvedSkipped }))
}

// ---- 7c. sheet: 正式图纸（图框 + 三视图 + 尺寸） ----------------------
{
  const target = join(tmpdir(), 'sheet_box.svg')
  const sheet = await call('cad_studio_sheet', {
    target,
    code: 'scene = Part.makeBox(60, 40, 20)\n__out = {}',
    size: 'A3',
    title: '箱体',
  })
  ok('sheet: 60x40x20 → A3 at 2:1', sheet.ok === true && sheet.sheet_mm[0] === 420 && sheet.scale === 2, JSON.stringify(sheet).slice(0, 240))
  const dims = Object.fromEntries((sheet.dimensions || []).map((d) => [d.view, [d.width_mm, d.height_mm]]))
  ok('sheet: 前视 60x20 / 俯视 60x40 / 左视 40x20',
    dims.front && dims.front[0] === 60 && dims.front[1] === 20 && dims.top[1] === 40 && dims.right[1] === 20,
    JSON.stringify(dims))
  // Drawn size = model size x scale. A rotated or unscaled view passes the
  // numbers above but fails here — this is the regression that made the first
  // version come out turned 90 degrees.
  const svg = readFileSync(target, 'utf8')
  const boxes = (sheet.layout || []).map((l) => ({ x: l.x, y: l.y, w: l.w, h: l.h }))
  const want = [[120, 40], [120, 80], [80, 40]]
  ok('sheet: 画出来的三个视图正好是 尺寸×比例（不是转过 90° 的）',
    boxes.length === 3 && want.every((w, i) => near(boxes[i].w, w[0], 0.5) && near(boxes[i].h, w[1], 0.5)),
    JSON.stringify(boxes))
  // Orientation is one matrix per view: front must rotate the fragment upright
  // (matrix(0 -1 1 0)), never mirror it (det > 0 for all three).
  const mats = [...svg.matchAll(/matrix\(([-\d. ]+)\)/g)].map((m) => m[1].trim().split(/\s+/).map(Number))
  ok('sheet: 每个视图一个矩阵、且都不镜像', mats.length === 3 && mats.every(([a, b, c, d]) => a * d - b * c > 0), JSON.stringify(mats))
  const tbTop = 297 - 10 - 40
  ok('sheet: 视图都落在图框内、不压标题栏',
    boxes.every((b) => b.x >= 10 && b.y >= 10 && b.x + b.w <= 410 && b.y + b.h <= tbTop + 0.5),
    JSON.stringify({ tbTop, boxes }))
  ok('sheet: 视图名与尺寸标注都在', ['主视图', '俯视图', '右视图'].every((t) => svg.includes(t)) && svg.includes('比例 2:1'), 'labels')
  // first-angle: the top view sits under the front view (ISO convention).
  ok('sheet: 第一角法把俯视图放在主视图下方', boxes[1].y > boxes[0].y, JSON.stringify(boxes.map((b) => b.y)))
  ok('sheet: 换 A4 就换图幅', (await call('cad_studio_sheet', { target: join(tmpdir(), 'sheet_a4.svg'), code: 'scene = Part.makeBox(30, 20, 10)\n__out = {}', size: 'A4' })).sheet_mm[0] === 297, 'A4=297 wide')
}

// ---- 8. change ledger: the panel's edits reach the agent ----------------
{
  const name = 'harness-ledger'
  // The ledger test asserts revisions from 1, so start from no document at all
  // (an earlier run in the same models directory would leave one behind).
  try { await call('cad_studio_doc', { action: 'delete', name }) } catch (e) { /* not there */ }
  await call('cad_studio_doc', {
    action: 'create',
    kind: 'features',
    name,
    features: [{ kind: 'box', label: '底座', size: [60, 40, 20] }],
  })
  const rows0 = await call('cad_studio_changes', { model: name })
  ok('ledger: create is recorded as 会话', rows0.ok === true && rows0.rows.length === 1 && rows0.rows[0].by === '会话',
    JSON.stringify(rows0.rows))
  ok('ledger: revision starts at 1', rows0.rev === 1, String(rows0.rev))

  // A human edits through the panel route — same function, different door.
  const base = await call('cad_studio_edit', { model: name, action: 'list' })
  const baseId = base.features[0].id
  const panel = await post('/cad-studio/feature', {
    model: name,
    action: 'update',
    id: baseId,
    feature: { kind: 'box', params: { size: [80, 40, 20] } },
  })
  const panelBody = JSON.parse(panel.body)
  ok('ledger: panel route edits the model', panelBody.ok === true && near(panelBody.volume, 64000, 1), JSON.stringify({ ok: panelBody.ok, v: panelBody.volume }))

  const rows1 = await call('cad_studio_changes', { model: name })
  ok('ledger: panel edit is recorded as 面板', rows1.rows.length === 2 && rows1.rows[1].by === '面板' && /update/.test(rows1.rows[1].detail),
    JSON.stringify(rows1.rows))

  // The agent's next read carries the digest, then the cursor moves: one
  // delivery, not a permanent nag.
  const shown = await call('cad_studio_doc', { action: 'show', name })
  ok('ledger: next agent read is told what the human changed',
    shown.changes && shown.changes.pending === 1 && shown.changes.rows[0].by === '面板' && /先看清楚再动/.test(shown.changes.hint ?? ''),
    JSON.stringify(shown.changes))
  const again = await call('cad_studio_doc', { action: 'show', name })
  ok('ledger: the digest is delivered once, not every call', again.changes && again.changes.pending === 0,
    JSON.stringify(again.changes))

  // --- write guard: the human's edit reaches the agent BEFORE its write ---
  const rev1 = (await call('cad_studio_changes', { model: name })).rev
  const panelEdit = await post('/cad-studio/feature', {
    model: name, action: 'update', id: baseId, feature: { kind: 'box', params: { size: [80, 40, 30] } },
  })
  const panelVolume = JSON.parse(panelEdit.body).volume
  const rev2 = (await call('cad_studio_changes', { model: name })).rev
  ok('guard: the panel edit bumped the revision', rev2 > rev1, JSON.stringify({ rev1, rev2 }))

  const refused = await call('cad_studio_edit', {
    model: name, action: 'update', id: baseId, feature: { kind: 'box', params: { size: [50, 40, 20] } },
  })
  ok('guard: an unconfirmed write is refused instead of overwriting the human',
    refused.ok === false && refused.needsReview === true && refused.conflict && refused.conflict.rev === rev2 && refused.conflict.rows.length === 1,
    JSON.stringify(refused).slice(0, 400))
  const untouched = await call('cad_studio_edit', { model: name, action: 'list' })
  ok('guard: the refusal wrote nothing - the human geometry is still there',
    near(untouched.stats.volume, panelVolume, 1), JSON.stringify({ want: panelVolume, got: untouched.stats.volume }))

  const allowed = await call('cad_studio_edit', {
    model: name, action: 'update', ifRev: rev2, id: baseId, feature: { kind: 'box', params: { size: [50, 40, 20] } },
  })
  ok('guard: ifRev=<the revision just seen> lets the write through',
    allowed.ok === true && near(allowed.volume, 40000, 1), JSON.stringify({ ok: allowed.ok, v: allowed.volume }))
  ok('guard: the accepted overwrite is reported back', Array.isArray(allowed.overwrote) && allowed.overwrote.length === 1,
    JSON.stringify(allowed.overwrote))

  // force is the escape hatch: same write, no second look.
  await post('/cad-studio/feature', {
    model: name, action: 'update', id: baseId, feature: { kind: 'box', params: { size: [90, 40, 20] } },
  })
  const forced = await call('cad_studio_edit', {
    model: name, action: 'update', force: true, id: baseId, feature: { kind: 'box', params: { size: [70, 40, 20] } },
  })
  ok('guard: force=true skips the review and says what it replaced',
    forced.ok === true && near(forced.volume, 56000, 1) && Array.isArray(forced.overwrote) && forced.overwrote.length >= 1,
    JSON.stringify({ ok: forced.ok, v: forced.volume, n: (forced.overwrote || []).length }))

  // A panel write is never blocked: the human is the authority here.
  const panelAgain = JSON.parse((await post('/cad-studio/feature', {
    model: name, action: 'update', id: baseId, feature: { kind: 'box', params: { size: [60, 40, 20] } },
  })).body)
  ok('guard: panel writes are never blocked by the agent pending edit',
    panelAgain.ok === true && near(panelAgain.volume, 48000, 1), JSON.stringify({ ok: panelAgain.ok, v: panelAgain.volume }))
}

// ---- 8. fish-tank feedback (2026-11-26) ----------------------------------
{
  // ① A fuse chain leaves coplanar seams: same volume, 3-6x the faces and bytes.
  //    export now merges them by default and reports the numbers either way.
  const seam = [
    'import Part',
    'a = Part.makeBox(60,40,20)',
    'b = Part.makeBox(60,40,20); b.translate(Vector(60,0,0))',
    'scene = a.fuse(b)',
  ].join('\n')
  const raw = await call('cad_studio_export', { code: seam, target: `${TMPROOT}/harness_seam_raw.step`, unify: false })
  const uni = await call('cad_studio_export', { code: seam, target: `${TMPROOT}/harness_seam_uni.step` })
  ok('export: unify merges coplanar seams', uni.ok === true && raw.ok === true && uni.faces < raw.faces,
    JSON.stringify({ raw: raw.faces, uni: uni.faces }))
  ok('export: volume is identical, so faces are the only tell',
    near(raw.volume, uni.volume, 0.001) && near(uni.volume, 96000, 1), JSON.stringify({ raw: raw.volume, uni: uni.volume }))
  ok('export: unify also shrinks the file', uni.bytes < raw.bytes, JSON.stringify({ raw: raw.bytes, uni: uni.bytes }))
  ok('export: reports faces/shells and a geometry fingerprint',
    uni.solids === 1 && uni.faces > 0 && uni.shells > 0 && uni.fingerprint && uni.fingerprint.faces === uni.faces &&
      uni.fingerprint.solids === uni.solids && near(uni.fingerprint.volume, uni.volume, 0.001),
    JSON.stringify(uni.fingerprint))

  // ① doc side: a script model publishes merged topology too, and reports it.
  const seamDoc = 'harness_裂面'
  const seamScript = ['import Part','a = Part.makeBox(60,40,20)','b = Part.makeBox(60,40,20); b.translate(Vector(60,0,0))','scene = a.fuse(b)'].join('\n')
  const seamCreated = await call('cad_studio_doc', { action: 'create', name: seamDoc, script: seamScript })
  ok('doc: a script model publishes merged faces (not the raw fuse topology)',
    seamCreated.ok === true && seamCreated.faces === 6 && near(seamCreated.volume, 96000, 1),
    JSON.stringify({ faces: seamCreated.faces, v: seamCreated.volume }))
  const seamExport = await call('cad_studio_export', { model: seamDoc, target: `${TMPROOT}/harness_seam_model.step` })
  ok('export: a document export reports solids/faces/fingerprint as well',
    seamExport.ok === true && seamExport.faces === 6 && seamExport.fingerprint && seamExport.fingerprint.faces === 6,
    JSON.stringify({ faces: seamExport.faces, fp: seamExport.fingerprint }))
  await call('cad_studio_doc', { action: 'delete', name: seamDoc })

  // ④ env must count what the scene list counts, not what this process happens
  //    to hold in memory (0 after a restart).
  const envNow = await call('cad_studio_env')
  const listNow = await call('cad_studio_scene', { action: 'list' })
  ok('env: scenes/latest agree with the scene list',
    envNow.scenes === listNow.scenes && envNow.latest === (listNow.latest || ''),
    JSON.stringify({ env: envNow.scenes, list: listNow.scenes, envLatest: envNow.latest, listLatest: listNow.latest }))
  ok('scene: list flags 0-geometry shells as stale', Array.isArray(listNow.stale), JSON.stringify(listNow.stale))

  // ⑨ A refit leaves a dozen rows; deleting them one call at a time is the bug.
  const p1 = await call('cad_studio_run', { code: 'scene = Part.makeBox(10,10,10)', title: 'harness-probe-a' })
  const p2 = await call('cad_studio_run', { code: 'scene = Part.makeBox(10,10,12)', title: 'harness-probe-b' })
  const batch = await call('cad_studio_scene', { action: 'delete', ids: [p1.sceneId, p2.sceneId] })
  ok('scene: ids deletes several rows in one call', batch.ok === true && batch.removed.length === 2,
    JSON.stringify({ removed: batch.removed, failed: batch.failed }))

  // ⑤ A STEP on disk could not become a document; now it can, and the path is
  //    kept in params so updates/exports keep working.
  await call('cad_studio_export', { code: 'import Part\nscene = Part.makeBox(30,20,10)', target: `${TMPROOT}/harness_import.step` })
  const imported = await call('cad_studio_doc', { action: 'create', name: 'harness_导入件', from: `${TMPROOT}/harness_import.step` })
  ok('doc: create from a STEP file builds an import document',
    imported.ok === true && near(imported.volume, 6000, 1), JSON.stringify({ ok: imported.ok, v: imported.volume }))
  const impShown = await call('cad_studio_doc', { action: 'show', name: 'harness_导入件' })
  ok('doc: the import keeps its source path in params',
    impShown.ok === true && impShown.params && samePath(impShown.params.source, join(TMPROOT, 'harness_import.step')),
    JSON.stringify(impShown.params))
  const missingFrom = await call('cad_studio_doc', { action: 'create', name: 'harness_缺文件', from: `${TMPROOT}/definitely-not-here.step` })
  ok('doc: a missing import source is refused', missingFrom.ok === false && /找不到要导入的文件/.test(String(missingFrom.error)),
    JSON.stringify(missingFrom.error))
  await call('cad_studio_doc', { action: 'delete', name: 'harness_导入件' })

  // ⑧ A features document used to report triangles:null in the model list.
  const feat = 'harness_面数'
  await call('cad_studio_doc', { action: 'create', name: feat, kind: 'features', features: [{ kind: 'box', size: [20, 20, 20] }] })
  const featList = await call('cad_studio_doc', { action: 'list' })
  const featRow = (featList.items || []).find((r) => r.name === feat)
  ok('doc: list reports triangles for a features model (falls back to its scene row)',
    Boolean(featRow) && typeof featRow.triangles === 'number' && featRow.triangles > 0, JSON.stringify(featRow))
  await call('cad_studio_doc', { action: 'delete', name: feat })
}

// ---- 8b. assembly identity: a title rebuilds in place, shells can be pruned --
{
  const dir = mkdtempSync(join(tmpdir(), 'cad-harness-asm-'))
  const src = `${dir}/blk.step`
  await call('cad_studio_export', { target: src, code: 'scene = Part.makeBox(10, 10, 10)' })
  const first = await call('cad_studio_assembly', {
    parts: [{ name: 'blk', path: src }],
    instances: [{ name: 'one', part: 'blk', at: [0, 0, 0] }],
    assembly: 'harness_身份',
  })
  // The reported bug: re-running a build by title silently minted asm-11 next
  // to asm-8/asm-9 instead of refreshing the one on screen.
  const again = await call('cad_studio_assembly', {
    parts: [{ name: 'blk', path: src }],
    instances: [{ name: 'one', part: 'blk', at: [20, 0, 0] }],
    assembly: 'harness_身份',
  })
  ok('assembly: re-running by title rebuilds that record instead of minting a new one',
    again.ok === true && again.assembly === first.assembly && again.reused === true,
    JSON.stringify({ first: first.assembly, again: again.assembly, reused: again.reused }))
  const listed = await call('cad_studio_deps', { action: 'list', assembly: first.assembly })
  ok('assembly: one record survives the rebuild', listed.ok === true && listed.models.length === 1,
    JSON.stringify(listed.models.map((m) => m.assembly)))
  const copy = await call('cad_studio_assembly', {
    parts: [{ name: 'blk', path: src }],
    instances: [{ name: 'one', part: 'blk', at: [40, 0, 0] }],
    assembly: 'new',
    title: 'harness_身份副本',
  })
  ok('assembly: assembly:"new" still mints a second record',
    copy.ok === true && copy.assembly !== first.assembly, JSON.stringify({ copy: copy.assembly, first: first.assembly }))

  // Drift: the file moves on after the build; the listing has to say so.
  await new Promise((r) => setTimeout(r, 1200))
  await call('cad_studio_export', { target: src, code: 'scene = Part.makeBox(20, 10, 10)', overwrite: true })
  const drift = await call('cad_studio_deps', { action: 'list', assembly: first.assembly })
  ok('deps: a part file newer than the build shows up as changed',
    drift.ok === true && drift.changed >= 1 && drift.models[0].changedParts.includes('blk'),
    JSON.stringify({ changed: drift.changed, parts: drift.models[0].changedParts }))

  // Shells: deleting the scene used to leave a record nothing could remove.
  await call('cad_studio_scene', { action: 'delete', id: copy.sceneId })
  const pruned = await call('cad_studio_deps', { action: 'prune' })
  ok('deps: prune forgets records whose scene is gone', pruned.ok === true && pruned.removed.includes(copy.assembly),
    JSON.stringify(pruned.removed))
  const afterPrune = await call('cad_studio_deps', { action: 'list' })
  ok('deps: the pruned record is gone, the live one stays',
    afterPrune.models.some((m) => m.assembly === first.assembly) && !afterPrune.models.some((m) => m.assembly === copy.assembly),
    JSON.stringify(afterPrune.models.map((m) => m.assembly)))
  const dropped = await call('cad_studio_deps', { action: 'delete', assembly: first.assembly })
  ok('deps: delete forgets one record but leaves its scene',
    dropped.ok === true && dropped.removed === first.assembly, JSON.stringify(dropped))

  // Live follow: the panel sees drift, a person clicks rebuild, or the model
  // opts into watching and rebuilds itself. Nothing swaps a scene silently
  // unless follow was asked for.
  const live = await call('cad_studio_assembly', {
    parts: [{ name: 'blk', path: src }],
    instances: [{ name: 'one', part: 'blk', at: [0, 0, 0] }],
    assembly: 'harness_跟随',
    follow: false,
  })
  await new Promise((r) => setTimeout(r, 1200))
  await call('cad_studio_export', { target: src, code: 'scene = Part.makeBox(12, 10, 10)', overwrite: true })
  const drifted = await call('cad_studio_deps', { action: 'list', assembly: live.assembly })
  ok('deps: the panel can see which part moved on',
    drifted.ok === true && drifted.models[0].changedParts.includes('blk'), JSON.stringify(drifted.models[0].changedParts))
  const rebuilt = await hit('/cad-studio/drift', '127.0.0.1:3180', { assembly: live.assembly, action: 'rebuild' })
  const rebuiltOut = JSON.parse(rebuilt.body)
  ok('drift: rebuild re-reads the files and republishes the same assembly',
    rebuilt.status === 200 && rebuiltOut.ok === true && Boolean(rebuiltOut.sceneId), rebuilt.body.slice(0, 200))
  const afterBuild = await call('cad_studio_deps', { action: 'list', assembly: live.assembly })
  ok('drift: a rebuild clears the changed marks', (afterBuild.models[0].changedParts || []).length === 0,
    JSON.stringify(afterBuild.models[0].changedParts))
  const followed = await call('cad_studio_deps', { action: 'follow', assembly: live.assembly })
  ok('deps: follow turns the watcher on', followed.ok === true && followed.follow === true, JSON.stringify(followed))
  await new Promise((r) => setTimeout(r, 1200))
  await call('cad_studio_export', { target: src, code: 'scene = Part.makeBox(14, 10, 10)' })
  let autoOut = null
  for (let i = 0; i < 24; i++) {
    await new Promise((r) => setTimeout(r, 500))
    autoOut = await call('cad_studio_deps', { action: 'list', assembly: live.assembly })
    if (!(autoOut.models[0].changedParts || []).length) break
  }
  ok('deps: follow rebuilds by itself when a part file changes',
    Boolean(autoOut) && (autoOut.models[0].changedParts || []).length === 0,
    JSON.stringify(autoOut?.models?.[0]?.changedParts))
  await call('cad_studio_deps', { action: 'unfollow', assembly: live.assembly })
  await call('cad_studio_deps', { action: 'delete', assembly: live.assembly })
}

// ---- 8c. the docs drive: folders + the document browser -----------------
{
  // Folders are metadata over a flat models dir: creating one must never move a
  // file, and moving a document must never lose its history or its scene.
  const name = 'drive_doc'
  await call('cad_studio_doc', { action: 'delete', name }).catch(() => {})

  const born = await call('cad_studio_doc', { action: 'create', name, kind: 'features', folder: '鱼缸/背滤', features: [{ kind: 'box', size: [20, 10, 4] }] })
  ok('drive: create with a folder keeps the geometry intact', born.ok === true && born.volume === 800, JSON.stringify({ ok: born.ok, volume: born.volume }))

  const docs = JSON.parse((await hit('/cad-studio/docs')).body)
  ok('drive: /docs lists the model under its folder', docs.ok === true && (docs.folders || []).includes('鱼缸/背滤') && (docs.docs || []).some((d) => d.name === name && d.folder === '鱼缸/背滤'), JSON.stringify({ folders: docs.folders, doc: (docs.docs || []).find((d) => d.name === name) }))
  ok('drive: /docs carries the parent folder too', (docs.folders || []).includes('鱼缸'), JSON.stringify(docs.folders))

  const moved = await call('cad_studio_doc', { action: 'move', name, folder: '设计/草图' })
  ok('drive: move only rewrites the folder', moved.ok === true && moved.folder === '设计/草图' && moved.movedFrom === '鱼缸/背滤', JSON.stringify(moved))
  const shown = await call('cad_studio_doc', { action: 'show', name })
  ok('drive: a moved model keeps its geometry and history', shown.ok === true && shown.stats?.volume === 800 && (shown.history || []).length >= 1, JSON.stringify({ volume: shown.stats?.volume, history: shown.history?.length }))

  const created = await call('cad_studio_folder', { action: 'create', path: '设计/零件/标准件' })
  ok('drive: creating a nested folder creates its parents', created.ok === true && created.folders.includes('设计/零件') && created.folders.includes('设计/零件/标准件'), JSON.stringify(created.folders))

  const listed = await call('cad_studio_folder', { action: 'list' })
  const row = (listed.folders || []).find((f) => f.path === '设计')
  ok('drive: folder list counts documents below it', listed.ok === true && row && row.total >= 1, JSON.stringify(row))

  const renamed = await call('cad_studio_folder', { action: 'rename', path: '设计/草图', to: '设计/layout' })
  ok('drive: renaming a folder carries its documents', renamed.ok === true && renamed.moved === 1, JSON.stringify(renamed))
  const after = await call('cad_studio_doc', { action: 'show', name })
  ok('drive: the document landed in the renamed folder', after.folder === '设计/layout', JSON.stringify({ folder: after.folder }))

  const blocked = await call('cad_studio_folder', { action: 'delete', path: '设计/layout' })
  ok('drive: deleting a non-empty folder is refused', blocked.ok === false && /还有 1 个模型/.test(String(blocked.error)), String(blocked.error))
  await call('cad_studio_doc', { action: 'move', name, folder: '' })
  const dropped = await call('cad_studio_folder', { action: 'delete', path: '设计/layout' })
  ok('drive: an empty folder can be deleted', dropped.ok === true && !dropped.folders.includes('设计/layout'), JSON.stringify(dropped.folders))
  const bad = await call('cad_studio_doc', { action: 'move', name, folder: '../etc' })
  ok('drive: a folder path cannot escape the models dir', bad.ok === false, String(bad.error))
  await call('cad_studio_doc', { action: 'delete', name }).catch(() => {})
}

// ---- 8d. per-parameter documentation ------------------------------------
{
  // A param is a name→value pair the script reads as P["名"]. A human reading the
  // panel needs to know what "高" means, so the meaning rides beside the value:
  // paramMeta = {"高": {description, unit}}. It must never leak a description for
  // a parameter that no longer exists.
  const name = 'params_doc'
  await call('cad_studio_doc', { action: 'delete', name }).catch(() => {})

  const born = await call('cad_studio_doc', {
    action: 'create', name, kind: 'features',
    features: [{ kind: 'box', size: [40, 20, 10] }],
  })
  ok('paramdoc: create without metadata is fine', born.ok === true && born.volume === 8000, JSON.stringify({ volume: born.volume }))

  const withMeta = await call('cad_studio_doc', {
    action: 'update', name,
    params: { 高: 10, 宽: 40 },
    paramMeta: { 高: { description: '托底到顶面的高度', unit: 'mm' }, 宽: '底板的宽度', 不存在: { description: '孤儿' } },
  })
  ok('paramdoc: update stores descriptions', withMeta.ok === true, JSON.stringify({ ok: withMeta.ok, error: withMeta.error }))

  const shown = await call('cad_studio_doc', { action: 'show', name })
  const meta = shown.paramMeta || {}
  ok('paramdoc: show returns the description and unit', meta['高']?.description === '托底到顶面的高度' && meta['高']?.unit === 'mm', JSON.stringify(meta))
  ok('paramdoc: a bare string becomes a description', meta['宽']?.description === '底板的宽度', JSON.stringify(meta['宽']))
  ok('paramdoc: descriptions for missing params are dropped', meta['不存在'] === undefined, JSON.stringify(Object.keys(meta)))

  const dropped = await call('cad_studio_doc', {
    action: 'update', name, params: { 宽: null }, paramMeta: { 高: null },
  })
  ok('paramdoc: dropping a param drops its description', dropped.ok === true, JSON.stringify({ ok: dropped.ok, error: dropped.error }))
  const after = (await call('cad_studio_doc', { action: 'show', name })).paramMeta || {}
  ok('paramdoc: the meta is pruned with the param', after['宽'] === undefined, JSON.stringify(Object.keys(after)))

  // The panel edits this through the same route it uses for numbers.
  const panel = await post('/cad-studio/params', { model: name, params: {}, paramMeta: { 高: { description: '面板写的说明' } } })
  const panelOut = JSON.parse(panel.body || '{}')
  ok('paramdoc: POST /params accepts paramMeta', panel.status === 200 && panelOut.ok !== false, `status=${panel.status} body=${String(panel.body).slice(0, 160)}`)
  const fromPanel = (await call('cad_studio_doc', { action: 'show', name })).paramMeta || {}
  ok('paramdoc: the panel description persists', fromPanel['高']?.description === '面板写的说明', JSON.stringify(fromPanel))
  const sceneId = (await call('cad_studio_doc', { action: 'show', name })).stats?.sceneId
  const sceneMeta = sceneId ? JSON.parse((await hit(`/cad-studio/scene/${sceneId}`)).body) : {}
  ok('paramdoc: the published scene carries the descriptions', sceneMeta?.paramMeta?.['高']?.description === '面板写的说明', JSON.stringify(sceneMeta?.paramMeta))
  await call('cad_studio_doc', { action: 'delete', name }).catch(() => {})
}

// ---- 8e. windows compatibility -----------------------------------------
{
  // Discovery is pure over (platform, env), so the Windows rules can be pinned
  // here instead of "it should be fine on Windows".
  const fake = { ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local' }
  const dirs = __binSearch.searchDirs('win32', fake)
  ok('win: looks under Program Files\\FreeCAD\\bin', dirs.includes('C:\\Program Files\\FreeCAD\\bin'), JSON.stringify(dirs))
  ok('win: looks under LOCALAPPDATA Programs', dirs.some((d) => d.endsWith('Programs\\FreeCAD\\bin')), JSON.stringify(dirs))
  ok('win: uses backslashes only', dirs.every((d) => !d.includes('/') && /^[A-Za-z]:\\/.test(d)), JSON.stringify(dirs))
  ok('win: expects freecadcmd.exe', __binSearch.BINARY_NAMES('win32').includes('freecadcmd.exe'), __binSearch.BINARY_NAMES('win32').join(','))
  ok('linux: expects freecadcmd without .exe', __binSearch.BINARY_NAMES('linux').join(',') === 'freecadcmd,FreeCADCmd', __binSearch.BINARY_NAMES('linux').join(','))
  const winPathDirs = __binSearch.pathDirs('win32', { PATH: 'C:\\Tools;C:\\FreeCAD\\bin' })
  ok('win: PATH splits on semicolon', winPathDirs.length === 2 && winPathDirs[1] === 'C:\\FreeCAD\\bin', JSON.stringify(winPathDirs))
  const posixPathDirs = __binSearch.pathDirs('linux', { PATH: '/usr/bin:/opt/bin' })
  ok('linux: PATH splits on colon', posixPathDirs.length === 2 && posixPathDirs[1] === '/opt/bin', JSON.stringify(posixPathDirs))
  // No such binary on this box — the point is that it answers instead of throwing.
  // No FreeCAD under these fake roots, on either platform: the probe must answer
  // undefined instead of throwing (the previous form still saw the real PATH).
  const nowhere = { PATH: 'C:\\nope', ProgramFiles: 'C:\\nope', 'ProgramFiles(x86)': 'C:\\nope', ProgramW6432: 'C:\\nope', LOCALAPPDATA: 'C:\\nope' }
  const missing = __binSearch.probeBinary('C:\\nope\\bin\\freecadcmd.exe', 'win32', nowhere)
  ok('win: probing a missing install returns undefined', missing === undefined, String(missing))
  ok('linux: probing a missing install returns undefined', __binSearch.probeBinary('/nope/bin/freecadcmd', 'linux', { PATH: '/nope' }) === undefined, 'found something')
  ok('win: commandExists does not throw on a bare PATH', __binSearch.commandExists('winget', 'win32', { PATH: 'C:\\nothing' }) === false, 'not false')
  const winget = __binSearch.PACKAGERS.find((p) => p.id === 'winget')
  ok('win: winget is a windows-only packager', winget?.platform === 'win32' && winget.args.includes('FreeCAD.FreeCAD'), JSON.stringify(winget?.args))
  ok('win: linux packagers are marked linux', __binSearch.PACKAGERS.filter((p) => ['apt', 'dnf', 'pacman'].includes(p.id)).every((p) => p.platform === 'linux'), 'missed a platform tag')
}

// ---- 8f. issue #1 regression: drawing / sheet / section / mesh surface --
{
  const fs = await import('node:fs')
  const plate = `_b = Part.makeBox(100,60,10); _cs = [Part.makeCylinder(3,10,FreeCAD.Vector(_x,_y,0)) for _x in (20,80) for _y in (20,40)]; _s = _b\nfor _c in _cs:\n    _s = _s.cut(_c)\nscene = _s`
  const sheet = await call('cad_studio_sheet', { target: `${TMPROOT}/iss_plate.svg`, code: plate, title: '安装板 中文' })
  ok('issue#3: sheet reports the true top view size', JSON.stringify(sheet.dimensions?.find((d) => d.view === 'top')?.width_mm) === '100' && sheet.dimensions.find((d) => d.view === 'top').height_mm === 60, JSON.stringify(sheet.dimensions))
  const svgText = fs.readFileSync(`${TMPROOT}/iss_plate.svg`, 'utf8')
  ok('issue#2: sheet svg is utf-8 with an xml declaration', svgText.startsWith('<?xml version="1.0" encoding="UTF-8"?>') && svgText.includes('安装板'), svgText.slice(0, 60))
  ok('issue#3: sheet keeps arcs as arcs (no A-command flattened to polylines)', !/d="M [^"]*L [^"]*L /.test(svgText) || svgText.includes(' A '), 'arcs were rewritten')

  const draw = await call('cad_studio_sheet', { frame: false, target: `${TMPROOT}/iss_plate_d.svg`, code: plate })
  ok('issue#4: drawing front view is 100x10', JSON.stringify(draw.extents?.front) === '[100,10]', JSON.stringify(draw.extents))
  ok('issue#4: drawing right view is 60x10', JSON.stringify(draw.extents?.right) === '[60,10]', JSON.stringify(draw.extents))
  const dText = fs.readFileSync(`${TMPROOT}/iss_plate_d.svg`, 'utf8')
  ok('issue#4: drawing is not double-flipped', !dText.includes('scale(1 -1)'), 'still flips the whole sheet')
  ok('issue#4: drawing keeps the projection primitives (circles stay circles)', dText.includes('<circle') && dText.includes('transform="translate('), 'lost the projected primitives')

  const sect = await call('cad_studio_section', { code: 'scene = Part.makeCylinder(28,100).cut(Part.makeCylinder(23,100))', axis: 'Z', at: 50 })
  const want = Math.PI * (28 * 28 - 23 * 23)
  ok('issue#6: section subtracts the inner ring', Math.abs(sect.area - want) / want < 0.02, `area ${sect.area} vs ${want.toFixed(1)}`)
  ok('issue#6: section reports per-ring figures', Array.isArray(sect.rings) && sect.rings.length === 2 && sect.rings.some((r) => r.hole), JSON.stringify(sect.rings))

  const meshInt = await call('cad_studio_mesh', { target: `${TMPROOT}/iss_plate.stl`, code: 'scene = Part.makeBox(20,20,20)', fillHoles: 3 })
  ok('issue#7: mesh fillHoles accepts an integer edge count', meshInt.ok === true, JSON.stringify(meshInt.error))
  const meshFloat = await call('cad_studio_mesh', { target: `${TMPROOT}/iss_plate2.stl`, code: 'scene = Part.makeBox(20,20,20)', fillHoles: 2.7 })
  ok('issue#7: a fractional value is rounded, not handed to fillupHoles', meshFloat.ok === true, JSON.stringify(meshFloat.error))

  const meas = await call('cad_studio_measure', { code: 'scene = Part.makeCylinder(10,10)' })
  ok('issue#5: bounds come from the optimal bbox (cyl r10 h10 → 20x20x10)', JSON.stringify(meas.size) === '[20,20,10]', JSON.stringify(meas.size))

  // ---- appendix A: every measurement tool takes `model=` too -------------
  await call('cad_studio_doc', { action: 'delete', name: 'appA' }).catch(() => {})
  await call('cad_studio_doc', { action: 'create', name: 'appA', kind: 'features', features: [{ kind: 'box', size: [40, 20, 10] }] })
  const mA = await call('cad_studio_measure', { model: 'appA' })
  ok('appA: measure takes model=', Math.abs(mA.volume - 8000) < 1, JSON.stringify(mA.size))
  const cA = await call('cad_studio_check', { model: 'appA' })
  ok('appA: check takes model=', cA.ok === true && Array.isArray(cA.problems) && cA.problems.length === 0, JSON.stringify(cA.problems))
  const sA = await call('cad_studio_section', { model: 'appA', axis: 'Z', at: 5 })
  ok('appA: section takes model=', Math.abs(sA.area - 800) < 1, String(sA.area))
  const dA = await call('cad_studio_unfold', { model: 'appA', target: join(tmpdir(), 'appA.dxf') })
  ok('appA: unfold takes model=', dA.ok === true && dA.areaFlat > 0, String(dA.areaFlat))
}

// ---- 8g. issue #3: measure/interference must describe the driven pose ----
{
  const dir = mkdtempSync(join(tmpdir(), 'cad-harness-issue3-'))
  const box = `${dir}/box100.step`
  await call('cad_studio_export', { target: box, code: 'import Part\nscene = Part.makeBox(100, 60, 10)' })
  const parts = [{ name: 'box', path: box }]
  const raw = [
    { name: 'A', part: 'box', at: [0, 0, 0] },
    { name: 'B', part: 'box', at: [0, 0, 30] },
  ]
  const first = await call('cad_studio_assembly', {
    parts,
    instances: raw,
    assembly: 'issue3',
    joints: [{ id: 'drop', instance: 'B', type: 'linear', axis: [0, 0, 1], value: 0, min: -60, max: 0 }],
    measure: true,
    interference: true,
  })
  ok('issue#3: baseline reports no interference', first.ok === true && JSON.stringify(first.interference) === '[]', JSON.stringify(first.interference))
  const bare = JSON.stringify(first.measure.instances.find((r) => r.name === 'B').bounds.min)
  ok('issue#3: baseline B sits at z=30', bare === '[0,0,30]', bare)

  const asmId = first.assembly
  const driven = await call('cad_studio_drive', { assembly: asmId, joint: 'drop', value: -30 })
  ok('issue#3: drive reports the solved pose', driven.ok === true && JSON.stringify(driven.translate) === '[0,0,0]' && Array.isArray(driven.rot) && driven.rot.length === 9, JSON.stringify({ t: driven.translate, r: driven.rot && driven.rot.length }))

  // The repro: a bare rebuild with measure+interference used to report the raw
  // placement and then write that raw pose back over the published scene.
  const checked = await call('cad_studio_assembly', { assembly: asmId, measure: true, interference: true })
  ok('issue#3: rebuild accepts just the assembly id', checked.ok === true, JSON.stringify(checked).slice(0, 120))
  const hitPair = checked.interference?.[0]
  const overlap = hitPair ? hitPair.volume ?? hitPair[2] ?? 0 : 0
  ok('issue#3: interference sees the driven overlap', Math.abs(Number(overlap) - 60000) < 1, JSON.stringify(checked.interference))
  const measB = checked.measure.instances.find((r) => r.name === 'B').bounds
  ok('issue#3: measure reports the driven bounds', JSON.stringify(measB.min) === '[0,0,0]' && JSON.stringify(measB.max) === '[100,60,10]', JSON.stringify(measB))

  const scene = await loadSceneGeom(checked.sceneId)
  const posedB = scene.instances.find((i) => i.name === 'B')
  ok('issue#3: the measure call does not reset the pose', JSON.stringify(posedB.translate) === '[0,0,0]', JSON.stringify(posedB.translate))
  const jointsNow = JSON.parse((await hit('/cad-studio/assembly')).body).assemblies.find((a) => a.id === asmId)
  ok('issue#3: the joint value survives the measure call', Number(jointsNow?.joints?.[0]?.value) === -30, JSON.stringify(jointsNow?.joints))
  ok('issue#3: scene and joint agree on the pose', JSON.stringify(posedB.translate) === '[0,0,0]' && Number(jointsNow?.joints?.[0]?.value) === -30, 'consistent')

  // A rebuild with no title keeps the old title; "new" keeps the given one.
  const renamed = await call('cad_studio_assembly', { assembly: asmId, title: 'issue3_改名' })
  const rows = JSON.parse((await hit('/cad-studio/assembly')).body).assemblies
  ok('issue#3: an in-place rebuild keeps the given title', renamed.ok === true && rows.find((a) => a.id === asmId)?.title === 'issue3_改名', JSON.stringify(rows.find((a) => a.id === asmId)?.title))

  // Declaring a joint in the same call must also be measured on the solved
  // pose, not on the base one.
  const fresh = await call('cad_studio_assembly', {
    parts,
    instances: raw,
    title: 'issue3_一次到位',
    joints: [{ id: 'drop', instance: 'B', type: 'linear', axis: [0, 0, 1], value: -30, min: -60, max: 0 }],
    measure: true,
    interference: true,
  })
  const freshHit = fresh.interference?.[0]
  const freshVol = freshHit ? freshHit.volume ?? freshHit[2] ?? 0 : 0
  ok('issue#3: joints declared at creation are measured solved', Math.abs(Number(freshVol) - 60000) < 1, JSON.stringify(fresh.interference))

  const copy = await call('cad_studio_assembly', { assembly: 'new', parts, instances: raw, title: 'issue3_副本' })
  const rows2 = JSON.parse((await hit('/cad-studio/assembly')).body).assemblies
  ok('issue#3: assembly:"new" stores the title, not the word new', copy.ok === true && rows2.find((a) => a.id === copy.assembly)?.title === 'issue3_副本', JSON.stringify({ id: copy.assembly, title: rows2.find((a) => a.id === copy.assembly)?.title }))
}

// ---- 8g2. deleting a scene also drops its payload, and stale rows stay dead ----
{
  const one = await call('cad_studio_run', { code: 'scene = Part.makeBox(20, 20, 20)' })
  const json = join(DATA_DIR, 'scenes', `${one.sceneId}.json`)
  const dcs = join(DATA_DIR, 'scenes', `${one.sceneId}.dcs`)
  ok('scene delete: payload written', existsSync(json) && existsSync(dcs), `${one.sceneId}`)
  await call('cad_studio_scene', { action: 'delete', id: one.sceneId })
  ok('scene delete: json gone', !existsSync(json), json)
  ok('scene delete: .dcs gone too', !existsSync(dcs), dcs)

  // A row an *earlier* process wrote, whose payload then vanished (a delete from
  // another process, or a wiped data dir), must not be merged back forever.
  const statePath = join(DATA_DIR, 'state.json')
  const seeded = JSON.parse(readFileSync(statePath, 'utf8'))
  seeded.history = [{ id: 'scene-999', title: 'phantom', at: new Date().toISOString(), instances: 0, parts: 0 }, ...(seeded.history || [])]
  writeFileSync(statePath, JSON.stringify(seeded, null, 2))
  await call('cad_studio_run', { code: 'scene = Part.makeBox(40, 40, 40)' })
  const after = JSON.parse(readFileSync(statePath, 'utf8')).history.map((r) => r.id)
  ok('scene delete: payloadless foreign row is not resurrected', !after.includes('scene-999'), after.slice(0, 3).join(','))
}

// ---- 8h. data directory: persistent by default, migrates the tmp one ----
{
  const { resolveDataDir } = await import(pathToFileURL(join(PLUGIN_DIR, 'index.js')).href)
  ok('dataDir: explicit config wins', resolveDataDir({ dataDir: '/x/data' }) === '/x/data', resolveDataDir({ dataDir: '/x/data' }))
  ok('dataDir: env override', resolveDataDir({}, { CAD_STUDIO_DATA_DIR: '/y/data' }) === '/y/data', resolveDataDir({}, { CAD_STUDIO_DATA_DIR: '/y/data' }))
  ok('dataDir: $DSH_HOME/cad-studio', resolveDataDir({}, { DSH_HOME: '/h' }) === join('/h', 'cad-studio'), resolveDataDir({}, { DSH_HOME: '/h' }))
  ok('dataDir: falls back to ~/.dsh/cad-studio', resolveDataDir({}, {}, '/home/u') === join('/home/u', '.dsh', 'cad-studio'), resolveDataDir({}, {}, '/home/u'))
  const noTmp = !resolveDataDir({}, {}, '/home/u').startsWith(tmpdir())
  ok('dataDir: default is not under tmpdir()', noTmp, resolveDataDir({}, {}, '/home/u'))

  // A boot with an empty persistent dir must adopt what the pre-0.41 location holds.
  const { execFileSync } = await import('node:child_process')
  const worker = join(HERE, 'datadir-worker.mjs')
  const legacyTmp = join(TMPROOT, 'legacy-tmp')
  const legacyDir = join(legacyTmp, 'dsh-cad-studio')
  const adoptTo = join(TMPROOT, 'adopt-target')
  mkdirSync(join(legacyDir, 'cache'), { recursive: true })
  writeFileSync(join(legacyDir, 'state.json'), JSON.stringify({ version: 1, history: [], latest: null }))
  writeFileSync(join(legacyDir, 'cache', 'marker.txt'), 'legacy')
  const runWorker = (env) => JSON.parse(execFileSync(process.execPath, [worker], { encoding: 'utf8', env: { ...process.env, ...env } }).trim().split('\n').pop() || '{}')
  // os.tmpdir() reads TEMP/TMP on Windows and TMPDIR elsewhere; set all three so
  // the legacy location is the same one the child resolves.
  const adopted = runWorker({ TMPDIR: legacyTmp, TEMP: legacyTmp, TMP: legacyTmp, CAD_STUDIO_DATA_DIR: adoptTo })
  ok('dataDir: legacy tmp dir adopted on boot', existsSync(join(adoptTo, 'cache', 'marker.txt')), JSON.stringify(adopted))
  ok('dataDir: adopted dir becomes the live one', adopted.dataDir === adoptTo, adopted.dataDir)

  // An existing persistent dir always wins: no adoption, no overwrite.
  writeFileSync(join(adoptTo, 'state.json'), JSON.stringify({ version: 1, history: [], latest: null, kept: true }))
  rmSync(join(adoptTo, 'cache'), { recursive: true, force: true })
  runWorker({ TMPDIR: legacyTmp, CAD_STUDIO_DATA_DIR: adoptTo })
  ok('dataDir: existing persistent dir is not overwritten', !existsSync(join(adoptTo, 'cache', 'marker.txt')), 'adoptTo=' + adoptTo)
}

// 8i. client palette precedence: a STEP part carries its own colour, so the old
// "palette only fills parts without colour" rule made 鲜艳/朴素 look dead on
// every assembly (user report on 鱼缸总体). A chosen palette must beat the file
// colour; 'auto' keeps the file's colour.
{
  const csrc = readFileSync(join(HERE, '..', 'client.js'), 'utf8')
  const grab = (name) => {
    const i = csrc.indexOf('function ' + name + '(')
    if (i < 0) throw new Error('client.js: missing ' + name)
    let depth = 0
    for (let k = csrc.indexOf('{', i); k < csrc.length; k++) {
      if (csrc[k] === '{') depth++
      else if (csrc[k] === '}' && --depth === 0) return csrc.slice(i, k + 1)
    }
    throw new Error('client.js: unbalanced ' + name)
  }
  const code = ['paletteForced', 'colorForPart', 'sourceColor', 'paletteHex'].map(grab).join('\n')
  const tables = { muted: { light: ['#ae5254', '#3f844e'], dark: ['#bd6868', '#589563'] }, vivid: { light: ['#0577b9', '#966704'], dark: ['#0b90de', '#b57d06'] } }
  const pal = new Function('PALETTES', code + '\nreturn { paletteHex, paletteForced }')(tables)
  const chrome = { id: 'p1', color: [0.82, 0.72, 0.68] }   // 背滤鱼缸, from scene-35
  ok('palette: auto keeps the file colour', pal.paletteHex(chrome, 'auto', 0, 'light', null) === '#d1b8ad', pal.paletteHex(chrome, 'auto', 0, 'light', null))
  ok('palette: 朴素 beats a coloured part', pal.paletteHex(chrome, 'muted', 0, 'light', null) === '#ae5254', pal.paletteHex(chrome, 'muted', 0, 'light', null))
  ok('palette: 鲜艳 beats a coloured part', pal.paletteHex(chrome, 'vivid', 0, 'light', null) === '#0577b9', pal.paletteHex(chrome, 'vivid', 0, 'light', null))
  ok('palette: a hand-picked colour still wins', pal.paletteHex(chrome, 'vivid', 0, 'light', '#123456') === '#123456')
  const plain = { id: 'p2' }
  ok('palette: colourless parts still get the ramp', pal.paletteHex(plain, 'auto', 1, 'light', null) === '#3f844e', pal.paletteHex(plain, 'auto', 1, 'light', null))
}

// ---- 8i. issue #5: sheet fit, assembly metadata on disk, quiet read-onlys,
//           and a script model's diagnostics -----------------------------------
{
  // (1) an explicit scale the sheet cannot hold must fit and say so, not push a
  // row out of the frame (马克杯 A3 出图 layout 曾出现 y:-18.75).
  const wide = join(TMPROOT, 'harness_wide.step')
  await call('cad_studio_export', { target: wide, code: 'import Part\nscene = Part.makeBox(260, 40, 30)' })
  const tight = await call('cad_studio_sheet', { target: join(TMPROOT, 'harness_wide_tight.svg'), source: wide, size: 'A3', scale: 4 })
  const frameTop = 10, frameBottom = 297 - 10 - 40 - 6
  const inside = (o) => (o.layout || []).every((v) => v.y >= frameTop - 0.01 && v.y + v.h <= frameBottom + 0.01)
  ok('sheet: an oversized scale is clamped', tight.ok === true && tight.clipped === true && tight.scale < 4, `${tight.scale}/${tight.clipped}`)
  // #42: never hand back 1.1493:1 — a shop rejects a scale that is not in the
  // GB/T 14690 (ISO 5455) series.
  const STD = [5, 4, 2.5, 2, 1.5, 1, 2 / 3, 0.5, 0.4, 1 / 3, 0.25, 0.2, 1 / 6, 0.1, 0.05, 0.02]
  const isStd = (v) => STD.some((c) => Math.abs(c - v) < 5e-5)
  ok('sheet: a clamped scale is a standard ratio', tight.ok === true && isStd(tight.scale) && tight.scaleKind === 'standard', `${tight.scale}/${tight.scaleKind}`)
  ok('sheet: a standard clamp is explained as such', typeof tight.warn === 'string' && /标准比例/.test(tight.warn), String(tight.warn))
  ok('sheet: clamped layout stays inside the frame', inside(tight), JSON.stringify(tight.layout))
  ok('sheet: clamping is explained', typeof tight.warn === 'string' && /放不下/.test(tight.warn), String(tight.warn))
  // #42: a shop reads 1:20, not 0.05 — the warning speaks in ratio notation.
  ok('sheet: the warning names the ratio, not the factor', typeof tight.warn === 'string' && /1:\d/.test(tight.warn), String(tight.warn))
  const autoFit = await call('cad_studio_sheet', { target: join(TMPROOT, 'harness_wide_auto.svg'), source: wide, size: 'A3' })
  ok('sheet: an automatic scale is a standard ratio', autoFit.ok === true && isStd(autoFit.scale) && autoFit.scaleKind === 'standard', `${autoFit.scale}/${autoFit.scaleKind}`)
  ok('sheet: auto fit is not reported as clipped', autoFit.ok === true && autoFit.clipped === false, String(autoFit.clipped))
  ok('sheet: auto layout stays inside the frame', inside(autoFit), JSON.stringify(autoFit.layout))

  // (2) the scene file, not just the in-memory copy, must carry the assembly
  // block: reopening the panel used to lose the joints and the title.
  const part = join(TMPROOT, 'harness_asm_part.step')
  await call('cad_studio_export', { target: part, code: 'import Part\nscene = Part.makeBox(20, 20, 20)' })
  const asm = await call('cad_studio_assembly', {
    parts: [{ name: 'blk', path: part }],
    instances: [{ name: 'a', part: 'blk', at: [0, 0, 0] }, { name: 'b', part: 'blk', at: [40, 0, 0] }],
    joints: [{ id: 'slide', instance: 'b', type: 'linear', axis: [1, 0, 0], min: 0, max: 40, value: 0 }],
    title: 'harness_issue5_asm',
  })
  const asmFile = join(DATA_DIR, 'scenes', `${asm.sceneId}.json`)
  const asmDisk = JSON.parse(readFileSync(asmFile, 'utf8'))
  ok('assembly: scene file keeps its metadata', asmDisk.assembly && asmDisk.assembly.id === asm.assembly, JSON.stringify(asmDisk.assembly && asmDisk.assembly.id))
  ok('assembly: scene file keeps the joints', Array.isArray(asmDisk.assembly?.joints) && asmDisk.assembly.joints.length === 1, String(asmDisk.assembly?.joints?.length))

  // #56 (2): a fresh process (restart) must find the assembly when sheet/check
  // names it — assemblies are lazy on disk and srcFrom used to skip hydration.
  {
    const { execFileSync } = await import('node:child_process')
    const worker = join(HERE, 'journal-worker.mjs')
    const raw = execFileSync(process.execPath, [worker, 'asm-sheet', asm.assembly], {
      encoding: 'utf8', env: { ...process.env, CAD_STUDIO_DATA_DIR: DATA_DIR, TMPDIR: TMPROOT },
    })
    const line = raw.trim().split('\n').pop() || '{}'
    const res = JSON.parse(line)
    ok('sheet: a fresh process hydrates an assembly on disk (no assembly_not_found)',
      res.ok === true, JSON.stringify(res).slice(0, 200))
  }

  // (2b) #42: the assembly sheet must ship a BOM table and one balloon per
  // instance per view; a part with holes must be called out; preview must
  // either render a PNG or name the missing browser.
  const bomSvg = join(TMPROOT, 'harness_bom.svg')
  const bomSheet = await call('cad_studio_sheet', {
    assembly: 'harness_issue5_asm', target: bomSvg, size: 'A4',
    materials: { blk: '6061-T6' },
  })
  const bomText = bomSheet.ok ? readFileSync(bomSvg, 'utf8') : ''
  const bomRows = Array.isArray(bomSheet.bom) ? bomSheet.bom : []
  ok('sheet: assembly BOM lists the part with its quantity',
    bomSheet.ok === true && bomRows.length === 1 && bomRows[0].name === 'blk' && bomRows[0].qty === 2,
    JSON.stringify(bomRows))
  ok('sheet: BOM header and material column are drawn',
    ['序号', '名称', '数量', '材料'].every((t) => bomText.includes(t)) && bomText.includes('6061-T6'),
    'bom text')
  ok('sheet: one balloon per instance per view',
    (bomText.match(/data-bom-ref=/g) || []).length === 2 * (bomSheet.views || []).length,
    `${(bomText.match(/data-bom-ref=/g) || []).length} refs / ${(bomSheet.views || []).length} views`)
  const bomOff = await call('cad_studio_sheet', { assembly: 'harness_issue5_asm', target: join(TMPROOT, 'harness_bom_off.svg'), bom: false })
  ok('sheet: bom:false drops the table and the balloons',
    bomOff.ok === true && (bomOff.bom || []).length === 0 && (readFileSync(join(TMPROOT, 'harness_bom_off.svg'), 'utf8').match(/data-bom-ref=/g) || []).length === 0,
    JSON.stringify(bomOff.bom))

  const holesSvg = join(TMPROOT, 'harness_holes.svg')
  const plate = 'import Part\n_b = Part.makeBox(80, 50, 8)\nfor _x in (15, 65):\n    _h = Part.makeCylinder(4, 8)\n    _h.translate(FreeCAD.Vector(_x, 25, 0))\n    _b = _b.cut(_h)\nscene = _b'
  const holeSheet = await call('cad_studio_sheet', { target: holesSvg, code: plate, size: 'A4' })
  const holeText = holeSheet.ok ? readFileSync(holesSvg, 'utf8') : ''
  ok('sheet: through holes are detected with their diameter',
    holeSheet.ok === true && Array.isArray(holeSheet.holes) && holeSheet.holes.length === 2 && holeSheet.holes.every((h) => h.diameter === 8),
    JSON.stringify(holeSheet.holes))
  ok('sheet: holes are drawn as centre marks with a callout',
    holeText.includes('通孔') && /2×Ø8/.test(holeText), 'hole callout')
  const noHoles = await call('cad_studio_sheet', { target: join(TMPROOT, 'harness_holes_off.svg'), code: plate, size: 'A4', holes: false })
  ok('sheet: holes:false draws no hole marks', noHoles.ok === true && (noHoles.holes || []).length === 0, String((noHoles.holes || []).length))

  const pvSvg = join(TMPROOT, 'harness_preview.svg')
  await call('cad_studio_sheet', { target: pvSvg, code: 'import Part\nscene = Part.makeBox(40, 30, 10)', size: 'A4' })
  const pv = await call('cad_studio_preview', { svg: pvSvg, target: join(TMPROOT, 'harness_preview.png') })
  ok('preview: renders a PNG or names the missing browser',
    (pv.ok === true && pv.published === false && existsSync(pv.image) && pv.width > 100) ||
    (pv.ok === false && pv.code === 'no_browser'), JSON.stringify(pv).slice(0, 200))
  ok('preview: leaves no -wrap.html beside the PNG (#73)',
    readdirSync(TMPROOT).every((f) => !/-wrap\.html$/.test(f)), readdirSync(TMPROOT).filter((f) => /wrap/.test(f)).join(','))
  const pvSvgOnly = await call('cad_studio_preview', { svg: pvSvg, format: 'svg' })
  ok('preview: format svg hands back the source path', pvSvgOnly.ok === true && pvSvgOnly.image === pvSvg, JSON.stringify(pvSvgOnly).slice(0, 160))
  const noBrowser = await call('cad_studio_preview', { svg: join(TMPROOT, 'does-not-exist.svg') })
  ok('preview: a missing SVG is a named failure', noBrowser.ok === false && noBrowser.code === 'file_missing', JSON.stringify(noBrowser).slice(0, 160))

  const chkBox = await call('cad_studio_check', { code: 'import Part\nscene = Part.makeBox(10, 10, 10)' })
  const chkOpen = await call('cad_studio_check', { code: 'import Part\nscene = Part.makePlane(50, 30)' })
  ok('check: a closed solid has no boundary/non-manifold edges',
    chkBox.ok === true && chkBox.solids?.[0]?.nonManifoldEdges === 0, JSON.stringify(chkBox.solids?.[0]))
  ok('check: an open shell reports its boundary edges',
    chkOpen.ok === false && chkOpen.solids?.[0]?.boundaryEdges > 0 &&
    (chkOpen.problems || []).some((t) => /非流形|边界/.test(t)), JSON.stringify(chkOpen.problems))

  // #49: a cylindrical seam edge belongs to one face but is not a hole in the
  // skin. Counting it as boundary made every drilled part fail.
  const drilled = 'import Part\n_b = Part.makeBox(100, 60, 10)\nfor _x, _y in ((12,12),(88,48),(12,48),(88,12)):\n    _b = _b.cut(Part.makeCylinder(3, 10).translate(FreeCAD.Vector(_x, _y, 0)))\nscene = _b'
  const chkDrilled = await call('cad_studio_check', { code: drilled })
  ok('check: a drilled plate is watertight (a seam is not a boundary edge)',
    chkDrilled.ok === true && chkDrilled.solids?.[0]?.nonManifoldEdges === 0 && chkDrilled.solids?.[0]?.boundaryEdges === 0,
    JSON.stringify(chkDrilled.solids?.[0] || chkDrilled.problems))


  // #56: torus and BSpline/loft seams are seams too. The old check only knew
  // Line seams on Cylinder/Cone/Sphere, so a torus or loft was reported open.
  const chkTorus = await call('cad_studio_check', { code: 'import Part\nscene = Part.makeTorus(30, 8)' })
  ok('check: a torus is watertight (its two seams are not boundary edges)',
    chkTorus.ok === true && chkTorus.solids?.[0]?.boundaryEdges === 0 && chkTorus.solids?.[0]?.nonManifoldEdges === 0,
    JSON.stringify(chkTorus.solids?.[0] || chkTorus.problems))
  const loftCode = 'import Part\n_w = [Part.Wire(Part.makeCircle(10, FreeCAD.Vector(0,0,0))), Part.Wire(Part.makeCircle(14, FreeCAD.Vector(0,0,20)))]\nscene = Part.makeLoft(_w, True)'
  const chkLoft = await call('cad_studio_check', { code: loftCode })
  ok('check: a loft (BSpline seam) is watertight',
    chkLoft.ok === true && chkLoft.solids?.[0]?.boundaryEdges === 0,
    JSON.stringify(chkLoft.solids?.[0] || chkLoft.problems))

  // #49.2: a corner fillet is a partial cylinder; a cup's inner wall is capped
  // by its base. Neither is a through hole.
  const filletPlate = 'import Part\n_b = Part.makeBox(100, 60, 10)\n_ve = [e for e in _b.Edges if abs(e.Vertexes[0].Point.z - e.Vertexes[1].Point.z) > 9]\n_b = _b.makeFillet(8.0, _ve)\nfor _x, _y in ((30,30),(70,30)):\n    _b = _b.cut(Part.makeCylinder(3, 10).translate(FreeCAD.Vector(_x, _y, 0)))\nscene = _b'
  const fSheet = await call('cad_studio_sheet', { target: join(TMPROOT, 'harness_fillet_holes.svg'), code: filletPlate, size: 'A4' })
  ok('sheet: only the drilled holes are callouts, not the corner fillets',
    fSheet.ok === true && (fSheet.holes || []).length === 2 && (fSheet.holes || []).every((h) => h.diameter === 6),
    JSON.stringify(fSheet.holes))
  const cup = 'import Part\n_c = Part.makeCylinder(40, 90)\n_i = Part.makeCylinder(34, 80).translate(FreeCAD.Vector(0, 0, 10))\nscene = _c.cut(_i)'
  const cupSheet = await call('cad_studio_sheet', { target: join(TMPROOT, 'harness_cup.svg'), code: cup, size: 'A4' })
  ok('sheet: a cup inner wall is not a through hole', cupSheet.ok === true && (cupSheet.holes || []).length === 0, JSON.stringify(cupSheet.holes))

  // #56 (3)+(4): preview passes sheet options through and never puts the temp
  // SVG name into the title block.
  const pvTitle = await call('cad_studio_preview', { source: wide, format: 'svg', size: 'A4' })
  const pvTitleSvg = pvTitle.ok ? readFileSync(pvTitle.image, 'utf8') : ''
  ok('preview: title block uses the source name, not the temp file name',
    pvTitle.ok === true && pvTitleSvg.includes('harness_wide') && !pvTitleSvg.includes('cad-preview-'),
    JSON.stringify(pvTitle).slice(0, 160))
  const pvOpts = await call('cad_studio_preview', {
    source: wide, format: 'svg', size: 'A4', title: '箱体', number: 'DWG-01',
    material: '6061-T6', scale: 0.5, dims: false,
  })
  const pvOptsSvg = pvOpts.ok ? readFileSync(pvOpts.image, 'utf8') : ''
  ok('preview: title/number/material/scale/dims reach the sheet',
    pvOpts.ok === true && pvOptsSvg.includes('箱体') && pvOptsSvg.includes('DWG-01')
    && pvOptsSvg.includes('6061-T6') && pvOptsSvg.includes('比例 1:2') && !pvOptsSvg.includes('>260<'),
    JSON.stringify(pvOpts).slice(0, 160))
  const pvAsm = await call('cad_studio_preview', {
    assembly: asm.assembly, format: 'svg', size: 'A4', materials: { blk: '6061-T6' }, number: 'A-56', scale: 0.5,
  })
  const pvAsmSvg = pvAsm.ok ? readFileSync(pvAsm.image, 'utf8') : ''
  ok('preview: assembly options reach the sheet (title, number, BOM material)',
    pvAsm.ok === true && pvAsmSvg.includes('harness_issue5_asm') && pvAsmSvg.includes('A-56') && pvAsmSvg.includes('6061-T6'),
    JSON.stringify(pvAsm).slice(0, 200))

  // #56 (5): label / dimension bands must fit inside the frame at 1:1.5 A4.
  const bandOk = (s) => (s.layout || []).every((v) =>
    v.y - 6.5 >= 11.5 && v.y + v.h + 14.0 <= 241.5 && v.x + v.w + 14.0 <= 287.5)
  const layoutA4 = await call('cad_studio_sheet', {
    target: join(TMPROOT, 'harness_layout_a4.svg'), code: 'import Part\nscene = Part.makeBox(60, 20, 20)',
    size: 'A4', scale: 1.5, title: '马克杯',
  })
  ok('sheet: A4 1:1.5 views leave room for labels and dimensions inside the frame',
    layoutA4.ok === true && near(layoutA4.scale, 1.5, 1e-6) && bandOk(layoutA4),
    JSON.stringify({ scale: layoutA4.scale, layout: layoutA4.layout }))
  const lay = layoutA4.layout || []
  const fv = lay.find((v) => v.view === 'front'), tv = lay.find((v) => v.view === 'top')
  ok('sheet: A4 1:1.5 top-view label clears the front-view dimension text',
    Boolean(fv && tv) && (tv.y - 3.0) - (fv.y + fv.h + 13.2) >= 2.0,
    JSON.stringify({ front: fv, top: tv }))
  const layoutAsm = await call('cad_studio_sheet', {
    assembly: asm.assembly, target: join(TMPROOT, 'harness_layout_asm.svg'), size: 'A3', scale: 1.5,
  })
  ok('sheet: A3 assembly labels and dimensions stay inside the frame',
    layoutAsm.ok === true && near(layoutAsm.scale, 1.5, 1e-6) && (layoutAsm.layout || []).every((v) =>
      v.y - 6.5 >= 11.5 && v.y + v.h + 14.0 <= 241.5 && v.x + v.w + 14.0 <= 407.5),
    JSON.stringify({ scale: layoutAsm.scale, layout: layoutAsm.layout }))

  // #49.3: the ring centre is the area centroid, not the sampled-vertex mean.
  const secCentre = await call('cad_studio_section', { code: 'import Part\nscene = Part.makeBox(100, 60, 10)', axis: 'Z', at: 5 })
  ok('section: the ring centre is the area centroid',
    near(secCentre.rings?.[0]?.center?.[0] ?? -1, 50, 0.05) && near(secCentre.rings?.[0]?.center?.[1] ?? -1, 30, 0.05),
    JSON.stringify(secCentre.rings?.[0]?.center))

  // #48: the preview main path (source/model/assembly) must not throw; a
  // mm-sized sheet is scaled to the requested width instead of cropped at
  // 96 dpi. No browser in CI: the named failure is the accepted outcome.
  const pvMain = await call('cad_studio_preview', { source: wide, target: join(TMPROOT, 'harness_preview_main.png'), width: 600 })
  ok('preview: the main path renders or says which browser is missing',
    (pvMain.ok === true && pvMain.width === 600 && existsSync(pvMain.image)) ||
    (pvMain.ok === false && pvMain.code === 'no_browser'), JSON.stringify(pvMain).slice(0, 200))
  const missingAsm = await call('cad_studio_sheet', { assembly: 'no-such-asm', target: join(TMPROOT, 'nope.svg') })
  ok('errors: an unknown assembly comes back as assembly_not_found',
    missingAsm.ok === false && missingAsm.code === 'assembly_not_found', JSON.stringify(missingAsm).slice(0, 160))

  // (3) read-only tools must not leave rows behind.
  const rows = () => JSON.parse(readFileSync(join(DATA_DIR, 'state.json'), 'utf8')).history || []
  const before = rows().length
  await call('cad_studio_measure', { source: wide })
  await call('cad_studio_check', { source: wide })
  await call('cad_studio_sheet', { frame: false, target: join(TMPROOT, 'harness_quiet.svg'), source: wide })
  await call('cad_studio_sheet', { target: join(TMPROOT, 'harness_quiet2.svg'), source: wide })
  await call('cad_studio_export', { target: join(TMPROOT, 'harness_quiet3.step'), source: wide })
  ok('read-only tools publish nothing', rows().length === before, `${before} → ${rows().length}`)

  // (4) a script model's print() and __out are its only diagnostics; both used
  // to vanish, and triangles stayed at the value from the first build.
  const name = 'harness_diag'
  try { await call('cad_studio_doc', { action: 'delete', name }) } catch {}
  const doc = await call('cad_studio_doc', {
    action: 'create',
    name,
    params: { n: 1 },
    script: 'import Part\nn = int(P.get("n", 1))\nprint("built n=" + str(n))\ns = Part.makeBox(10, 10, 10)\nfor i in range(1, n):\n    s = s.fuse(Part.makeBox(10, 10, 10, FreeCAD.Vector(12 * i, 0, 0)))\nscene = s\n__out = {"tag": "boxes-" + str(n)}',
  })
  ok('doc script: created', doc.ok === true, JSON.stringify(doc.error))
  const tri0 = doc.triangles
  const up = await call('cad_studio_doc', { action: 'update', name, params: { n: 3 } })
  ok('doc script: print() comes back', typeof up.stdout === 'string' && /built n=3/.test(up.stdout), String(up.stdout).slice(-60))
  ok('doc script: __out comes back', up.out && up.out.tag === 'boxes-3', JSON.stringify(up.out))
  ok('doc script: triangles follow the rebuild', typeof tri0 === 'number' && typeof up.triangles === 'number' && up.triangles !== tri0, `${tri0} → ${up.triangles}`)
  await call('cad_studio_doc', { action: 'delete', name })
}

// ---- 8i-b. #46.1 golden-file checks on the SVG we hand out -----------------
// Three invariants that would have caught 0.36's misplaced arc command at the
// time: every path vertex inside the viewBox, the scene file's per-instance
// bbox equal to measure's bounds, and a valid UTF-8 XML document.
{
  const svgText = readFileSync(join(TMPROOT, 'harness_wide_auto.svg'), 'utf8')
  const vb = svgText.match(/viewBox="0 0 ([\d.]+) ([\d.]+)"/)
  // Views are <g transform="translate(..) matrix(..)"> wrappers around a
  // scale(1,-1) HLR block, so the raw path numbers are local to the view. Walk
  // the group stack and compose the 2D transforms; "inside the frame" then
  // means the drawing's own coordinates, not a local box.
  const pts = (() => {
    const mul = (A, B) => [
      A[0] * B[0] + A[2] * B[1], A[1] * B[0] + A[3] * B[1],
      A[0] * B[2] + A[2] * B[3], A[1] * B[2] + A[3] * B[3],
      A[0] * B[4] + A[2] * B[5] + A[4], A[1] * B[4] + A[3] * B[5] + A[5],
    ]
    const apply = (M, x, y) => [M[0] * x + M[2] * y + M[4], M[1] * x + M[3] * y + M[5]]
    const local = (attr) => {
      let M = [1, 0, 0, 1, 0, 0]
      const re = /(translate|scale|matrix|rotate)\(([^)]*)\)/g
      let g
      while ((g = re.exec(attr || ''))) {
        const n = (g[2].match(/-?[\d.]+/g) || []).map(Number)
        let T
        if (g[1] === 'translate') T = [1, 0, 0, 1, n[0] || 0, n[1] || 0]
        else if (g[1] === 'scale') T = [n[0], 0, 0, n.length > 1 ? n[1] : n[0], 0, 0]
        else if (g[1] === 'matrix') T = [n[0], n[1], n[2], n[3], n[4], n[5]]
        else {
          const a = (n[0] || 0) * Math.PI / 180
          T = [Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), 0, 0]
        }
        M = mul(M, T) // list applies left to right: t1 then t2 means t1 o t2
      }
      return M
    }
    const out = []
    const stack = [[1, 0, 0, 1, 0, 0]]
    const tok = /<g\b([^>]*)>|<\/g>|<path[^>]*\bd="([^"]+)"/g
    let m
    while ((m = tok.exec(svgText))) {
      if (m[0] === '</g>') { if (stack.length > 1) stack.pop(); continue }
      if (m[1] !== undefined) {
        const attr = /\btransform="([^"]*)"/.exec(m[1])?.[1]
        // nested group: world = parent o child (child applies first)
        stack.push(mul(stack[stack.length - 1], local(attr)))
        continue
      }
      const M = stack[stack.length - 1]
      const re = /([MLATmlat])([^MLATmlat]*)/g
      let g
      let cx = 0, cy = 0
      while ((g = re.exec(m[2]))) {
        const nums = (g[2].match(/-?\d+(?:\.\d+)?/g) || []).map(Number)
        const rel = g[1] === g[1].toLowerCase()
        const step = /[Aa]/.test(g[1]) ? 7 : 2
        for (let i = 0; i + step - 1 < nums.length + 1; i += step) {
          const x = nums[i], y = nums[i + 1]
          if (!Number.isFinite(x) || !Number.isFinite(y)) break
          const px = rel ? cx + x : x, py = rel ? cy + y : y
          out.push(apply(M, px, py)); cx = px; cy = py
          if (step === 2 && i + 2 >= nums.length) break
        }
      }
    }
    return out
  })()
  const W = Number(vb?.[1]), H = Number(vb?.[2])
  // +-2 mm, not +-5% of the sheet: a view shifted 60 mm must fail, and 60 mm
  // is inside a 5% band on A3 (21 mm) -- the loose band made the tooth toothless
  // (verified: shift +60 still passed until this tightened).
  const m = 2
  const inside = pts.filter(([x, y]) => x >= -m && x <= W + m && y >= -m && y <= H + m)
  ok('svg: every path vertex is inside the viewBox (+-2mm)',
    !!vb && pts.length >= 50 && inside.length === pts.length,
    `${inside.length}/${pts.length} in ${W}x${H}`)

  // The scene file is what the panel reopens; its per-instance bbox must agree
  // with what measure reports for the same pose, or framing/picking drifts.
  const scenePath = readdirSync(join(DATA_DIR, 'scenes'))
    .filter((f) => f.endsWith('.json'))
    .map((f) => join(DATA_DIR, 'scenes', f))
    .find((f) => {
      try { return JSON.parse(readFileSync(f, 'utf8'))?.assembly?.title === 'harness_issue5_asm' } catch { return false }
    })
  ok('scene: the assembly scene file is found for the golden check', !!scenePath, String(scenePath))
  const sc = JSON.parse(readFileSync(scenePath, 'utf8'))
  const boxes = (sc.instances || []).map((i) => i.bbox).filter(Boolean)
  const union = {
    min: [0, 1, 2].map((k) => Math.min(...boxes.map((b) => b.min[k]))),
    max: [0, 1, 2].map((k) => Math.max(...boxes.map((b) => b.max[k]))),
  }
  const meas = await call('cad_studio_measure', { assembly: 'harness_issue5_asm' })
  const near = (a, b) => a.every((v, k) => Math.abs(v - b[k]) <= 0.01)
  ok('scene: instance bbox union equals measure bounds',
    boxes.length > 0 && near(union.min, [meas.bounds.x[0], meas.bounds.y[0], meas.bounds.z[0]]) &&
    near(union.max, [meas.bounds.x[1], meas.bounds.y[1], meas.bounds.z[1]]),
    JSON.stringify({ union, bounds: meas.bounds }))

  const raw = readFileSync(join(TMPROOT, 'harness_wide_auto.svg'))
  const noBom = !(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf)
  const text = raw.toString('utf8')
  const headOk = text.startsWith('<?xml') || text.startsWith('<svg')
  ok('svg: valid UTF-8 XML, no BOM, one root',
    noBom && !text.includes('\uFFFD') && (text.match(/<svg\b/g) || []).length === 1 &&
    headOk && text.trim().endsWith('</svg>'),
    `bom=${!noBom} repl=${text.includes('\uFFFD')} roots=${(text.match(/<svg\b/g) || []).length} head=${headOk}`)
}

// ---- 8j. issue #6: export/check/measure/drawing/sheet take an assembly ----
{
  const part = join(TMPROOT, 'harness_asm6_part.step')
  await call('cad_studio_export', { target: part, code: 'import Part\nscene = Part.makeBox(20, 20, 10)' })
  const asm = await call('cad_studio_assembly', {
    parts: [{ name: 'blk', path: part }],
    instances: [{ name: 'a', part: 'blk', at: [0, 0, 0] }, { name: 'b', part: 'blk', at: [40, 0, 0] }],
    joints: [{ id: 'slide', instance: 'b', type: 'linear', axis: [1, 0, 0], min: 0, max: 40, value: 0 }],
    title: 'harness_issue6_asm',
  })
  ok('issue6: assembly built', asm.ok === true && asm.instances === 2, JSON.stringify(asm.error))

  const step = join(TMPROOT, 'harness_asm6_out.step')
  const ex = await call('cad_studio_export', { assembly: asm.assembly, target: step, check: [step] })
  ok('issue6: export takes an assembly', ex.ok === true && ex.instances === 2 && near(ex.volume, 8000, 1), JSON.stringify({ ok: ex.ok, inst: ex.instances, vol: ex.volume }))
  ok('issue6: export read-back reports the written file', ex.ok === true && Array.isArray(ex.check) && ex.check[0].exists === true && ex.check[0].solids === 2 && ex.check[0].valid === true, JSON.stringify(ex.check && ex.check[0]))

  const byTitle = await call('cad_studio_export', { model: 'harness_issue6_asm', target: join(TMPROOT, 'harness_asm6_title.step') })
  ok('issue6: a unique title resolves the assembly', byTitle.ok === true && byTitle.assembly === asm.assembly, JSON.stringify({ ok: byTitle.ok, asm: byTitle.assembly }))

  const m0 = await call('cad_studio_measure', { assembly: asm.assembly })
  ok('issue6: measure reads the assembly', m0.ok === true && near(m0.volume, 8000, 1) && near(m0.bounds.x[1], 60, 0.01), JSON.stringify({ vol: m0.volume, x: m0.bounds?.x }))

  await call('cad_studio_drive', { assembly: asm.assembly, joint: 'slide', value: 30 })
  const m1 = await call('cad_studio_measure', { assembly: asm.assembly })
  ok('issue6: measure follows the driven pose', m1.ok === true && near(m1.bounds.x[1], 90, 0.01), JSON.stringify(m1.bounds?.x))

  const ex2 = await call('cad_studio_export', { assembly: asm.assembly, target: join(TMPROOT, 'harness_asm6_out2.step'), check: [join(TMPROOT, 'harness_asm6_out2.step')] })
  ok('issue6: export follows the driven pose', ex2.ok === true && near(ex2.check[0].volume, 8000, 1) && ex2.check[0].solids === 2, JSON.stringify(ex2.check && ex2.check[0]))

  const chk = await call('cad_studio_check', { assembly: asm.assembly })
  ok('issue6: check reads the assembly', chk.ok === true && Array.isArray(chk.solids) && chk.solids.length === 2, JSON.stringify({ ok: chk.ok, n: chk.solids?.length }))
  const sheet = await call('cad_studio_sheet', { assembly: asm.assembly, target: join(TMPROOT, 'harness_asm6_sheet.svg'), size: 'A3' })
  ok('issue6: sheet draws the assembly', sheet.ok === true && Array.isArray(sheet.views), JSON.stringify({ ok: sheet.ok, views: sheet.views, err: sheet.error }))
  const draw = await call('cad_studio_sheet', { frame: false, assembly: asm.assembly, target: join(TMPROOT, 'harness_asm6_draw.svg') })
  ok('issue6: drawing draws the assembly', draw.ok === true && Array.isArray(draw.views), JSON.stringify({ ok: draw.ok, views: draw.views, err: draw.error }))
}

// ---- 8k. issue #7 / #8: in-place rebuild obeys new instances; deps volumes --
{
  const pA = join(TMPROOT, 'harness_asm7_a.step')
  const pB = join(TMPROOT, 'harness_asm7_b.step')
  await call('cad_studio_export', { target: pA, code: 'import Part\nscene = Part.makeBox(20, 20, 10)' })
  await call('cad_studio_export', { target: pB, code: 'import Part\nscene = Part.makeBox(10, 10, 10)' })

  const first = await call('cad_studio_assembly', {
    parts: [{ name: 'a', path: pA }],
    instances: [{ name: 'a1', part: 'a', at: [0, 0, 0] }],
    joints: [{ id: 'slide', instance: 'a1', type: 'linear', axis: [1, 0, 0], min: 0, max: 50, value: 0 }],
    title: 'harness_issue7_asm',
  })
  ok('issue7: baseline assembly', first.ok === true && first.instances === 1, JSON.stringify(first.error))

  // The reported bug: a rebuild that adds a part and an instance silently kept
  // the old pose and the old source list.
  const grew = await call('cad_studio_assembly', {
    assembly: 'harness_issue7_asm',
    parts: [{ name: 'a', path: pA }, { name: 'b', path: pB }],
    instances: [{ name: 'a1', part: 'a', at: [0, 0, 0] }, { name: 'b1', part: 'b', at: [40, 0, 0] }],
    measure: true,
  })
  ok('issue7: rebuild honours new instances', grew.ok === true && grew.reused === true && grew.instances === 2, JSON.stringify({ ok: grew.ok, inst: grew.instances, note: grew.note }))
  ok('issue7: measure sees the added instance', grew.ok === true && Array.isArray(grew.measure?.instances) && grew.measure.instances.length === 2, JSON.stringify(grew.measure?.instances?.map((i) => i.name)))
  ok('issue7: the joint survived (kept instance still exists)', grew.ok === true && !String(grew.warn ?? '').includes('关节'), String(grew.warn ?? ''))

  const deps = await call('cad_studio_deps', { assembly: 'harness_issue7_asm' })
  ok('issue7: source list follows the rebuild', deps.ok === true && deps.models[0].files.length === 2, JSON.stringify(deps.models[0].files.map((f) => f.part)))
  ok('issue7: new instance is in the spec', deps.ok === true && (deps.models[0].files.find((f) => f.part === 'b')?.instances ?? []).includes('b1'), JSON.stringify(deps.models[0].files.find((f) => f.part === 'b')))

  // ---- issue #8: deps must expose the assembly total, not just per-part ----
  const scenes = await call('cad_studio_scene', { action: 'list' })
  const row = (Array.isArray(scenes.items) ? scenes.items : []).find((r) => r.id === deps.models[0].sceneId)
  const m = await call('cad_studio_measure', { assembly: 'harness_issue7_asm' })
  const total = 20 * 20 * 10 + 10 * 10 * 10
  ok('issue8: deps carries totalVolume', near(deps.models[0].totalVolume, total, 1), JSON.stringify({ got: deps.models[0].totalVolume, want: total }))
  ok('issue8: deps total agrees with scene list', row ? near(row.volume, total, 1) : true, JSON.stringify({ sceneVolume: row?.volume }))
  ok('issue8: deps total agrees with measure', near(m.volume, total, 1), JSON.stringify({ m: m.volume }))
  ok('issue8: per-part rows say partVolume', deps.models[0].files.every((f) => typeof f.partVolume === 'number' && f.volume === undefined), JSON.stringify(deps.models[0].files[0]))

  const relinked = await call('cad_studio_deps', { action: 'relink', assembly: 'harness_issue7_asm', part: 'b', path: pA })
  ok('issue8: relink reports volume before/after/delta', relinked.ok === true && near(relinked.volumeBefore, total, 1) && near(relinked.volumeAfter, 8000, 1) && near(relinked.volumeDelta, 8000 - total, 1), JSON.stringify({ b: relinked.volumeBefore, a: relinked.volumeAfter, d: relinked.volumeDelta }))

  // A rebuild that drops an instance drops its joint, and must say so.
  const shrunk = await call('cad_studio_assembly', {
    assembly: 'harness_issue7_asm',
    parts: [{ name: 'a', path: pA }],
    instances: [{ name: 'a2', part: 'a', at: [0, 0, 0] }],
  })
  ok('issue7: dropped constraint is reported', shrunk.ok === true && String(shrunk.warn ?? '').includes('关节'), String(shrunk.warn ?? '(no warn)'))
}

// ---- 8l. an old pointer must heal on read (issue #15) -------------------
// ≤0.43.3 persisted `latest` as {id,title,at} while the panel resolves the
// saved look and the change ledger from docKey. Reading such a state.json must
// back-fill the fields from the history row; the file itself is left alone and
// rewritten correctly on the next publish.
{
  const name = 'issue15_heal'
  try { await call('cad_studio_doc', { action: 'delete', name }) } catch {}
  // Pin the workspace so this case never writes into a real models directory.
  const ws15 = join(TMPROOT, 'ws15')
  mkdirSync(ws15, { recursive: true })
  const made = await call('cad_studio_doc', {
    action: 'create',
    name,
    script: 'scene = Part.makeBox(P["w"], P["h"], P["d"])',
    params: { w: 40, h: 30, d: 20 },
  }, { agent: { session: { header: { cwd: ws15 } } } })
  ok('issue15: doc publishes into the session workspace', made.ok === true && made.published === true && samePath(made.dir, join(ws15, 'cad-models')), JSON.stringify(made).slice(0, 160))

  const file = join(DATA_DIR, 'state.json')
  const before = JSON.parse(readFileSync(file, 'utf8'))
  const row = (before.history || []).find((r) => r.id === (before.latest || {}).id) || {}
  ok('issue15: stored pointer is a full row', String(row.docKey || '').startsWith('model:') && Number.isFinite(row.volume), JSON.stringify(row).slice(0, 160))

  // Simulate the shape ≤0.43.3 wrote.
  before.latest = { id: before.latest.id, title: before.latest.title, at: before.latest.at }
  writeFileSync(file, JSON.stringify(before, null, 2))

  const state = JSON.parse((await hit('/cad-studio/state')).body)
  ok('issue15: /state heals an old pointer', Boolean(state.latest) && state.latest.docKey === row.docKey, JSON.stringify(state.latest))
  ok('issue15: /state keeps volume after healing', state.latest && Number.isFinite(state.latest.volume), JSON.stringify(state.latest))
  const scenes = JSON.parse((await hit('/cad-studio/scenes')).body)
  ok('issue15: /scenes heals the same pointer', Boolean(scenes.latest) && scenes.latest.docKey === row.docKey, JSON.stringify(scenes.latest))

  // Delete + undo must carry the whole row back, not a trimmed pointer.
  const drop = await call('cad_studio_scene', { action: 'delete', id: before.latest.id })
  const back = await call('cad_studio_undo', { scope: 'scene' })
  const after = JSON.parse((await hit('/cad-studio/state')).body)
  ok('issue15: undo restores the row fields', drop.ok === true && Boolean(after.latest) && after.latest.docKey === row.docKey, `${JSON.stringify(drop).slice(0, 80)} / ${JSON.stringify(after.latest)}`)
}

// ---- 8m. issue #21: patch / revert rev / traceback ----------------------
{
  const name = 'issue21_patch'
  try { await call('cad_studio_doc', { action: 'delete', name }) } catch {}
  const made = await call('cad_studio_doc', {
    action: 'create', name, kind: 'script',
    params: { h: 20 },
    script: 'scene = Part.makeBox(10, 10, P["h"])',
  })
  ok('patch: script model created', made.ok !== false && Math.round(made.volume) === 2000, JSON.stringify({ vol: made.volume }))

  const patched = await call('cad_studio_doc', { action: 'patch', name, find: 'P["h"]', replace: '40' })
  ok('patch: a unique anchor applies without resending the script', patched.ok === true && Math.round(patched.volume) === 4000, JSON.stringify({ vol: patched.volume, err: patched.error }))

  // "0" occurs several times in the script: the anchor is ambiguous, and an
  // ambiguous anchor is how a blind replace silently breaks a model.
  const amb = await call('cad_studio_doc', { action: 'patch', name, find: '0', replace: '1' })
  ok('patch: ambiguous anchor is refused with the hit count', amb.ok === false && amb.code === 'conflict' && /命中 \d+ 次/.test(amb.error || ''), JSON.stringify(amb).slice(0, 200))

  const missing = await call('cad_studio_doc', { action: 'patch', name, find: 'P["nope"]', replace: '1' })
  ok('patch: missing anchor is refused', missing.ok === false && /命中 0 次/.test(missing.error || ''), JSON.stringify(missing).slice(0, 160))

  const after = await call('cad_studio_doc', { action: 'show', name })
  ok('patch: refused patches leave the model untouched', Math.round(after.stats?.volume ?? 0) === 4000, `vol=${after.stats?.volume}`)

  const rev = Math.max(0, (after.history || []).length - 1)
  const back = await call('cad_studio_doc', { action: 'revert', name, rev })
  ok('revert rev: the recorded prior state comes back', back.ok !== false && Math.round(back.volume) === 2000, JSON.stringify({ vol: back.volume, err: back.error }).slice(0, 200))
  ok('revert rev: reports before and after', back.before && back.after && back.after.volume !== null, JSON.stringify({ before: back.before, after: back.after }).slice(0, 200))

  // A failed script must say which line, not just "unsupported operand".
  const bad = 'issue21_traceback'
  try { await call('cad_studio_doc', { action: 'delete', name: bad }) } catch {}
  await call('cad_studio_doc', { action: 'create', name: bad, kind: 'script', script: 'import Part\nscene = Part.makeBox(10, 10, 10)' })
  const broken = await call('cad_studio_doc', {
    action: 'update', name: bad,
    script: 'import Part\nscene = Part.makeBox(10, 10, 10)\nboom = 1 - Part.Solid\n',
  })
  ok('traceback: a script failure carries a traceback', broken.ok === false && broken.code === 'kernel_failed' && /Traceback/.test(broken.traceback || ''), JSON.stringify(broken).slice(0, 240))
  ok('traceback: the line number points at the user script', broken.line === 3, `line=${broken.line}`)
  ok('traceback: source_line quotes the offending line', /Part\.Solid/.test(broken.source_line || ''), `src=${broken.source_line}`)
  ok('traceback: the document was rolled back', Math.round((await call('cad_studio_doc', { action: 'show', name: bad })).stats?.volume ?? 0) === 1000, 'rolled back')
}

// ---- 8n. issue #20: rot is about the part origin; pivot moves it --------
{
  const dir = tmpdir()
  const partPath = `${dir}/issue20_box.step`
  const made = await call('cad_studio_export', { target: partPath, code: 'scene = Part.makeBox(40, 10, 10)' })
  ok('pivot: test part exported', made.ok === true && made.solids === 1, JSON.stringify({ bytes: made.bytes }))

  const bboxCentre = (inst) => {
    const bb = inst && inst.bbox
    if (!bb || !Array.isArray(bb.min) || !Array.isArray(bb.max)) return null
    return [0, 1, 2].map((i) => (bb.min[i] + bb.max[i]) / 2)
  }

  const plain = await call('cad_studio_assembly', {
    parts: [{ name: 'b', path: partPath }],
    instances: [{ name: 'o', part: 'b', at: [100, 50, 0], rot: [0, 0, 180] }],
    title: 'harness_issue20_origin',
  })
  ok('pivot: assembly built', plain.ok === true, JSON.stringify({ err: plain.error }).slice(0, 160))
  const sPlain = await loadSceneGeom(plain.sceneId)
  const rowPlain = sPlain.instances.find((i) => i.name === 'o') || {}
  ok('pivot: every instance row carries a world bbox', Array.isArray(rowPlain.bbox?.min) && rowPlain.bbox.min.length === 3, JSON.stringify(rowPlain).slice(0, 200))
  const cPlain = bboxCentre(rowPlain) || []
  ok('pivot: rotating about the origin moves the bbox centre off `at` (the documented default)', Math.abs(cPlain[0] - 100) > 15, `centre=${cPlain}`)

  const centred = await call('cad_studio_assembly', {
    parts: [{ name: 'b', path: partPath }],
    instances: [{ name: 'c', part: 'b', at: [100, 50, 0], rot: [0, 0, 180], pivot: 'center' }],
    title: 'harness_issue20_centre',
  })
  const sCentred = await loadSceneGeom(centred.sceneId)
  const cCentre = bboxCentre(sCentred.instances.find((i) => i.name === 'c')) || []
  ok('pivot:"center" keeps the bbox centre on `at`', Math.abs(cCentre[0] - 100) < 0.01 && Math.abs(cCentre[1] - 50) < 0.01, `centre=${cCentre}`)

  const explicit = await call('cad_studio_assembly', {
    parts: [{ name: 'b', path: partPath }],
    instances: [{ name: 'e', part: 'b', at: [100, 50, 0], rot: [0, 0, 180], pivot: [20, 5, 5] }],
    title: 'harness_issue20_explicit',
  })
  const sExplicit = await loadSceneGeom(explicit.sceneId)
  const cExplicit = bboxCentre(sExplicit.instances.find((i) => i.name === 'e')) || []
  ok('pivot:[x,y,z] rotates about the given point', Math.abs(cExplicit[0] - 100) < 0.01 && Math.abs(cExplicit[1] - 50) < 0.01, `centre=${cExplicit}`)

  const world = await call('cad_studio_assembly', {
    parts: [{ name: 'b', path: partPath }],
    instances: [{ name: 'w', part: 'b', at: [0, 0, 0], pivot: 'world' }],
  })
  ok('pivot:"world" is refused with an explanation', world.ok === false && /pivot/.test(world.error || ''), JSON.stringify(world).slice(0, 200))
}

// ---- 8o. every scene-JSON fetch must decode its .dcs companion ----------
// 0.33 moved geometry into the .dcs file. One open path (the file tab) fetched
// the JSON and rendered it as-is for two releases: an empty canvas with a
// "version mismatch" note. Guard the invariant, not the symptom.
{
  const csrc = readFileSync(join(HERE, '..', 'client.js'), 'utf8')
  const needle = '${ROUTE}/scene/'
  const sites = []
  for (let i = csrc.indexOf(needle); i >= 0; i = csrc.indexOf(needle, i + 1)) sites.push(i)
  const jsonSites = sites.filter((i) => csrc.slice(i, i + 260).includes("accept: 'application/json'"))
  const undecoded = jsonSites.filter((i) => !csrc.slice(i, i + 900).includes('decodeBin('))
  ok('client: a scene-JSON fetch is always followed by decodeBin', jsonSites.length >= 2 && undecoded.length === 0, `sites=${sites.length} json=${jsonSites.length} undecoded=${undecoded.length}`)
  ok('client: the empty-canvas note no longer blames a version mismatch', !/版本不一致/.test(csrc), 'text')
  // Both callers live at different nesting depths (the panel, and the file
  // viewer registered with better-sidebar). A definition nested inside Panel()
  // is invisible to the viewer, which threw `decodeBin is not defined` in the
  // tab and left the canvas empty — so pin the definition to module scope.
  const defLine = csrc.split('\n').find((l) => l.includes('const decodeBin = ')) || ''
  ok('client: decodeBin is defined at module scope', /^ {4}const decodeBin = /.test(defLine), JSON.stringify(defLine.slice(0, 60)))
  const callSites = csrc.split('\n').filter((l) => l.includes('await decodeBin(')).length
  ok('client: at least two open paths decode', callSites >= 2, `calls=${callSites}`)
}

// ---- 8p. one row per source file ----------------------------------------
// Reopening a STEP used to append a row per click, so the model picker filled
// up with identical "name_v3.0" entries. A file has one identity: path + mtime
// + size, and the row carries it.
{
  const stepPath = join(TMPROOT, 'src-once.step')
  await call('cad_studio_export', { code: 'scene = Part.makeBox(10, 10, 10)', target: stepPath })
  const first = await call('cad_studio_open', { path: stepPath })
  const second = await call('cad_studio_open', { path: stepPath })
  ok('open reuses the scene of an unchanged file', first.sceneId === second.sceneId && second.reused === true, `${first.sceneId} vs ${second.sceneId} reused=${second.reused}`)
  const rows = JSON.parse((await hit('/cad-studio/scenes')).body).scenes || []
  const mine = rows.filter((r) => r.id === first.sceneId)
  ok('reopening leaves exactly one row', mine.length === 1 && mine[0].source && mine[0].source.key.startsWith(stepPath), `rows=${mine.length}`)
  ok('the row records the source identity', /\|\d/.test(mine[0].source.key), mine[0].source.key.slice(-24))
  const docName = 'src-once-doc'
  try { await call('cad_studio_doc', { action: 'delete', name: docName }) } catch {}
  await call('cad_studio_doc', { action: 'create', name: docName, features: [{ id: 'f1', kind: 'box', size: [10, 10, 10] }] })
  ok('a doc scene carries its docKey again', JSON.parse(readFileSync(join(TMPROOT, 'data', 'state.json'), 'utf8')).latest.docKey === `model:${docName}`, 'latest.docKey')
}

// ---- 8q. manual scene delete from the panel -----------------------------
// Opening a STEP publishes a scene; the user needs a way out of that row
// without going through the AI. The route mirrors the tool's semantics: the
// row and its cached geometry go, the model document does not.
{
  const stepPath = join(TMPROOT, 'src-drop.step')
  await call('cad_studio_export', { code: 'scene = Part.makeBox(12, 12, 12)', target: stepPath })
  const opened = await call('cad_studio_open', { path: stepPath })
  const id = opened.sceneId
  const bad = await hit('/cad-studio/scenes/delete', undefined, { id: 'nope' })
  ok('scene delete rejects a bad id', bad.status === 400, `${bad.status}`)
  const gone = await hit('/cad-studio/scenes/delete', undefined, { id })
  const out = JSON.parse(gone.body)
  ok('scene delete removes the row', gone.status === 200 && out.ok === true && (out.removed || []).includes(id), String(gone.body).slice(0, 120))
  const rows = JSON.parse((await hit('/cad-studio/scenes')).body).scenes || []
  ok('the deleted row is gone from the list', !rows.some((r) => r.id === id), `rows=${rows.length}`)
  ok('its scene files are gone too', !existsSync(join(TMPROOT, 'data', 'scenes', `${id}.json`)) && !existsSync(join(TMPROOT, 'data', 'scenes', `${id}.dcs`)), id)
  const csrc = readFileSync(join(HERE, '..', 'client.js'), 'utf8')
  ok('client offers a delete affordance per row', csrc.includes("'data-cad-scene-del'") && csrc.includes('/scenes/delete'), 'ui')
}

// ---- 8r. 0.45.0: drawing folded into sheet{frame:false}; spec; joint id; scene get
{
  const plate = `import Part
s = Part.makeBox(100, 60, 10)
for x in (20, 80):
    for y in (20, 40):
        s = s.cut(Part.makeCylinder(3, 10).translated(FreeCAD.Vector(x, y, 0)))
scene = s`
  const framed = await call('cad_studio_sheet', { target: join(TMPROOT, 's8r_framed.svg'), code: plate })
  const plain = await call('cad_studio_sheet', { frame: false, target: join(TMPROOT, 's8r_plain.svg'), code: plate })
  const framedSvg = framed.ok ? readFileSync(framed.path, 'utf8') : ''
  const plainSvg = plain.ok ? readFileSync(plain.path, 'utf8') : ''
  ok('8r sheet still draws a framed sheet by default', framed.ok === true && /图号|图幅/.test(framedSvg), String(framed.bytes))
  ok('8r frame:false drops the frame and title block', plain.ok === true && !/图号|图幅|比例/.test(plainSvg), String(plain.bytes))
  ok('8r frame:false still lays out the three views', JSON.stringify(plain.extents?.front) === '[100,10]' && JSON.stringify(plain.extents?.top) === '[100,60]', JSON.stringify(plain.extents))
  ok('8r frame:false reserves no title-block space', plain.sheet_mm?.[1] < framed.sheet_mm?.[1] || plain.scale >= framed.scale, JSON.stringify({ plain: [plain.sheet_mm, plain.scale], framed: [framed.sheet_mm, framed.scale] }))

  for (const stale of ['s8r_spec', 's8r_flat']) {
    try { await call('cad_studio_doc', { action: 'delete', name: stale }) } catch {}
  }
  const bySpec = await call('cad_studio_doc', { action: 'create', name: 's8r_spec', spec: { kind: 'features', features: [{ kind: 'box', size: [10, 10, 10] }] } })
  const byFlat = await call('cad_studio_doc', { action: 'create', name: 's8r_flat', kind: 'features', features: [{ kind: 'box', size: [10, 10, 10] }] })
  const specShow = await call('cad_studio_doc', { action: 'show', name: 's8r_spec' })
  const flatShow = await call('cad_studio_doc', { action: 'show', name: 's8r_flat' })
  const specVol = Math.round(specShow.stats?.volume ?? 0)
  const flatVol = Math.round(flatShow.stats?.volume ?? 0)
  ok('8r doc spec is equivalent to the flat form', bySpec.ok === true && byFlat.ok === true && specVol === flatVol && specVol === 1000, JSON.stringify({ spec: specVol, flat: flatVol, okSpec: bySpec.ok, okFlat: byFlat.ok, errSpec: bySpec.error, errFlat: byFlat.error }))

  const partA = await call('cad_studio_export', { code: 'import Part\nscene = Part.makeBox(20, 20, 5)', target: join(TMPROOT, 's8r_a.step') })
  const partB = await call('cad_studio_export', { code: 'import Part\nscene = Part.makeBox(20, 20, 5)', target: join(TMPROOT, 's8r_b.step') })
  const asm = await call('cad_studio_assembly', { title: 's8r_asm', parts: [{ name: 'a', path: partA.path }, { name: 'b', path: partB.path }], instances: [{ name: 'A', part: 'a', at: [0, 0, 0] }, { name: 'B', part: 'b', at: [0, 0, 10] }] })
  const jointSet = await call('cad_studio_joint', { action: 'set', assembly: asm.assembly, id: 'j1', instance: 'B', type: 'linear', axis: [0, 0, 1], value: 0, min: -10, max: 10 })
  const jointDrop = await call('cad_studio_joint', { action: 'remove', assembly: asm.assembly, id: 'j1' })
  ok('8r joint remove accepts id', jointSet.ok === true && jointDrop.ok === true, JSON.stringify({ set: jointSet.ok, drop: jointDrop.ok, err: jointDrop.error }))
  const jointAlias = await call('cad_studio_joint', { action: 'set', assembly: asm.assembly, joint: 'j2', instance: 'B', type: 'linear', axis: [0, 0, 1], value: 0 })
  const jointAliasDrop = await call('cad_studio_joint', { action: 'remove', assembly: asm.assembly, joint: 'j2' })
  ok('8r joint accepts the old `joint` alias', jointAlias.ok === true && jointAliasDrop.ok === true, JSON.stringify({ set: jointAlias.ok, drop: jointAliasDrop.ok }))

  const got = await call('cad_studio_scene', { action: 'get', id: asm.sceneId })
  const miss = await call('cad_studio_scene', { action: 'get', id: 'scene-99999' })
  ok('8r scene get returns one row', got.ok === true && got.scene?.id === asm.sceneId, JSON.stringify(got).slice(0, 160))
  ok('8r scene get misses loudly', miss.ok === false && miss.code === 'missing', JSON.stringify(miss).slice(0, 160))
  for (const made of ['s8r_spec', 's8r_flat']) {
    try { await call('cad_studio_doc', { action: 'delete', name: made }) } catch {}
  }
}

// ---- 9. teardown --------------------------------------------------------
// ---- 8s. issue #34: an assembly reports its own volume, and an unknown op
// names the closest correct spelling instead of only echoing the wrong one.
{
  const dir = mkdtempSync(join(tmpdir(), 'cad-harness-vol-'))
  const mk = async (name, code) => {
    const target = `${dir}/${name}.step`
    const made = await call('cad_studio_export', { target, code })
    ok(`assembly volume: ${name} exported`, made.ok === true, JSON.stringify({ bytes: made.bytes }))
    return { name, path: target }
  }
  const block = await mk('block', 'import Part\nscene = Part.makeBox(10, 10, 10)')
  const pin = await mk('pin', 'import Part\nscene = Part.makeCylinder(2, 10)')

  const asm = await call('cad_studio_assembly', {
    parts: [block, pin],
    instances: [
      { name: 'b1', part: 'block', at: [0, 0, 0] },
      { name: 'p1', part: 'pin', at: [20, 0, 0] },
      { name: 'p2', part: 'pin', at: [40, 0, 0] },
    ],
    measure: true,
    title: 'harness_assembly_volume',
  })
  const want = 1000 + 2 * 125.664
  ok('assembly: totalVolume matches the parts it placed', asm.ok === true && near(asm.totalVolume, want, 0.05),
    JSON.stringify({ total: asm.totalVolume, want: Math.round(want * 1000) / 1000 }))
  ok('assembly: partCount is the part list length', asm.partCount === 2 && Array.isArray(asm.partVolumes) && asm.partVolumes.length === 2,
    JSON.stringify({ partCount: asm.partCount, rows: asm.partVolumes?.length }))
  // partVolumes is per *part*; totalVolume counts every placement, so a part
  // used twice contributes twice to the total.
  const summed = (asm.partVolumes || []).reduce((a, r) => a + r.volume * r.instances.length, 0)
  ok('assembly: partVolumes x instances add up to totalVolume', near(summed, asm.totalVolume, 0.01) && near(summed, want, 0.05),
    JSON.stringify({ summed: Math.round(summed * 1000) / 1000, total: asm.totalVolume }))
  const byName = new Map((asm.partVolumes || []).map((r) => [r.name, r]))
  ok('assembly: each part lists the instances built from it',
    JSON.stringify(byName.get('pin')?.instances) === JSON.stringify(['p1', 'p2']) &&
    JSON.stringify(byName.get('block')?.instances) === JSON.stringify(['b1']),
    JSON.stringify((asm.partVolumes || []).map((r) => [r.name, r.instances])))
  ok('assembly: measure agrees with the new total', near(asm.measure?.totalVolume, asm.totalVolume, 0.001),
    JSON.stringify({ measure: asm.measure?.totalVolume, total: asm.totalVolume }))

  const bad = await call('cad_studio_build', { model: 's8s_unknown_op', ops: [{ kind: 'box', size: [1, 1, 1] }, { kind: 'hole', r: 0.4, depth: 1 }] })
  const said = JSON.stringify(bad.errors ?? bad)
  ok('unknown op hint: a bare hole names the cut.with spelling',
    said.includes('不能单独当一个特征') && said.includes('with:{kind'),
    said.slice(said.indexOf('hole'), said.indexOf('hole') + 90))

  // Leave a document scene as the newest one: the pointer check below reads
  // state.json after every tool is disposed and expects `latest.docKey`.
  const doc = await call('cad_studio_doc', { action: 'create', name: `s8s_pointer_${process.pid}`, kind: 'features',
    features: [{ kind: 'box', size: [2, 2, 2] }] })
  ok('issue #34 block leaves a document scene last', doc.ok === true, JSON.stringify({ ok: doc.ok, error: doc.error }))
}

// ---- 8t. issue #36: a named one-shot build is addressable, an unnamed one is
// honestly doc-less (the pointer must not inherit a previous scene's docKey).
// The unnamed case runs FIRST so the newest scene is the named one — the
// pointer check below reads state.json last.
{
  const anon = await call('cad_studio_build', { ops: [{ kind: 'box', size: [3, 3, 3] }] })
  ok('unnamed build still publishes', anon.ok === true, JSON.stringify({ ok: anon.ok, err: anon.error }))
  const st2 = JSON.parse(readFileSync(join(TMPROOT, 'data', 'state.json'), 'utf8'))
  ok('unnamed build has no docKey (nothing to point at)', !st2.latest?.docKey && st2.latest?.title === 'feature', JSON.stringify(st2.latest))

  const named = await call('cad_studio_build', { name: 's8t_named', ops: [{ kind: 'box', size: [4, 4, 4] }] })
  ok('named build publishes', named.ok === true && typeof named.sceneId === 'string', JSON.stringify({ ok: named.ok, err: named.error }))
  const st = JSON.parse(readFileSync(join(TMPROOT, 'data', 'state.json'), 'utf8'))
  ok('named build keeps its name as the scene title', st.latest?.title === 's8t_named', JSON.stringify(st.latest))
  ok('named build keys the scene as model:<name>', st.latest?.docKey === 'model:s8t_named', JSON.stringify(st.latest?.docKey))
}

// ---- 8u. STL is a mesh: import it by sewing its triangles, and say honestly
// whether the result is a solid (closed) or just a shell (open).
{
  const dir = mkdtempSync(join(tmpdir(), 'cad-harness-stl-'))
  const stl = `${dir}/box.stl`
  const made = await call('cad_studio_export', { target: stl, code: 'import Part\nscene = Part.makeBox(10, 10, 10)' })
  ok('stl import: fixture exported', made.ok === true && existsSync(stl), JSON.stringify({ bytes: made.bytes, err: made.error }))

  const name = `s8u_stl_${process.pid}`
  const doc = await call('cad_studio_doc', { action: 'create', name, from: stl })
  ok('stl import: a closed mesh becomes a solid of the right volume',
    doc.ok === true && near(doc.volume, 1000, 1), JSON.stringify({ ok: doc.ok, volume: doc.volume, err: doc.error }))
  // The import must be a real document, not a one-shot scene: a rebuild re-reads
  // the STL through params.source and lands on the same solid.
  const again = await call('cad_studio_doc', { action: 'update', name })
  ok('stl import: the document rebuilds from its source file',
    again.ok === true && near(again.volume, 1000, 1), JSON.stringify({ ok: again.ok, volume: again.volume, err: again.error }))

  const bad = `${dir}/bad.stl`
  writeFileSync(bad, 'definitely not a mesh')
  const broken = await call('cad_studio_doc', { action: 'create', name: `s8u_bad_${process.pid}`, from: bad })
  ok('stl import: a file that is not a mesh fails loudly', broken.ok === false || broken.evaluated === false,
    JSON.stringify({ ok: broken.ok, evaluated: broken.evaluated, error: String(broken.error ?? '').slice(0, 80) }))
}

// ---- 8v. A named one-shot build publishes a scene keyed model:<name> but has
// no document; model= must still resolve it by replaying the stored ops, and
// must not fall back to "pass either source …" (issue #39).
{
  const name = `s8v_named_${process.pid}`
  const made = await call('cad_studio_build', {
    name,
    ops: [
      { kind: 'box', size: [100, 60, 10] },
      { kind: 'cut', with: { kind: 'hole', at: [10, 10, 10], r: 3, depth: 10 } },
      { kind: 'cut', with: { kind: 'hole', at: [90, 10, 10], r: 3, depth: 10 } },
      { kind: 'cut', with: { kind: 'hole', at: [10, 50, 10], r: 3, depth: 10 } },
      { kind: 'cut', with: { kind: 'hole', at: [90, 50, 10], r: 3, depth: 10 } },
    ],
  })
  ok('named build: publishes a scene with the model key', made.ok === true && String(made.sceneId).startsWith('scene-'), JSON.stringify(made).slice(0, 160))
  const m = await call('cad_studio_measure', { model: name })
  ok('named build: measure(model=) replays the ops',
    m.ok === true && near(m.volume, 60000 - 4 * Math.PI * 9 * 10, 1), JSON.stringify({ ok: m.ok, volume: m.volume, error: m.error }))
  const unknown = await call('cad_studio_measure', { model: `s8v_nope_${process.pid}` })
  ok('named build: an unknown model still errors', unknown.ok === false, JSON.stringify({ ok: unknown.ok }))
}

// ---- 8w. The scene's per-instance bbox is the tight box, not BoundBox: a torus
// reads 115.77 wide under BoundBox and 100 under optimalBoundingBox (issue #39).
{
  const dir = mkdtempSync(join(tmpdir(), 'cad-harness-bbox-'))
  const step = `${dir}/torus.step`
  const ex = await call('cad_studio_export', { target: step, code: 'import Part\nscene = Part.makeTorus(40, 10)' })
  ok('instance bbox: torus fixture exported', ex.ok === true && existsSync(step), JSON.stringify({ err: ex.error }))
  const asm = await call('cad_studio_assembly', { parts: [{ name: 'torus', path: step }], instances: [{ name: 't', part: 'torus' }] })
  ok('instance bbox: assembly published', asm.ok === true, JSON.stringify({ ok: asm.ok, err: asm.error }))
  const scene = JSON.parse(readFileSync(join(DATA_DIR, 'scenes', `${asm.sceneId}.json`), 'utf8'))
  const bb = scene.instances?.[0]?.bbox
  ok('instance bbox: tight (torus is 100 x 100 x 20)',
    bb && near(bb.max[0], 50, 0.01) && near(bb.min[0], -50, 0.01) && near(bb.max[2], 10, 0.01),
    JSON.stringify(bb))
}

// ---- 9b. #51: a published payload carries its row; a row lost from
// state.json is recovered from that payload instead of reading as "missing".
{
  const made = await call('cad_studio_doc', { action: 'create', name: 's51_板', spec: { kind: 'features', features: [{ kind: 'box', size: [20, 20, 5] }] } })
  const id = made.sceneId
  const payloadPath = join(DATA_DIR, 'scenes', `${id}.json`)
  const raw = JSON.parse(readFileSync(payloadPath, 'utf8'))
  ok('9b a published payload carries its list row', raw?.row?.id === id && raw.row.title === 's51_板', JSON.stringify(raw?.row ?? null).slice(0, 140))
  // Simulate the merge race: the row is gone from state.json but the payload
  // and its .dcs companion remain (the orphaned scene-81.json this issue saw).
  const statePath = join(DATA_DIR, 'state.json')
  const diskState = JSON.parse(readFileSync(statePath, 'utf8'))
  diskState.history = (diskState.history || []).filter((h) => h.id !== id)
  if (diskState.latest && diskState.latest.id === id) diskState.latest = diskState.history[0] ?? null
  writeFileSync(statePath, JSON.stringify(diskState))
  // A fresh process only knows what is on disk.
  const tools3 = new Map()
  const ctx3 = { logger: ctx.logger, effect: (fn) => fn(), get: () => undefined, tools: { register: (d) => { tools3.set(d.name, d); return () => {} } }, webServer: { register: () => () => {} } }
  apply(ctx3, { dataDir: DATA_DIR })
  const got = await tools3.get('cad_studio_scene').execute({ action: 'get', id })
  ok('9b scene get recovers a row lost from state.json', got.ok === true && got.scene?.id === id, JSON.stringify(got).slice(0, 180))
  ok('9b the recovered scene still has its payload', existsSync(join(DATA_DIR, 'scenes', `${id}.dcs`)), id)
  const listed = await tools3.get('cad_studio_scene').execute({ action: 'list' })
  ok('9b the recovered row shows up in the list', (listed.items || []).some((r) => r.id === id), `rows=${listed.scenes}`)
  await call('cad_studio_doc', { action: 'delete', name: 's51_板' }).catch(() => {})
}

// ---- 9d. #51: a publish overlapping a panel edit must keep both writes
{
  const pre = await call('cad_studio_doc', { action: 'create', name: 's51_先有', spec: { kind: 'features', features: [{ kind: 'box', size: [9, 9, 5] }] } })
  const [pub, ren] = await Promise.all([
    call('cad_studio_doc', { action: 'create', name: 's51_重叠', spec: { kind: 'features', features: [{ kind: 'box', size: [13, 13, 5] }] } }),
    call('cad_studio_scene', { action: 'rename', id: pre.sceneId, title: 's51_先有_改名' }),
  ])
  ok('9d overlapping publish and rename both succeed', pub.ok === true && ren.ok === true, JSON.stringify({ pub: pub.ok, ren: ren.ok, err: pub.error || ren.error }))
  const list = await call('cad_studio_scene', { action: 'list' })
  const items = list.items || []
  ok('9d the published row is still listed after the panel edit', items.some((r) => r.id === pub.sceneId), `rows=${list.scenes}`)
  ok('9d the renamed row keeps its new title', items.some((r) => r.id === pre.sceneId && r.title === 's51_先有_改名'), JSON.stringify(items.find((r) => r.id === pre.sceneId)))
  const payload = JSON.parse(readFileSync(join(DATA_DIR, 'scenes', `${pre.sceneId}.json`), 'utf8'))
  ok('9d the payload row follows the rename', payload?.row?.title === 's51_先有_改名', JSON.stringify(payload?.row ?? null).slice(0, 120))
  for (const name of ['s51_先有', 's51_重叠']) await call('cad_studio_doc', { action: 'delete', name }).catch(() => {})
}

// ---- 9c. #51: publishes that overlap must not reuse an id or drop a row
{
  const made = await Promise.all([
    call('cad_studio_doc', { action: 'create', name: 's51_并发a', spec: { kind: 'features', features: [{ kind: 'box', size: [11, 11, 5] }] } }),
    call('cad_studio_doc', { action: 'create', name: 's51_并发b', spec: { kind: 'features', features: [{ kind: 'box', size: [12, 12, 5] }] } }),
  ])
  const ids = made.map((m) => m.sceneId)
  const list = await call('cad_studio_scene', { action: 'list' })
  const rows = (list.items || []).filter((r) => ids.includes(r.id))
  ok('9c overlapping publishes get distinct ids', new Set(ids).size === 2 && ids.every((id) => /^scene-\d+$/.test(id)), ids.join(','))
  ok('9c both rows land in the list', rows.length === 2, `rows=${rows.length} ids=${ids.join(',')}`)
  ok('9c both payloads carry their own row', ids.every((id) => {
    try { return JSON.parse(readFileSync(join(DATA_DIR, 'scenes', `${id}.json`), 'utf8')).row?.id === id } catch { return false }
  }), ids.join(','))
  for (const name of ['s51_并发a', 's51_并发b']) await call('cad_studio_doc', { action: 'delete', name }).catch(() => {})
}


// ---- 9e. #53: alsoStl writes an STL next to the export, for model= too
{
  const made = await call('cad_studio_doc', { action: 'create', name: 's53_板', spec: { kind: 'features', features: [{ kind: 'box', size: [60, 40, 20] }] } })
  ok('9e alsoStl fixture created', made.ok === true, JSON.stringify(made).slice(0, 120))
  const target = join(DATA_DIR, 's53_board.step')
  const out = await call('cad_studio_export', { model: 's53_板', target, alsoStl: true })
  ok('9e alsoStl still writes the STEP', out.ok === true && existsSync(target), JSON.stringify({ ok: out.ok, err: out.error, bytes: out.bytes }))
  ok('9e alsoStl writes the sidecar STL', out.ok === true && !!out.stl && existsSync(out.stl.path) && out.stl.facets > 0 && out.stl.bytes > 0, JSON.stringify(out.stl ?? null))
  const body = out.stl ? readFileSync(out.stl.path, 'utf8') : ''
  ok('9e the sidecar holds real facets', /facet normal/.test(body) && /endsolid/.test(body.trim().slice(-40)), JSON.stringify(body.slice(0, 40)))
  // A sidecar that cannot be written must not fail the STEP export.
  const odd = await call('cad_studio_export', { model: 's53_板', target: join(DATA_DIR, 'scenes'), alsoStl: true })
  ok('9e a failed sidecar is reported, not thrown', odd.ok === false ? true : Array.isArray(odd.warnings) && odd.warnings.some((w) => /stl not written/.test(w)), JSON.stringify({ ok: odd.ok, warn: odd.warnings, err: odd.error }).slice(0, 160))
  await call('cad_studio_doc', { action: 'delete', name: 's53_板' }).catch(() => {})
}

// ---- 9e. #54.1: mesh output no longer carries the kernel progress noise
{
  await call('cad_studio_doc', { action: 'create', name: 's54_mesh', spec: { kind: 'features', features: [{ kind: 'box', size: [30, 30, 10] }] } })
  const quiet = await call('cad_studio_mesh', { model: 's54_mesh', target: join(DATA_DIR, 's54_mesh.stl') })
  ok('9e mesh: default output drops progress lines', quiet.ok === true && !/\r/.test(String(quiet.stdout)) && !/saving/i.test(String(quiet.stdout)), JSON.stringify(String(quiet.stdout)).slice(0, 160))
  const raw = await call('cad_studio_mesh', { model: 's54_mesh', target: join(DATA_DIR, 's54_mesh_raw.stl'), quiet: false })
  ok('9e mesh: quiet:false keeps the raw log', raw.ok === true && String(raw.stdout).length >= String(quiet.stdout).length, JSON.stringify({ raw: String(raw.stdout).length, quiet: String(quiet.stdout).length }))
  await call('cad_studio_doc', { action: 'delete', name: 's54_mesh' }).catch(() => {})
}

// ---- 9e. #54.2: fillet/chamfer can pick edges by point or by set
{
  const GONE = (1 - Math.PI / 4) * 1 * 1 * 10
  const two = await call('cad_studio_doc', { action: 'create', name: 's54_fillet', spec: { kind: 'features', features: [{ kind: 'box', size: [100, 100, 10] }, { kind: 'fillet', r: 1, edges: [[0, 0, 5], [100, 100, 5]] }] } })
  ok('9e fillet: an edges list selects exactly the named edges', two.ok === true && near(two.volume, 100000 - 2 * GONE, 1), JSON.stringify({ ok: two.ok, vol: two.volume, want: round(100000 - 2 * GONE), err: two.error }))
  const four = await call('cad_studio_doc', { action: 'create', name: 's54_fillet4', spec: { kind: 'features', features: [{ kind: 'box', size: [100, 100, 10] }, { kind: 'fillet', r: 1, edges: 'vertical' }] } })
  ok('9e fillet: "vertical" selects all four upright edges', four.ok === true && near(four.volume, 100000 - 4 * GONE, 1), JSON.stringify({ ok: four.ok, vol: four.volume, want: round(100000 - 4 * GONE), err: four.error }))
  const far = await call('cad_studio_doc', { action: 'create', name: 's54_filbad', spec: { kind: 'features', features: [{ kind: 'box', size: [100, 100, 10] }, { kind: 'fillet', r: 1, edges: [[500, 500, 500]] }] } })
  const farBad = (far.graph?.nodes ?? []).find((n) => n.status === 'failed')
  ok('9e fillet: a point off every edge is refused', far.evaluated === false && !!farBad && /没找到边/.test(String(farBad.message)), JSON.stringify({ evaluated: far.evaluated, msg: farBad?.message }))
  await call('cad_studio_doc', { action: 'delete', name: 's54_filbad' }).catch(() => {})
  const cham = await call('cad_studio_doc', { action: 'create', name: 's54_cham', spec: { kind: 'features', features: [{ kind: 'box', size: [100, 100, 10] }, { kind: 'chamfer', d: 2, edges: [[0, 0, 5]] }] } })
  ok('9e chamfer takes the same edge selector', cham.ok === true && near(cham.volume, 100000 - 0.5 * 2 * 2 * 10, 0.5), JSON.stringify({ ok: cham.ok, vol: cham.volume, err: cham.error }))
  for (const n of ['s54_fillet', 's54_fillet4', 's54_cham']) await call('cad_studio_doc', { action: 'delete', name: n }).catch(() => {})
}

// ---- 9e. #54.3: each feature reports the material it adds or removes
{
  const REMOVED = Math.PI * 25 * 20
  await call('cad_studio_doc', { action: 'create', name: 's54_vol', spec: { kind: 'features', features: [{ kind: 'box', size: [60, 40, 20] }, { kind: 'cut', with: { kind: 'cylinder', r: 5, h: 30, at: [30, 20, -5] } }] } })
  const list = await call('cad_studio_edit', { model: 's54_vol', action: 'list' })
  const rows = list.features || []
  const cut = rows.find((r) => r.kind === 'cut')
  ok('9e features list: the cut reports the volume it removes', !!cut && near(cut.volumeDelta, -REMOVED, 20), JSON.stringify(rows.map((r) => ({ kind: r.kind, delta: r.volumeDelta, after: r.volumeAfter }))))
  ok('9e features list: volumeAfter tracks the model volume', rows.length === 2 && near(rows[0].volumeAfter, 48000, 1) && near(rows[1].volumeAfter, 48000 - REMOVED, 20), JSON.stringify(rows.map((r) => r.volumeAfter)))
  const added = await call('cad_studio_edit', { model: 's54_vol', action: 'add', feature: { kind: 'box', size: [10, 10, 10], at: [0, 0, 20] } })
  ok('9e features add: reports the volume the edit added', added.ok === true && near(added.volumeDelta, 1000, 1), JSON.stringify({ delta: added.volumeDelta, before: added.volumeBefore, vol: added.volume }))
  await call('cad_studio_doc', { action: 'delete', name: 's54_vol' }).catch(() => {})
}

// ---- 9e. #54.4: a duplicate def is named instead of silently shadowed
{
  const script = 'def lip():\n    return 1\n\ndef lip():\n    return 2\n\nimport Part\nscene = Part.makeBox(10, 10, 2)\n'
  await call('cad_studio_doc', { action: 'create', name: 's54_dup', script })
  const upd = await call('cad_studio_doc', { action: 'update', name: 's54_dup', script })
  ok('9e doc update: reports the defs it saw', upd.ok === true && Array.isArray(upd.defs) && upd.defs.filter((d) => d === 'lip').length === 2, JSON.stringify(upd.defs))
  ok('9e doc update: a duplicate def name warns', upd.ok === true && Array.isArray(upd.warnings) && upd.warnings.some((w) => /duplicate def: lip/.test(w)), JSON.stringify(upd.warnings))
  await call('cad_studio_doc', { action: 'delete', name: 's54_dup' }).catch(() => {})
}

// ---- 9e. #54.5: an assembly must not export a half build
{
  await call('cad_studio_doc', { action: 'create', name: 's54_pa', spec: { kind: 'features', features: [{ kind: 'box', size: [20, 20, 10] }] } })
  await call('cad_studio_doc', { action: 'create', name: 's54_pb', spec: { kind: 'features', features: [{ kind: 'box', size: [10, 10, 10] }] } })
  const pa = join(DATA_DIR, 's54_pa.step')
  const pb = join(DATA_DIR, 's54_pb.step')
  await call('cad_studio_export', { model: 's54_pa', target: pa })
  await call('cad_studio_export', { model: 's54_pb', target: pb })
  const asm = await call('cad_studio_assembly', { title: 's54_asm', parts: [{ name: 'a', path: pa }, { name: 'b', path: pb }], instances: [{ name: 'i1', part: 'a' }, { name: 'i2', part: 'b' }] })
  ok('9e assembly fixture published', asm.ok === true && asm.instances === 2, JSON.stringify({ ok: asm.ok, err: asm.error }))
  const whole = await call('cad_studio_export', { assembly: asm.assembly, target: join(DATA_DIR, 's54_asm.step') })
  ok('9e a complete assembly exports', whole.ok === true && whole.bytes > 500, JSON.stringify({ ok: whole.ok, bytes: whole.bytes, err: whole.error }))
  const parked = pb + '.parked'
  renameSync(pb, parked)
  try {
    const half = await call('cad_studio_export', { assembly: asm.assembly, target: join(DATA_DIR, 's54_asm_half.step') })
    ok('9e an assembly missing a part file refuses to export', half.ok === false && /读不到|半成品/.test(String(half.error)), JSON.stringify({ ok: half.ok, err: half.error }).slice(0, 200))
    ok('9e the refused export wrote no file', !existsSync(join(DATA_DIR, 's54_asm_half.step')))
  } finally {
    renameSync(parked, pb)
  }
  for (const n of ['s54_pa', 's54_pb']) await call('cad_studio_doc', { action: 'delete', name: n }).catch(() => {})
}

for (const d of disposed.reverse()) { try { d() } catch (e) { console.log('  [dispose warn]', e.message) } }
// The persisted pointer must carry the same fields as a history row. It used
// to be a trimmed {id,title,at}, so `latest.docKey` was undefined and the panel
// could not find the saved look for the scene it was showing (issue #15).
{
  const st = JSON.parse(readFileSync(join(TMPROOT, 'data', 'state.json'), 'utf8'))
  const lat = st.latest || {}
  const row = (st.history || []).find((r) => r.id === lat.id) || {}
  ok('pointer keeps docKey', typeof lat.docKey === 'string' && lat.docKey.length > 0, JSON.stringify(lat))
  ok('pointer keeps parts/instances counts', Number.isFinite(lat.parts) && Number.isFinite(lat.instances), JSON.stringify(lat))
  ok('pointer keeps volume', row.volume === lat.volume, `${lat.volume} vs ${row.volume}`)
  ok('pointer matches its history row', row.docKey === lat.docKey && row.parts === lat.parts, `${lat.docKey}/${lat.parts} vs ${row.docKey}/${row.parts}`)
}

// ---- 8p. the declared schema must match what the implementation accepts ----
// Tool arguments pass through JSON-schema validation, which silently drops keys the
// schema does not declare; this file calls execute() directly, so a key that is read
// but undeclared stays green here and is dead on the real tool path. That is exactly
// how `assembly` stayed missing from eleven schemas through 0.43.x while the code and
// the descriptions advertised it. The wrapped execute() we get at registration reads
// `args` wholesale, so a generic "reads-but-undeclared" scan is not possible from the
// outside (tracked as a known limitation) — instead each tool that takes an assembly
// is named here, and the list fails loudly if a schema loses the key.
{
  const reg = new Map()
  const c = { logger: ctx.logger, effect: (fn) => fn(), get: () => undefined, webServer: { register: () => () => {} },
    tools: { register: (d) => { reg.set(d.name, d); return () => {} } } }
  apply(c, { modelsDir: join(TMPROOT, 'schema-models') })

  const assemTools = ['export', 'sheet', 'measure', 'check', 'unfold', 'mesh', 'section', 'drive', 'mate', 'explode', 'assembly', 'render', 'animate']
  const missing = assemTools.filter((t) => !Object.keys(reg.get('cad_studio_' + t)?.parameters?.properties ?? {}).includes('assembly'))
  ok('assembly is accepted wherever the implementation takes it', missing.length === 0, missing.join(' '))

  const blank = []
  for (const [name, def] of reg) {
    for (const [k, v] of Object.entries(def.parameters?.properties ?? {})) if (!v.description) blank.push(`${name}:${k}`)
  }
  ok('every parameter carries a description', blank.length === 0, blank.join(' '))

  const noOut = [...reg].filter(([, d]) => !d.output?.schema).map(([n]) => n)
  ok('every tool declares its output schema', noOut.length === 0, noOut.join(' '))
}

// ---- 8q. failure-code contract (0.47.0) ----
// Every refusal must be {ok:false, code, error}: a model branches on `code`
// instead of matching Chinese text. The vocabulary is closed; the wrapper
// refuses any ok:false result that leaves the list. The first ctx has been
// disposed by now, so register a fresh one and call through its own map.
{
  const local = new Map()
  const c = { logger: ctx.logger, effect: (fn) => fn(), get: () => undefined, webServer: { register: () => () => {} },
    tools: { register: (d) => { local.set(d.name, d); return () => {} } } }
  apply(c, { modelsDir: join(TMPROOT, 'schema-models') })
  const callL = async (name, args) => {
    const def = local.get('cad_studio_' + name)
    if (!def) throw new Error('tool not registered: ' + name)
    return await def.execute(args ?? {}, undefined)
  }
  const cases = [
    ['folder: unknown action', await callL('folder', { action: 'bogus' }), 'bad-input'],
    ['folder: rename a missing folder', await callL('folder', { action: 'rename', path: 'no-such-folder', to: 'x' }), 'missing'],
    ['measure: no source at all', await callL('measure', {}), 'bad-input'],
    ['measure: source and code together', await callL('measure', { source: `${TMPROOT}/a.step`, code: 'x = 1' }), 'bad-input'],
    ['open: missing .step', await callL('open', { path: `${TMPROOT}/nope.step` }), 'file_missing'],
    ['open: unsupported extension', await callL('open', { path: `${TMPROOT}/nope.fcstd` }), 'unsupported'],
    ['export: missing source file', await callL('export', { source: `${TMPROOT}/nope.step`, target: `${TMPROOT}/nope-out.step` }), 'file_missing'],
    ['doc: unknown action', await callL('doc', { action: 'bogus', name: 'no-such' }), 'bad-input'],
    ['sheet: unknown model', await callL('sheet', { model: 'no-such-model-xyz', target: `${TMPROOT}/nope-out.svg` }), 'missing'],
    ['build: unknown feature kind', await callL('build', { ops: [{ kind: 'bogus' }], title: 'bad-kind' }), 'bad-input'],
    ['scene: unknown action', await callL('scene', { action: 'bogus' }), 'bad-input'],
    ['scene: get missing id', await callL('scene', { action: 'get', id: 'scene-999999' }), 'missing'],
  ]
  for (const [label, out, want] of cases) {
    ok(`${label} → ${want}`, out?.ok === false && out?.code === want && typeof out?.error === 'string' && out.error.length > 0, `${out?.code} ${String(out?.error).slice(0, 80)}`)
  }
  // context-dependent sources keep their own codes
  const asmMissing = await callL('measure', { assembly: 'no-such-asm' })
  ok('measure: unknown assembly → assembly_not_found', asmMissing.ok === false && asmMissing.code === 'assembly_not_found', JSON.stringify(asmMissing).slice(0, 120))
  const twoSources = await callL('sheet', { source: `${TMPROOT}/a.step`, model: 'm', target: `${TMPROOT}/nope-out.svg` })
  ok('sheet: source and model together → bad-input', twoSources.ok === false && twoSources.code === 'bad-input', JSON.stringify(twoSources).slice(0, 120))
}

// ---- 8r. #64/#66: enum validation before Python, machine-readable answers,
// clean stdout, selftest, and output schema completeness --------------------
{
  const local = new Map()
  const c = { logger: ctx.logger, effect: (fn) => fn(), get: () => undefined, webServer: { register: () => () => {} },
    tools: { register: (d) => { local.set(d.name, d); return () => {} } } }
  apply(c, { modelsDir: join(TMPROOT, 'schema-models'), dataDir: DATA_DIR })
  const callL = async (name, args) => {
    const def = local.get('cad_studio_' + name)
    if (!def) throw new Error('tool not registered: ' + name)
    return await def.execute(args ?? {}, undefined)
  }
  const axisBad = await callL('section', { source: `${TMPROOT}/harness_part.step`, axis: 'Q' })
  ok('enum: section axis "Q" rejected before Python with allowed', axisBad.ok === false && axisBad.code === 'bad-input'
    && Array.isArray(axisBad.allowed) && axisBad.allowed.join(',') === 'X,Y,Z' && /axis/.test(String(axisBad.error)), JSON.stringify(axisBad).slice(0, 160))
  const sizeBad = await callL('preview', { source: `${TMPROOT}/harness_part.step`, size: 'A9' })
  ok('enum: preview size "A9" → bad-input + allowed', sizeBad.ok === false && sizeBad.code === 'bad-input' && Array.isArray(sizeBad.allowed) && sizeBad.allowed.includes('A4'), JSON.stringify(sizeBad).slice(0, 140))
  const projBad = await callL('sheet', { source: `${TMPROOT}/harness_part.step`, projection: 'bogus', target: `${TMPROOT}/8r-no.svg` })
  ok('enum: sheet projection "bogus" → bad-input + allowed', projBad.ok === false && projBad.code === 'bad-input' && Array.isArray(projBad.allowed) && projBad.allowed.join(',') === 'first,third', JSON.stringify(projBad).slice(0, 140))
  const viewsBad = await callL('sheet', { source: `${TMPROOT}/harness_part.step`, views: ['front', 'rear'], target: `${TMPROOT}/8r-no.svg` })
  ok('enum: sheet views[1]="rear" → bad-input + allowed', viewsBad.ok === false && viewsBad.code === 'bad-input' && Array.isArray(viewsBad.allowed) && viewsBad.allowed.includes('right'), JSON.stringify(viewsBad).slice(0, 140))
  const fmtBad = await callL('preview', { source: `${TMPROOT}/harness_part.step`, format: 'bmp' })
  ok('enum: preview format "bmp" → bad-input + allowed', fmtBad.ok === false && fmtBad.code === 'bad-input' && Array.isArray(fmtBad.allowed) && fmtBad.allowed.join(',') === 'png,svg', JSON.stringify(fmtBad).slice(0, 140))
  const sizeCase = await callL('sheet', { code: 'import Part\nscene = Part.makeBox(10,10,10)', size: 'a4', target: join(TMPROOT, '8r-case.svg'), title: '8r' })
  ok('enum: sheet size "a4" folds to A4 and still renders', sizeCase.ok === true && existsSync(join(TMPROOT, '8r-case.svg')), JSON.stringify(sizeCase).slice(0, 140))

  const meshObj = await callL('mesh', { source: `${TMPROOT}/harness_part.step`, target: `${TMPROOT}/8r.obj` })
  ok('mesh: .obj target rejected as bad-input with allowed .stl', meshObj.ok === false && meshObj.code === 'bad-input'
    && Array.isArray(meshObj.allowed) && meshObj.allowed.join(',') === '.stl' && !existsSync(`${TMPROOT}/8r.obj`), JSON.stringify(meshObj).slice(0, 140))
  const expObj = await callL('export', { source: `${TMPROOT}/harness_part.step`, target: `${TMPROOT}/8r.obj` })
  ok('export: .obj target is unsupported (not kernel_failed) with allowed', expObj.ok === false && expObj.code === 'unsupported'
    && Array.isArray(expObj.allowed) && expObj.allowed.includes('.step') && !existsSync(`${TMPROOT}/8r.obj`), JSON.stringify(expObj).slice(0, 160))
  const expNoExt = await callL('export', { source: `${TMPROOT}/harness_part.step`, target: `${TMPROOT}/8r-noext` })
  ok('export: target without extension is bad-input', expNoExt.ok === false && expNoExt.code === 'bad-input', JSON.stringify(expNoExt).slice(0, 120))

  const noShape = await callL('check', { code: '__out = {"shape": Part.makeBox(1,1,1)}' })
  ok('check(code=…) names code, not 文件, when no shape is produced', noShape.ok === false
    && Array.isArray(noShape.problems) && /没有实体：code 里/.test(String(noShape.problems[0])) && !/文件/.test(String(noShape.problems[0])),
    JSON.stringify(noShape).slice(0, 200))

  const cleanOut = await callL('export', { source: `${TMPROOT}/harness_part.step`, target: `${TMPROOT}/8r-clean.step` })
  ok('export stdout carries no FreeCAD banner / STEP statistics', cleanOut.ok === true
    && !/FreeCAD|Statistics on Transfer|Transfer Mode/.test(String(cleanOut.stdout ?? '')), `stdout=${String(cleanOut.stdout ?? '').slice(0, 120)}`)

  const asmBad = await callL('assembly', { assembly: 'asm-nope' })
  ok('assembly: unknown asm id → assembly_not_found + available', asmBad.ok === false && asmBad.code === 'assembly_not_found'
    && Array.isArray(asmBad.available) && asmBad.available.length > 0, JSON.stringify(asmBad).slice(0, 160))
  const depsBad = await callL('deps', { action: 'list', assembly: 'asm-nope' })
  ok('deps: unknown asm id → assembly_not_found + available', depsBad.ok === false && depsBad.code === 'assembly_not_found'
    && Array.isArray(depsBad.available), JSON.stringify(depsBad).slice(0, 160))
  const jointBad = await callL('joint', { assembly: 'asm-nope' })
  ok('joint: unknown asm id → available[]', jointBad.ok === false && jointBad.code === 'assembly_not_found'
    && Array.isArray(jointBad.available) && jointBad.available.length > 0, JSON.stringify(jointBad).slice(0, 160))

  const missFile = await callL('measure', { source: join(TMPROOT, '8r-nope.step') })
  ok('file_missing carries candidates[]', missFile.ok === false && missFile.code === 'file_missing'
    && Array.isArray(missFile.candidates) && missFile.candidates.length > 0, JSON.stringify(missFile).slice(0, 200))

  // output.schema: every schema carries shared failure fields + partial note;
  // measure/check cover the real return fields instead of a three-key stub.
  const schemas = [...local.entries()].filter(([, d]) => d.output?.schema)
  const noPartial = schemas.filter(([, d]) => !/partial/.test(String(d.output.schema.description ?? ''))).map(([n]) => n)
  ok('schema: every output.schema is marked partial or complete', noPartial.length === 0, noPartial.join(' '))
  const bareFail = schemas.filter(([, d]) => !d.output.schema.properties?.allowed || !d.output.schema.properties?.candidates).map(([n]) => n)
  ok('schema: shared failure fields (allowed/candidates/available) declared everywhere', bareFail.length === 0, bareFail.join(' '))
  ok('schema: measure declares its real fields (bounds/size/centroid/distance)',
    ['bounds', 'size', 'centroid', 'distance', 'density_g_cm3', 'mass_g', 'faces', 'edges'].every((k) => local.get('cad_studio_measure').output.schema.properties[k]),
    Object.keys(local.get('cad_studio_measure').output.schema.properties).join(','))
  ok('schema: check declares solids[] fields', !!(local.get('cad_studio_check').output.schema.properties.solids?.items?.properties?.thinWalls),
    JSON.stringify(local.get('cad_studio_check').output.schema.properties.solids ?? {}).slice(0, 120))

  const self = await callL('selftest', {})
  const names = (self.cases ?? []).map((x) => x.name).join(',')
  ok('selftest: all real cases pass and report version/pid', self.ok === true && self.failed === 0
    && typeof self.version === 'string' && self.version.length > 0 && Number.isFinite(self.workerPid) && self.workerPid > 0
    && ['kernel', 'worker.reuse', 'measure', 'check', 'joint', 'interference', 'sheet.render', 'preview.render'].every((n) => names.includes(n)),
    `ok=${self.ok} failed=${self.failed} pid=${self.workerPid} cases=${names}`)

  // ---- #68 item 1: file_missing candidates stay in the caller's directory ----
  const { mkdirSync, copyFileSync } = await import('node:fs')
  const candDir = join(TMPROOT, 'cand-dir')
  mkdirSync(candDir, { recursive: true })
  copyFileSync(join(TMPROOT, 'harness_part.step'), join(candDir, 'mug.step'))
  copyFileSync(join(TMPROOT, 'harness_part.step'), join(candDir, 'mug-v2.step'))
  const missDir = await callL('measure', { source: join(candDir, 'mug-045.step') })
  ok('file_missing candidates stay in the caller directory (no cwd noise)',
    missDir.ok === false && missDir.code === 'file_missing' && Array.isArray(missDir.candidates)
    && missDir.candidates.length > 0 && missDir.candidates.every((c) => dirname(c) === candDir),
    JSON.stringify(missDir.candidates ?? []).slice(0, 240))

  // ---- #68 item 2: check(code=...) with no shape is bad-input, not kernel_failed ----
  const checkEmpty = await callL('check', { code: 'x = 1' })
  ok('check: code with no shape → bad-input + problems in hint',
    checkEmpty.ok === false && checkEmpty.code === 'bad-input'
    && Array.isArray(checkEmpty.problems) && checkEmpty.problems.some((p) => /没有实体/.test(String(p)))
    && typeof checkEmpty.hint === 'string' && checkEmpty.hint.includes('没有实体'),
    JSON.stringify(checkEmpty).slice(0, 240))
  const checkBoom = await callL('check', { code: 'raise RuntimeError("boom")' })
  ok('check: a real kernel exception stays kernel_failed', checkBoom.ok === false && checkBoom.code === 'kernel_failed',
    JSON.stringify(checkBoom).slice(0, 200))

  // ---- #68 item 3: balloons clear the geometry boxes and each other ----
  const balSvg = join(TMPROOT, 'harness_bom_68.svg')
  const balSheet = await callL('sheet', {
    assembly: 'harness_issue5_asm', target: balSvg, size: 'A4',
    materials: { blk: '6061-T6' }, overwrite: true,
  })
  const balText = balSheet.ok ? readFileSync(balSvg, 'utf8') : ''
  const balRe = /<g data-bom-ref="(\d+)"[^>]*><path d="M [^"]*"\/><circle cx="([^"]+)" cy="([^"]+)" r="([^"]+)"/g
  const balPts = []
  for (const m of balText.matchAll(balRe)) balPts.push({ no: Number(m[1]), x: Number(m[2]), y: Number(m[3]), r: Number(m[4]) })
  const rectDist = (x, y, r) => {
    const cx = Math.min(Math.max(x, r.x), r.x + r.w)
    const cy = Math.min(Math.max(y, r.y), r.y + r.h)
    return Math.hypot(x - cx, y - cy)
  }
  const layout = Array.isArray(balSheet.layout) ? balSheet.layout : []
  const clearGeom = balPts.every((b) => layout.every((r) => rectDist(b.x, b.y, r) >= b.r + 0.5))
  const clearEach = balPts.every((a, i) => balPts.every((b, j) => i === j || Math.hypot(a.x - b.x, a.y - b.y) >= a.r + b.r + 1.5))
  ok('sheet: balloons clear every view box (no callout on the geometry)',
    balPts.length > 0 && clearGeom,
    `${balPts.length} balloons, layout=${JSON.stringify(layout)}`)
  ok('sheet: balloons do not overlap each other', balPts.length > 0 && clearEach,
    balPts.map((b) => `${b.no}@${b.x.toFixed(1)},${b.y.toFixed(1)}`).join(' '))

  // ---- #66 item 5: overwrite default + prune --keep + schemaVersion ----
  const existFile = join(TMPROOT, '8r-exists.step')
  const firstExp = await callL('export', { source: join(TMPROOT, 'harness_part.step'), target: existFile })
  const secondExp = await callL('export', { source: join(TMPROOT, 'harness_part.step'), target: existFile })
  const thirdExp = await callL('export', { source: join(TMPROOT, 'harness_part.step'), target: existFile, overwrite: true })
  ok('export: an existing target is a conflict unless overwrite:true',
    firstExp.ok === true && secondExp.ok === false && secondExp.code === 'conflict' && thirdExp.ok === true,
    `first=${firstExp.ok} second=${secondExp.code} third=${thirdExp.ok}`)
  const meshTarget = existFile.replace(/\.step$/, '.stl')
  const meshFirst = await callL('mesh', { source: join(TMPROOT, 'harness_part.step'), target: meshTarget })
  const meshConflict = await callL('mesh', { source: join(TMPROOT, 'harness_part.step'), target: meshTarget })
  const meshOk = await callL('mesh', { source: join(TMPROOT, 'harness_part.step'), target: meshTarget, overwrite: true })
  ok('mesh: an existing target is a conflict unless overwrite:true',
    meshFirst.ok === true && meshConflict.ok === false && meshConflict.code === 'conflict' && meshOk.ok === true,
    `first=${meshFirst.ok} conflict=${meshConflict.code} ok=${meshOk.ok}`)
  const stateDisk = JSON.parse(readFileSync(join(DATA_DIR, 'state.json'), 'utf8'))
  ok('state.json carries schemaVersion', stateDisk.schemaVersion === 2, String(stateDisk.schemaVersion))
  const docMake = await callL('doc', { action: 'create', name: 'schema-doc', script: 'import Part\nscene = Part.makeBox(10, 10, 10)' })
  ok('doc create writes schemaVersion', docMake.ok === true, JSON.stringify(docMake).slice(0, 160))
  const docPath = join(TMPROOT, 'schema-models', 'schema-doc.json')
  ok('doc file on disk carries schemaVersion 2', existsSync(docPath) && JSON.parse(readFileSync(docPath, 'utf8')).schemaVersion === 2,
    `${docPath} -> ${existsSync(docPath) ? JSON.parse(readFileSync(docPath, 'utf8')).schemaVersion : 'n/a'}`)
  // a newer plugin's doc is refused with conflict instead of failing on undefined fields
  if (docPath) {
    const rawDoc = JSON.parse(readFileSync(docPath, 'utf8'))
    rawDoc.schemaVersion = 99
    writeFileSync(docPath, JSON.stringify(rawDoc))
    const newer = await callL('doc', { action: 'show', name: 'schema-doc' })
    ok('doc: a newer schemaVersion is refused with conflict', newer.ok === false && newer.code === 'conflict'
      && /schemaVersion=99/.test(String(newer.error ?? '')), JSON.stringify(newer).slice(0, 200))
  }
  const sceneBefore = await callL('scene', { action: 'list' })
  const keepOut = await callL('scene', { action: 'prune', keep: 1 })
  const sceneAfter = await callL('scene', { action: 'list' })
  ok('scene prune --keep N keeps only the newest N rows',
    keepOut.ok === true && (sceneAfter.items || []).length <= 1 && (sceneBefore.items || []).length >= (sceneAfter.items || []).length,
    `before=${(sceneBefore.items || []).length} after=${(sceneAfter.items || []).length} removed=${(keepOut.removed || []).length}`)

  // ---- #66 item 6: per-call timeoutMs + queue observability ----
  const badTimeout = await callL('measure', { source: join(TMPROOT, 'harness_part.step'), timeoutMs: 100 })
  ok('timeoutMs below 5000 is rejected as bad-input', badTimeout.ok === false && badTimeout.code === 'bad-input',
    JSON.stringify(badTimeout).slice(0, 160))
  const okTimeout = await callL('measure', { source: join(TMPROOT, 'harness_part.step'), timeoutMs: 60000 })
  ok('timeoutMs above the minimum is accepted', okTimeout.ok === true, JSON.stringify(okTimeout).slice(0, 160))
  const envOut = await callL('env', {})
  ok('env exposes queue/running/elapsedMs', envOut.ok !== false && typeof envOut.queue === 'number'
    && typeof envOut.running === 'number' && typeof envOut.elapsedMs === 'number' && typeof envOut.runningTool === 'string',
    JSON.stringify(envOut).slice(0, 240))
  const docOut = await callL('doctor', {})
  ok('doctor exposes queue/running/elapsedMs', docOut.ready === true && typeof docOut.queue === 'number'
    && typeof docOut.running === 'number' && typeof docOut.elapsedMs === 'number',
    JSON.stringify({ queue: docOut.queue, running: docOut.running, elapsedMs: docOut.elapsedMs }))
}

// ---- 8s. #70 (4 items) + #71 (render / animate / run script) ---------------
{
  const local = new Map()
  let captureRoute = null
  const c = { logger: ctx.logger, effect: (fn) => fn(), get: () => undefined,
    webServer: { register: ({ path, handler: h }) => { if (path === '/cad-studio') captureRoute = h; return () => {} } },
    tools: { register: (d) => { local.set(d.name, d); return () => {} } } }
  apply(c, { modelsDir: join(TMPROOT, 'schema-models'), dataDir: DATA_DIR })
  // This block gets its own apply (the top-level ctx is disposed by now); expose
  // its route so loadSceneGeom can read solved instance placements.
  handler = captureRoute
  const callL = async (name, args, exec) => {
    const def = local.get('cad_studio_' + name)
    if (!def) throw new Error('tool not registered: ' + name)
    return await def.execute(args ?? {}, exec)
  }

  // #70 item 1: the npm tarball carries every relative link target of README
  {
    const pkg = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8'))
    const readme = readFileSync(join(PLUGIN_DIR, 'README.md'), 'utf8')
    const links = [...new Set([...readme.matchAll(/\]\((?!https?:|#|mailto:)([^)\s#]+)/g)].map((m) => m[1]))]
    const filesList = pkg.files || []
    const covered = (p) => filesList.some((f) => f === p || (f.endsWith('/*') ? p.startsWith(f.slice(0, -1)) : p.startsWith(f.replace(/\/$/, '') + '/')))
    const missing = links.filter((p) => !existsSync(join(PLUGIN_DIR, p)) || !covered(p))
    ok('package files: every README relative link target is packed', links.length > 0 && missing.length === 0, missing.join(' ') || links.join(' '))
    ok('package: description tool count matches the registry (#73)',
      local.size === 31 && pkg.description.includes(`（给 AI 的 ${local.size} 个工具）`), `${local.size} tools | ${pkg.description}`)
  }

  // #70 item 2: legacy state.json -> env reports legacy=true, first write clears it
  {
    const { execFileSync } = await import('node:child_process')
    const raw = execFileSync(process.execPath, [join(HERE, 'journal-worker.mjs'), 'legacy-state'], {
      encoding: 'utf8', env: { ...process.env, CAD_STUDIO_DATA_DIR: join(TMPROOT, 'legacy-state'), TMPDIR: TMPROOT },
    })
    const res = JSON.parse(raw.trim().split('\n').pop() || '{}')
    ok('stateLegacy: a legacy state.json reports true, then the first write clears it',
      res.before === true && res.writeOk === true && res.after === false, JSON.stringify(res).slice(0, 200))
  }

  // #70 item 3: doctor's text (what a person reads) carries queue + schema state
  {
    const doc = await callL('doctor', {})
    const text = local.get('cad_studio_doctor').output.render({}, doc).map((p) => p.text ?? '').join('\n')
    ok('doctor text: queue line and state line reach the rendered text',
      /queue: \d+ waiting, \d+ running/.test(text) && /state: schemaVersion \d+/.test(text),
      text.split('\n').slice(-3).join(' | '))
    ok('doctor result: runningSession/schemaVersion/stateLegacy are exposed',
      typeof doc.runningSession === 'string' && typeof doc.schemaVersion === 'number' && typeof doc.stateLegacy === 'boolean',
      JSON.stringify({ runningSession: doc.runningSession, schemaVersion: doc.schemaVersion, stateLegacy: doc.stateLegacy }))
  }

  // #70 item 4: balloons clear the view labels and dimension texts, and no two leaders cross
  {
    const svgPath = join(TMPROOT, 'harness_bom_70.svg')
    const res = await callL('sheet', { assembly: 'harness_issue5_asm', target: svgPath, size: 'A4', materials: { blk: '6061-T6' }, overwrite: true })
    const svg = res.ok ? readFileSync(svgPath, 'utf8') : ''
    const balloons = [...svg.matchAll(/<g data-bom-ref="(\d+)"[^>]*><path d="M ([-\d.]+) ([-\d.]+) L ([-\d.]+) ([-\d.]+)"\/><circle cx="([-\d.]+)" cy="([-\d.]+)" r="([-\d.]+)"/g)]
      .map((m) => ({ no: Number(m[1]), x1: Number(m[2]), y1: Number(m[3]), x2: Number(m[4]), y2: Number(m[5]), x: Number(m[6]), y: Number(m[7]), r: Number(m[8]) }))
    const rects = []
    for (const cell of res.layout ?? []) {
      const tw = 3.0 * 3 + 1.0
      rects.push({ x: cell.x + cell.w / 2 - tw / 2, y: cell.y - 6.0, w: tw, h: 4.2 })
      const d = (res.dimensions ?? []).find((x) => x.view === cell.view)
      if (d) {
        const dw = 0.62 * 3.2 * String(Number(d.width_mm).toFixed(2)).length + 1.0
        rects.push({ x: cell.x + cell.w / 2 - dw / 2, y: cell.y + cell.h + 9.0 + 4.2 - 3.2, w: dw, h: 4.2 })
        const dh = 0.62 * 3.2 * String(Number(d.height_mm).toFixed(2)).length + 1.0
        rects.push({ x: cell.x + cell.w + 9.0 + 7.0 - 2.0, y: cell.y + cell.h / 2 - dh / 2, w: 4.0, h: dh })
      }
    }
    const distToRect = (x, y, r) => {
      const cx = Math.min(Math.max(x, r.x), r.x + r.w)
      const cy = Math.min(Math.max(y, r.y), r.y + r.h)
      return Math.hypot(x - cx, y - cy)
    }
    const clearText = balloons.every((b) => rects.every((r) => distToRect(b.x, b.y, r) >= b.r + 0.4))
    ok('sheet: balloons clear view labels and dimension text', balloons.length > 0 && rects.length > 0 && clearText,
      `${balloons.length} balloons, ${rects.length} text rects`)
    const cross = (a, b, c2, d) => {
      const o = (p, q, r) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x)
      const o1 = o(a, b, c2), o2 = o(a, b, d), o3 = o(c2, d, a), o4 = o(c2, d, b)
      return o1 * o2 < -1e-9 && o3 * o4 < -1e-9
    }
    let crossings = 0
    for (let i = 0; i < balloons.length; i += 1) {
      for (let j = i + 1; j < balloons.length; j += 1) {
        const a = balloons[i], b = balloons[j]
        if (cross({ x: a.x1, y: a.y1 }, { x: a.x2, y: a.y2 }, { x: b.x1, y: b.y1 }, { x: b.x2, y: b.y2 })) crossings += 1
      }
    }
    ok('sheet: no two balloon leaders cross', balloons.length > 0 && crossings === 0, `crossings=${crossings}`)
  }

  // #71: render (shaded PNG, distinct colours) + animate (GIF frames change) + run script
  {
    const partA = join(TMPROOT, 'r70-gold.step')
    const partB = join(TMPROOT, 'r70-black.step')
    await callL('run', { code: `import Part\nPart.makeBox(20, 10, 10).exportStep(${JSON.stringify(partA)})`, publish: false, check: [partA] })
    await callL('run', { code: `import Part\nPart.makeBox(6, 6, 30).exportStep(${JSON.stringify(partB)})`, publish: false, check: [partB] })
    await callL('assembly', {
      title: 'r71-asm', parts: [{ name: 'beak', path: partA, color: [0.86, 0.72, 0.52] }, { name: 'tyre', path: partB, color: [0.1, 0.1, 0.1] }],
      instances: [{ name: 'beak1', part: 'beak', at: [0, 0, 0] }, { name: 'tyre1', part: 'tyre', at: [10, 0, 10] }],
      joints: [{ id: 'crank', instance: 'tyre1', type: 'revolute', axis: [0, 1, 0], origin: [13, 0, 25], value: 0, min: 0, max: 360 }],
    })
    const pngPath = join(TMPROOT, 'r71.png')
    const ren = await callL('render', { assembly: 'r71-asm', output: pngPath, size: '400x300' })
    const png = ren.ok ? readFileSync(pngPath) : Buffer.alloc(0)
    let colours = 0
    if (png.length > 8) {
      const { inflateSync } = await import('node:zlib')
      const idat = []
      for (let p = 8; p + 8 <= png.length;) {
        const len = png.readUInt32BE(p), type = png.toString('ascii', p + 4, p + 8)
        if (type === 'IDAT') idat.push(png.subarray(p + 8, p + 8 + len))
        p += 12 + len
      }
      const raw = inflateSync(Buffer.concat(idat))
      const w = ren.width, h = ren.height
      const seen = new Map()
      for (let y = 0; y < h; y += 1) {
        const row = y * (w * 3 + 1) + 1
        for (let x = 0; x < w; x += 1) {
          const k = `${raw[row + x * 3]},${raw[row + x * 3 + 1]},${raw[row + x * 3 + 2]}`
          seen.set(k, (seen.get(k) ?? 0) + 1)
        }
      }
      colours = [...seen.values()].filter((n) => n > 60).length
    }
    ok('render: shaded PNG with the right size and distinct part colours',
      ren.ok === true && png.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' && png.readUInt32BE(16) === 400 && png.readUInt32BE(20) === 300
      && ren.triangles > 0 && colours >= 3, JSON.stringify({ ok: ren.ok, tri: ren.triangles, colours, bytes: png.length }))

    const gifPath = join(TMPROOT, 'r71.gif')
    const framesDir = join(TMPROOT, 'r71-frames')
    const anim = await callL('animate', { assembly: 'r71-asm', joint: 'crank', from: 0, to: 360, steps: 8, gif: gifPath, frames: framesDir, size: '240x180', overwrite: true })
    const gif = anim.ok ? readFileSync(gifPath) : Buffer.alloc(0)
    const f0 = readFileSync(join(framesDir, 'frame-000.png'))
    const f3 = readFileSync(join(framesDir, 'frame-003.png'))
    ok('animate: looping GIF + per-frame PNGs, and the poses actually move',
      anim.ok === true && gif.subarray(0, 6).toString('ascii') === 'GIF89a' && gif.includes(Buffer.from('NETSCAPE2.0'))
      && anim.steps === 8 && anim.frames === 8 && f0.length > 0 && f3.length > 0 && !f0.equals(f3),
      JSON.stringify({ ok: anim.ok, steps: anim.steps, frames: anim.frames, bytes: gif.length }))
    ok('animate: legacy from/to keeps once/linear defaults',
      anim.ok === true && anim.loop === 'once' && anim.easing === 'linear', JSON.stringify({ loop: anim.loop, easing: anim.easing }))

    // goal: joint hierarchy (parent chain) + keyframe timeline (keys/easing/loop)
    {
      const mkStep = async (name, size) => {
        const p = join(TMPROOT, `r71-${name}.step`)
        await callL('run', { code: `import Part\nPart.makeBox(${size}).exportStep(${JSON.stringify(p)})`, publish: false, check: [p] })
        return p
      }
      const baseStep = await mkStep('hbase', '30, 20, 10')
      const rodStep = await mkStep('hrod', '10, 10, 40')
      const hier = await callL('assembly', {
        title: 'r71-hier',
        parts: [{ name: 'base', path: baseStep }, { name: 'rod', path: rodStep }],
        instances: [{ name: 'arm', part: 'base', at: [0, 0, 0] }, { name: 'hand', part: 'rod', at: [100, 0, 0] }],
        joints: [
          { id: 'shoulder', instance: 'hand', type: 'revolute', axis: [0, 0, 1], origin: [60, 0, 0], min: -180, max: 180, value: 0 },
          { id: 'elbow', instance: 'arm', type: 'revolute', axis: [0, 0, 1], origin: [0, 0, 0], min: -180, max: 180, value: 0, parent: 'shoulder' },
        ],
      })
      const hrows = await callL('joint', { action: 'list', assembly: hier.assembly })
      ok('joint hierarchy: parent is stored, listed and returned',
        hier.ok === true && hier.joints === 2 && hrows.joints?.find((j) => j.id === 'elbow')?.parent === 'shoulder' && !hrows.joints?.find((j) => j.id === 'shoulder')?.parent,
        JSON.stringify({ ok: hier.ok, err: hier.error, rows: hrows.joints }).slice(0, 260))
      const h0 = await loadSceneGeom(hier.sceneId)
      const hand0 = h0.instances.find((i) => i.name === 'hand')
      const arm0 = h0.instances.find((i) => i.name === 'arm')
      const moved = await callL('drive', { assembly: hier.assembly, joint: 'shoulder', value: 90 })
      const h1 = await loadSceneGeom(moved.sceneId)
      const hand1 = h1.instances.find((i) => i.name === 'hand')
      const arm1 = h1.instances.find((i) => i.name === 'arm')
      // shoulder pivot [60,0,0], +90 about Z: hand base [100,0,0] → [60,40,0];
      // arm base [0,0,0] → [60,-60,0]; both rotations follow the parent.
      ok('joint hierarchy: driving the parent carries the child instance through the pivot',
        moved.ok === true && near(hand1.translate[0], 60, 1e-3) && near(hand1.translate[1], 40, 1e-3) && near(hand1.translate[2], 0, 1e-3)
        && near(arm1.translate[0], 60, 1e-3) && near(arm1.translate[1], -60, 1e-3)
        && JSON.stringify(hand1.rot) !== JSON.stringify(hand0.rot) && JSON.stringify(arm1.rot) !== JSON.stringify(arm0.rot),
        JSON.stringify({ hand0: hand0.translate, hand1: hand1.translate, arm1: arm1.translate, arm0: arm0.rot, arm1: arm1.rot }).slice(0, 260))
      const elbow = await callL('drive', { assembly: hier.assembly, joint: 'elbow', value: 45 })
      const h2 = await loadSceneGeom(elbow.sceneId)
      ok('joint hierarchy: driving the child moves only its own instance',
        elbow.ok === true && JSON.stringify(h2.instances.find((i) => i.name === 'hand')) === JSON.stringify(hand1)
        && JSON.stringify(h2.instances.find((i) => i.name === 'arm').rot) !== JSON.stringify(arm1.rot),
        JSON.stringify({ hand2: h2.instances.find((i) => i.name === 'hand').rot, arm2: h2.instances.find((i) => i.name === 'arm').rot }).slice(0, 200))
      const saved = JSON.parse(readFileSync(join(DATA_DIR, 'state.json'), 'utf8'))
      const savedAsm = (saved.assemblies ?? []).find((a) => a.id === hier.assembly)
      ok('joint hierarchy: state.json persists parent',
        savedAsm?.joints?.find((j) => j.id === 'elbow')?.parent === 'shoulder', JSON.stringify(savedAsm?.joints ?? null).slice(0, 160))

      const lift = await callL('assembly', {
        title: 'r71-lift',
        parts: [{ name: 'base', path: baseStep }, { name: 'rod', path: rodStep }],
        instances: [{ name: 'a', part: 'base', at: [0, 0, 0] }, { name: 'b', part: 'rod', at: [50, 0, 0] }],
        joints: [
          { id: 'lift', instance: 'a', type: 'linear', axis: [0, 0, 1], min: -20, max: 20, value: 0 },
          { id: 'spin', instance: 'b', type: 'revolute', axis: [0, 1, 0], min: -180, max: 180, value: 0, parent: 'lift' },
        ],
      })
      const lifted = await callL('drive', { assembly: lift.assembly, joint: 'lift', value: 5 })
      const lscene = await loadSceneGeom(lifted.sceneId)
      ok('joint hierarchy: a linear parent slides both instances',
        lifted.ok === true && near(lscene.instances.find((i) => i.name === 'a').translate[2], 5, 1e-3)
        && near(lscene.instances.find((i) => i.name === 'b').translate[2], 5, 1e-3)
        && near(lscene.instances.find((i) => i.name === 'b').translate[0], 50, 1e-3),
        JSON.stringify(lscene.instances.map((i) => [i.name, i.translate])).slice(0, 160))

      const badParent = await callL('joint', { action: 'set', assembly: hier.assembly, id: 'orphan', instance: 'arm', parent: 'ghost' })
      ok('joint hierarchy: unknown parent is bad-input with available[]',
        badParent.ok === false && badParent.code === 'bad-input' && /父关节不存在/.test(String(badParent.error)) && Array.isArray(badParent.available), JSON.stringify(badParent).slice(0, 160))
      const selfParent = await callL('joint', { action: 'set', assembly: hier.assembly, id: 'selfparent', instance: 'arm', parent: 'selfparent' })
      ok('joint hierarchy: self-parent is rejected', selfParent.ok === false && /自己/.test(String(selfParent.error)), String(selfParent.error))
      const cycle = await callL('joint', { action: 'set', assembly: hier.assembly, id: 'shoulder', instance: 'hand', type: 'revolute', axis: [0, 0, 1], origin: [60, 0, 0], parent: 'elbow' })
      ok('joint hierarchy: a cycle is rejected before mutating', cycle.ok === false && /成环/.test(String(cycle.error)), String(cycle.error))
      const still = await callL('joint', { action: 'list', assembly: hier.assembly })
      ok('joint hierarchy: failed reparent leaves the chain intact',
        still.joints.find((j) => j.id === 'shoulder').parent === undefined && still.joints.find((j) => j.id === 'elbow').parent === 'shoulder',
        JSON.stringify(still.joints).slice(0, 160))
      const dup = await callL('joint', { action: 'set', assembly: hier.assembly, id: 'extra', instance: 'hand', type: 'revolute', parent: 'elbow' })
      ok('joint hierarchy: a second joint on one instance is rejected', dup.ok === false && /每个实例只能有一个关节/.test(String(dup.error)), String(dup.error))
      const rmParent = await callL('joint', { action: 'remove', assembly: hier.assembly, joint: 'shoulder' })
      ok('joint hierarchy: removing a parent with children is a conflict naming them', rmParent.ok === false && rmParent.code === 'conflict' && /elbow/.test(String(rmParent.error)), JSON.stringify(rmParent).slice(0, 160))
      const flat = await callL('joint', { action: 'set', assembly: hier.assembly, joint: 'elbow', instance: 'arm', type: 'revolute', axis: [0, 0, 1], origin: [0, 0, 0] })
      const afterFlat = await callL('joint', { action: 'remove', assembly: hier.assembly, joint: 'shoulder' })
      ok('joint hierarchy: clearing parent lets the old parent be removed',
        flat.ok === true && flat.joint.parent === undefined && afterFlat.ok === true, JSON.stringify({ flat: flat.joint, rm: afterFlat.error }).slice(0, 200))

      const animDir = join(TMPROOT, 'r71-anim-keys')
      rmSync(animDir, { recursive: true, force: true })
      const play = async (tag, args) => {
        const fdir = join(animDir, tag)
        mkdirSync(fdir, { recursive: true })
        const r = await callL('animate', { assembly: 'r71-asm', joint: 'crank', frames: fdir, size: '160x120', steps: 5, ...args })
        const n = Number(r.steps) || 5
        const fr = []
        for (let k = 0; k < n; k += 1) {
          const fp = join(fdir, `frame-${String(k).padStart(3, '0')}.png`)
          fr.push(existsSync(fp) ? readFileSync(fp) : Buffer.alloc(0))
        }
        return { r, fr }
      }
      // peak 90° (180° is visually identical on r71's symmetric box, so it
      // cannot prove the middle frame differs from the endpoints).
      const tri = await play('tri', { keys: [{ t: 0, value: 0 }, { t: 0.5, value: 90 }, { t: 1, value: 0 }] })
      ok('animate keys: three keyframes interpolate through the middle and return',
        tri.r.ok === true && tri.r.steps === 5 && tri.r.loop === 'once' && tri.fr.every((b) => b.length > 0)
        && tri.fr[0].equals(tri.fr[4]) && tri.fr[1].equals(tri.fr[3]) && !tri.fr[0].equals(tri.fr[2]),
        JSON.stringify({ ok: tri.r.ok, err: tri.r.error, steps: tri.r.steps }).slice(0, 200))
      const eased = await play('eased', { keys: [{ t: 0, value: 0 }, { t: 1, value: 100 }], easing: 'ease-in' })
      const ref25 = await play('ref25', { from: 0, to: 25, steps: 3 })
      ok('animate easing: ease-in squares the midpoint (frame2 = 25 of 0..100)',
        eased.r.ok === true && eased.r.easing === 'ease-in' && ref25.r.ok === true
        && eased.fr[2].equals(ref25.fr[2]) && !eased.fr[2].equals((await play('lin50', { from: 0, to: 50, steps: 3 })).fr[2]),
        JSON.stringify({ ok: eased.r.ok, easing: eased.r.easing, err: eased.r.error }).slice(0, 200))
      const pp = await play('pp', { from: 0, to: 100, loop: 'pingpong' })
      ok('animate loop pingpong: 0→1→0 without a duplicated endpoint',
        pp.r.ok === true && pp.r.loop === 'pingpong'
        && pp.fr[1].equals(pp.fr[4]) && pp.fr[2].equals(pp.fr[3]) && !pp.fr[0].equals(pp.fr[2]),
        JSON.stringify({ ok: pp.r.ok, loop: pp.r.loop, err: pp.r.error }).slice(0, 200))
      const rp = await play('repeat', { from: 0, to: 360, loop: 'repeat' })
      ok('animate loop repeat: a full cycle in steps frames, last frame still moving',
        rp.r.ok === true && rp.r.loop === 'repeat' && rp.fr.every((b) => b.length > 0) && !rp.fr[0].equals(rp.fr[3]),
        JSON.stringify({ ok: rp.r.ok, loop: rp.r.loop, err: rp.r.error }).slice(0, 200))

      const badEase = await callL('animate', { assembly: 'r71-asm', joint: 'crank', from: 0, to: 10, steps: 2, easing: 'bounce' })
      ok('animate easing: unknown name is bad-input with allowed[]',
        badEase.ok === false && badEase.code === 'bad-input' && Array.isArray(badEase.allowed) && badEase.allowed.includes('linear') && badEase.allowed.includes('ease-in'),
        JSON.stringify(badEase).slice(0, 160))
      const badLoop = await callL('animate', { assembly: 'r71-asm', joint: 'crank', from: 0, to: 10, steps: 2, loop: 'bounce' })
      ok('animate loop: unknown mode is bad-input with allowed[]',
        badLoop.ok === false && badLoop.code === 'bad-input' && Array.isArray(badLoop.allowed) && badLoop.allowed.includes('repeat'), JSON.stringify(badLoop).slice(0, 160))
      const badOrder = await callL('animate', { assembly: 'r71-asm', joint: 'crank', keys: [{ t: 0.5, value: 0 }, { t: 0.5, value: 10 }], steps: 2 })
      ok('animate keys: non-increasing t is rejected', badOrder.ok === false && badOrder.code === 'bad-input' && /严格递增/.test(String(badOrder.error)), String(badOrder.error).slice(0, 120))
      const keyAndTo = await callL('animate', { assembly: 'r71-asm', joint: 'crank', keys: [{ t: 0, value: 0 }, { t: 1, value: 10 }], from: 0, to: 10, steps: 2 })
      ok('animate keys: keys together with from/to is rejected', keyAndTo.ok === false && keyAndTo.code === 'bad-input' && /同时用/.test(String(keyAndTo.error)), String(keyAndTo.error).slice(0, 120))
      const badRange = await callL('animate', { assembly: 'r71-asm', joint: 'crank', keys: [{ t: 0, value: 0 }, { t: 1.5, value: 10 }], steps: 2 })
      ok('animate keys: t outside 0..1 is rejected', badRange.ok === false && badRange.code === 'bad-input' && /0\.\.1/.test(String(badRange.error)), String(badRange.error).slice(0, 120))
    }

    // Optional POV-Ray renderer: same render/animate tools, one parameter.
    {
      const badRenderer = await callL('render', { assembly: 'r71-asm', output: join(TMPROOT, 'r71-bad-renderer.png'), size: '64x64', renderer: 'cycles' })
      ok('render renderer: an unknown renderer is bad-input with allowed[]',
        badRenderer.ok === false && badRenderer.code === 'bad-input' && Array.isArray(badRenderer.allowed) && badRenderer.allowed.includes('povray'),
        JSON.stringify(badRenderer).slice(0, 160))

      const oldPovEnv = process.env.CAD_STUDIO_POVRAY
      process.env.CAD_STUDIO_POVRAY = join(TMPROOT, 'no-such-povray-binary')
      const missPov = await callL('render', { assembly: 'r71-asm', output: join(TMPROOT, 'r71-pov-missing.png'), size: '64x64', renderer: 'povray' })
      if (oldPovEnv === undefined) delete process.env.CAD_STUDIO_POVRAY
      else process.env.CAD_STUDIO_POVRAY = oldPovEnv
      ok('render povray: a missing povray binary is unavailable, not a crash',
        missPov.ok === false && missPov.code === 'unavailable' && !existsSync(join(TMPROOT, 'r71-pov-missing.png')),
        JSON.stringify(missPov).slice(0, 160))
      ok('render povray: missing binary carries install guidance asking the user',
        missPov.installGuide && Array.isArray(missPov.installGuide.missing) && missPov.installGuide.missing.includes('povray')
        && /需要我帮你安装吗/.test(missPov.installGuide.userPrompt || '')
        && missPov.installGuide.actions?.povray?.steps?.length > 0,
        JSON.stringify(missPov.installGuide).slice(0, 200))

      const povExe = process.env.CAD_STUDIO_POVRAY || (__binSearch.commandExists('povray') ? 'povray' : null)
      if (!povExe) {
        console.log('NOTE  povray is not installed here; POV-Ray rendering cases skipped (install povray to enable)')
      } else {
        const decodeColours = (buf, w, h) => {
          const idat = []
          for (let p = 8; p + 8 <= buf.length;) {
            const len = buf.readUInt32BE(p), type = buf.toString('ascii', p + 4, p + 8)
            if (type === 'IDAT') idat.push(buf.subarray(p + 8, p + 8 + len))
            p += 12 + len
          }
          const raw = zlibInflateSync(Buffer.concat(idat))
          const seen = new Set()
          for (let y = 0; y < h; y += 1) {
            const row = y * (w * 3 + 1) + 1
            for (let x = 0; x < w; x += 1) seen.add(`${raw[row + x * 3]},${raw[row + x * 3 + 1]},${raw[row + x * 3 + 2]}`)
          }
          return seen.size
        }
        const povPng = join(TMPROOT, 'r71-pov.png')
        const pr = await callL('render', { assembly: 'r71-asm', output: povPng, size: '320x240', renderer: 'povray', quality: 'draft', lighting: 'dramatic' })
        const pBuf = pr.ok ? readFileSync(povPng) : Buffer.alloc(0)
        const shades = pBuf.length > 8 ? decodeColours(pBuf, 320, 240) : 0
        ok('render povray: ray-traced PNG with smooth shading and a fixed camera',
          pr.ok === true && pr.renderer === 'povray' && pBuf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
          && pBuf.readUInt32BE(16) === 320 && pBuf.readUInt32BE(20) === 240 && pr.triangles > 0
          && pr.camera && Array.isArray(pr.camera.position) && shades > 200,
          JSON.stringify({ ok: pr.ok, reason: pr.error, tri: pr.triangles, bytes: pBuf.length, shades }).slice(0, 240))

        const povGif = join(TMPROOT, 'r71-pov.gif')
        const povFrames = join(TMPROOT, 'r71-pov-frames')
        const pa = await callL('animate', { assembly: 'r71-asm', joint: 'crank', from: 0, to: 360, steps: 3, gif: povGif, frames: povFrames, size: '160x120', renderer: 'povray', quality: 'draft', overwrite: true })
        const pGif = pa.ok ? readFileSync(povGif) : Buffer.alloc(0)
        const pf0 = existsSync(join(povFrames, 'frame-000.png')) ? readFileSync(join(povFrames, 'frame-000.png')) : Buffer.alloc(0)
        const pf1 = existsSync(join(povFrames, 'frame-001.png')) ? readFileSync(join(povFrames, 'frame-001.png')) : Buffer.alloc(0)
        ok('animate povray: GIF + frames from ray-traced poses, and they move',
          pa.ok === true && pa.renderer === 'povray' && pGif.subarray(0, 6).toString('ascii') === 'GIF89a'
          && pGif.includes(Buffer.from('NETSCAPE2.0')) && pa.steps === 3 && pa.frames === 3
          && pf0.length > 0 && pf1.length > 0 && !pf0.equals(pf1),
          JSON.stringify({ ok: pa.ok, reason: pa.error, steps: pa.steps, frames: pa.frames, bytes: pGif.length }).slice(0, 240))
      }
    }

    // install guidance: first use, missing deps, doctor, setup, env
    {
      const oldPov = process.env.CAD_STUDIO_POVRAY
      process.env.CAD_STUDIO_POVRAY = join(TMPROOT, 'definitely-no-povray')
      try {
        const docD = await callL('doctor', {})
        const docText = local.get('cad_studio_doctor').output.render({}, docD).map((p) => p.text ?? '').join('\n')
        ok('doctor: optional POV-Ray check, install guide in result and text',
          Array.isArray(docD.checks) && docD.checks.some((l) => /POV-Ray/.test(l) && /^warn /.test(l))
          && docD.ready === true
          && docD.installGuide && docD.installGuide.missing.includes('povray')
          && /需要我帮你安装吗/.test(docD.installGuide.userPrompt || '')
          && /安装提醒：/.test(docText) && /POV-Ray/.test(docText),
          JSON.stringify({ checks: docD.checks, guide: docD.installGuide?.missing }).slice(0, 260))
        const setupP = await callL('setup', { action: 'check', component: 'povray' })
        ok('setup povray check: reports missing + install guidance and a command',
          setupP.ok !== false && setupP.component === 'povray' && setupP.available === false
          && setupP.installGuide && setupP.installGuide.missing.includes('povray')
          && Array.isArray(setupP.installGuide.actions?.povray?.steps) && setupP.installGuide.actions.povray.steps.length > 0,
          JSON.stringify({ available: setupP.available, guide: setupP.installGuide?.missing, command: setupP.command }).slice(0, 220))
        const envP = await callL('env', {})
        ok('env: exposes optional POV-Ray state and install guide when missing',
          envP.povray === false && envP.povrayBinary === '' && envP.installGuide?.missing?.includes('povray'),
          JSON.stringify({ povray: envP.povray, binary: envP.povrayBinary, guide: envP.installGuide?.missing }).slice(0, 180))
        const firstExec = { agent: { session: { id: 'first-use-guide-session' } } }
        const sceneFirst = await callL('scene', { action: 'list' }, firstExec)
        const sceneSecond = await callL('scene', { action: 'list' }, firstExec)
        ok('first use: install guide is attached once per session and asks the user',
          sceneFirst.installGuide && sceneFirst.installGuide.missing.includes('povray')
          && /需要我帮你安装吗/.test(sceneFirst.installGuide.userPrompt || '')
          && /不要把它当失败/.test(sceneFirst.installGuide.note || '')
          && sceneSecond.installGuide === undefined,
          JSON.stringify({ first: sceneFirst.installGuide?.missing, second: sceneSecond.installGuide }).slice(0, 220))
      } finally {
        if (oldPov === undefined) delete process.env.CAD_STUDIO_POVRAY
        else process.env.CAD_STUDIO_POVRAY = oldPov
      }
    }

    // #71 part 2: run a script file with sibling module imports + sys/os
    const ws = join(TMPROOT, 'r71-ws')
    mkdirSync(ws, { recursive: true })
    writeFileSync(join(ws, 'helper.py'), 'import Part\ndef make():\n    return Part.makeBox(10, 20, 30)\n')
    writeFileSync(join(ws, 'main.py'), 'import os, sys\nfrom helper import make\nos.makedirs(os.path.join(os.path.dirname(__file__), "out"), exist_ok=True)\nscene = make()\n__out = {"ok": True, "vol": round(scene.Volume, 1), "main": __name__, "path": sys.path[0]}\n')
    const exec = { agent: { session: { header: { cwd: ws } } } }
    const sr = await callL('run', { script: 'main.py', publish: false }, exec)
    ok('run script: workspace script runs with sibling imports, sys/os and __name__ == "__main__"',
      sr.ok === true && sr.vol === 6000 && sr.main === '__main__' && existsSync(join(ws, 'out')),
      JSON.stringify(sr).slice(0, 200))
    const missScript = await callL('run', { script: 'missing.py' }, exec)
    ok('run script: a missing script is file_missing', missScript.ok === false && missScript.code === 'file_missing', JSON.stringify(missScript).slice(0, 120))
    const inlineOs = await callL('run', { code: 'import os\nscene = Part.makeBox(1, 1, 1)' })
    ok('run inline: os/sys stay rejected in inline code', inlineOs.ok === false && inlineOs.code === 'bad-input', JSON.stringify(inlineOs).slice(0, 120))
    writeFileSync(join(ws, 'cwd.py'), 'import os\nopen("relative_out.txt", "w").write("x")\n__out = {"osCwd": os.getcwd()}\n')
    const cr = await callL('run', { script: 'cwd.py', publish: false }, exec)
    ok('run script (#73): cwd is the script directory, relative paths land there, result reports script+cwd',
      cr.ok === true && String(cr.osCwd).replace(/\\/g, '/') === ws && cr.cwd === ws && String(cr.script).replace(/\\/g, '/') === ws + '/cwd.py'
      && existsSync(join(ws, 'relative_out.txt')) && !existsSync(join(PLUGIN_DIR, 'relative_out.txt')),
      JSON.stringify({ ok: cr.ok, osCwd: cr.osCwd, cwd: cr.cwd, script: cr.script }).slice(0, 220))
    const inlineCwd = await callL('run', { code: '__out = {"osCwd": os.getcwd()}', publish: false })
    ok('run inline (#73): inline code keeps the process cwd after a script job',
      inlineCwd.ok === true && String(inlineCwd.osCwd).replace(/\\/g, '/') === process.cwd().replace(/\\/g, '/'),
      JSON.stringify({ osCwd: inlineCwd.osCwd, want: process.cwd() }))
  }
}

// #57 resident-worker lifecycle: timeout kills the kernel with a clear error and
// does not re-run the hung job, a crash falls back and is reported, and the next
// call boots a fresh kernel.
{
  const { execFileSync } = await import('node:child_process')
  const raw = execFileSync(process.execPath, [join(HERE, 'bridge-worker.mjs')], {
    encoding: 'utf8', env: { ...process.env, CAD_STUDIO_DATA_DIR: join(DATA_DIR, 'worker-lifecycle') },
  })
  const bw = JSON.parse(raw.trim().split('\n').pop() || '{}')
  ok('worker: warm job runs in the resident kernel', bw.warmOk === true && Number.isFinite(bw.warmPid), `pid=${bw.warmPid}`)
  ok('worker: a hung job is killed with a clear timeout error', bw.timeoutOk === false && /超时/.test(bw.timeoutError || '') && bw.timeoutMs < 8000, `ms=${bw.timeoutMs} err=${bw.timeoutError}`)
  ok('worker: the killed kernel process is gone', bw.killedPidDead === true)
  ok('worker: the next call boots a fresh kernel and succeeds', bw.restartOk === true && Number.isFinite(bw.restartedPid) && bw.restartedPid !== bw.warmPid, `pid ${bw.warmPid} -> ${bw.restartedPid}`)
  ok('worker: a crashing job fails and the next call recovers', bw.crashOk === false && bw.afterCrashOk === true && bw.afterCrashPid !== bw.restartedPid, `pid ${bw.restartedPid} -> ${bw.afterCrashPid}`)
  ok('worker: the one-shot timeout also names the timeout', bw.oneShotTimeoutOk === true && bw.oneShotTimeoutMs < 8000 && bw.oneShotTimeoutFlag === true, `ms=${bw.oneShotTimeoutMs} err=${bw.oneShotTimeoutError} flag=${bw.oneShotTimeoutFlag}`)
}

ok('all tools unregistered on dispose', tools.size === 0, [...tools.keys()].join(','))

console.log(`\n${fail.length === 0 ? 'ALL PASS' : 'FAILURES'}  ${pass} passed, ${fail.length} failed`)
if (fail.length) { console.log('failed: ' + fail.join(' | ')); process.exit(1) }
