/**
 * dsh-cad-studio — Host half.
 *
 * Two jobs:
 *   1. Bridge FreeCAD to the agent: `freecadcmd` runs inside one long-lived
 *      helper process, so a script does not pay the 60-135 ms startup each call
 *      and can keep documents alive between calls.
 *   2. Publish what it built: every successful build stores a `scene` payload
 *      (parts + instances) that the panel fetches and renders.
 *
 * Routes (all under /cad-studio, loopback-only):
 *   GET /cad-studio/state        runtime + latest published scene summary
 *   GET /cad-studio/scene/:id    the scene payload itself
 *   GET /cad-studio/client.js    the panel bundle (dev-mode serving)
 */
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, statfsSync, unwatchFile, watchFile, writeFileSync } from 'node:fs'
import { win32 as winPath, posix as posixPath } from 'node:path'
import crypto from 'node:crypto'
import { mkdtemp, mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { deflateSync, gzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { basename, dirname, join, resolve } from 'node:path'

export const name = 'dsh-cad-studio'

// Import marker: tells us whether a hot reload really re-evaluated this module.
globalThis.__cadStudioImportMark = (globalThis.__cadStudioImportMark ?? 0) + 1

export const inject = ['tools', 'webServer']

/** Defaults; the row's config object overrides them field by field. */
const DEFAULTS = {
  freecadPath: '',
  timeoutMs: 180000,
  trustedHosts: [],
  /** Where parametric model documents live; '' = the calling session's workspace. */
  modelsDir: '',
  /** Where scenes / state.json / journal / BREP cache live; '' = <DSH_HOME>/cad-studio. */
  dataDir: '',
  /**
   * When the panel may place its tab in the right sidebar on its own:
   * 'session' = only for sessions that already published a scene (default),
   * 'always' = every session, 'off' = never (the tab stays in the "+" menu).
   */
  autoOpen: 'session',
}

/** Resolve the effective config without depending on a schema library. */
function normalizeConfig(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  return {
    freecadPath: typeof source.freecadPath === 'string' ? source.freecadPath : DEFAULTS.freecadPath,
    timeoutMs: Number.isFinite(source.timeoutMs) ? Math.max(5000, Number(source.timeoutMs)) : DEFAULTS.timeoutMs,
    trustedHosts: Array.isArray(source.trustedHosts) ? source.trustedHosts.filter((v) => typeof v === 'string') : DEFAULTS.trustedHosts,
    modelsDir: typeof source.modelsDir === 'string' ? source.modelsDir : DEFAULTS.modelsDir,
    dataDir: typeof source.dataDir === 'string' ? source.dataDir : DEFAULTS.dataDir,
    autoOpen: ['session', 'always', 'off'].includes(source.autoOpen) ? source.autoOpen : DEFAULTS.autoOpen,
  }
}

const ROUTE_PREFIX = '/cad-studio'
/** Package root, so the panel can load the vendored three.js assets. */
const PLUGIN_DIR = fileURLToPath(new URL('.', import.meta.url))
const ASSET_NAME = /^[A-Za-z0-9._-]+\.js$/

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

function isTrusted(req, extra) {
  const host = String(req.headers.host ?? '').toLowerCase()
  const bare = host.replace(/:\d+$/, '')
  if (LOOPBACK.has(bare)) return true
  return extra.includes(host) || extra.includes(bare)
}

/** FreeCAD version string, or '' when the binary cannot be asked. */
function freecadVersion(bin) {
  if (!bin) return ''
  const res = spawnSync(bin, ['-c', "import FreeCAD; print('.'.join(str(v) for v in FreeCAD.Version()[:3]))"], { encoding: 'utf8', timeout: 30000 })
  const out = (res.stdout || '').split('\n').map((l) => l.trim()).filter(Boolean).pop() || ''
  return /^\d+\.\d+/.test(out) ? out : ''
}

/** Package managers we know how to drive; the first present one wins. */
const PACKAGERS = [
  { id: 'apt', platform: 'linux', probe: '/usr/bin/apt-get', cmd: 'apt-get', args: ['install', '-y', '--no-install-recommends', 'freecad'], update: ['update'], hint: 'apt install freecad',
    povray: { args: ['install', '-y', '--no-install-recommends', 'povray'], hint: 'apt install povray' } },
  { id: 'dnf', platform: 'linux', probe: '/usr/bin/dnf', cmd: 'dnf', args: ['install', '-y', 'freecad'], update: null, hint: 'dnf install freecad',
    povray: { args: ['install', '-y', 'povray'], hint: 'dnf install povray' } },
  { id: 'pacman', platform: 'linux', probe: '/usr/bin/pacman', cmd: 'pacman', args: ['-S', '--noconfirm', 'freecad'], update: null, hint: 'pacman -S freecad',
    povray: { args: ['-S', '--noconfirm', 'povray'], hint: 'pacman -S povray' } },
  { id: 'brew', platform: 'darwin', probe: '/opt/homebrew/bin/brew', cmd: 'brew', args: ['install', '--cask', 'freecad'], update: null, hint: 'brew install --cask freecad',
    povray: { args: ['install', 'povray'], hint: 'brew install povray' } },
  // Windows: winget ships with Windows 10 1809+/11; choco only when the user
  // installed it. Neither has a probe path — they live wherever they were put.
  // `winget source update` first: a fresh Windows has an empty source index and
  // `winget install` answers "No package found matching input criteria" until it
  // has been refreshed once (measured on Windows 11 26200, winget 1.11.510).
  // POV-Ray has no verified winget/choco package: Windows users install the
  // official binary and set CAD_STUDIO_POVRAY (or put it on PATH).
  { id: 'winget', platform: 'win32', probe: null, cmd: 'winget', args: ['install', '--id', 'FreeCAD.FreeCAD', '-e', '--source', 'winget', '--accept-package-agreements', '--accept-source-agreements', '--silent', '--disable-interactivity'], update: ['source', 'update'], hint: 'winget install --id FreeCAD.FreeCAD -e', povray: null },
  { id: 'choco', platform: 'win32', probe: null, cmd: 'choco', args: ['install', 'freecad', '-y', '--no-progress'], update: null, hint: 'choco install freecad -y', povray: null },
]

/** True when `cmd` resolves on PATH (Windows needs the extension spelled out). */
function commandExists(cmd, platform = process.platform, env = process.env) {
  const j = joinFor(platform)
  const exts = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const dir of pathDirs(platform, env)) {
    for (const ext of exts) {
      if (existsSync(j(dir, cmd + ext))) return true
    }
  }
  // Windows ships some commands as app-execution aliases: `winget.exe` under
  // %LOCALAPPDATA%\Microsoft\WindowsApps is a reparse point that existsSync
  // reports as missing, so a scan of PATH alone says "no winget" on a machine
  // where `winget --version` works. `where` resolves those aliases.
  if (platform === 'win32') {
    try {
      const r = spawnSync('where', [cmd], { windowsHide: true, timeout: 4000, encoding: 'utf8', env })
      if (r.status === 0 && String(r.stdout || '').trim()) return true
    } catch {}
  }
  return false
}

function findPackager() {
  return PACKAGERS.find((p) => {
    if (p.platform && p.platform !== process.platform) return false
    return p.probe ? existsSync(p.probe) : commandExists(p.cmd)
  })
}

/** Everything the panel and the tool need to answer "can I just install it?". */
function setupStatus(bridge, { withVersion = true } = {}) {
  // withVersion=false is for the 1.5 s state poll: asking freecadcmd for its
  // version costs a process spawn, and the answer only changes on install.
  const bin = bridge.refresh()
  const packager = findPackager()
  const canInstall = Boolean(packager) && (packager.id !== 'apt' || (typeof process.getuid === 'function' && process.getuid() === 0))
  return {
    available: Boolean(bin),
    binary: bin ?? '',
    version: withVersion ? freecadVersion(bin) : '',
    packageManager: packager ? packager.id : '',
    command: packager ? packager.hint : '',
    canInstall,
    reason: bin ? '' : (packager
      ? (canInstall ? '' : '当前进程不是 root，无法自动装包；用 root 执行上面的命令或设置 freecadPath')
      : '没找到包管理器（apt/dnf/pacman/brew/winget/choco 都没有）；手动安装 FreeCAD 后设置 freecadPath'),
    install: installSummary(),
  }
}

// ---- optional external renderer: POV-Ray -----------------------------------
// FreeCAD is the only required external dependency. `renderer:"povray"` on
// render/animate additionally needs the povray executable; nothing else is a
// required addon. These helpers report where it is (or why it is missing) and
// produce installation guidance that rides along with tool results.
const POVRAY_NAMES = (platform = process.platform) => (platform === 'win32'
  ? ['povray.exe', 'povray.com', 'povray.bat', 'povray.cmd', 'povray']
  : ['povray'])

/** CAD_STUDIO_POVRAY wins; then the usual install dirs; then PATH. */
function probePovray(env = process.env, platform = process.platform) {
  const configured = String(env.CAD_STUDIO_POVRAY || '').trim()
  if (configured) {
    return existsSync(configured)
      ? { binary: configured, source: 'env' }
      : { binary: '', source: 'env', reason: `CAD_STUDIO_POVRAY 指向的文件不存在：${configured}` }
  }
  const j = joinFor(platform)
  const dirs = []
  if (platform === 'win32') {
    const roots = [env.ProgramW6432, env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean)
    for (const root of roots) for (const ver of ['v3.7', 'v3.8']) dirs.push(j(root, 'POV-Ray', ver, 'bin'))
  } else if (platform === 'darwin') {
    dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/Applications/POV-Ray.app/Contents/MacOS')
  } else {
    dirs.push('/usr/bin', '/usr/local/bin', '/bin')
  }
  dirs.push(...pathDirs(platform, env))
  for (const dir of dirs) {
    for (const name of POVRAY_NAMES(platform)) {
      const candidate = j(dir, name)
      if (existsSync(candidate)) return { binary: candidate, source: 'PATH' }
    }
  }
  // `povray.exe` may be an app-execution alias that existsSync cannot see.
  if (platform === 'win32') {
    try {
      const r = spawnSync('where', ['povray'], { windowsHide: true, timeout: 4000, encoding: 'utf8', env })
      const first = String(r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0]
      if (first) return { binary: first, source: 'PATH' }
    } catch {}
  }
  return { binary: '', source: '' }
}

/** Can we install POV-Ray through the detected packager, and where is it? */
function povrayStatus(env = process.env, platform = process.platform) {
  const probe = probePovray(env, platform)
  const packager = findPackager()
  const spec = packager && packager.povray ? packager.povray : null
  const canInstall = Boolean(spec) && (packager.id !== 'apt' || (typeof process.getuid === 'function' && process.getuid() === 0))
  let reason = ''
  if (!probe.binary) {
    if (probe.reason) reason = probe.reason
    else if (spec) reason = canInstall ? '' : '当前进程不是 root，无法自动装包；用 root 执行上面的命令，或设置 CAD_STUDIO_POVRAY'
    else if (packager) reason = `${packager.id} 没有已验证的 POV-Ray 包；从 https://www.povray.org/download/ 下载安装后把 povray 加入 PATH（Windows 为 povray.exe），或设置 CAD_STUDIO_POVRAY`
    else reason = '没找到包管理器（apt/dnf/pacman/brew/winget/choco 都没有）；从 https://www.povray.org/download/ 下载安装后把 povray 加入 PATH，或设置 CAD_STUDIO_POVRAY'
  }
  return {
    available: Boolean(probe.binary),
    binary: probe.binary || '',
    source: probe.source || '',
    packageManager: spec ? packager.id : '',
    command: spec ? spec.hint : '',
    canInstall,
    reason,
    install: installSummary(),
  }
}

function freecadGuideSteps(status, platform = process.platform) {
  if (status.available) return [`已安装：${[status.binary, status.version].filter(Boolean).join(' · ')}`]
  const steps = []
  if (status.command) steps.push(`本机包管理器（${status.packageManager}）：${status.command}`)
  if (platform === 'win32') {
    steps.push('Windows：winget install --id FreeCAD.FreeCAD -e --source winget（或 choco install freecad -y）')
  } else if (platform === 'darwin') {
    steps.push('macOS：brew install --cask freecad')
  } else {
    steps.push('Linux：Debian/Ubuntu sudo apt-get install -y --no-install-recommends freecad；Fedora sudo dnf install -y freecad；Arch sudo pacman -S --noconfirm freecad')
  }
  steps.push('官网下载：https://www.freecad.org/downloads.php')
  if (status.canInstall) steps.push('也可以调用 cad_studio_setup { action:"install", component:"freecad" } 在后台自动安装（完成后用 action:"check" 复查）')
  steps.push('装好后若仍提示找不到内核：插件配置 freecadPath 指向 freecadcmd（Windows 是 freecadcmd.exe）')
  steps.push('验证：freecadcmd --version 或 freecadcmd -c "import FreeCAD; print(FreeCAD.Version()[:3])"')
  return steps
}

function povrayGuideSteps(status, platform = process.platform) {
  if (status.available) return [`已安装：${status.binary}${status.source ? `（来自 ${status.source}）` : ''}`]
  const steps = []
  if (status.command) steps.push(`本机包管理器（${status.packageManager}）：${status.command}`)
  if (platform === 'win32') {
    steps.push('Windows：从 https://www.povray.org/download/ 下载 POV-Ray 3.7 安装包（没有已验证的 winget/choco 包）；安装后把 povray.exe 所在目录加入 PATH，或设置 CAD_STUDIO_POVRAY 指向 povray.exe')
  } else if (platform === 'darwin') {
    steps.push('macOS：brew install povray，或从 https://www.povray.org/download/ 下载安装包')
  } else {
    steps.push('Linux：Debian/Ubuntu sudo apt-get install -y povray；Fedora sudo dnf install -y povray；Arch sudo pacman -S --noconfirm povray；其他发行版从官网下载')
  }
  steps.push('也可以设置环境变量 CAD_STUDIO_POVRAY 指向 povray 可执行文件（Windows: povray.exe）的绝对路径')
  if (status.canInstall) steps.push('也可以调用 cad_studio_setup { action:"install", component:"povray" } 在后台自动安装')
  if (status.reason) steps.push(`当前问题：${status.reason}`)
  steps.push('验证：povray --version')
  steps.push('这是可选组件：只有 renderer:"povray" 才用到；不装也能继续用默认的 raster 渲染')
  return steps
}

function guideAction(bridge, component, { env = process.env, platform = process.platform } = {}) {
  if (component === 'povray') {
    const st = povrayStatus(env, platform)
    return {
      id: 'povray',
      name: 'POV-Ray（可选渲染器）',
      installed: st.available,
      binary: st.binary,
      source: st.source,
      required: false,
      env: 'CAD_STUDIO_POVRAY',
      url: 'https://www.povray.org/download/',
      packageManager: st.packageManager,
      command: st.command,
      canAutoInstall: st.canInstall,
      autoInstall: { tool: 'cad_studio_setup', args: { action: 'install', component: 'povray' } },
      steps: povrayGuideSteps(st, platform),
    }
  }
  const st = setupStatus(bridge, { withVersion: false })
  return {
    id: 'freecad',
    name: 'FreeCAD（必需内核）',
    installed: st.available,
    binary: st.binary,
    required: true,
    env: 'freecadPath',
    url: 'https://www.freecad.org/downloads.php',
    packageManager: st.packageManager,
    command: st.command,
    canAutoInstall: st.canInstall,
    autoInstall: { tool: 'cad_studio_setup', args: { action: 'install', component: 'freecad' } },
    steps: freecadGuideSteps(st, platform),
  }
}

/**
 * Installation guidance to ride along with a tool result: shown on first use
 * of a session and whenever a tool needs a missing component (FreeCAD or the
 * optional POV-Ray renderer). Pass `components` to force those components in;
 * omit it for "whatever is currently missing".
 */
function installGuideFor(bridge, { components = null, env = process.env, platform = process.platform } = {}) {
  const list = components || ['freecad', 'povray']
  const actions = {}
  const missing = []
  for (const component of list) {
    if (component !== 'freecad' && component !== 'povray') continue
    const entry = guideAction(bridge, component, { env, platform })
    if (!components && entry.installed) continue
    actions[component] = entry
    if (!entry.installed || components) missing.push(component)
  }
  if (!missing.length) return null
  const names = missing.map((id) => actions[id].name)
  return {
    missing,
    userPrompt: `这台机器还没有安装 ${names.join(' 和 ')}。需要我帮你安装吗？`,
    note: '把 userPrompt 转告用户并询问是否需要帮忙安装（不要把它当失败或结束会话）；用户同意后按 actions 里的 steps 操作，或用 autoInstall 调用 cad_studio_setup。这只是安装提醒，不影响其他操作。',
    actions,
  }
}

// Sessions that already received the first-use install reminder. Sessions are
// process-lifetime ids; a restart simply shows the reminder once more.
const guideSeenSessions = new Set()

/** Render install guidance as plain text for the custom text renderers. */
const renderInstallGuide = (guide) => {
  if (!guide || typeof guide !== 'object' || !guide.userPrompt) return ''
  const lines = ['', `安装提醒：${guide.userPrompt}`]
  if (guide.note) lines.push(guide.note)
  for (const [id, action] of Object.entries(guide.actions || {})) {
    lines.push(`${action.name || id}：`)
    for (const step of action.steps || []) lines.push(`- ${step}`)
  }
  return lines.join('\n')
}

/** Install FreeCAD through the detected packager; returns a plain outcome. */
/**
 * "Install and it works" is the product promise; this is the function that
 * tells the truth about whether we can keep it. Every check says what is wrong
 * AND what to do about it, so the panel never shows a dead end.
 */
function diagnose(bridge, cfg = {}) {
  const kernel = setupStatus(bridge, { withVersion: true })
  const dir = FreeCadBridge.dataDir
  const checks = []
  checks.push({
    id: 'kernel',
    label: '几何内核（FreeCAD / OCCT）',
    required: true,
    ok: kernel.available === true,
    detail: kernel.available ? [kernel.binary, kernel.version].filter(Boolean).join(' · ') : '没有找到 freecadcmd',
    fix: kernel.available ? '' : (kernel.canInstall
      ? (process.platform === 'win32'
        ? '点「安装 FreeCAD」自动装（winget 按当前用户安装，不需要管理员），或手动执行：'
        : '点「安装 FreeCAD」自动装（需要 root），或手动执行：') + (kernel.command || 'apt install freecad')
      : (kernel.reason || '请手动安装 FreeCAD，再把 freecadPath 指到 freecadcmd')),
    action: kernel.available ? '' : (kernel.canInstall ? 'install' : ''),
    packageManager: kernel.packageManager || '',
  })
  const pov = povrayStatus()
  checks.push({
    id: 'povray',
    label: '可选渲染器（POV-Ray）',
    required: false,
    ok: pov.available,
    detail: pov.available ? pov.binary : (pov.reason || '未安装；只有 renderer:"povray" 需要它，默认 raster 渲染不受影响'),
    fix: pov.available ? '' : '需要时询问用户是否安装：cad_studio_setup { action:"install", component:"povray" }，或从 https://www.povray.org/download/ 安装后设置 CAD_STUDIO_POVRAY',
  })
  checks.push({
    id: 'platform',
    label: '运行平台',
    required: false,
    ok: true,
    detail: `${process.platform} ${process.arch} · 找的可执行文件：${BINARY_NAMES().join(' / ')}`,
    fix: '',
  })
  let writable = false
  try {
    mkdirSync(dir, { recursive: true })
    const probe = join(dir, '.write-probe')
    writeFileSync(probe, '1')
    rmSync(probe, { force: true })
    writable = true
  } catch {}
  checks.push({
    id: 'datadir',
    label: '数据目录（场景与缓存）',
    required: true,
    ok: writable,
    detail: writable ? dir : `${dir}（不可写）`,
    fix: writable ? '' : '把这个目录改成可写，或用环境变量 TMPDIR 指到可写位置',
  })
  let freeMB = null
  try { const st = statfsSync(dir); freeMB = Math.round((st.bavail * st.bsize) / 1048576) } catch {}
  checks.push({
    id: 'disk',
    label: '可用磁盘',
    required: false,
    ok: freeMB === null || freeMB > 500,
    detail: freeMB === null ? '无法读取' : `${freeMB} MB`,
    fix: freeMB !== null && freeMB <= 500 ? '剩余空间不足 500 MB，重建大模型可能失败' : '',
  })
  const modelsDir = cfg.modelsDir || ''
  checks.push({
    id: 'models',
    label: '模型目录',
    required: false,
    ok: true,
    detail: modelsDir || '跟随会话工作区（<cwd>/cad-models）',
    fix: '',
  })
  const ready = checks.filter((c) => c.required).every((c) => c.ok)
  return {
    ready,
    kernel,
    checks,
    // What the plugin can actually do right now. The panel greys out the rest
    // instead of letting a click fail deep inside a spawn.
    capabilities: {
      modeling: ready,
      assembly: ready,
      drawing: ready,
      measure: ready,
      export: ready,
      incremental: ready,
    },
  }
}

/** Kill a run on timeout; on Windows the launcher may own a child process. */
function killTree(child) {
  if (!child || child.exitCode !== null) return
  if (process.platform === 'win32' && child.pid) {
    // taskkill /T /F already took the tree down. Calling child.kill() afterwards
    // on Windows surfaces an async 'kill EPERM' error event for the now-dead pid,
    // which used to resolve the one-shot timeout as a bare failure with no
    // message (Windows VM, 2026-12-16). Only fall back to kill() when taskkill
    // itself failed.
    let down = false
    try { down = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).status === 0 } catch {}
    if (!down) { try { child.kill() } catch {} }
    return
  }
  try { child.kill('SIGKILL') } catch {}
}

const defined = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined))
const renderUndo = (v) => {
  if (!v || v.ok === false) return `✗ ${v?.error ?? '没有可撤销的操作'}`
  if (v.scope === 'assembly') {
    const head = v.undone !== undefined ? `↶ 撤销了装配改动（${v.undone}）` : `↷ 重做了装配改动（${v.redone}）`
    return `${head}，还可撤销 ${v.remaining ?? 0} 步 / 可重做 ${v.redo ?? v.undo ?? 0} 步`
  }
  return `${v.undone !== undefined ? '↶ 撤销' : '↷ 重做'}：文档 ${v.model}${v.evaluated === false ? '（求值失败，见 graph）' : ''}`
}

const renderDoctor = (v) => {
  const lines = [`ready: ${v.ready ? 'yes' : 'no'}`]
  if (v.kernel) lines.push(`kernel: ${v.kernel}`)
  for (const c of v.checks || []) lines.push(`- ${c}`)
  const caps = Object.entries(v.capabilities || {}).map(([k, ok]) => `${k}=${ok ? 'yes' : 'no'}`).join(' ')
  if (caps) lines.push(`capabilities: ${caps}`)
  // #70 item 3: the queue fields used to exist only in the JSON result and
  // never reached the text a person actually reads.
  const q = Number(v.queue ?? 0)
  const run = Number(v.running ?? 0)
  const busy = v.runningTool ? ` · ${v.runningTool}` : ''
  const elapsed = Number(v.elapsedMs) > 0 ? ` ${v.elapsedMs}ms` : ''
  const session = v.runningSession ? ` · ${v.runningSession}` : ''
  lines.push(`queue: ${q} waiting, ${run} running${busy}${elapsed}${session}`)
  if (v.schemaVersion !== undefined) {
    lines.push(`state: schemaVersion ${v.schemaVersion}${v.stateLegacy ? ' (legacy, will migrate on next write)' : ''}`)
  }
  const guideText = renderInstallGuide(v.installGuide)
  if (guideText) lines.push(guideText)
  return lines.join('\n')
}

// Installing is a background job, never a call that sits on the event loop.
// `spawnSync` here froze every HTTP/SSE route and every session for the whole
// download (up to 15 minutes, see issue #2) -- a GUI that looks dead. The tool
// and the panel button return immediately and the caller polls the status.
let installJob = null

function installSummary() {
  if (!installJob) return null
  return {
    component: installJob.component,
    running: installJob.running,
    startedAt: new Date(installJob.startedAt).toISOString(),
    elapsedSec: Math.round((Date.now() - installJob.startedAt) / 1000),
    ok: installJob.ok,
    error: installJob.error ?? '',
    tail: installJob.log.slice(-1200),
  }
}

function startInstall(bridge, { component = 'freecad', timeoutMs = 1800000 } = {}) {
  const isPov = component === 'povray'
  const status = () => (isPov ? povrayStatus() : setupStatus(bridge))
  const binaryName = isPov ? 'povray' : 'freecadcmd'
  const before = status()
  if (before.available) return { ok: true, started: false, alreadyInstalled: true, ...before, install: installSummary() }
  if (installJob?.running) {
    const note = installJob.component && installJob.component !== component ? `（正在安装 ${installJob.component}，完成后可再装 ${component}）` : ''
    return { ok: true, started: false, running: true, ...before, install: installSummary(), reason: `已经在安装了，用 action=status 看进度${note}` }
  }
  const packager = findPackager()
  if (!packager) return { ok: false, started: false, ...before, install: installSummary() }
  const spec = isPov ? packager.povray : packager
  if (!spec) {
    return { ok: false, started: false, ...before, install: installSummary(), reason: `${packager.id} 没有已验证的 POV-Ray 包；从 https://www.povray.org/download/ 下载安装后把 povray 加入 PATH（Windows 为 povray.exe），或设置 CAD_STUDIO_POVRAY` }
  }
  if (packager.id === 'apt' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    return { ok: false, started: false, ...before, install: installSummary(), reason: `apt 需要 root；用 root 执行上面的命令，或${isPov ? '设置 CAD_STUDIO_POVRAY' : '设置 freecadPath'}` }
  }
  const job = { component, running: true, startedAt: Date.now(), log: '', ok: null, error: null, child: null, timer: null }
  installJob = job
  const steps = packager.update ? [packager.update, spec.args] : [spec.args]
  const finish = (err) => {
    if (!job.running) return
    job.running = false
    if (job.timer) clearTimeout(job.timer)
    try { job.child?.kill() } catch {}
    const after = status()
    job.ok = !err && after.available
    job.error = err ? String(err?.message ?? err) : (after.available ? '' : `安装进程结束，但仍找不到 ${binaryName}（见下面的日志）`)
    job.log += `\n[完成] ${job.ok ? 'ok' : 'failed'}：${job.error || `${binaryName} 可用`}\n`
  }
  const step = (index) => {
    if (index >= steps.length) return finish(null)
    const args = steps[index]
    job.log += `$ ${packager.cmd} ${args.join(' ')}\n`
    const child = spawn(packager.cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    job.child = child
    const onData = (buf) => { job.log = (job.log + String(buf)).slice(-20000) }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.on('error', (err) => finish(err))
    child.on('close', (code) => (code === 0 ? step(index + 1) : finish(new Error(`包管理器退出码 ${code}`))))
  }
  job.timer = setTimeout(() => finish(new Error(`超过 ${Math.round(timeoutMs / 60000)} 分钟未完成，已结束`)), timeoutMs)
  job.timer?.unref?.()
  step(0)
  return { ok: true, started: true, ...status(), install: installSummary() }
}

/**
 * `...\Programs\FreeCAD\bin` plus every versioned sibling (`FreeCAD 1.1`).
 * Installers name the folder after the version, so a fixed name misses the
 * install that just succeeded -- measured on a winget per-user install
 * (issue #2). Split out so the enumeration is testable off Windows.
 */
function freeCadDirsUnder(programs, j = joinFor()) {
  const out = [j(programs, 'FreeCAD', 'bin')]
  try {
    for (const entry of readdirSync(programs)) {
      if (/^FreeCAD/i.test(entry)) out.push(j(programs, entry, 'bin'))
    }
  } catch {}
  return out
}

/** The console binary is called differently (and lives elsewhere) per platform. */
const BINARY_NAMES = (platform = process.platform) => (platform === 'win32' ? ['freecadcmd.exe', 'FreeCADCmd.exe'] : ['freecadcmd', 'FreeCADCmd'])
const joinFor = (platform = process.platform) => (platform === 'win32' ? winPath.join : posixPath.join)

/**
 * Every directory an install may have put the console binary in. Windows
 * installers name the folder after the version (`FreeCAD 0.20`, `FreeCAD 1.0`),
 * so the Program Files root is scanned instead of enumerated — otherwise a new
 * point release silently breaks discovery.
 */
function searchDirs(platform = process.platform, env = process.env) {
  const j = joinFor(platform)
  if (platform === 'win32') {
    const out = []
    const roots = [env.ProgramW6432, env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean)
    for (const root of roots) {
      out.push(...freeCadDirsUnder(root, j))
    }
    // winget's per-user install lands in `%LOCALAPPDATA%\Programs\FreeCAD 1.1\bin`
    // -- the folder carries the version, so a fixed name silently misses the
    // install that just succeeded (issue #2).
    if (env.LOCALAPPDATA) out.push(...freeCadDirsUnder(j(env.LOCALAPPDATA, 'Programs'), j))
    return [...new Set(out)]
  }
  if (platform === 'darwin') {
    return ['/Applications/FreeCAD.app/Contents/MacOS', '/opt/homebrew/bin', '/usr/local/bin']
  }
  return ['/usr/bin', '/usr/local/bin', '/opt/freecad/bin', '/snap/bin', '/usr/lib/freecad/bin', '/usr/lib/freecad-python3/bin']
}

function pathDirs(platform = process.platform, env = process.env) {
  const sep = platform === 'win32' ? ';' : ':'
  return String(env.PATH ?? '').split(sep).map((d) => d.trim().replace(/^"|"$/g, '')).filter(Boolean)
}

/** Configured path wins; then the standard install locations; then PATH. */
function probeBinary(configured, platform = process.platform, env = process.env) {
  if (configured) return existsSync(configured) ? configured : undefined
  const j = joinFor(platform)
  for (const dir of [...searchDirs(platform, env), ...pathDirs(platform, env)]) {
    for (const name of BINARY_NAMES(platform)) {
      const candidate = j(dir, name)
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

/** JSON markers; the helper prints exactly one RESULT block per script. */
const BEGIN = '###CAD_STUDIO_RESULT###'
const END = '###CAD_STUDIO_END###'

/**
 * FreeCAD writes its startup banner and OCC/STEP "Statistics on Transfer"
 * straight to C-level fd1. Redirect fd1 to fd2 at the very top of every job so
 * `stdout` carries only the script's own print() (issue #64 item 5); Python's
 * sys.stdout is rebound to the original fd first.
 */
const STDOUT_REDIRECT = `import os as __cad_os, sys as __cad_sys
__cad_fd = __cad_os.dup(1)
__cad_os.dup2(2, 1)
__cad_sys.stdout = __cad_os.fdopen(__cad_fd, "w", encoding="utf-8", buffering=1)
`

/** File types FreeCAD's Part.read understands (extension decides the importer). */
const SUPPORTED_FILE_EXTS = ['step', 'stp', 'iges', 'igs', 'brep', 'stl']

const SUPPORTED_HINT = `支持的格式：${SUPPORTED_FILE_EXTS.map((e) => `.${e}`).join(' / ')}`

// ---- Tool contract --------------------------------------------------------
// Every tool reports failure the same way: { ok:false, code, error, hint? }.
// `code` is stable for prompts and tests; `error` is the sentence for the
// model. Tools return this envelope or throw ToolFailure; the tool() wrapper
// turns anything else into `internal` so a crash never looks like a
// validation error.
const TOOL_FAIL_CODES = new Set([
  'bad-input', 'missing', 'conflict', 'file_missing', 'kernel_failed', 'unsupported',
  'unavailable', 'render_failed', 'no_browser', 'scene_model', 'assembly_not_found', 'assembly_incomplete', 'internal',
])
class ToolFailure extends Error {
  constructor(code, message, hint, extra) {
    super(message)
    this.code = code
    this.hint = hint
    // Machine-readable answers on a refusal (issue #66): allowed / available /
    // candidates ride next to the message so a model does not have to parse it.
    this.extra = extra && typeof extra === 'object' ? extra : undefined
  }
}
const fail = (code, error, hint, extra) => {
  if (!TOOL_FAIL_CODES.has(code)) throw new Error(`unknown tool failure code: ${code}`)
  return { ok: false, code, error, ...(hint ? { hint } : {}), ...(extra && typeof extra === 'object' ? extra : {}) }
}
const refuse = (code, message, hint, extra) => { throw new ToolFailure(code, message, hint, extra) }
const codeOf = (error, fallback = 'internal') => (error && TOOL_FAIL_CODES.has(error.code) ? error.code : fallback)
// Persisted-format versions (#66 item 5): state.json / scene payloads carry
// `schemaVersion`, model documents carry `schemaVersion` beside their old
// `schema: 2`. A file written by a newer plugin is refused with an explicit
// "needs migration" message instead of failing later on undefined fields.
const STATE_SCHEMA_VERSION = 2
const DOC_SCHEMA_VERSION = 2
const assertNotNewerSchema = (raw, label, path, supported = STATE_SCHEMA_VERSION) => {
  if (!raw || typeof raw !== 'object') return
  const v = raw.schemaVersion
  if (v !== undefined && Number.isFinite(Number(v)) && Number(v) > supported) {
    refuse('conflict', `${label} 的 schemaVersion=${v} 高于当前支持的 ${supported}：需要升级插件或迁移（${path}）`, '升级 dsh-cad-studio 或迁移该文件后再试')
  }
}
const failOf = (error) => {
  const code = codeOf(error)
  const message = error && error.message !== undefined ? String(error.message) : String(error)
  return fail(code, message, error && error.hint, error && error.extra)
}

// JSON Schema `enum` declared on the parameters is enforced here too: the host
// does not guarantee validation before dispatch (issue #64: axis:"Q" reached
// Python and surfaced as a KeyError). Case is folded for string enums
// (`A4`/`a4`, `first`/`First`) and the canonical spelling is what the tool sees.
const enumViolation = (definition, args) => {
  const props = definition?.parameters?.properties ?? {}
  const walk = (schema, value, name, top) => {
    if (!schema || value === undefined || value === null) return null
    if (Array.isArray(schema.enum)) {
      const hit = schema.enum.find((e) => String(e).toLowerCase() === String(value).toLowerCase())
      if (hit === undefined) return { param: name, allowed: schema.enum, got: value }
      return top && hit !== value ? { param: name, allowed: schema.enum, value: hit } : null
    }
    if (schema.type === 'array' && Array.isArray(value) && schema.items) {
      for (let i = 0; i < value.length; i += 1) {
        const hit = walk(schema.items, value[i], `${name}[${i}]`, top)
        if (hit) return hit
      }
    }
    if (schema.type === 'object' && schema.properties && typeof value === 'object') {
      for (const [k, s] of Object.entries(schema.properties)) {
        const hit = walk(s, value[k], `${name}.${k}`, false)
        if (hit) return hit
      }
    }
    return null
  }
  for (const [key, schema] of Object.entries(props)) {
    const hit = walk(schema, args?.[key], key, true)
    if (hit && hit.got !== undefined) return hit
    if (hit && hit.value !== undefined && hit.value !== args?.[key]) return hit
  }
  return null
}

// Shared parameter definitions: one object, spread into every tool that takes
// that option, so the same key cannot drift between tools.
const GEOM_SOURCE_PROPS = {
  assembly: { type: 'string', description: 'An assembly id (asm-3) or its unique title: instances use the solved joint/mate pose.' },
  source: { type: 'string', description: 'Existing model file (STEP/IGES/BREP/STL).' },
  code: { type: 'string', description: 'FreeCAD Python that produces the geometry; bind `scene` or `export_shapes`.' },
  model: { type: 'string', description: 'A saved model document (name or title), an assembly name, or a one-shot build scene keyed model:<name>.' },
}
const SHEET_OPTION_PROPS = {
  size: { type: 'string', enum: ['A4', 'A3', 'A2'], description: 'Sheet size: A4, A3 or A2 (landscape). Default A3.' },
  projection: { type: 'string', enum: ['first', 'third'], description: 'first (GB/ISO, default) or third (ASME).' },
  views: { type: 'array', items: { type: 'string', enum: ['front', 'top', 'right'] }, description: 'Subset of ["front","top","right"]. Default all three.' },
  scale: { type: 'number', description: 'Drawing scale factor, e.g. 0.5 for 1:2. Omit to fit the sheet.' },
  title: { type: 'string', description: 'Part name for the title block. Defaults to the model/assembly name or the source file name.' },
  number: { type: 'string', description: 'Drawing number for the title block.' },
  material: { type: 'string', description: 'Material text for the title block.' },
  frame: { type: 'boolean', description: 'Draw the sheet frame and title block (default true). false = a plain three-view drawing with no frame/title block.' },
  dims: { type: 'boolean', description: 'Draw overall dimension lines (default: true when frame is on, off when frame is off).' },
  dxf: { type: 'boolean', description: 'Also write a sidecar .dxf next to the SVG.' },
  bom: { type: 'boolean', description: 'For an assembly: draw the BOM table (序号/名称/数量/材料) and numbered balloons on the views. Default true.' },
  materials: { type: 'object', description: 'Part name -> material text for the BOM table, e.g. {"安装板":"6061-T6"}. Unknown parts show "-".' },
  holes: { type: 'boolean', description: 'For a single part: detect through holes (cylindrical faces along the view axis), draw centre-line crosshairs and one callout (e.g. 4xØ6 通孔). Default true.' },
}

/**
 * freecadcmd wraps any Python exception as
 *   Exception while processing file: /tmp/.../job.py [<exception message>]
 * The bracket is the only part a caller can act on; the script path is noise.
 */
function freecadException(text) {
  const m = /Exception while processing file: .*? \[([\s\S]*?)\]\s*$/m.exec(text)
  return m ? m[1].trim() : null
}

/**
 * Last line of a resident-kernel traceback, decoded. FreeCAD often raises
 * OSError whose args are a dict carrying sErrMsg ('Unknown extension'); a plain
 * RuntimeError is just `RuntimeError: text`.
 */
function workerError(traceback) {
  const last = String(traceback ?? '').trim().split('\n').filter(Boolean).pop() || ''
  const occ = /'sErrMsg':\s*'([^']*)'/.exec(last)
  if (occ) return occ[1]
  const m = /^[\w.]*(?:Error|Exception|Exit)\s*:\s*(.*)$/.exec(last)
  return m ? m[1] : null
}

function hintForException(message) {
  if (!message) return undefined
  if (/Unknown extension/i.test(message)) {
    return `FreeCAD 不认识这个文件的扩展名，只支持 ${SUPPORTED_FILE_EXTS.map((e) => `.${e}`).join(' / ')}（.FCStd / .3mf / .obj 它都读不了）`
  }
  if (/not existing or not readable|does not exist|No such file/i.test(message)) {
    return '文件不存在或不可读：确认路径是容器内可访问的绝对路径。'
  }
  if (/no supported file format/i.test(message)) {
    return `Import 无法识别该文件格式，确认是 ${SUPPORTED_FILE_EXTS.map((e) => `.${e}`).join(' / ')} 之一。`
  }
  return undefined
}

/** Nearby files a caller probably meant (issue #66 item 2: `candidates` on file_missing). */
function fileCandidates(path) {
  const out = []
  const push = (p) => { if (p && !out.includes(p)) out.push(p) }
  try {
    const abs = String(path ?? '')
    const dir = dirname(abs) || '.'
    const base = basename(abs)
    const stem = base.replace(/\.[^.]+$/, '').toLowerCase()
    const ext = extOfRaw(abs)
    const entries = existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name) : []
    const sameExt = ext ? entries.filter((f) => f.toLowerCase().endsWith(`.${ext}`)) : []
    const rank = (f) => {
      const low = f.toLowerCase()
      const s = low.replace(/\.[^.]+$/, '')
      if (low === base.toLowerCase()) return 3
      if (stem && (s.startsWith(stem) || stem.startsWith(s))) return 2
      if (stem.length > 2 && (s.includes(stem) || stem.includes(s))) return 1
      if (ext && low.endsWith(`.${ext}`)) return 0.5
      return 0
    }
    const ranked = [...new Set([...sameExt, ...entries])].map((f) => ({ f, r: rank(f) })).filter((x) => x.r > 0)
      .sort((a, b) => b.r - a.r || a.f.localeCompare(b.f))
    // Only the caller's own directory (#68 item 1): a cwd fallback pulled the
    // DSH install directory (bin.js, unrelated images) into `candidates`, which
    // leaked paths and pointed the model at files it never meant.
    for (const { f } of ranked) { if (out.length >= 8) break; push(join(dir, f)) }
  } catch {}
  return out.slice(0, 8)
}
const extOfRaw = (p) => (/\.[A-Za-z0-9]+$/.exec(p ?? '')?.[0].slice(1).toLowerCase() ?? '')

/**
 * FreeCAD writes its startup banner and OCC/STEP "Statistics on Transfer"
 * blocks straight to the C-level stdout/stderr (issue #64 item 5). After the
 * worker redirects fd1 to fd2 those blocks land on stderr; strip them so a
 * result's `stdout`/`stderr` only carries what the script printed or the real
 * failure message.
 */
function stripKernelNoise(text) {
  const clean = String(text ?? '').replace(/\x1b\[[0-9;]*m/g, '')
  const out = []
  let banner = false
  for (const raw of clean.split(/\r?\n/)) {
    const line = raw
    if (/^FreeCAD \d/.test(line)) { banner = true; continue }
    if (banner) {
      if (line.trim() === '') { banner = false }
      continue
    }
    if (line.trim() === '') continue
    if (/^\(c\) Juergen|^FreeCAD is free|^FreeCAD wouldn't be/.test(line)) continue
    if (/^[ \t]*[#*]+[ \t]*$/.test(line) || /^  #####/.test(line) || /^[ \t]*# .*#/.test(line)) continue
    if (/Statistics on Transfer|Transfer Mode|Transferring Shape|WorkSession|Step File Name/.test(line)) continue
    out.push(line)
  }
  return out.join('\n')
}

/**
 * Rigid-body helpers for joints. Scene instances carry a row-major 3×3 matrix
 * (local→world, columns = the instance's axes) plus a translation; a joint is a
 * rotation about (axis, origin) or a translation along axis, applied on top.
 */
const round3 = (v) => {
  const r = Math.round(v * 1e3) / 1e3
  return Object.is(r, -0) ? 0 : r
}
const round6 = (v) => {
  const r = Math.round(v * 1e6) / 1e6
  return Object.is(r, -0) ? 0 : r
}
const addVec = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const subVec = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const scaleVec = (a, k) => [a[0] * k, a[1] * k, a[2] * k]
const dotVec = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const normVec = (a) => {
  const len = Math.hypot(a[0] ?? 0, a[1] ?? 0, a[2] ?? 0)
  return len > 1e-9 ? [a[0] / len, a[1] / len, a[2] / len] : [0, 0, 1]
}
/** Row-major 3×3 product. */
const mulMat = (a, b) => {
  const out = new Array(9).fill(0)
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 3; c += 1) {
      out[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c]
    }
  }
  return out
}
const mulVec = (m, v) => [
  m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
  m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
  m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
]
/** Rodrigues rotation matrix (row-major) about a unit axis, degrees. */
function axisAngle(axis, deg) {
  const [x, y, z] = normVec(axis)
  const t = (deg * Math.PI) / 180
  const c = Math.cos(t)
  const s = Math.sin(t)
  const k = 1 - c
  return [
    c + x * x * k, x * y * k - z * s, x * z * k + y * s,
    y * x * k + z * s, c + y * y * k, y * z * k - x * s,
    z * x * k - y * s, z * y * k + x * s, c + z * z * k,
  ]
}

/** Local-space bounding box of a part's tessellation (8 corners is enough). */
function partLocalBox(parts, partId) {
  const part = (parts || []).find((p) => p.id === partId)
  const verts = part?.verts
  if (!verts?.length) return null
  const mn = [Infinity, Infinity, Infinity]
  const mx = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i + 2 < verts.length; i += 3) {
    for (let k = 0; k < 3; k += 1) {
      const c = verts[i + k]
      if (c < mn[k]) mn[k] = c
      if (c > mx[k]) mx[k] = c
    }
  }
  return { mn, mx }
}

/** World-space centre of one instance (used as the explode direction). */
/** Degrees (rx, ry, rz) → row-major 3x3, matching assemblyScript's Rz*Ry*Rx. */
function eulerMatrix(rot) {
  const [rx, ry, rz] = [Number(rot?.[0] ?? 0), Number(rot?.[1] ?? 0), Number(rot?.[2] ?? 0)]
  return mulMat(axisAngle([0, 0, 1], rz), mulMat(axisAngle([0, 1, 0], ry), axisAngle([1, 0, 0], rx)))
}
function instanceCenter(parts, inst) {
  const box = partLocalBox(parts, inst.part)
  if (!box) return inst.translate.slice()
  const mn = [Infinity, Infinity, Infinity]
  const mx = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < 8; i += 1) {
    const p = [
      i & 1 ? box.mx[0] : box.mn[0],
      i & 2 ? box.mx[1] : box.mn[1],
      i & 4 ? box.mx[2] : box.mn[2],
    ]
    const w = addVec(mulVec(inst.rot, p), inst.translate)
    for (let k = 0; k < 3; k += 1) {
      if (w[k] < mn[k]) mn[k] = w[k]
      if (w[k] > mx[k]) mx[k] = w[k]
    }
  }
  return scaleVec(addVec(mn, mx), 0.5)
}

/** World AABB of one placement ({rot, translate}) of an instance. */
function worldBox(parts, placement) {
  if (!placement) return null
  const bx = partLocalBox(parts, placement.part)
  if (!bx) return null
  const mn = [Infinity, Infinity, Infinity]
  const mx = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < 8; i += 1) {
    const p = [i & 1 ? bx.mx[0] : bx.mn[0], i & 2 ? bx.mx[1] : bx.mn[1], i & 4 ? bx.mx[2] : bx.mn[2]]
    const w = addVec(mulVec(placement.rot, p), placement.translate)
    for (let k = 0; k < 3; k += 1) { if (w[k] < mn[k]) mn[k] = w[k]; if (w[k] > mx[k]) mx[k] = w[k] }
  }
  return { mn, mx }
}

function bboxCenterOfInstances(parts, instances) {
  const centers = instances.map((inst) => instanceCenter(parts, inst))
  if (!centers.length) return [0, 0, 0]
  const sum = centers.reduce((acc, c) => addVec(acc, c), [0, 0, 0])
  return scaleVec(sum, 1 / centers.length)
}

/** Normalise one joint spec against the assembly it belongs to. */
/**
 * One mate, normalised. A mate PLACES the moving instance against a fixed one
 * and then stops being dynamic — it is solved once per republish, not stepped
 * like a joint. Three kinds cover the assembly idioms we can verify:
 *   concentric  two axes become collinear, axial distance = offset
 *   flush       two faces touch, gap = 0 (offset must be 0)
 *   distance    two faces stay `offset` apart along the axis
 */
function normalizeMate(record, spec) {
  const names = new Set(record.base.map((b) => b.name))
  const a = String(spec.a ?? '')
  const b = String(spec.b ?? '')
  if (!names.has(a)) throw new Error(`装配里没有这个实例（移动件 a）：${a}`)
  if (!names.has(b)) throw new Error(`装配里没有这个实例（固定件 b）：${b}`)
  if (a === b) throw new Error('a 与 b 不能是同一个实例')
  const TYPES = ['concentric', 'flush', 'distance']
  const type = TYPES.includes(spec.type) ? spec.type : 'concentric'
  const axis = normVec(Array.isArray(spec.axis) && spec.axis.length === 3 ? spec.axis.map(Number) : [0, 0, 1])
  const offset = Number.isFinite(Number(spec.offset)) ? Number(spec.offset) : 0
  if (type === 'flush' && Math.abs(offset) > 1e-9) {
    throw new Error('flush 是「贴住」，offset 必须为 0（要留缝用 distance）')
  }
  const side = Number(spec.side) === -1 ? -1 : 1
  const id = typeof spec.id === 'string' && spec.id.trim() ? spec.id.trim() : `mate-${(record.mates?.length ?? 0) + 1}`
  return { id, type, a, b, axis, offset, side }
}

function normalizeJoint(record, spec) {
  const inst = record.base.find((b) => b.name === spec.instance)
  if (!inst) throw new ToolFailure('bad-input', `装配里没有这个实例：${spec.instance}`, undefined, { available: record.base.map((b) => b.name) })
  // Five declared joint kinds, all driven along their single declared axis.
  // This is deliberately not a constraint solver: a joint states which DOF the
  // AI/user may drive, and the panel exposes exactly that one number.
  //   revolute   rotate about axis          linear      slide along axis
  //   cylindrical rotate about axis   planar  slide in the plane
  //   ball       rotate about axis (free direction, single driven angle)
  const JOINTS = ['revolute', 'linear', 'cylindrical', 'planar', 'ball']
  const type = JOINTS.includes(spec.type) ? spec.type : 'revolute'
  const slidey = type === 'linear' || type === 'planar'
  const fallbackAxis = slidey ? [1, 0, 0] : [0, 0, 1]
  const axis = normVec(Array.isArray(spec.axis) && spec.axis.length === 3 ? spec.axis : fallbackAxis)
  // Rotating about the instance's own centre is the useful default (a spinning
  // wheel); a hinge passes an explicit origin on the edge.
  const origin = Array.isArray(spec.origin) && spec.origin.length === 3 ? spec.origin.map(Number) : inst.center.slice()
  const min = Number.isFinite(spec.min) ? Number(spec.min) : slidey ? -1000 : -180
  const max = Number.isFinite(spec.max) ? Number(spec.max) : slidey ? 1000 : 180
  const value = Math.min(max, Math.max(min, Number.isFinite(spec.value) ? Number(spec.value) : 0))
  // A cylindrical joint has two DOF but we drive one number; the other is a
  // fixed second parameter so the geometry stays deterministic.

  const id = typeof spec.id === 'string' && spec.id.trim() ? spec.id.trim() : `${type}-${record.joints.length + 1}`
  // A joint may hang off another joint: `parent` names the carried joint, and
  // this joint's axis/origin stay in the undeformed (rest) assembly frame.
  // Parent joints must already exist, and a hierarchy uses one joint per
  // instance — two flat joints on one instance remain supported, but mixing
  // that with a parent chain would make the carried pose ambiguous.
  let parent = null
  const list = record.joints ?? []
  if (spec.parent !== undefined && spec.parent !== null && String(spec.parent).trim()) {
    parent = String(spec.parent).trim()
    if (parent === id) throw new ToolFailure('bad-input', `关节 ${id} 的父关节不能是它自己`)
    const other = list.find((j) => j.id === parent)
    if (!other) throw new ToolFailure('bad-input', `父关节不存在：${parent}（先声明父关节，再声明子关节；可用 ${list.map((j) => j.id).join(', ') || '（无）'}）`, undefined, { available: list.map((j) => j.id) })
    let cursor = other
    let hops = 0
    while (cursor && hops < 512) {
      if (cursor.id === id) throw new ToolFailure('bad-input', `关节父子关系成环：${id} 不能通过 ${parent} 挂回自己`)
      if (!cursor.parent) break
      cursor = list.find((j) => j.id === cursor.parent)
      hops += 1
    }
  }
  if (parent || list.some((j) => j.parent)) {
    const others = list.filter((j) => j.id !== id)
    const clash = others.find((j) => j.instance === spec.instance)
    if (clash) throw new ToolFailure('bad-input', `父子层级模式下每个实例只能有一个关节：实例 ${spec.instance} 已有 ${clash.id}`, '脱离层级模式（不传 parent）时同一实例仍可挂多个关节')
    // Entering hierarchy mode with a flat record that already carried several
    // joints on some *other* instance would make which one wins ambiguous.
    const counts = new Map()
    for (const j of others) counts.set(j.instance, (counts.get(j.instance) ?? 0) + 1)
    const dup = [...counts].find(([, n]) => n > 1)
    if (dup) throw new ToolFailure('bad-input', `父子层级模式下每个实例只能有一个关节：实例 ${dup[0]} 已有多个关节`, '先把那些实例的关节删到只剩一个，再启用 parent 层级')
  }
  return { id, instance: spec.instance, type, axis, origin, min, max, value, ...(parent ? { parent } : {}) }
}

/**
 * Variables and expressions (DESIGN §7 Phase 4).
 *
 * Dimensions are allowed to be expressions over the document's `vars`, e.g.
 * `"w*2 + 10"`. They are evaluated here, in JS, with a 60-line shunting-yard —
 * deliberately NOT by handing the string to FreeCAD or to `eval`: a model file
 * that arrives from someone else must not be able to execute anything.
 */
/** `vars` is a flat bag of named dimensions; anything else is ignored. */
function normalizeVars(raw, base = {}) {
  const out = { ...base }
  if (raw === null) return {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw)) {
    if (!/^[A-Za-z_]\w{0,40}$/.test(k)) continue
    if (v === null) { delete out[k]; continue }
    if (Number.isFinite(Number(v))) out[k] = Number(v)
  }
  return out
}

/**
 * Per-parameter documentation. Params stay a flat name→value dict (the script
 * reads them as `P["高"]`), so the human-readable meaning lives beside it:
 * `paramMeta = { "高": { description: "托底到顶面的高度", unit: "mm" } }`.
 * Entries for parameters that no longer exist are dropped on read, so deleting
 * a parameter never leaves an orphan explanation behind.
 */
function normalizeParamMeta(raw, params = {}) {
  const out = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw)) {
    if (!Object.prototype.hasOwnProperty.call(params, k)) continue
    if (v === null || v === undefined) continue
    const src = typeof v === 'string' ? { description: v } : (typeof v === 'object' ? v : null)
    if (!src) continue
    const row = {}
    for (const field of ['description', 'unit']) {
      const text = typeof src[field] === 'string' ? src[field].trim() : ''
      if (text) row[field] = text.slice(0, 240)
    }
    if (Object.keys(row).length) out[k] = row
  }
  return out
}

const EXPR_OK = /^[0-9A-Za-z_+\-*/(). \t]*$/

function evalExpression(src, vars) {
  const text = String(src).trim()
  if (!EXPR_OK.test(text)) throw new Error(`表达式里有不支持的字符：${text}`)
  const tokens = text.match(/\d+\.?\d*|[A-Za-z_]\w*|[+\-*/()]/g) || []
  const out = []
  const ops = []
  const prec = { '+': 1, '-': 1, '*': 2, '/': 2 }
  const apply = (op) => {
    const b = out.pop()
    const a = out.pop()
    if (a === undefined || b === undefined) throw new Error(`表达式不完整：${text}`)
    out.push(op === '+' ? a + b : op === '-' ? a - b : op === '*' ? a * b : a / b)
  }
  let prev = ''
  for (const tk of tokens) {
    if (tk === '-' && (prev === '' || prev === '(' || prec[prev])) {
      // Unary minus: "−t" is 0 − t, not a syntax error.
      out.push(0)
      ops.push('-')
      prev = '-'
      continue
    }
    if (/^\d/.test(tk)) out.push(Number(tk))
    else if (/^[A-Za-z_]/.test(tk)) {
      const v = vars?.[tk]
      if (!Number.isFinite(v)) throw new Error(`表达式里的变量没有定义或不是数字：${tk}`)
      out.push(Number(v))
    } else if (tk === '(') ops.push(tk)
    else if (tk === ')') {
      while (ops.length && ops[ops.length - 1] !== '(') apply(ops.pop())
      if (ops.pop() !== '(') throw new Error(`括号不配对：${text}`)
      prev = tk
    } else {
      while (ops.length && prec[ops[ops.length - 1]] >= prec[tk]) apply(ops.pop())
      ops.push(tk)
    }
  }
  while (ops.length) {
    const op = ops.pop()
    if (op === '(') throw new Error(`括号不配对：${text}`)
    apply(op)
  }
  if (out.length !== 1 || !Number.isFinite(out[0])) throw new Error(`表达式算不出数值：${text}`)
  return out[0]
}

// Keys whose strings are vocabulary, not arithmetic: a `kind: "cylinder"` or a
// selector's `axis: "Z"` must never be mistaken for an expression.
const EXPR_SKIP_KEYS = new Set(['kind', 'type', 'axis', 'mode', 'dir', 'pick', 'label', 'name', 'ref'])

/** Deep-walk feature params and resolve any expression string. */
function resolveParams(value, vars, where) {
  if (typeof value === 'string') {
    // A string is an expression only when it is plain arithmetic AND every
    // identifier in it is a declared var. Selectors ("Z", "aligned", "+") and
    // enums therefore pass through untouched.
    const text = value.trim()
    if (!text || !/^[\w.\s+\-*/()]+$/.test(text)) return value
    const ids = text.match(/[A-Za-z_]\w*/g) || []
    const known = ids.filter((id) => Number.isFinite(vars?.[id]))
    if (ids.length && !known.length) return value
    if (!ids.length && !/[+\-*/]/.test(text)) return /^\d+(\.\d+)?$/.test(text) ? Number(text) : value
    try { return evalExpression(text, vars) } catch (error) {
      throw new Error(`${where}：${error.message}`)
    }
  }
  if (Array.isArray(value)) return value.map((v) => resolveParams(v, vars, where))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = EXPR_SKIP_KEYS.has(k) ? v : resolveParams(v, vars, where)
    }
    return out
  }
  return value
}

/** Projection range of an AABB along a unit axis (handles negative components). */
function projRange(box, axis) {
  let lo = 0
  let hi = 0
  for (let k = 0; k < 3; k += 1) {
    const a = axis[k]
    lo += a > 0 ? box.mn[k] * a : box.mx[k] * a
    hi += a > 0 ? box.mx[k] * a : box.mn[k] * a
  }
  return [lo, hi]
}

/** Per-instance placements after the mates, before joints and explode. */
function solveMates(record) {
  const out = new Map()
  for (const base of record.base) out.set(base.name, { name: base.name, part: base.part, rot: base.rot.slice(), translate: base.translate.slice() })
  for (const mate of record.mates ?? []) {
    const moving = out.get(mate.a)
    const fixed = out.get(mate.b)
    if (!moving || !fixed) continue
    const axis = normVec(mate.axis ?? [0, 0, 1])
    const offset = Number.isFinite(Number(mate.offset)) ? Number(mate.offset) : 0
    const boxB = worldBox(record.parts, out.get(mate.b))
    const boxA = worldBox(record.parts, moving)
    if (!boxA || !boxB) continue
    if (mate.type === 'concentric') {
      // Perpendicular drift to zero, axial distance to `offset`: the two axes
      // end up collinear. Keep the moving part's own orientation — a mate moves
      // it, it does not re-aim it.
      const ca = scaleVec(addVec(boxA.mn, boxA.mx), 0.5)
      const cb = scaleVec(addVec(boxB.mn, boxB.mx), 0.5)
      const want = addVec(cb, scaleVec(axis, offset))
      moving.translate = addVec(moving.translate, subVec(want, ca))
    } else {
      // flush / distance: face-to-face gap along the axis equals `offset`.
      const ra = projRange(boxA, axis)
      const rb = projRange(boxB, axis)
      const side = mate.side === -1 ? -1 : 1
      const shift = side > 0 ? (rb[1] + offset) - ra[0] : (rb[0] - offset) - ra[1]
      moving.translate = addVec(moving.translate, scaleVec(axis, shift))
    }
  }
  return out
}

/** Base placements + joints + explode → a scene payload ready to publish. */
function assembleScene(record) {
  const explode = record.explode ?? 0
  const placed = solveMates(record)
  // World AABB of one instance, derived from the part's mesh. The kernel scene
  // (assembly tool) carries an exact optimalBoundingBox; a republish (drive /
  // explode / mate) used to drop it, so the scene file's bbox silently vanished
  // and drifted from what measure reports (#46 golden test).
  const meshBox = (part, rot, translate) => {
    const verts = part?.verts
    if (!Array.isArray(verts) || verts.length < 9) return null
    const min = [Infinity, Infinity, Infinity]
    const max = [-Infinity, -Infinity, -Infinity]
    for (let i = 0; i < verts.length; i += 3) {
      const x = verts[i], y = verts[i + 1], z = verts[i + 2]
      const px = rot[0] * x + rot[1] * y + rot[2] * z + translate[0]
      const py = rot[3] * x + rot[4] * y + rot[5] * z + translate[1]
      const pz = rot[6] * x + rot[7] * y + rot[8] * z + translate[2]
      if (px < min[0]) min[0] = px
      if (py < min[1]) min[1] = py
      if (pz < min[2]) min[2] = pz
      if (px > max[0]) max[0] = px
      if (py > max[1]) max[1] = py
      if (pz > max[2]) max[2] = pz
    }
    return {
      min: min.map((v) => round3(v)),
      max: max.map((v) => round3(v)),
    }
  }
  const joints = record.joints ?? []
  const hierarchy = joints.some((j) => j.parent)
  // localOf is one joint's rigid transform in the rest frame: x -> R x + t.
  // A parent joint carries its whole subtree, so the total transform of a
  // child is T_parent ∘ T_local (rotate/slide in the undeformed frame, then
  // move with the parent). Root joints are unchanged from the flat path.
  const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1]
  const localOf = (joint) => {
    const axis = normVec(joint.axis)
    if (joint.type === 'linear' || joint.type === 'planar') {
      return { R: identity.slice(), t: scaleVec(axis, joint.value) }
    }
    const R = axisAngle(axis, joint.value)
    return { R, t: subVec(joint.origin, mulVec(R, joint.origin)) }
  }
  const totalOf = (joint, stack = new Set()) => {
    const local = localOf(joint)
    const parent = joint.parent ? joints.find((j) => j.id === joint.parent) : null
    if (!parent || stack.has(joint.id)) return local
    stack.add(joint.id)
    const pt = totalOf(parent, stack)
    stack.delete(joint.id)
    return { R: mulMat(pt.R, local.R), t: addVec(mulVec(pt.R, local.t), pt.t) }
  }
  const instanceTotal = new Map()
  if (hierarchy) for (const joint of joints) instanceTotal.set(joint.instance, totalOf(joint))
  const instances = record.base.map((base) => {
    const start = placed.get(base.name) ?? base
    let rot = start.rot.slice()
    let translate = start.translate.slice()
    if (hierarchy) {
      const T = instanceTotal.get(base.name)
      if (T) {
        rot = mulMat(T.R, rot)
        translate = addVec(mulVec(T.R, translate), T.t)
      }
    } else {
      for (const joint of joints) {
        if (joint.instance !== base.name) continue
        const axis = normVec(joint.axis)
        if (joint.type === 'linear' || joint.type === 'planar') {
          translate = addVec(translate, scaleVec(axis, joint.value))
        } else {
          const R = axisAngle(axis, joint.value)
          translate = addVec(joint.origin, mulVec(R, subVec(translate, joint.origin)))
          rot = mulMat(R, rot)
        }
      }
    }
    if (explode) translate = addVec(translate, scaleVec(subVec(base.center, record.center), explode))
    const bbox = meshBox(record.parts.find((p) => p.id === base.part), rot, translate)
    return { name: base.name, part: base.part, rot: rot.map(round6), translate: translate.map(round6), ...(bbox ? { bbox } : {}) }
  })
  return {
    parts: record.parts,
    instances,
    assembly: {
      id: record.id,
      title: record.title,
      explode: round6(explode),
      joints: joints.map((j) => ({
        id: j.id,
        instance: j.instance,
        type: j.type,
        value: round6(j.value),
        min: round6(j.min),
        max: round6(j.max),
        ...(j.parent ? { parent: j.parent } : {}),
      })),
    },
  }
}

/**
 * The saved look of one model: which instances are hidden, their hand-picked
 * colours, per-instance opacity and wireframe. Validated here because the panel
 * posts it straight from the browser — anything malformed is dropped, never
 * stored, so a bad value cannot poison every later load.
 */
const LOOK_HEX = /^#[0-9a-f]{6}$/i
function normalizeLook(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const pick = (obj, test, fix) => {
    const out = {}
    let n = 0
    for (const [k, v] of Object.entries(obj && typeof obj === 'object' ? obj : {})) {
      if (n >= 400) break
      const key = String(k).slice(0, 120)
      if (!key || !test(v)) continue
      out[key] = fix(v)
      n += 1
    }
    return out
  }
  const isBool = (v) => typeof v === 'boolean'
  const isHex = (v) => typeof v === 'string' && LOOK_HEX.test(v)
  const isNum = (v) => Number.isFinite(Number(v))
  // Two spellings exist in the wild: the canonical long names, and the panel's
  // compact snapshot keys ({v,o,a,w}) which the 0.42 panel posted verbatim. The
  // long names win when both are present; accepting the short ones keeps looks
  // saved by an older panel readable instead of silently dropping the whole
  // save (0.43.2: a compact-only payload used to normalize to an empty look,
  // so every opacity/colour edit was wiped on the next open).
  const alias = (long, short) => {
    const value = long !== undefined ? long : short
    return value && typeof value === 'object' ? value : {}
  }
  const ovRaw = alias(src.overrides, src.o)
  const ov = { inst: alias(ovRaw.inst, null), part: alias(ovRaw.part, null) }
  return {
    visibility: pick(alias(src.visibility, src.v), isBool, (v) => v),
    overrides: {
      inst: pick(ov.inst, isHex, (v) => v.toLowerCase()),
      part: pick(ov.part, isHex, (v) => v.toLowerCase()),
    },
    opacities: pick(alias(src.opacities, src.a), isNum, (v) => Math.min(1, Math.max(0, Number(v)))),
    wireframes: pick(alias(src.wireframes, src.w), isBool, (v) => v),
  }
}

/**
 * The assembly script: read each part file once, tessellate it, place one copy
 * per instance. Shared by `cad_studio_assembly` and by a relink, which re-runs
 * it against a corrected path so the model keeps its identity.
 */
/**
 * User scripts (kind: "script") are executed through exec(compile(src)) rather
 * than pasted into the job file, for one reason: a failure then reports a real
 * traceback whose line numbers are the user's own line numbers, and the JS side
 * can add the offending source line. base64 keeps any quoting in the script from
 * breaking the wrapper.
 */
function scriptBody(src) {
  const b64 = Buffer.from(String(src ?? ''), 'utf8').toString('base64')
  return `import base64 as _b64
_src = _b64.b64decode(${JSON.stringify(b64)}).decode("utf-8")
try:
    exec(compile(_src, "<script>", "exec"), globals())
except Exception as _e:
    import traceback as _tb
    __out = {"ok": False, "error": "%s: %s" % (type(_e).__name__, _e), "traceback": _tb.format_exc()}
`
}

function assemblyScript(parts, instances, target, measure, interference) {
  return `${PRELUDE}
` + `
import os
_PART_FILES = ${JSON.stringify(parts.map((p) => (p.color ? { name: p.name, path: p.path, color: p.color } : { name: p.name, path: p.path })))}
_INSTS = ${JSON.stringify(instances.map((i) => (i.m
    ? { name: i.name, part: i.part, m: i.m }
    : { name: i.name, part: i.part, at: i.at ?? [0, 0, 0], rot: i.rot ?? [0, 0, 0], ...(i.pivot ? { pivot: i.pivot } : {}) })))}
_TARGET = ${target ? JSON.stringify(target) : 'None'}

_shapes = {}
_parts = []
for _p in _PART_FILES:
    if not os.path.isfile(_p["path"]):
        raise RuntimeError("part file not found: " + _p["path"])
    _s = Part.Shape()
    _s.read(_p["path"])
    _shapes[_p["name"]] = _s
    _m = _mesh(_s)
    _part = {"id": _p["name"], "verts": _m["verts"], "tris": _m["tris"], "volume": round(_s.Volume, 3)}
    if "color" in _p and _p["color"]:
        _part["color"] = _p["color"]
    _parts.append(_part)

_placed = []
_instances = []
for _i in _INSTS:
    if _i["part"] not in _shapes:
        raise RuntimeError("instance '" + _i["name"] + "' references unknown part '" + _i["part"] + "'")
    if "m" in _i:
        # A solved pose (base placement + joints/mates/explode already applied):
        # the row-major 3x3 plus the translation, exactly what assembleScene emits.
        _f = [float(c) for c in _i["m"]]
        _rot = _f[0:9]
        _tr = _f[9:12]
        _mat = FreeCAD.Matrix(_f[0], _f[1], _f[2], _f[9],
                              _f[3], _f[4], _f[5], _f[10],
                              _f[6], _f[7], _f[8], _f[11],
                              0, 0, 0, 1)
        _pl = FreeCAD.Placement(_mat)
    else:
        _rx, _ry, _rz = _i["rot"]
        _R = FreeCAD.Rotation(FreeCAD.Vector(0, 0, 1), _rz) * FreeCAD.Rotation(FreeCAD.Vector(0, 1, 0), _ry) * FreeCAD.Rotation(FreeCAD.Vector(1, 0, 0), _rx)
        _ax = _R.multVec(FreeCAD.Vector(1, 0, 0))
        _ay = _R.multVec(FreeCAD.Vector(0, 1, 0))
        _az = _R.multVec(FreeCAD.Vector(0, 0, 1))
        _rot = [_ax.x, _ay.x, _az.x, _ax.y, _ay.y, _az.y, _ax.z, _ay.z, _az.z]
        _tr = [float(c) for c in _i["at"]]
        # rot spins the part about its own origin (p' = R.p + at), which is not
        # what most people mean by "rotate this instance". The pivot field moves the
        # centre of rotation: p' = R.(p - P) + at = R.p + (at - R.P).
        _pv = _i.get("pivot")
        if _pv:
            if isinstance(_pv, str):
                if _pv != "center":
                    raise RuntimeError("pivot 只接受 'center' 或 [x, y, z]；世界原点旋转没有明确含义，要么用默认的 origin，要么给显式的点")
                _pb = _shapes[_i["part"]].optimalBoundingBox()
                _px, _py, _pz = _pb.Center.x, _pb.Center.y, _pb.Center.z
            else:
                _px, _py, _pz = float(_pv[0]), float(_pv[1]), float(_pv[2])
            _rpx = _rot[0] * _px + _rot[1] * _py + _rot[2] * _pz
            _rpy = _rot[3] * _px + _rot[4] * _py + _rot[5] * _pz
            _rpz = _rot[6] * _px + _rot[7] * _py + _rot[8] * _pz
            _tr = [_tr[0] - _rpx, _tr[1] - _rpy, _tr[2] - _rpz]
        _pl = FreeCAD.Placement(FreeCAD.Vector(*_tr), _R)
    _copy = _shapes[_i["part"]].copy()
    _copy.Placement = _pl
    _placed.append(_copy)
    # BoundBox is padded (a torus reads 115.77 wide for a 100 mm one); the
    # scene bbox feeds framing, picking and outside collision pre-filters, so it
    # must be the tight box the measure tool already reports (issue #39).
    _bb0 = _copy.optimalBoundingBox()
    _instances.append({"name": _i["name"], "part": _i["part"], "rot": _rot, "translate": _tr,
                       "bbox": {"min": [round(_bb0.XMin, 3), round(_bb0.YMin, 3), round(_bb0.ZMin, 3)],
                                "max": [round(_bb0.XMax, 3), round(_bb0.YMax, 3), round(_bb0.ZMax, 3)]}})

_MEASURE = ${measure ? 'True' : 'False'}
_INTERF = ${interference ? 'True' : 'False'}

__out = {"ok": True, "instances": len(_instances), "parts": len(_parts), "partCount": len(_parts),
         "totalVolume": round(sum(float(_s.Volume) for _s in _placed), 3),
         "partVolumes": [{"name": _p.get("id"), "volume": round(float(_p.get("volume") or 0), 3),
                          "instances": [_i["name"] for _i in _INSTS if _i["part"] == _p.get("id")]} for _p in _parts],
         "scene": {"parts": _parts, "instances": _instances}}

if _MEASURE:
    # Per-instance numbers, so "how big is this part, and does it fit" is one
    # call instead of an export plus a re-import.
    _rows = []
    for _k, _inst in enumerate(_INSTS):
        _s = _placed[_k]
        _bb = _s.optimalBoundingBox()
        _rows.append({
            "name": _inst["name"], "part": _inst["part"],
            "volume": round(float(_s.Volume), 3), "solids": len(_s.Solids),
            "bounds": {"min": [round(_bb.XMin, 3), round(_bb.YMin, 3), round(_bb.ZMin, 3)],
                       "max": [round(_bb.XMax, 3), round(_bb.YMax, 3), round(_bb.ZMax, 3)]},
        })
    _box = Part.makeCompound(_placed).optimalBoundingBox()
    __out["measure"] = {
        "instances": _rows,
        "totalVolume": round(sum(r["volume"] for r in _rows), 3),
        "bounds": {"min": [round(_box.XMin, 3), round(_box.YMin, 3), round(_box.ZMin, 3)],
                   "max": [round(_box.XMax, 3), round(_box.YMax, 3), round(_box.ZMax, 3)]},
    }

if _INTERF:
    # Bounding boxes first: a boolean common on every pair of a 30-solid
    # assembly is minutes of work for answers that are mostly zero.
    _pairs = []
    for _i in range(len(_placed)):
        for _j in range(_i + 1, len(_placed)):
            _a, _b = _placed[_i], _placed[_j]
            if not _a.BoundBox.intersect(_b.BoundBox):
                continue
            try:
                _c = _a.common(_b)
                _v = float(_c.Volume) if (_c is not None and not _c.isNull()) else 0.0
            except Exception:
                _v = 0.0
            if _v > 1e-3:
                _pairs.append({"a": _INSTS[_i]["name"], "b": _INSTS[_j]["name"], "volume": round(_v, 3)})
    __out["interference"] = _pairs
if _TARGET:
    os.makedirs(os.path.dirname(_TARGET) or ".", exist_ok=True)
    Part.makeCompound(_placed).exportStep(_TARGET)
    __out["exported"] = _TARGET
    __out["bytes"] = os.path.getsize(_TARGET)
`
}

/**
 * Where the scene cache and the state pointer live: an explicit `dataDir` wins,
 * then `CAD_STUDIO_DATA_DIR`, then `$DSH_HOME/cad-studio`, then `~/.dsh/cad-studio`.
 * Exported so the resolution rules can be tested without touching a real profile.
 */
export function resolveDataDir(config = {}, env = process.env, home = homedir()) {
  const configured = typeof config?.dataDir === 'string' ? config.dataDir.trim() : ''
  if (configured) return configured
  const fromEnv = env?.CAD_STUDIO_DATA_DIR
  if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim()
  const dshHome = env?.DSH_HOME
  const root = typeof dshHome === 'string' && dshHome.trim() ? dshHome.trim() : join(home, '.dsh')
  return join(root, 'cad-studio')
}

/**
 * Move a pre-0.41 data directory (`tmpdir()/dsh-cad-studio`) into the persistent
 * one, once. Best effort: a failed copy must never stop the plugin from booting,
 * and an existing persistent directory always wins.
 */
function adoptLegacyDataDir(log) {
  const target = FreeCadBridge.dataDir
  const legacy = join(tmpdir(), 'dsh-cad-studio')
  if (target === legacy) return ''
  try {
    if (existsSync(join(target, 'state.json'))) return ''
    if (!existsSync(join(legacy, 'state.json'))) return ''
    mkdirSync(target, { recursive: true })
    cpSync(legacy, target, { recursive: true, force: true })
    log?.info?.('cad-studio: adopted legacy data dir %s -> %s', legacy, target)
    return legacy
  } catch (err) {
    log?.warn?.('cad-studio: could not adopt %s: %s', legacy, err?.message ?? err)
    return ''
  }
}

class FreeCadBridge {
  constructor(getConfig, log) {
    this.getConfig = getConfig
    this.log = log
    // Scenes/journal live in the profile dir now; pull anything left behind in
    // tmpdir() (the pre-0.41 location) before the first read.
    this.adoptedDataDir = adoptLegacyDataDir(log)
    this.bin = probeBinary(getConfig().freecadPath)
    this.scenes = new Map()
    this.latest = undefined
    this.seq = 0
    // #51: two publishes (or a publish and a prune) that await between reading
    // and writing state.json can each write a list that lacks the other's row,
    // and only the *latest* scene's json was ever written — so a row that lost
    // the race left a .dcs with no .json and could never come back. Publishes
    // and persists now run one at a time, in call order.
    this.publishChain = Promise.resolve()
    this.persistChain = Promise.resolve()
    this.seqRecovery = null
    this.history = []
    // Ids this process published since boot: a row that is neither here nor on
    // disk was deleted on purpose and must not be resurrected by the next write.
    this.touched = new Set()
    /** Assemblies keep their base placements so joints can re-place instances. */
    this.assemblies = new Map()
    // Ids the user dropped: persist() merges what an earlier process wrote, so
    // a deletion has to be remembered or the next publish writes the row back.
    this.forgottenAssemblies = new Set()
    // Only assemblies opted into `follow` get file watchers: the panel always
    // *reports* drift, but silently swapping the scene under a person who is
    // orbiting it is worse than a one-click rebuild.
    this.assemblyWatch = new Map()
    this.rebuilding = new Set()
    this.sessionUndo = []
    this.sessionRedo = []
    // #46 item 46.2: one freecadcmd process serves many jobs. Every call used to
    // pay ~1.2 s of kernel boot, which is ~60% of a small job's wall time.
    this.worker = null
    this.workerSeq = 0
    this.workerJobs = 0
    this.assemblySeq = 0
    this.droppedScenes = new Set()
    /**
     * Models live in the session's workspace, but the panel posts without a
     * session — remember the last dir a tool used so its edits land in the same
     * place, and persist it so a restart keeps pointing at the right folder.
     */
    this.modelsDir = ''
    /** Every models dir a tool has used (panel posts carry no session). */
    this.modelsSeen = []
    /** Saved look per model key (`asm:asm-3`, `model:名字`): colours,
     * visibility, opacity, wireframe. Keyed by the model, not the scene id,
     * because every republish makes a fresh scene. */
    this.appearances = {}
  }

  /** Remember a models dir: newest first, deduped, bounded. */
  noteModelsDir(dir) {
    if (typeof dir !== 'string' || !dir) return
    this.modelsDir = dir
    this.modelsSeen = [dir, ...this.modelsSeen.filter((d) => d !== dir)].slice(0, 12)
  }

  /** Candidate models dirs, most recently used first (falls back to config). */
  modelsCandidates() {
    // A class method cannot see apply()'s `modelsDirFor`; the global dir is the
    // right tail here because panel routes always carry a real dir first.
    const out = [this.modelsDir, ...this.modelsSeen, this.getConfig().modelsDir, GLOBAL_MODELS_DIR]
    return [...new Set(out.filter((d) => typeof d === 'string' && d))]
  }

  refresh() {
    this.bin = probeBinary(this.getConfig().freecadPath)
    // Version costs a spawn, so ask once per binary rather than every poll
    // (the panel polls /state every 1.5 s).
    if (this.bin && this.versionOf !== this.bin) {
      this.versionOf = this.bin
      try { this.kernelVersion = freecadVersion(this.bin) } catch { this.kernelVersion = '' }
    }
    if (!this.bin) { this.kernelVersion = ''; this.versionOf = '' }
    return this.bin
  }

  status() {
    return {
      binary: this.bin ?? '',
      available: Boolean(this.bin),
      scenes: this.scenes.size,
      latest: this.latest?.id ?? '',
      // #66 item 6: queue observability — the worker is one serial process, so
      // a caller can see what is running and how long it has been running.
      schemaVersion: STATE_SCHEMA_VERSION,
      stateLegacy: Boolean(this.stateLegacy),
      queue: this.worker?.pending?.length ?? 0,
      running: this.running || 0,
      runningTool: this.runningTool ?? '',
      runningSession: this.runningSession ?? '',
      elapsedMs: this.runningSince ? Math.max(0, Date.now() - this.runningSince) : 0,
    }
  }

  /**
   * Directory where published scenes, the state pointer, the undo journal and
   * the BREP cache live. This used to be `tmpdir()`, which survives a web
   * restart but not a container rebuild: upgrading the image wiped every
   * published scene, the tab pointer and the undo history while the model
   * documents (which live in the workspace) stayed behind — the panel then
   * looked empty with no explanation. It now defaults to the profile directory
   * (`$DSH_HOME/cad-studio`, i.e. `~/.dsh/cad-studio`), which is a mounted
   * volume, and can be pointed elsewhere with the `dataDir` config field or
   * `CAD_STUDIO_DATA_DIR`.
   */
  static get dataDir() {
    return resolveDataDir(globalThis.__dshCadStudio?.config ?? {})
  }

  /** In-memory assembly records merged with the ones already on disk. */
  assembleRecords(disk) {
    const byId = new Map((Array.isArray(disk) ? disk : []).map((a) => [a.id, a]))
    for (const [id, rec] of this.assemblies) byId.set(id, rec)
    return byId
  }

  /**
   * Resume the scene counter above whatever is already on disk, once per
   * process (#51). This used to be an inline flag set before the readdir: a
   * second publish that arrived during the await saw `seqRecovered` true while
   * `this.seq` was still 0, allocated scene-1, found no `scene-1.json`, and
   * reused a number that belonged to an older scene. Awaiting the same promise
   * makes every caller wait for the real recovery.
   */
  ensureSeqRecovered() {
    this.seqRecovery ??= (async () => {
      try {
        const names = await readdir(join(FreeCadBridge.dataDir, 'scenes'))
        for (const name of names) {
          const hit = /^scene-(\d+)\.json$/.exec(name)
          if (hit) this.seq = Math.max(this.seq, Number(hit[1]))
        }
      } catch {}
    })()
    return this.seqRecovery
  }

  /**
   * Write one scene's payload file, carrying its list row (#51). The row used
   * to be written only for `latest` inside persist(), so a row that lost a
   * merge race left a .dcs with no .json — geometry no row can point at, and a
   * model that disappears from the panel. Written to a temp file and renamed
   * so a reader never sees half a scene.
   */
  async writeSceneJson(id, packed, row) {
    const scenes = join(FreeCadBridge.dataDir, 'scenes')
    await mkdir(scenes, { recursive: true })
    const file = join(scenes, `${id}.json`)
    const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
    await writeFile(tmp, JSON.stringify({ schemaVersion: STATE_SCHEMA_VERSION, ...packed, row }), 'utf8')
    await rename(tmp, file)
  }

  /** The list row that belongs beside a scene's payload (#51). */
  rowForDisk(id) {
    return this.history.find((row) => row.id === id) ?? undefined
  }

  /**
   * Rewrite a scene payload (panel edit, joint re-place, doc patch) without
   * losing the list row that rides in it since #51. The row comes from memory,
   * or from the file itself when this process never published it.
   */
  async rewriteSceneFile(id, packed) {
    let row = this.rowForDisk(id)
    if (!row) {
      try {
        row = JSON.parse(await readFile(join(FreeCadBridge.dataDir, 'scenes', `${id}.json`), 'utf8'))?.row
      } catch {}
    }
    await this.writeSceneJson(id, packed, row)
  }

  /**
   * Persist, one call at a time (#51). persist() reads state.json, merges, and
   * writes it back; two overlapping calls both read the same pre-state and the
   * second write silently drops the first's row. The chain keeps call order
   * without changing any caller.
   */
  persist() {
    const run = () => this._persist()
    const next = this.persistChain.then(run, run)
    this.persistChain = next.then(() => {}, () => {})
    return next
  }

  async _persist() {
    const dir = FreeCadBridge.dataDir
    await mkdir(join(dir, 'scenes'), { recursive: true })
    // Whatever an earlier process registered stays registered.
    let prevAssemblies = []
    let prevAppearances = {}
    let prevHistory = []
    let prevLatest = null
    try {
      const prev = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'))
      assertNotNewerSchema(prev, '状态文件 state.json', join(dir, 'state.json'))
      if (prev.schemaVersion === undefined) this.stateLegacy = true
      prevAssemblies = Array.isArray(prev.assemblies) ? prev.assemblies : []
      if (prev.appearances && typeof prev.appearances === 'object') prevAppearances = prev.appearances
      prevHistory = Array.isArray(prev.history) ? prev.history : []
      prevLatest = prev.latest ?? null
    } catch (error) {
      if (error instanceof ToolFailure) throw error
    }
    // Keep new ids clear of the ones already in use.
    for (const rec of this.assembleRecords(prevAssemblies).values()) {
      const n = Number(String(rec.id).replace(/\D+/g, ''))
      if (Number.isFinite(n)) this.assemblySeq = Math.max(this.assemblySeq, n)
    }
    // A row deleted from state.json (by hand or by another process) must stay
    // deleted: without this, the next publish wrote the whole in-memory history
    // back and undid the prune — which is exactly what the reviewer hit twice.
    // A process that only knows the one scene it just published must not wipe
    // the rows it never loaded: an empty in-memory history is "I don't know",
    // not "they were deleted". A real prune leaves the rows in memory, so the
    // disk-id filter below still catches it.
    // Union, not replacement: a process usually knows only the scenes it
    // published in this life. Writing just those rows undid everything an
    // earlier process (or the panel) had registered. Rows this process really
    // deleted are tracked separately -- that is the only thing to drop.
    // Rows coming from disk are only real while their payload is on disk: a
    // scene deleted by another process (or a data dir wiped under us) leaves a
    // row behind, and carrying it forward forever showed phantom scenes.
    const merged = new Map(prevHistory.filter((h) => h.id && existsSync(join(dir, 'scenes', `${h.id}.json`))).map((h) => [h.id, h]))
    for (const row of this.history) {
      // A row this process did not publish is only real while its payload is on
      // disk: after a delete from another process (or a wiped data dir) the
      // in-memory row is stale, and merging it back created phantom scenes.
      if (!this.touched.has(row.id) && !existsSync(join(dir, 'scenes', `${row.id}.json`))) continue
      merged.set(row.id, row)
    }
    for (const id of this.droppedScenes) merged.delete(id)
    this.history = [...merged.values()]
      .sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')))
      .slice(0, 30)
    if (!this.latest) {
      const seed = merged.get(prevLatest?.id) ?? this.history[0] ?? null
      if (seed) this.latest = { ...seed, scene: this.scenes.get(seed.id) ?? null }
    }
    if (this.latest && !merged.has(this.latest.id)) {
      const next = this.history[0]
      this.latest = next ? { ...next, scene: this.scenes.get(next.id) ?? null } : null
    }
    const latest = this.latest
    // A row restored from the pointer has no geometry in memory: writing it
    // back would store `null` over a perfectly good scene file.
    if (latest && latest.scene && typeof latest.scene === 'object') {
      // Carry the list row inside the payload (#51): a scene.json with no row
      // is how orphaned geometry happens — the row falls out of state.json and
      // nothing left on disk says which model/title it belonged to.
      await this.writeSceneJson(latest.id, latest.scene, this.rowForDisk(latest.id))
    }
    // The pointer has to carry the same fields as a history row. It used to be
    // a trimmed {id,title,at}, and every consumer that read `latest.docKey`
    // (the panel's appearance lookup, the tree counts) silently got undefined —
    // which is why hand-picked colours looked like they were never saved.
    const latestRow = latest ? this.history.find((row) => row.id === latest.id) ?? null : null
    const latestPointer = latestRow
      ? { ...latestRow, scene: undefined }
      : latest
        ? { id: latest.id, title: latest.title, at: latest.at }
        : null
    const pointer = {
      schemaVersion: STATE_SCHEMA_VERSION,
      runtime: { ...this.status(), version: this.kernelVersion || '' },
      latest: latestPointer,
      // Newest first, trimmed: the panel's model switcher reads this list.
      history: this.history.slice(0, 30),
      // Joints/explode are UI state: the panel needs them without asking a tool.
      // Base placements ride along so a restarted process can still drive them
      // (the meshes stay in the scene file; only placements are small).
      modelsDir: this.modelsDir ?? '',
      // The saved look outlives the process: merged, so a fresh process that
      // only knows about the models it touched does not wipe the others.
      appearances: { ...prevAppearances, ...this.appearances },
      modelsDirs: this.modelsSeen.slice(0, 12),
      // Which session last published: the panel only places its tab in the
      // sidebar for that session (or one that owns older scenes), so unrelated
      // conversations never get a CAD pane pushed into them.
      lastSession: this.lastSession ?? '',
      // Merge with what an earlier process wrote: this process may only know
      // about the assemblies it touched, and an unrelated publish must not wipe
      // the others (the panel drives them by hydrating on demand).
      assemblies: [...this.assembleRecords(prevAssemblies).values()]
        .filter((a) => !this.forgottenAssemblies.has(a.id))
        .map((a) => ({
        id: a.id,
        title: a.title,
        sceneId: a.sceneId,
        base: a.base,
        center: a.center,
        joints: a.joints.map((j) => ({ id: j.id, instance: j.instance, type: j.type, value: j.value, min: j.min, max: j.max, axis: j.axis, origin: j.origin, ...(j.parent ? { parent: j.parent } : {}) })),
        mates: a.mates ?? [],
        spec: a.spec ?? null,
        explode: a.explode,
      })),
    }
    await writeFile(join(dir, 'state.json'), JSON.stringify(pointer), 'utf8')
    // #70 item 2: the file on disk is now in the current format, so a legacy
    // read from before this write no longer describes the store.
    this.stateLegacy = false
  }

  /** Publish a scene payload: sequence it, record stats, mirror it to disk. */
  /**
   * Fold whatever an earlier process published into this one's history: the
   * scene files outlive the process, but the list lives in memory, so without
   * this a restart (or a second process) would hide every earlier model.
   */
  async hydrateHistory() {
    if (this.historyHydrated) return
    let statePointer = null
    try { statePointer = JSON.parse(await readFile(join(FreeCadBridge.dataDir, 'state.json'), 'utf8')) } catch {}
    assertNotNewerSchema(statePointer, '状态文件 state.json', join(FreeCadBridge.dataDir, 'state.json'))
    if (statePointer && statePointer.schemaVersion === undefined) this.stateLegacy = true
    this.historyHydrated = true
    try {
      const pointer = statePointer ?? {}
      if (!this.modelsDir && typeof pointer.modelsDir === 'string') this.modelsDir = pointer.modelsDir
      if (Array.isArray(pointer.modelsDirs)) this.modelsSeen = [...new Set([...this.modelsSeen, ...pointer.modelsDirs.filter((d) => typeof d === 'string' && d)])].slice(0, 12)
      if (!this.lastSession && typeof pointer.lastSession === 'string') this.lastSession = pointer.lastSession
      if (pointer.appearances && typeof pointer.appearances === 'object') {
        this.appearances = { ...pointer.appearances, ...this.appearances }
      }
      const disk = Array.isArray(pointer.history) ? pointer.history : []
      const asmTitles = new Map()
      for (const a of Array.isArray(pointer.assemblies) ? pointer.assemblies : []) {
        if (a && typeof a.id === 'string' && typeof a.title === 'string') asmTitles.set(`asm:${a.id}`, a.title)
      }
      // Earlier builds appended the joint value / explode factor to the model
      // name (`运动演示 · hinge 60`). Rewrite those rows to the plain title.
      const SUFFIX = /\s·\s(?:合拢|爆炸\s-?\d+(?:\.\d+)?|[A-Za-z_][\w-]*\s-?\d+(?:\.\d+)?)$/
      for (const row of [...this.history, ...disk]) {
        if (!row || typeof row.title !== 'string') continue
        const base = typeof row.docKey === 'string' && asmTitles.has(row.docKey) ? asmTitles.get(row.docKey) : row.title.replace(SUFFIX, '')
        row.title = base
      }
      const seen = new Set(this.history.map((h) => h.id))
      const merged = [...this.history, ...disk.filter((h) => !seen.has(h.id))]
      merged.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))
      // A scene whose row fell out of state.json still has its payload on disk,
      // and since #51 that payload carries the row itself. Recover it here so a
      // merge race or a hand-pruned state.json cannot hide a model that was
      // published (the orphaned scene-81.json this issue reported).
      try {
        const have = new Set(merged.map((h) => h.id))
        for (const name of await readdir(join(FreeCadBridge.dataDir, 'scenes'))) {
          const hit = /^(scene-\d+)\.json$/.exec(name)
          if (!hit || have.has(hit[1])) continue
          try {
            const file = join(FreeCadBridge.dataDir, 'scenes', name)
            const raw = JSON.parse(await readFile(file, 'utf8'))
            const row = raw?.row?.id === hit[1] ? raw.row : await this.rowFromPayload(hit[1], raw, file)
            if (row) { merged.push(row); have.add(hit[1]) }
          } catch {}
        }
      } catch {}
      merged.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))
      // One row per source file. Reopening a STEP used to append a row each
      // time, so the model picker filled up with identical entries.
      const bySource = new Set()
      const byShape = new Set()
      const keep = []
      const droppedRows = []
      for (const row of merged) {
        const key = row && row.source && typeof row.source.key === 'string' ? row.source.key : ''
        if (key) {
          if (bySource.has(key)) { droppedRows.push(row); continue }
          bySource.add(key)
          keep.push(row)
          continue
        }
        // Rows published before 0.44.3 carry no source identity. Two file opens
        // of the same unchanged file are then indistinguishable from a model
        // with the same counts — same title and same volume/triangles/parts is
        // exactly what a repeated open produces, so collapse those too.
        const shape = row && typeof row.title === 'string'
          ? [row.title, row.volume, row.triangles, row.parts, row.instances, row.docKey ? '' : 'open'].join('\u0001')
          : ''
        if (shape && byShape.has(shape)) { droppedRows.push(row); continue }
        if (shape) byShape.add(shape)
        keep.push(row)
      }
      this.history = keep.slice(0, 30)
      // Collapsed rows are gone from the list, so their payloads should not
      // linger on disk either.
      for (const row of droppedRows) {
        if (this.touched.has(row.id)) continue
        this.droppedScenes.add(row.id)
        this.scenes.delete(row.id)
        try { await rm(join(FreeCadBridge.dataDir, 'scenes', `${row.id}.json`), { force: true }) } catch {}
        try { await rm(join(FreeCadBridge.dataDir, 'scenes', `${row.id}.dcs`), { force: true }) } catch {}
      }
      // /scenes and the panel's picker read state.json, not this in-memory
      // list, so collapsing rows only becomes visible once it is written back.
      if (droppedRows.length) await this.persist()
      if (!this.latest) {
        const seedRow = (pointer.latest && keep.find((h) => h.id === pointer.latest.id)) || this.history[0] || null
        if (seedRow) this.latest = { ...seedRow, scene: this.scenes.get(seedRow.id) ?? null }
      }
    } catch {}
  }

  /**
   * Publish a scene for the panel to show.
   *
   * `opts.docKey` names the *model* the scene belongs to (an assembly, a
   * feature model). Re-publishing the same docKey updates that model in place —
   * same scene id, same list row, fresh geometry — instead of stacking a new
   * entry in the models list every time a joint is dragged.
   */
  publishScene(scene, title, session = this.currentSession ?? '', opts = {}) {
    // #51: publishes are serialized — id allocation, packScene and the
    // history/persist write must see one another's results in call order.
    const run = () => this._publishScene(scene, title, session, opts)
    const next = this.publishChain.then(run, run)
    this.publishChain = next.then(() => {}, () => {})
    return next
  }

  async _publishScene(scene, title, session, opts) {
    if (session) this.lastSession = session
    const docKey = typeof opts.docKey === 'string' ? opts.docKey : ''
    await this.hydrateHistory()
    // Scene ids are the on-disk filenames: after a restart the counter must
    // resume above whatever is already published, or the first new scene would
    // overwrite an older one.
    await this.ensureSeqRecovered()
    let id = ''
    if (docKey) {
      const prev = this.history.find((h) => h.docKey === docKey)
      if (prev) id = prev.id
    }
    if (!id && typeof opts.id === 'string' && /^scene-\d+$/.test(opts.id)) id = opts.id
    if (!id) {
      // Another process may have taken the next number while this one was
      // alive: an id is a filename, so take the first one that is still free
      // instead of writing over someone else's scene.
      let n = ++this.seq
      while (existsSync(join(FreeCadBridge.dataDir, 'scenes', `scene-${n}.json`))) n = ++this.seq
      this.seq = n
      id = `scene-${n}`
    } else this.seq = Math.max(this.seq, Number(id.slice('scene-'.length)))
    if (docKey) {
      scene.docKey = docKey
      scene.appearance = this.appearances[docKey] ?? null
    }
    // Opening the same file twice must not stack a second row in the models
    // list: the row carries the identity of what produced it, so a reopened
    // file can be matched and reused (see openPath).
    if (opts.source && typeof opts.source === 'object') scene.source = opts.source
    // Disk and the wire get the packed form; memory keeps the full scene
    // because a republish (drive / explode / mate) rebuilds instance matrices
    // from these parts and would otherwise lose the geometry.
    const packed = await this.packScene(id, scene)
    this.scenes.set(id, scene)
    // Count what the viewport shows: per-instance totals and only the parts an
    // instance actually references (a scene may carry unreferenced parts).
    const partMap = new Map((scene.parts || []).map((p) => [p.id, p]))
    const usedParts = new Set()
    let triangles = 0
    let volume = 0
    for (const inst of scene.instances || []) {
      const part = partMap.get(inst.part)
      if (!part) continue
      usedParts.add(inst.part)
      triangles += (part.tris || []).length / 3
      volume += part.volume || 0
    }
    const stats = {
      id,
      title,
      session,
      at: new Date().toISOString(),
      instances: (scene.instances || []).length,
      parts: usedParts.size,
      triangles,
      volume,
      ...(docKey ? { docKey } : {}),
      ...(scene.source ? { source: scene.source } : {}),
    }
    this.touched.add(id)
    this.history = [stats, ...this.history.filter((h) => h.id !== id)].slice(0, 30)
    // Keep the whole stats row on the pointer: persist() falls back to it when
    // the history push has not landed yet, and trimming it here is what left
    // `latest.docKey` undefined for the panel (issue #15).
    this.latest = { ...stats, scene: packed }
    // Write this scene's own payload with its row before persisting (#51):
    // persist() only ever refreshes the newest scene's json, so a row that
    // loses a merge must still have its geometry file and a row inside it.
    await this.writeSceneJson(id, packed, stats)
    // Persist so a restarted process (and any stale route closure left by a
    // hot reload) still serves the newest scene.
    await this.persist()
    return { id, stats }
  }

  /**
   * Pack a scene's geometry into a binary companion file and return the scene
   * with metadata only. See docs/DESIGN-SCENE-BINARY.md: decimal arrays in JSON
   * cost ~2.5x the bytes of f32 and a full parse on load; u16 quantisation
   * against the part's bounding box shrinks that by another 2x at a precision
   * (extent/65535, sub-micron on a 60 mm part) far below the tessellation
   * deflection. Normals are not stored — the client recomputes them from the
   * quantised positions, which is what the JSON path already did.
   */
  /**
   * Fill a scene's parts back from its .dcs companion. Since 0.33 the scene
   * JSON on disk carries metadata only, so anything that reloads a scene from
   * disk (assembly records after a restart, mainly) would otherwise see parts
   * with no vertices and publish an empty viewport.
   */
  async unpackScene(scene) {
    const parts = Array.isArray(scene?.parts) ? scene.parts : []
    const missing = parts.filter((p) => !Array.isArray(p.verts) || p.verts.length < 9)
    if (!missing.length || !scene?.bin?.file) return scene
    let buf
    try {
      buf = await readFile(join(FreeCadBridge.dataDir, 'scenes', scene.bin.file))
    } catch {
      return scene
    }
    if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'DCS2') return scene
    const headerLen = buf.readUInt32LE(4)
    let header
    try {
      header = JSON.parse(buf.toString('utf8', 8, 8 + headerLen))
    } catch {
      return scene
    }
    const base = 8 + headerLen
    const table = new Map((header.parts || []).map((m) => [m.id, m]))
    for (const part of parts) {
      const meta = table.get(part.id)
      if (!meta || !meta.vcount) continue
      const verts = new Array(meta.vcount * 3)
      for (let i = 0; i < meta.vcount; i += 1) {
        for (let k = 0; k < 3; k += 1) {
          const raw = buf.readUInt16LE(base + meta.posOff + i * 6 + k * 2)
          verts[i * 3 + k] = meta.min[k] + raw * meta.step[k]
        }
      }
      const tris = new Array(meta.tcount * 3)
      for (let i = 0; i < tris.length; i += 1) tris[i] = buf.readUInt32LE(base + meta.idxOff + i * 4)
      part.verts = verts
      part.tris = tris
    }
    return scene
  }

  async packScene(id, scene) {
    const parts = Array.isArray(scene.parts) ? scene.parts : []
    const hasGeometry = parts.some((p) => Array.isArray(p.verts) && p.verts.length >= 9)
    if (!hasGeometry && scene.bin) return scene
    const table = []
    const blocks = []
    let offset = 0
    for (const part of parts) {
      const verts = part.verts
      const tris = part.tris
      if (!Array.isArray(verts) || verts.length < 9 || !Array.isArray(tris) || tris.length < 3) {
        table.push({ id: part.id, vcount: 0, tcount: 0 })
        continue
      }
      const n = verts.length / 3
      const min = [Infinity, Infinity, Infinity]
      const max = [-Infinity, -Infinity, -Infinity]
      for (let i = 0; i < verts.length; i += 3) {
        for (let k = 0; k < 3; k += 1) {
          const v = verts[i + k]
          if (v < min[k]) min[k] = v
          if (v > max[k]) max[k] = v
        }
      }
      const step = [0, 0, 0]
      for (let k = 0; k < 3; k += 1) step[k] = max[k] > min[k] ? (max[k] - min[k]) / 65535 : 0
      const pos = Buffer.allocUnsafe(n * 6)
      for (let i = 0, o = 0; i < verts.length; i += 3) {
        for (let k = 0; k < 3; k += 1) {
          const raw = step[k] ? Math.round((verts[i + k] - min[k]) / step[k]) : 0
          pos.writeUInt16LE(raw < 0 ? 0 : raw > 65535 ? 65535 : raw, o)
          o += 2
        }
      }
      const idx = Buffer.allocUnsafe(tris.length * 4)
      for (let i = 0; i < tris.length; i += 1) idx.writeUInt32LE(tris[i], i * 4)
      table.push({
        id: part.id, vcount: n, tcount: tris.length / 3,
        posOff: offset, idxOff: offset + pos.length, min, step,
      })
      blocks.push(pos, idx)
      offset += pos.length + idx.length
    }
    const payload = Buffer.concat(blocks)
    const header = Buffer.from(JSON.stringify({ v: 2, units: 'mm', parts: table }), 'utf8')
    const head = Buffer.allocUnsafe(8)
    head.write('DCS2', 0, 'latin1')
    head.writeUInt32LE(header.length, 4)
    const file = `${id}.dcs`
    await mkdir(join(FreeCadBridge.dataDir, 'scenes'), { recursive: true })
    await writeFile(join(FreeCadBridge.dataDir, 'scenes', file), Buffer.concat([head, header, payload]))
    return {
      ...scene,
      bin: { file, bytes: payload.length, parts: table },
      parts: parts.map((p) => {
        const { verts, tris, ...rest } = p
        return rest
      }),
    }
  }

  /** The model list, as the panel sees it (newest first). */
  listSceneRows() {
    return this.history.map((h) => ({
      id: h.id,
      title: h.title,
      at: h.at,
      session: h.session ?? '',
      instances: h.instances ?? 0,
      parts: h.parts ?? 0,
      triangles: h.triangles ?? 0,
      volume: h.volume ?? null,
      docKey: h.docKey ?? '',
    }))
  }

  /**
   * Best-effort row for a payload written before scene.json carried `row`
   * (#51): a scene published by 0.46.x that lost its list row left only its
   * packed geometry and `docKey` behind. Derive what the file can prove —
   * volume from the parts, docKey as published, mtime as the publish time —
   * so the model is visible again instead of reading as "missing". Returns
   * null for a file with no geometry (a shell is not a scene).
   */
  async rowFromPayload(id, raw, file) {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.parts) || !raw.parts.length) return null
    let at = ''
    try { at = (await stat(file)).mtime.toISOString() } catch {}
    const docKey = typeof raw.docKey === 'string' ? raw.docKey : ''
    let volume = 0
    for (const p of raw.parts) if (Number.isFinite(p?.volume)) volume += p.volume
    return {
      id,
      title: docKey ? docKey.replace(/^(?:model|asm):/, '') || id : id,
      at,
      session: '',
      instances: Array.isArray(raw.instances) ? raw.instances.length : 0,
      parts: raw.parts.length,
      triangles: 0,
      volume,
      ...(docKey ? { docKey } : {}),
    }
  }

  /**
   * One row read back from a scene payload (#51). The list lives in memory and
   * state.json; when a row is missing from both but its file is still on disk,
   * the file's own `row` is the truth — answering "missing" for a scene the
   * user is looking at was the visible half of this issue.
   */
  async sceneRowFromDisk(id) {
    try {
      const raw = JSON.parse(await readFile(join(FreeCadBridge.dataDir, 'scenes', `${id}.json`), 'utf8'))
      const row = raw?.row
      if (row && row.id === id) {
        if (!this.history.some((r) => r.id === id)) {
          this.history = [...this.history, row]
            .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))
            .slice(0, 30)
        }
        return row
      }
    } catch {}
    return null
  }

  /**
   * Drop one row from the model list. A probe that was published by mistake is
   * otherwise only removable by editing state.json by hand — which is exactly
   * how a 28-row list happened in the first place.
   */
  async removeScene(id, opts = {}) {
    const key = String(id ?? '')
    const row = this.history.find((h) => h.id === key)
    if (!row) throw new ToolFailure('missing', `没有这个场景：${key}（可用 ${this.history.map((h) => h.id).join(', ') || '（无）'}）`)
    const snapshot = JSON.parse(JSON.stringify(row))
    this.droppedScenes.add(key)
    let bytes = null
    if (opts.journal !== false) {
      try { bytes = await readFile(join(FreeCadBridge.dataDir, 'scenes', `${key}.json`)) } catch {}
      this.journal({
        kind: 'scene',
        label: `delete ${key}`,
        undo: async () => {
          this.droppedScenes.delete(key)
          this.history = [snapshot, ...this.history.filter((h) => h.id !== key)]
          if (bytes) await writeFile(join(FreeCadBridge.dataDir, 'scenes', `${key}.json`), bytes)
          this.latest = { ...snapshot, scene: this.scenes.get(key) ?? null }
          await this.persist()
          return { scene: key }
        },
        redo: async () => { await this.removeScene(key, { journal: false }); return { scene: key } },
      })
    }
    this.history = this.history.filter((h) => h.id !== key)
    this.scenes.delete(key)
    for (const [asmId, rec] of [...this.assemblies]) if (rec.sceneId === key) this.assemblies.delete(asmId)
    try { await rm(join(FreeCadBridge.dataDir, 'scenes', `${key}.json`), { force: true }) } catch {}
    // The geometry lives in a sibling `.dcs`; leaving it behind littered the
    // data dir with payloads nothing points at (and made "0 scenes" look wrong).
    try { await rm(join(FreeCadBridge.dataDir, 'scenes', `${key}.dcs`), { force: true }) } catch {}
    // Re-point the "latest" pointer whenever it went stale: the deleted row may
    // be it, and after a fresh process it may be null while the rows still say
    // otherwise — either way the panel's live tab must not end up pointing at
    // nothing (it renders an empty viewport and looks like the tool broke).
    if (!this.latest || this.latest.id === key) {
      const next = this.history[0]
      this.latest = next ? { ...next, scene: this.scenes.get(next.id) ?? null } : null
    }
    await this.persist()
    return { ok: true, removed: key, scenes: this.history.length, latest: this.latest ? this.latest.id : '' }
  }

  async renameScene(id, title, opts = {}) {
    const key = String(id ?? '')
    const row = this.history.find((h) => h.id === key)
    if (!row) throw new ToolFailure('missing', `没有这个场景：${key}`)
    const name = String(title ?? '').trim()
    if (!name) throw new ToolFailure('bad-input', '新名字不能为空')
    const old = row.title
    if (opts.journal !== false && old !== name) {
      this.journal({
        kind: 'scene',
        label: `rename ${key}`,
        undo: async () => { await this.renameScene(key, old, { journal: false }); return { scene: key, title: old } },
        redo: async () => { await this.renameScene(key, name, { journal: false }); return { scene: key, title: name } },
      })
    }
    row.title = name
    // The row inside the payload file is what recovers a lost list row (#51);
    // leaving the old title there would resurrect the old name.
    try {
      const file = join(FreeCadBridge.dataDir, 'scenes', `${key}.json`)
      const raw = JSON.parse(await readFile(file, 'utf8'))
      if (raw?.row) { raw.row = { ...raw.row, title: name }; await writeFile(file, JSON.stringify(raw), 'utf8') }
    } catch {}
    if (this.latest && this.latest.id === key) this.latest = { ...this.latest, title: name }
    await this.persist()
    return { ok: true, id: key, title: name }
  }

  /** Save the look of one model and mirror it into that model's scene file. */
  async setAppearance(docKey, look) {
    const key = String(docKey ?? '').trim()
    if (!key) throw new Error('docKey 必填')
    const clean = normalizeLook(look)
    this.appearances[key] = clean
    const dir = FreeCadBridge.dataDir
    await mkdir(join(dir, 'scenes'), { recursive: true })
    for (const row of this.history) {
      if (row.docKey !== key) continue
      const file = join(dir, 'scenes', `${row.id}.json`)
      let scene = this.scenes.get(row.id)
      if (!scene) {
        try { scene = JSON.parse(await readFile(file, 'utf8')) } catch { continue }
        this.scenes.set(row.id, scene)
      }
      scene.docKey = key
      scene.appearance = clean
      try {
        // The file on disk holds metadata + the .dcs companion only, so an
        // appearance edit must not dump the in-memory geometry back into JSON.
        const packed = await this.packScene(row.id, scene)
        await this.rewriteSceneFile(row.id, packed)
        // persist() rewrites the latest scene file from the packed copy taken at
        // publish time; without this it would put the pre-edit appearance back.
        if (this.latest && this.latest.id === row.id) this.latest.scene = packed
      } catch {}
    }
    await this.persist()
    return clean
  }

  /** Reserve the id before publishing, so the scene can carry `asm:<id>`. */
  reserveAssemblyId() {
    return `asm-${++this.assemblySeq}`
  }

  /** Register the base placements of a published assembly so joints can move it. */
  registerAssembly({ title, sceneId, scene, joints, id: givenId, spec = null, base = null }) {
    const id = givenId ?? `asm-${++this.assemblySeq}`
    const seq = /^asm-(\d+)$/.exec(id)
    if (seq) this.assemblySeq = Math.max(this.assemblySeq, Number(seq[1]))
    const record = {
      id,
      title,
      sceneId,
      parts: scene.parts,
      // `base` when the published pose already had joints/mates applied.
      base: base ?? scene.instances.map((inst) => ({
        name: inst.name,
        part: inst.part,
        rot: inst.rot.slice(),
        translate: inst.translate.slice(),
        center: instanceCenter(scene.parts, inst),
      })),
      center: bboxCenterOfInstances(scene.parts, scene.instances),
      joints: joints ?? [],
      mates: [],
      // What was asked for (part files + placements), so a relink can re-run the
      // same build against a corrected path. `builtAt` makes drift visible: a
      // part file newer than this was changed after the assembly was built.
      spec: spec ? { ...spec, builtAt: Date.now() } : null,
      explode: 0,
    }
    this.assemblies.set(id, record)
    return record
  }

  /** Replace the parts/placements of an existing assembly, keeping its joints,
   * mates and saved look. Re-running `cad_studio_assembly` with `assembly` uses
   * this: the model keeps its identity while its geometry changes. */
  rebaseAssembly(record, { title, sceneId, scene, base = null, spec = null }) {
    record.title = title ?? record.title
    record.sceneId = sceneId
    record.parts = scene.parts
    // `base` is the un-driven placement list. When the caller published a pose
    // that already had joints applied, keeping `scene.instances` as the base
    // would drive the joint twice on the next republish.
    record.base = base ?? scene.instances.map((inst) => ({
      name: inst.name,
      part: inst.part,
      rot: inst.rot.slice(),
      translate: inst.translate.slice(),
      center: instanceCenter(scene.parts, inst),
    }))
    record.center = bboxCenterOfInstances(scene.parts, scene.instances)
    // A mate or joint naming an instance that no longer exists would silently
    // do nothing, so drop those rather than keep dead rows in the panel.
    const names = new Set(record.base.map((b) => b.name))
    const jointsBefore = (record.joints ?? []).length
    const matesBefore = (record.mates ?? []).length
    record.joints = (record.joints ?? []).filter((j) => names.has(j.instance))
    // A parent joint that disappeared with its instance must not leave a
    // dangling `parent`: the surviving child becomes a root joint. This is a
    // single rebuild side effect, not an error the user has to repair by hand.
    const jointIds = new Set(record.joints.map((j) => j.id))
    for (const j of record.joints) if (j.parent && !jointIds.has(j.parent)) delete j.parent
    record.mates = (record.mates ?? []).filter((m) => names.has(m.a) && names.has(m.b))
    // An instance that disappeared takes its joints/mates with it. Count them:
    // a rebuild that silently dropped a constraint must not look like a clean one.
    record.droppedJoints = jointsBefore - record.joints.length
    record.droppedMates = matesBefore - record.mates.length
    // A rebuild re-reads every part file, so "built" time is now. A caller that
    // passed a new source list replaces the old one — otherwise `deps` keeps
    // describing the previous build after an in-place rebuild added parts.
    if (spec) record.spec = { ...spec, builtAt: Date.now() }
    else if (record.spec) record.spec.builtAt = Date.now()
    return record
  }

  setJoint(record, spec) {
    const value = normalizeJoint(record, spec)
    const existing = record.joints.find((j) => j.id === value.id)
    if (existing) {
      // Merge, but drop fields the new spec no longer carries (e.g. clearing
      // `parent` by omitting it from an update must not keep the old chain).
      for (const key of Object.keys(existing)) if (!(key in value)) delete existing[key]
      Object.assign(existing, value)
    } else record.joints.push(value)
    return value
  }

  /** Add or replace one mate; returns the stored spec. */
  setMate(record, spec) {
    const value = normalizeMate(record, spec)
    record.mates = Array.isArray(record.mates) ? record.mates : []
    const existing = record.mates.find((m) => m.id === value.id)
    if (existing) Object.assign(existing, value)
    else record.mates.push(value)
    return value
  }

  removeMate(record, id) {
    const list = record.mates ?? []
    const at = list.findIndex((m) => m.id === id)
    if (at < 0) return null
    const [gone] = list.splice(at, 1)
    return gone
  }

  driveJoint(record, jointId, rawValue) {
    const joint = record.joints.find((j) => j.id === jointId)
    if (!joint) return null
    const next = Number(rawValue)
    if (!Number.isFinite(next)) return null
    joint.value = Math.min(joint.max, Math.max(joint.min, next))
    record.explode = record.explode ?? 0
    return joint
  }

  setExplode(record, factor) {
    const next = Number(factor)
    if (!Number.isFinite(next)) return null
    record.explode = Math.max(0, Math.min(4, next))
    return record.explode
  }

  // ---- 装配层撤销：关节值 / 关节增删 / 爆炸系数 ----
  snapshotAssembly(record) {
    return {
      id: record.id,
      joints: JSON.parse(JSON.stringify(record.joints ?? [])),
      mates: JSON.parse(JSON.stringify(record.mates ?? [])),
      explode: record.explode ?? 0,
    }
  }

  beginAssemblyEdit(record, label) {
    return { label, assembly: record.id, before: this.snapshotAssembly(record), after: null }
  }

  endAssemblyEdit(entry, record) {
    if (!entry) return
    const before = entry.before
    const after = this.snapshotAssembly(record)
    this.journal({
      kind: 'assembly',
      label: entry.label,
      undo: async () => this.applyAssemblySnapshot(before),
      redo: async () => this.applyAssemblySnapshot(after),
    })
  }

  /**
   * Drags arrive as many non-final values and one final one (#41). One undo
   * entry per drag, not per frame: the snapshot is taken on the first non-final
   * value, so undoing a drag returns to the pose it started at — not to wherever
   * the pointer happened to be when the final request arrived.
   */
  beginMotionEdit(record, label) {
    if (!this.motionEdits) this.motionEdits = new Map()
    let entry = this.motionEdits.get(record.id)
    if (!entry) {
      entry = this.beginAssemblyEdit(record, label)
      this.motionEdits.set(record.id, entry)
    }
    return entry
  }

  endMotionEdit(record) {
    const entry = this.motionEdits?.get(record.id)
    if (this.motionEdits) this.motionEdits.delete(record.id)
    if (entry) this.endAssemblyEdit(entry, record)
  }

  /** One stack for every undoable mutation, in the order it happened. */
  journal(entry) {
    this.sessionUndo.push({ at: new Date().toISOString(), ...entry })
    if (this.sessionUndo.length > 50) this.sessionUndo.shift()
    this.sessionRedo = []
    // Only entries carrying a serialisable `record` survive a restart: a raw
    // closure cannot be written to disk, so those stay session-only.
    if (entry && entry.record) this.persistJournal()
  }

  /** Write the replayable slice of the undo stack (newest 20) to journal.json. */
  persistJournal() {
    const rows = this.sessionUndo
      .filter((e) => e && e.record)
      .slice(-20)
      .map((e) => ({ at: e.at, kind: e.kind, label: e.label, record: e.record }))
    writeFile(join(FreeCadBridge.dataDir, 'journal.json'), JSON.stringify({ version: 1, entries: rows }, null, 2)).catch(() => {})
  }

  /**
   * Rebuild undo entries from journal.json. `makeEntry(record)` supplies the
   * closures (it needs the document helpers, which live in the plugin scope),
   * so the bridge itself stays free of FreeCAD knowledge.
   */
  async loadJournal(makeEntry) {
    let raw = null
    try { raw = JSON.parse(await readFile(join(FreeCadBridge.dataDir, 'journal.json'), 'utf8')) } catch { return 0 }
    const rows = Array.isArray(raw && raw.entries) ? raw.entries : []
    let restored = 0
    for (const row of rows) {
      let built = null
      try { built = makeEntry(row.record) } catch { built = null }
      if (!built) continue
      this.sessionUndo.push({ at: row.at, kind: row.kind, label: row.label, ...built, restored: true })
      restored += 1
    }
    if (restored) this.sessionUndo = this.sessionUndo.slice(-50)
    return restored
  }

  async applyAssemblySnapshot(snapshot) {
    const record = await this.loadAssembly(snapshot.id)
    if (!record) throw new Error(`没有这个装配：${snapshot.id}`)
    record.joints = JSON.parse(JSON.stringify(snapshot.joints))
    record.explode = Math.max(0, Math.min(4, Number(snapshot.explode) || 0))
    const published = await this.republishAssembly(record)
    return { record, published }
  }

  async undoSession(kind) {
    if (this.journalReady) { try { await this.journalReady } catch {} }
    const stack = kind ? this.sessionUndo.filter((e) => e.kind === kind) : this.sessionUndo
    const entry = stack[stack.length - 1]
    if (!entry) return null
    this.sessionUndo = this.sessionUndo.filter((e) => e !== entry)
    const out = await entry.undo()
    this.sessionRedo.push(entry)
    return { label: entry.label, kind: entry.kind, ...(out ?? {}) }
  }

  async redoSession(kind) {
    const stack = kind ? this.sessionRedo.filter((e) => e.kind === kind) : this.sessionRedo
    const entry = stack[stack.length - 1]
    if (!entry) return null
    this.sessionRedo = this.sessionRedo.filter((e) => e !== entry)
    const out = await entry.redo()
    this.sessionUndo.push(entry)
    return { label: entry.label, kind: entry.kind, ...(out ?? {}) }
  }

  /** Recompute instance placements from base + joints + explode, then publish. */
  async republishAssembly(record) {
    const scene = assembleScene(record)
    // The title is the model's name, never its state: dragging a joint or
    // changing the explode factor must not rename the model.
    const title = record.title
    // In place: the assembly owns one scene id and one row in the models list.
    const published = await this.publishScene(scene, title, this.currentSession ?? '', {
      docKey: `asm:${record.id}`,
      id: record.sceneId,
    })
    record.sceneId = published.id
    return published
  }

  /**
   * Rebuild an assembly record from disk. The meshes are not duplicated into
   * the pointer: base placements come from state.json, the parts from the
   * scene file (geometry never changes when a joint moves, so any scene of
   * this assembly carries the right parts).
   */
  /** Load every assembly the pointer knows about. Assembly records are otherwise
   * lazy (they load when a tool or route names one), so a dependency listing
   * would show an empty table after a restart without this. */
  async hydrateAssemblies() {
    let pointer
    try {
      pointer = JSON.parse(await readFile(join(FreeCadBridge.dataDir, 'state.json'), 'utf8'))
    } catch {
      return this.assemblies
    }
    for (const meta of Array.isArray(pointer.assemblies) ? pointer.assemblies : []) {
      if (meta?.id && !this.assemblies.has(meta.id)) {
        try { await this.loadAssembly(meta.id) } catch {}
      }
    }
    return this.assemblies
  }

  async loadAssembly(id) {
    if (id && this.assemblies.has(id)) return this.assemblies.get(id)
    let pointer
    try {
      pointer = JSON.parse(await readFile(join(FreeCadBridge.dataDir, 'state.json'), 'utf8'))
    } catch {
      return null
    }
    const metas = Array.isArray(pointer.assemblies) ? pointer.assemblies : []
    const meta = id ? metas.find((a) => a.id === id) : metas[metas.length - 1]
    if (!meta) return null
    // Only this record's own scene: falling back to the newest scene revived
    // shell records (their scene was deleted, so they borrowed another
    // assembly's parts and popped back into the deps list after a prune).
    const candidates = [meta.sceneId].filter(Boolean)
    if (!candidates.length && pointer.latest?.id) candidates.push(pointer.latest.id)
    for (const sceneId of candidates) {
      try {
        const raw = JSON.parse(await readFile(join(FreeCadBridge.dataDir, 'scenes', `${sceneId}.json`), 'utf8'))
        const scene = await this.unpackScene(raw)
        if (!Array.isArray(scene.parts)) continue
        const seq = Number(String(meta.id).replace(/^asm-/, ''))
        if (Number.isFinite(seq) && seq > this.assemblySeq) this.assemblySeq = seq
        const record = { ...meta, parts: scene.parts }
        this.assemblies.set(record.id, record)
        return record
      } catch {}
    }
    return null
  }

  /** Every assembly whose title matches, live scenes first. Records are lazy,
   * so hydrate before looking: after a restart the map is empty until a tool
   * names one, and a title-only rebuild would otherwise mint a duplicate. */
  async findAssembliesByTitle(title) {
    const want = String(title ?? '').trim()
    if (!want) return []
    await this.hydrateAssemblies()
    const live = (record) => this.scenes.has(record.sceneId)
    return [...this.assemblies.values()]
      .filter((record) => String(record.title ?? '').trim() === want)
      .sort((a, b) => (live(b) ? 1 : 0) - (live(a) ? 1 : 0))
  }

  /** Drop one assembly record. Its scene is a separate object (cad_studio_scene
   * deletes that), so this only forgets the registry row. */
  async forgetAssembly(id) {
    const key = String(id ?? '').trim()
    if (!key) return false
    this.unwatchAssembly(key)
    this.forgottenAssemblies.add(key)
    const had = this.assemblies.delete(key)
    await this.persist()
    return had || true
  }

  /** Forget every record whose scene is gone: the shells left behind when
   * scenes were deleted one by one. Returns the ids that were dropped. */
  async pruneAssemblies() {
    // A fresh process has an empty scene map: judging "alive" by it alone would
    // call every live assembly a shell and delete the lot. The scene file on
    // disk is the truth, so hydrate it first.
    await this.hydrateHistory()
    const gone = new Set()
    const alive = (sceneId) => Boolean(sceneId)
      && (this.scenes.has(sceneId) || existsSync(join(FreeCadBridge.dataDir, 'scenes', `${sceneId}.json`)))
    for (const [id, record] of [...this.assemblies]) {
      if (!alive(record.sceneId)) {
        this.assemblies.delete(id)
        gone.add(id)
      }
    }
    // Shells whose scene file is gone never load, so they are not in the map:
    // the pointer still lists them and that is what has to be cleaned.
    let metas = []
    try {
      const pointer = JSON.parse(await readFile(join(FreeCadBridge.dataDir, 'state.json'), 'utf8'))
      metas = Array.isArray(pointer.assemblies) ? pointer.assemblies : []
    } catch {}
    for (const meta of metas) {
      if (meta?.id && !alive(meta.sceneId)) gone.add(meta.id)
    }
    for (const id of gone) this.forgottenAssemblies.add(id)
    if (gone.size) await this.persist()
    return [...gone]
  }

  /** Part files newer than the build that read them — "changed" in the panel. */
  // Alive means "the scene can still be shown", not "this process has it in
  // memory": a scene published by another process (or before a restart) lives
  // only on disk.
  sceneAlive(sceneId) {
    if (!sceneId) return false
    if (this.scenes.has(sceneId)) return true
    try {
      return existsSync(join(FreeCadBridge.dataDir, 'scenes', `${sceneId}.json`))
    } catch {
      return false
    }
  }

  driftOf(record) {
    const builtAt = Number(record.spec?.builtAt ?? 0)
    if (!builtAt) return []
    return (record.spec?.parts ?? []).filter((part) => {
      try {
        const st = statSync(part.path)
        return st.isFile() && st.mtimeMs > builtAt + 1000
      } catch {
        return false
      }
    }).map((part) => part.name)
  }

  /** Watch one assembly's part files (follow mode). Listeners are tracked per
   * file so two assemblies sharing a STEP do not unwatch each other. */
  watchAssembly(record) {
    this.unwatchAssembly(record.id)
    const files = [...new Set((record.spec?.parts ?? []).map((p) => p.path).filter(Boolean))]
    if (!files.length) return
    const state = { listeners: [], settle: null }
    const onChange = () => {
      const parts = this.driftOf(record)
      if (!parts.length) return
      record.drift = { at: Date.now(), parts }
      if (record.follow) this.scheduleFollowRebuild(record)
    }
    for (const file of files) {
      try {
        watchFile(file, { interval: 1000 }, onChange)
        state.listeners.push({ file, listener: onChange })
      } catch {}
    }
    this.assemblyWatch.set(record.id, state)
  }

  unwatchAssembly(id) {
    const state = this.assemblyWatch.get(id)
    if (!state) return
    for (const { file, listener } of state.listeners) {
      try { unwatchFile(file, listener) } catch {}
    }
    if (state.settle) clearTimeout(state.settle)
    this.assemblyWatch.delete(id)
  }

  /** Debounced rebuild for follow mode: settle first, then rebuild once. */
  scheduleFollowRebuild(record) {
    const state = this.assemblyWatch.get(record.id)
    if (!state || this.rebuilding.has(record.id)) return
    if (state.settle) clearTimeout(state.settle)
    state.settle = setTimeout(() => {
      state.settle = null
      this.rebuildAssembly(record, { auto: true }).catch(() => {})
    }, 1200)
    if (typeof state.settle.unref === 'function') state.settle.unref()
  }

  /** Re-read the part files and republish the same assembly in place. */
  async rebuildAssembly(record, { auto = false } = {}) {
    if (this.rebuilding.has(record.id)) return { ok: false, error: '这个装配正在重建' }
    const spec = record.spec
    if (!spec?.parts?.length || !spec?.instances?.length) {
      return { ok: false, error: '这个装配没有源文件清单，先跑一次 cad_studio_deps {action:"rebuild"}' }
    }
    this.rebuilding.add(record.id)
    try {
      const out = await this.run(assemblyScript(spec.parts, spec.instances, '', false, false), { title: record.title, docKey: `asm:${record.id}` })
      if (!out.ok || !out.sceneId) return { ok: false, error: out.error ?? '重新读取文件失败', stderr: out.stderr ?? '' }
      const scene = this.scenes.get(out.sceneId)
      if (!scene) return { ok: false, error: '重建后没有拿到场景' }
      this.rebaseAssembly(record, { title: record.title, sceneId: out.sceneId, scene })
      const published = await this.republishAssembly(record)
      record.drift = null
      if (record.follow) this.watchAssembly(record)
      return { ok: true, assembly: record.id, sceneId: published.id, auto }
    } finally {
      this.rebuilding.delete(record.id)
    }
  }

  /** Kill the resident kernel; the next job starts a fresh one. */
  killWorker() {
    const w = this.worker
    this.worker = null
    if (w) {
      try { w.pending.forEach((p) => p.resolve({ rc: -1, out: '', err: 'worker killed' })) } catch {}
      try { w.child.kill('SIGKILL') } catch {}
    }
  }

  _startWorker(bin) {
    if (this.worker) return this.worker
    // The worker is a tiny REPL: read one JSON job per line from stdin, exec it
    // in a fresh globals dict (state from one job must not leak into the next),
    // and report exceptions on a marker line. The job code itself prints the
    // BEGIN/END payload the one-shot path prints.
    // The worker runtime lives in py/worker.py; markers travel as environment
    // variables because FreeCADCmd's sys.argv shape differs across platforms
    // and versions (Windows: exe + script + args; Linux 0.20: script only).
    const wpath = join(PLUGIN_DIR, 'py', 'worker.py')
    const child = spawn(bin, [wpath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', CAD_STUDIO_BEGIN: BEGIN, CAD_STUDIO_END: END },
    })
    const w = { child, pending: [], buf: '', errBuf: '' }
    // The kernel is long-lived, but a caller that only wanted one job must still
    // be able to exit (harness.mjs and scene-worker.mjs are exactly that case):
    // detach the pipes from the parent's event loop; data keeps flowing while
    // any other handle (the HTTP server) is alive.
    child.unref()
    child.stdin.unref?.()
    child.stdout.unref?.()
    child.stderr.unref?.()
    child.stdout.on('data', (b) => {
      w.buf += b
      this._drainWorker(w)
    })
    child.stderr.on('data', (b) => {
      w.errBuf = (w.errBuf + b).slice(-8000)
    })
    const die = () => {
      const dead = this.worker === w
      if (dead) this.worker = null
      for (const p of w.pending.splice(0)) p.resolve({ rc: -1, out: '', err: w.errBuf || 'worker exited' })
    }
    child.on('close', die)
    child.on('error', (e) => {
      w.errBuf += String(e?.message ?? e)
      die()
    })
    this.worker = w
    return w
  }

  _drainWorker(w) {
    const done = (p, out, err) => {
      w.pending.splice(w.pending.indexOf(p), 1)
      clearTimeout(p.timer)
      p.resolve({ rc: 0, out, err })
    }
    while (w.buf) {
      const job = w.pending[0]
      if (!job) break
      if (job.kind === 'exec') {
        const at = w.buf.indexOf(END)
        if (at < 0) break
        const out = w.buf.slice(0, at + END.length)
        w.buf = w.buf.slice(at + END.length)
        done(job, out, '')
      }
    }
  }

  /** Send one wrapped job to the resident kernel; falls back to a fresh spawn. */
  _runResident(bin, wrapped, timeoutMs) {
    return new Promise((resolvePromise) => {
      let w
      try {
        w = this._startWorker(bin)
      } catch (error) {
        resolvePromise({ rc: -1, out: '', err: String(error?.message ?? error), workerMissing: true })
        return
      }
      const entry = { kind: 'exec', resolve: resolvePromise, timer: null }
      entry.timer = setTimeout(() => {
        // A hung kernel is worse than a cold start: kill it, let the caller
        // fall back, and let the next job boot a clean one. Drop our own pending
        // entry first: killWorker() resolves everyone left with "worker killed",
        // which would otherwise look like a crash and re-run the hung job once.
        const i = w.pending.indexOf(entry)
        if (i >= 0) w.pending.splice(i, 1)
        this.killWorker()
        resolvePromise({ rc: -1, out: '', err: `job timed out after ${timeoutMs} ms (kernel killed)`, timedOut: true })
      }, timeoutMs)
      w.pending.push(entry)
      try {
        w.child.stdin.write(JSON.stringify({ code: wrapped }) + '\n')
      } catch (error) {
        this.killWorker()
        resolvePromise({ rc: -1, out: '', err: String(error?.message ?? error) })
      }
    })
  }

  /** Cold path: write the job to a file and spawn a fresh kernel. */
  async _runOneShot(bin, wrapped, timeoutMs) {
    const dir = await mkdtemp(join(tmpdir(), 'cad-studio-'))
    const script = join(dir, 'job.py')
    await writeFile(script, wrapped, 'utf8')
    // Launch through a tiny shim (issue #64 item 5): the shim moves C-level fd1
    // to stderr before FreeCAD initialises, while job.py keeps its own line
    // numbers for tracebacks.
    const launcher = join(dir, 'run.py')
    await writeFile(launcher, `${STDOUT_REDIRECT}__cad_target = ${JSON.stringify(script)}
exec(compile(open(__cad_target, encoding="utf-8").read(), __cad_target, "exec"), {"__name__": "__main__"})
`, 'utf8')
    try {
      return await new Promise((resolvePromise) => {
        const child = spawn(bin, [launcher], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, PYTHONUNBUFFERED: '1' } })
        let out = ''
        let err = ''
        let timedOut = false
        // A kernel that ignores the timeout is killed and reported as such,
        // whether the job ran in the resident kernel or in a one-shot process
        // (Windows used to fall through here with an empty error message).
        const timer = setTimeout(() => { timedOut = true; killTree(child) }, timeoutMs)
        child.stdout.on('data', (b) => { out += b })
        child.stderr.on('data', (b) => { err += b })
        child.on('close', (rc) => {
          clearTimeout(timer)
          resolvePromise({ rc, out, err, timedOut })
        })
        child.on('error', (e) => {
          clearTimeout(timer)
          resolvePromise({ rc: -1, out, err: String(e?.message ?? e), timedOut })
        })
      })
    } finally {
      if (!process.env.CAD_KEEP_JOB) await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }

  async run(code, { title, publishHint = true, publish = true, meta = null, docKey = '', sceneId = '', source = null, timeoutMs = null } = {}) {
    const bin = this.refresh()
    if (!bin) {
      return { ok: false, code: 'unavailable', error: process.platform === 'win32'
        ? '没有找到 freecadcmd.exe；在插件配置里设置 freecadPath（通常在 C:\\Program Files\\FreeCAD 0.20\\bin\\freecadcmd.exe）'
        : 'freecadcmd not found; set freecadPath in the plugin config',
      installGuide: installGuideFor(this, { components: ['freecad'] }) }
    }
    const cfg = this.getConfig()
    const callTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Math.max(5000, Number(timeoutMs))
      : (Number.isFinite(Number(this.currentTimeoutMs)) && Number(this.currentTimeoutMs) > 0 ? Number(this.currentTimeoutMs) : cfg.timeoutMs)
    // Models reach for `scene = box` far more often than for `__out["scene"]`, and a
    // silent no-publish makes them claim success that never happened. Accept both:
    // any shape bound to scene/shape/result is tessellated and published.
    const autoScene = `
if not (isinstance(globals().get("__out"), dict) and __out.get("scene")):
    for __name in ("scene", "shape", "result", "part"):
        __cand = globals().get(__name)
        if __cand is not None and hasattr(__cand, "tessellate"):
            __m = _mesh(__cand)
            if not isinstance(globals().get("__out"), dict):
                __out = {"ok": True}
            __out.setdefault("scene", {
                "parts": [{"id": "p1", "verts": __m["verts"], "tris": __m["tris"], "volume": round(__cand.Volume, 3)}],
                "instances": [{"name": __name, "part": "p1", "rot": [1,0,0, 0,1,0, 0,0,1], "translate": [0, 0, 0]}],
            })
            __out.setdefault("volume", round(__cand.Volume, 3))
            break
`
    const wrapped = `${code}\n${autoScene}\nimport json as __json\n_payload = __out if "__out" in globals() else {"ok": True}
print("${BEGIN}" + __json.dumps(_safe(_payload)) + "${END}", flush=True)\n`
    // The resident kernel runs on Windows too (freecadcmd.exe speaks the same
    // stdin/stdout protocol; verified on a real Windows VM with warm, timeout,
    // restart and crash-recovery jobs) — no platform exception here.
    const reuse = cfg.reuseWorker !== false
    let result
    if (reuse) {
      this.workerJobs += 1
      if (this.worker && this.workerJobs > (Number(cfg.workerMaxJobs) || 400)) {
        // A long-lived kernel accumulates documents; recycle before that is a
        // problem rather than after.
        this.killWorker()
      }
      result = await this._runResident(bin, wrapped, callTimeout)
      if (result.workerMissing || (!result.timedOut && /worker exited|worker killed/.test(String(result.err)))) {
        // The resident kernel died (OCC crash, OOM, container restart). Never
        // surface that as a script failure: boot one and run the job once.
        result = await this._runOneShot(bin, wrapped, callTimeout)
      }
    } else {
      result = await this._runOneShot(bin, wrapped, callTimeout)
    }
    {
      const stdoutStart = result.out.indexOf(BEGIN)
      // Everything before the marker is the script's own print() output: a
      // diagnostic channel that used to be dropped on the floor. Kernel noise
      // (FreeCAD banner / STEP statistics) is filtered out (#64 item 5).
      const printed = stripKernelNoise(stdoutStart > 0 ? result.out.slice(0, stdoutStart) : '').trim()
      const marker = result.out.indexOf(BEGIN)
      if (marker < 0) {
        const rawErr = stripKernelNoise(result.err.slice(-4000))
        const message = freecadException(rawErr)
        const failure = { ok: false, code: 'kernel_failed', stderr: rawErr.trim(), stdout: stripKernelNoise(result.out.slice(-4000)), exitCode: result.rc }
        if (result.timedOut) {
          // We killed it; whatever the dying kernel printed to stderr is noise.
          failure.timedOut = true
          failure.error = `FreeCAD 内核执行超时（${callTimeout} ms），已终止内核进程，下一次调用会自动重启`
        } else if (message) failure.error = message
        else if (/job timed out after/.test(rawErr)) {
          failure.timedOut = true
          failure.error = `FreeCAD 内核执行超时（${callTimeout} ms），已终止内核进程，下一次调用会自动重启`
        }
        const hint = hintForException(message)
        if (hint) failure.hint = hint
        return failure
      }
      const end = result.out.indexOf(END, marker)
      const payload = result.out.slice(marker + BEGIN.length, end < 0 ? undefined : end)
      let value
      try {
        value = JSON.parse(payload)
        // A script failure arrives as {ok:false, error, traceback}; the line is
        // the only actionable part, and the caller knows the source text.
        if (value && typeof value.traceback === 'string') {
          const hit = /<script>", line (\d+)/.exec(value.traceback)
          if (hit) value.line = Number(hit[1])
          value.traceback = value.traceback.slice(-4000)
          // Resident kernels report exceptions as a payload instead of dying, so
          // the cold path's decoding (FreeCAD raises OCCException("Unknown
          // extension") and the wrapper line is noise) has to run here too.
          if (value.ok === false && !value.error) {
            const message = workerError(value.traceback) ?? freecadException(value.traceback)
            if (message) value.error = message
            const hint = hintForException(message)
            if (hint) value.hint = hint
          }
        }
        if (value && typeof value === 'object' && value.ok === false && !value.code) value.code = 'kernel_failed'
      } catch (error) {
        return { ok: false, code: 'kernel_failed', error: `helper returned non-JSON: ${String(error?.message ?? error)}`, raw: payload.slice(0, 500) }
      }
      if (value?.scene && publish !== false) {
        // A shape bound to `scene = box` arrives with the variable name as the
        // instance label; the caller's title is what a human expects in the tree.
        const first = value.scene.instances?.[0]
        if (title && first && ['scene', 'shape', 'result', 'part'].includes(first.name)) first.name = title
        // `meta` rides inside the scene payload: the panel reads the feature list
        // (and the assembly block) from there instead of calling a tool per frame.
        const scene = meta ? { ...value.scene, ...meta } : value.scene
        const published = await this.publishScene(scene, title ?? value.title ?? 'untitled', this.currentSession ?? '', { docKey, id: sceneId, source })
        value.sceneId = published.id
        delete value.scene
      }
      if (publish === false) delete value.scene
      const clean = { ok: true, ...value }
      if (printed) clean.stdout = printed.length > 4000 ? printed.slice(-4000) : printed
      clean.published = Boolean(clean.sceneId)
      if (!clean.published && publishHint && !clean.hint) {
        clean.hint = 'nothing published: bind the shape you want shown to a `scene` variable (or __out["scene"])'
      }
      const errTail = stripKernelNoise(result.err.slice(-2000))
      if (errTail) clean.stderr = errTail
      else if (typeof clean.traceback === 'string' && clean.traceback) clean.stderr = clean.traceback
      else delete clean.stderr
      return clean
    }
  }
}

/** Shared Python prelude for tool scripts: geometry helpers + scene building. */
// Shared Python prelude: helpers every generated script can call. Lives in py/common.py
// so it can be unit-tested with freecadcmd outside a running DSH host.
const PRELUDE = '\n' + readFileSync(join(PLUGIN_DIR, 'py', 'common.py'), 'utf8')


/**
 * Python source for a declarative feature list. One emitter for both entry
 * points — the one-shot `cad_studio_build` tool and every rebuild of a
 * `kind:'features'` model document — so a typed list and an edited-and-rebuilt
 * one cannot drift apart.
 */
/**
 * Bump whenever the emitter's meaning changes: the BREP cache is keyed by
 * (version, op-chain), so a stale entry from an older emitter would silently
 * resurrect wrong geometry.
 */
const EMITTER_VERSION = 'e1'

/** One hash per prefix: hashes[i] = ops[0..i] applied. Skip markers reuse the
 *  previous hash, so toggling a suppressed feature does not invalidate
 *  anything upstream of it. */
function chainHashes(ops, seed = '') {
  const out = []
  // `seed` carries everything the op list does not spell out — currently the
  // document's sketches. Without it, editing a sketch leaves the chain hash
  // unchanged and the BREP cache happily serves the old geometry.
  let h = crypto.createHash('sha1').update(`cad-studio:${EMITTER_VERSION}`).update(String(seed)).digest('hex').slice(0, 16)
  for (const op of Array.isArray(ops) ? ops : []) {
    if (op && op.kind === '__skip__') { out.push(h); continue }
    const bare = { ...op }
    delete bare._id
    delete bare._label
    h = crypto.createHash('sha1').update(h).update(JSON.stringify(bare)).digest('hex').slice(0, 16)
    out.push(h)
  }
  return out
}

function brepCacheDir() { return join(FreeCadBridge.dataDir, 'cache') }

/** Content-addressed BREP snapshots are cheap to keep and cheap to prune:
 *  drop them oldest-first once the directory grows past a cap. */
function pruneBrepCache(dir, { maxFiles = 400, maxAgeDays = 14 } = {}) {
  let names = []
  try { names = readdirSync(dir).filter((n) => /^f_[0-9a-f]{16}\.brep$/.test(n)) } catch { return 0 }
  const now = Date.now()
  const kept = []
  for (const n of names) {
    try {
      const st = statSync(join(dir, n))
      if (now - st.mtimeMs > maxAgeDays * 86400_000) rmSync(join(dir, n), { force: true })
      else kept.push({ n, at: st.mtimeMs })
    } catch {}
  }
  kept.sort((a, b) => b.at - a.at)
  let dropped = 0
  for (const { n } of kept.slice(maxFiles)) { try { rmSync(join(dir, n), { force: true }); dropped += 1 } catch {} }
  return dropped
}


const pyFile = (name) => readFileSync(join(PLUGIN_DIR, 'py', name), 'utf8')
/** Shared prelude + optional shape source + JS-provided values, then the body
 *  of a module in py/ — one emitter per tool script, readable as a .py file. */
const pyScript = (name, src, head = []) =>
  `${PRELUDE}\n${src ? (src.endsWith('\n') ? src : `${src}\n`) : ''}${head.length ? `${head.join('\n')}\n` : ''}${pyFile(name)}`

const featuresScript = (ops, exportPath, opts = {}) => pyScript('features.py', '', [
  'import os',
  `_OPS = json.loads(${JSON.stringify(JSON.stringify(Array.isArray(ops) ? ops : []))})`,
  `_EXPORT = ${exportPath ? JSON.stringify(exportPath) : 'None'}`,
  `_SKETCHES = json.loads(${JSON.stringify(JSON.stringify(opts.sketches && typeof opts.sketches === 'object' ? opts.sketches : {}))})`,
  `_CACHE = json.loads(${JSON.stringify(JSON.stringify(opts.cache && opts.cache.hashes ? { dir: opts.cache.dir, hashes: opts.cache.hashes } : null))})`,
  `_RESUME = json.loads(${JSON.stringify(JSON.stringify(opts.resume && opts.resume.brep ? { index: opts.resume.index, brep: opts.resume.brep } : null))})`,
])
/**
 * One bridge per process, not per plugin load: a hot reload cannot release the
 * prefix route it left behind, so the surviving handler must read the current
 * state rather than a dead closure.
 *
 * The reverse hazard is worse than a missing bridge: a bridge built by an older
 * module version survives the reload and is reused, so the new code calls
 * methods that instance simply does not have (the assembly routes threw, and the
 * web server turned that into a bare 400). Check the shape, not just existence —
 * rebuilding is cheap, the scene store on disk is the source of truth.
 */
const BRIDGE_API = [
  'run', 'publishScene', 'hydrateHistory', 'registerAssembly', 'loadAssembly',
  'setJoint', 'driveJoint', 'setExplode', 'republishAssembly', 'hydrateAssemblies', 'status', 'refresh',
]

function sharedState(resolved, logger) {
  const box = (globalThis.__dshCadStudio ??= {})
  box.config = resolved
  const stale = !box.bridge || BRIDGE_API.some((name) => typeof box.bridge[name] !== 'function')
  if (stale) box.bridge = new FreeCadBridge(() => box.config, logger)
  else box.bridge.getConfig = () => box.config
  return box
}

const MODELS_DIRNAME = 'cad-models'
/** Fallback when neither config nor the session provides a workspace (e.g. a test stub). */
// On POSIX the harness container keeps models at /workspace/cad-models, which is
// also where an unconfigured session lands. Windows has no /workspace (it would
// mean C:\workspace), so fall back to the user's home there.
const GLOBAL_MODELS_DIR = process.platform === 'win32'
  ? join(homedir(), 'cad-models')
  : '/workspace/cad-models'

/** The calling session's workspace directory, when the runtime exposes one. */
function sessionWorkspace(exec) {
  const session = exec?.agent?.session
  const cwd = session?.header?.cwd ?? session?.cwd
  if (typeof cwd !== 'string' || !cwd) return ''
  // POSIX workspaces start with "/", Windows ones with a drive ("C:\\a") or a
  // UNC prefix ("\\\\server\\share"); a leading-slash-only check silently
  // sent every Windows session to the global model directory.
  const absolute = cwd.startsWith('/') || /^[A-Za-z]:[\\/]/.test(cwd) || cwd.startsWith('\\\\')
  return absolute ? cwd : ''
}

// ---------------------------------------------------------------------------
// Shaded 3D renderer + PNG / GIF encoders (issue #71)
//
// A small software rasteriser: every triangle of the solved assembly (or any
// single-shape source) is projected with a pinhole camera, shaded by its
// world-space normal and written into a z-buffer. PNG uses node's built-in
// zlib and GIF a small LZW encoder, so neither needs a native module or an
// external browser. Flat per-triangle shading with a directional light is
// enough to tell a gold beak from a black tyre; it is a shaded preview, not a
// ray tracer.
// ---------------------------------------------------------------------------
const crossVec = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]
const RENDER_BG = [246, 247, 249]
const RENDER_PALETTE = [
  [0.78, 0.80, 0.84], [0.86, 0.72, 0.52], [0.55, 0.70, 0.86], [0.68, 0.80, 0.62],
  [0.86, 0.62, 0.62], [0.72, 0.64, 0.84], [0.80, 0.78, 0.50], [0.52, 0.76, 0.78],
]
const GIF_PALETTE = [
  [246, 247, 249], [52, 73, 94], [236, 240, 241], [231, 76, 60],
  [52, 152, 219], [46, 204, 113], [243, 156, 18], [155, 89, 182],
  [149, 165, 166], [230, 126, 34], [39, 174, 96], [41, 128, 185],
  [192, 57, 43], [127, 140, 141], [44, 62, 80], [211, 84, 0],
]
// Ray-traced frames carry smooth gradients the 16-colour preview palette
// would band; a full 256-entry table (6×6×6 colour cube + 40-step grey ramp)
// keeps shading and shadows readable in the looping GIF.
const POV_GIF_PALETTE = (() => {
  const p = []
  for (let r = 0; r < 6; r += 1) for (let g = 0; g < 6; g += 1) for (let b = 0; b < 6; b += 1) p.push([r * 51, g * 51, b * 51])
  for (let i = 0; i < 40; i += 1) { const v = Math.round((i * 255) / 39); p.push([v, v, v]) }
  return p
})()
const GIF_LUT = new WeakMap()
/** 15-bit RGB → nearest palette index lookup (5 bits per channel). */
function gifLookup(palette) {
  let lut = GIF_LUT.get(palette)
  if (lut) return lut
  lut = new Uint8Array(32768)
  for (let i = 0; i < 32768; i += 1) {
    const r = ((i >> 10) & 31) * 8 + 4
    const g = ((i >> 5) & 31) * 8 + 4
    const b = (i & 31) * 8 + 4
    let best = 0
    let bestD = Infinity
    for (let p = 0; p < palette.length; p += 1) {
      const dr = r - palette[p][0]
      const dg = g - palette[p][1]
      const db = b - palette[p][2]
      // Rec. 601-ish weights; 51-step cube entries do not need exact ΔE.
      const d = dr * dr * 2 + dg * dg * 3 + db * db
      if (d < bestD) { bestD = d; best = p }
    }
    lut[i] = best
  }
  GIF_LUT.set(palette, lut)
  return lut
}
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()
function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([len, body, crc])
}
/** 8-bit RGB PNG from a flat w*h*3 buffer. */
function encodePng(rgb, w, h) {
  const stride = w * 3
  const raw = Buffer.alloc((stride + 1) * h)
  for (let y = 0; y < h; y += 1) {
    raw[y * (stride + 1)] = 0
    rgb.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}
/** LZW-encode one GIF frame (8-bit indices) into data sub-blocks. */
function gifLzw(indices) {
  const out = []
  let cur = 0
  let bits = 0
  const emit = (code, size) => {
    cur |= code << bits
    bits += size
    while (bits >= 8) {
      out.push(cur & 0xff)
      cur >>>= 8
      bits -= 8
    }
  }
  const clearCode = 256
  const endCode = 257
  let nextCode = 258
  let codeSize = 9
  let dict = new Map()
  emit(clearCode, codeSize)
  let prev = indices[0]
  for (let i = 1; i < indices.length; i += 1) {
    const k = indices[i]
    const key = (prev << 8) | k
    const found = dict.get(key)
    if (found !== undefined) {
      prev = found
      continue
    }
    emit(prev, codeSize)
    if (nextCode < 4096) {
      dict.set(key, nextCode)
      nextCode += 1
      if (nextCode > (1 << codeSize) && codeSize < 12) codeSize += 1
    } else {
      emit(clearCode, codeSize)
      dict = new Map()
      nextCode = 258
      codeSize = 9
    }
    prev = k
  }
  emit(prev, codeSize)
  emit(endCode, codeSize)
  if (bits > 0) out.push(cur & 0xff)
  const data = Buffer.from(out)
  const blocks = []
  for (let i = 0; i < data.length; i += 255) {
    const part = data.subarray(i, Math.min(data.length, i + 255))
    blocks.push(Buffer.from([part.length]), part)
  }
  blocks.push(Buffer.from([0]))
  return Buffer.concat(blocks)
}
/** Animated GIF from an array of index buffers (same w/h), looping forever. */
function encodeGif(frames, w, h, delayCs = 8, palette = GIF_PALETTE) {
  const parts = [Buffer.from('GIF89a', 'ascii')]
  const head = Buffer.alloc(7)
  head.writeUInt16LE(w, 0)
  head.writeUInt16LE(h, 2)
  head[4] = 0xf7
  parts.push(head)
  const gct = Buffer.alloc(256 * 3)
  for (let i = 0; i < palette.length && i < 256; i += 1) {
    gct[i * 3] = palette[i][0]
    gct[i * 3 + 1] = palette[i][1]
    gct[i * 3 + 2] = palette[i][2]
  }
  parts.push(gct)
  parts.push(Buffer.concat([Buffer.from([0x21, 0xff, 0x0b]), Buffer.from('NETSCAPE2.0', 'ascii'), Buffer.from([0x03, 0x01, 0x00, 0x00, 0x00])]))
  for (const frame of frames) {
    const gce = Buffer.alloc(8)
    gce[0] = 0x21
    gce[1] = 0xf9
    gce[2] = 4
    gce[3] = 0x04
    gce.writeUInt16LE(delayCs, 4)
    gce[6] = 0
    gce[7] = 0
    parts.push(gce)
    const desc = Buffer.alloc(10)
    desc[0] = 0x2c
    desc.writeUInt16LE(w, 5)
    desc.writeUInt16LE(h, 7)
    parts.push(desc)
    parts.push(Buffer.from([8]))
    parts.push(gifLzw(frame))
  }
  parts.push(Buffer.from([0x3b]))
  return Buffer.concat(parts)
}
/** Map an RGB buffer to the nearest GIF palette index (default: 16-colour preview palette). */
function gifIndex(rgb, w, h, palette = GIF_PALETTE) {
  const out = Buffer.alloc(w * h)
  if (palette !== GIF_PALETTE) {
    const lut = gifLookup(palette)
    for (let i = 0; i < w * h; i += 1) {
      out[i] = lut[(rgb[i * 3] >> 3) << 10 | (rgb[i * 3 + 1] >> 3) << 5 | (rgb[i * 3 + 2] >> 3)]
    }
    return out
  }
  for (let i = 0; i < w * h; i += 1) {
    const r = rgb[i * 3]
    const g = rgb[i * 3 + 1]
    const b = rgb[i * 3 + 2]
    let best = 0
    let bestD = Infinity
    for (let p = 0; p < GIF_PALETTE.length; p += 1) {
      const dr = r - GIF_PALETTE[p][0]
      const dg = g - GIF_PALETTE[p][1]
      const db = b - GIF_PALETTE[p][2]
      const d = dr * dr + dg * dg + db * db
      if (d < bestD) {
        bestD = d
        best = p
      }
    }
    out[i] = best
  }
  return out
}

/**
 * World-space meshes + bounds shared by the rasteriser and the POV-Ray scene
 * builder: each instance places its part with rot/translate and resolves the
 * same colour in both paths (part colour, or a palette slot when unset).
 */
function collectRenderScene(parts, instances, colorsEnabled) {
  const byId = new Map((parts || []).map((p) => [p.id, p]))
  const useColors = colorsEnabled !== false
  const meshes = []
  for (const inst of instances || []) {
    const part = byId.get(inst.part)
    if (!part || !Array.isArray(part.verts) || !Array.isArray(part.tris) || part.verts.length < 9 || part.tris.length < 3) continue
    const r = Array.isArray(inst.rot) && inst.rot.length === 9 ? inst.rot : [1, 0, 0, 0, 1, 0, 0, 0, 1]
    const t = Array.isArray(inst.translate) && inst.translate.length === 3 ? inst.translate : [0, 0, 0]
    const v = part.verts
    const world = new Float64Array(v.length)
    for (let i = 0; i + 2 < v.length; i += 3) {
      const x = v[i]
      const y = v[i + 1]
      const z = v[i + 2]
      world[i] = r[0] * x + r[1] * y + r[2] * z + t[0]
      world[i + 1] = r[3] * x + r[4] * y + r[5] * z + t[1]
      world[i + 2] = r[6] * x + r[7] * y + r[8] * z + t[2]
    }
    let color
    if (!useColors) color = [0.72, 0.74, 0.78]
    else if (Array.isArray(part.color) && part.color.length === 3) color = part.color.map((c) => Math.max(0, Math.min(1, Number(c) || 0)))
    else color = RENDER_PALETTE[meshes.length % RENDER_PALETTE.length]
    meshes.push({ world, tris: part.tris, color })
  }
  if (!meshes.length) return null
  let mnx = Infinity
  let mny = Infinity
  let mnz = Infinity
  let mxx = -Infinity
  let mxy = -Infinity
  let mxz = -Infinity
  for (const m of meshes) {
    const w = m.world
    for (let i = 0; i + 2 < w.length; i += 3) {
      if (w[i] < mnx) mnx = w[i]
      if (w[i] > mxx) mxx = w[i]
      if (w[i + 1] < mny) mny = w[i + 1]
      if (w[i + 1] > mxy) mxy = w[i + 1]
      if (w[i + 2] < mnz) mnz = w[i + 2]
      if (w[i + 2] > mxz) mxz = w[i + 2]
    }
  }
  const center = [(mnx + mxx) / 2, (mny + mxy) / 2, (mnz + mxz) / 2]
  const radius = Math.max(1e-6, Math.hypot(mxx - mnx, mxy - mny, mxz - mnz) / 2)
  return { meshes, bounds: { min: [mnx, mny, mnz], max: [mxx, mxy, mxz] }, center, radius }
}

/**
 * Resolve the camera for a bounding sphere: the same numbers both renderers
 * use, so a camera returned by one can be fed back to the other.
 */
function cameraForBounds(center, radius, camera) {
  const cam = camera && typeof camera === 'object' ? camera : {}
  const fov = Number.isFinite(Number(cam.fov)) ? Math.max(5, Math.min(120, Number(cam.fov))) : 30
  const azimuth = Number.isFinite(Number(cam.azimuth)) ? Number(cam.azimuth) : 45
  const elevation = Number.isFinite(Number(cam.elevation)) ? Math.max(-89, Math.min(89, Number(cam.elevation))) : 30
  const target = Array.isArray(cam.target) && cam.target.length === 3 ? cam.target.map(Number) : center
  const distance = Number.isFinite(Number(cam.distance)) && Number(cam.distance) > 0
    ? Number(cam.distance)
    : (radius / Math.sin(((fov * Math.PI) / 180) / 2)) * 1.05
  const az = (azimuth * Math.PI) / 180
  const el = (elevation * Math.PI) / 180
  const dir = [Math.cos(el) * Math.cos(az), Math.cos(el) * Math.sin(az), Math.sin(el)]
  const position = [target[0] + dir[0] * distance, target[1] + dir[1] * distance, target[2] + dir[2] * distance]
  const forward = [-dir[0], -dir[1], -dir[2]]
  let right = crossVec(forward, [0, 0, 1])
  if (Math.hypot(right[0], right[1], right[2]) < 1e-9) right = [1, 0, 0]
  right = normVec(right)
  const up = normVec(crossVec(right, forward))
  return { fov, azimuth, elevation, target, distance, position, forward, right, up }
}

/**
 * Rasterise `parts` placed by `instances` (the published-scene shape) into an
 * RGB buffer. Returns null when there is nothing to draw. `camera` is the
 * resolved camera so an animation can hold the same view across frames.
 */
function renderGeometry(parts, instances, opts = {}) {
  const W = Math.max(16, Math.min(4000, Math.round(Number(opts.width) || 720)))
  const H = Math.max(16, Math.min(4000, Math.round(Number(opts.height) || 540)))
  const geo = collectRenderScene(parts, instances, opts.colors)
  if (!geo) return null
  const { meshes } = geo
  const cam = cameraForBounds(geo.center, geo.radius, opts.camera)
  const { fov, azimuth, elevation, target, distance, forward, right, up } = cam
  const pos = cam.position
  const focal = (H / 2) / Math.tan(((fov * Math.PI) / 180) / 2)
  const light = normVec([
    right[0] * 0.35 + up[0] * 0.55 - forward[0] * 0.75,
    right[1] * 0.35 + up[1] * 0.55 - forward[1] * 0.75,
    right[2] * 0.35 + up[2] * 0.55 - forward[2] * 0.75,
  ])
  const rgb = Buffer.alloc(W * H * 3)
  for (let i = 0; i < W * H; i += 1) {
    rgb[i * 3] = RENDER_BG[0]
    rgb[i * 3 + 1] = RENDER_BG[1]
    rgb[i * 3 + 2] = RENDER_BG[2]
  }
  const zbuf = new Float32Array(W * H).fill(Infinity)
  const halfW = W / 2
  const halfH = H / 2
  let triangles = 0
  for (const m of meshes) {
    const v = m.world
    const n = v.length / 3
    const sx = new Float64Array(n)
    const sy = new Float64Array(n)
    const sz = new Float64Array(n)
    for (let i = 0, j = 0; i < v.length; i += 3, j += 1) {
      const rx = v[i] - pos[0]
      const ry = v[i + 1] - pos[1]
      const rz = v[i + 2] - pos[2]
      const cx = rx * right[0] + ry * right[1] + rz * right[2]
      const cy = rx * up[0] + ry * up[1] + rz * up[2]
      const cz = rx * forward[0] + ry * forward[1] + rz * forward[2]
      sz[j] = cz
      if (cz > 1e-6) {
        sx[j] = halfW + (cx / cz) * focal
        sy[j] = halfH - (cy / cz) * focal
      } else {
        sx[j] = NaN
        sy[j] = NaN
      }
    }
    const tris = m.tris
    for (let ti = 0; ti + 2 < tris.length; ti += 3) {
      const ia = tris[ti]
      const ib = tris[ti + 1]
      const ic = tris[ti + 2]
      const za = sz[ia]
      const zb = sz[ib]
      const zc = sz[ic]
      if (!(za > 1e-4 && zb > 1e-4 && zc > 1e-4)) continue
      const ax = sx[ia]
      const ay = sy[ia]
      const bx = sx[ib]
      const by = sy[ib]
      const cx = sx[ic]
      const cy = sy[ic]
      if (!(Number.isFinite(ax) && Number.isFinite(ay) && Number.isFinite(bx) && Number.isFinite(by) && Number.isFinite(cx) && Number.isFinite(cy))) continue
      const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
      if (Math.abs(area) < 1e-9) continue
      const minx = Math.max(0, Math.floor(Math.min(ax, bx, cx)))
      const maxx = Math.min(W - 1, Math.ceil(Math.max(ax, bx, cx)))
      const miny = Math.max(0, Math.floor(Math.min(ay, by, cy)))
      const maxy = Math.min(H - 1, Math.ceil(Math.max(ay, by, cy)))
      if (maxx < minx || maxy < miny) continue
      // World-space normal, oriented toward the camera.
      const e1x = v[ib * 3] - v[ia * 3]
      const e1y = v[ib * 3 + 1] - v[ia * 3 + 1]
      const e1z = v[ib * 3 + 2] - v[ia * 3 + 2]
      const e2x = v[ic * 3] - v[ia * 3]
      const e2y = v[ic * 3 + 1] - v[ia * 3 + 1]
      const e2z = v[ic * 3 + 2] - v[ia * 3 + 2]
      let nx = e1y * e2z - e1z * e2y
      let ny = e1z * e2x - e1x * e2z
      let nz = e1x * e2y - e1y * e2x
      const nl = Math.hypot(nx, ny, nz)
      if (nl < 1e-12) continue
      nx /= nl
      ny /= nl
      nz /= nl
      const gx = (v[ia * 3] + v[ib * 3] + v[ic * 3]) / 3
      const gy = (v[ia * 3 + 1] + v[ib * 3 + 1] + v[ic * 3 + 1]) / 3
      const gz = (v[ia * 3 + 2] + v[ib * 3 + 2] + v[ic * 3 + 2]) / 3
      const vx = pos[0] - gx
      const vy = pos[1] - gy
      const vz = pos[2] - gz
      if (nx * vx + ny * vy + nz * vz < 0) {
        nx = -nx
        ny = -ny
        nz = -nz
      }
      const diff = Math.max(0, nx * light[0] + ny * light[1] + nz * light[2])
      // Half-vector specular for a little material definition.
      const vl = Math.hypot(vx, vy, vz) || 1
      let hx = light[0] + vx / vl
      let hy = light[1] + vy / vl
      let hz = light[2] + vz / vl
      const hl = Math.hypot(hx, hy, hz) || 1
      hx /= hl
      hy /= hl
      hz /= hl
      const spec = Math.pow(Math.max(0, nx * hx + ny * hy + nz * hz), 24) * 0.22
      const shade = 0.34 + 0.66 * diff
      const cr = Math.max(0, Math.min(255, Math.round((m.color[0] * shade + spec) * 255)))
      const cg = Math.max(0, Math.min(255, Math.round((m.color[1] * shade + spec) * 255)))
      const cb = Math.max(0, Math.min(255, Math.round((m.color[2] * shade + spec) * 255)))
      const inv = 1 / area
      for (let py = miny; py <= maxy; py += 1) {
        const fy = py + 0.5
        for (let px = minx; px <= maxx; px += 1) {
          const fx = px + 0.5
          const wa = ((cx - bx) * (fy - by) - (cy - by) * (fx - bx)) * inv
          const wb = ((ax - cx) * (fy - cy) - (ay - cy) * (fx - cx)) * inv
          const wc = ((bx - ax) * (fy - ay) - (by - ay) * (fx - ax)) * inv
          if (wa < 0 || wb < 0 || wc < 0) continue
          const z = 1 / (wa / za + wb / zb + wc / zc)
          const idx = py * W + px
          if (z < zbuf[idx]) {
            zbuf[idx] = z
            const o = idx * 3
            rgb[o] = cr
            rgb[o + 1] = cg
            rgb[o + 2] = cb
          }
        }
      }
      triangles += 1
    }
  }
  return {
    rgb,
    width: W,
    height: H,
    triangles,
    camera: { azimuth, elevation, distance, target, fov, position: pos },
  }
}

// ---------------------------------------------------------------------------
// Optional POV-Ray path (renderer:"povray")
//
// The rasteriser above stays the zero-dependency default. With
// renderer:"povray" the same world-space meshes become a POV scene — area
// lights, soft shadows, a reflective floor, linear workflow — and the POV-Ray
// binary is spawned as an external process, then the same PNG/GIF encoders
// write the image. It is one optional parameter on the existing render and
// animate tools; no FreeCAD addon is installed or loaded for this.
// ---------------------------------------------------------------------------
const POV_PRESETS = {
  studio: {
    sky: [[0.09, 0.10, 0.13], [0.045, 0.05, 0.065], [0.02, 0.022, 0.03]],
    material: { ambient: 0.03, diffuse: 0.62, specular: 0.55, roughness: 0.015, metallic: 0.4, reflection: 0.05 },
    floor: { color: [0.085, 0.092, 0.11], ambient: 0.01, diffuse: 0.38, specular: 0.1, roughness: 0.02, reflection: 0.16 },
    lights: [
      { r: -0.8, u: 0.9, f: -0.9, color: [1.0, 0.92, 0.82], intensity: 1.15, size: 0.35, grid: 4 },
      { r: 1.0, u: 0.15, f: -0.6, color: [0.70, 0.80, 1.0], intensity: 0.45, size: 0, grid: 0, shadowless: true },
      { r: 0.6, u: 0.7, f: 0.9, color: [0.85, 0.92, 1.0], intensity: 0.95, size: 0.25, grid: 3 },
    ],
  },
  dramatic: {
    sky: [[0.035, 0.038, 0.05], [0.012, 0.014, 0.02], [0.002, 0.003, 0.005]],
    material: { ambient: 0.015, diffuse: 0.58, specular: 0.65, roughness: 0.01, metallic: 0.5, reflection: 0.06 },
    floor: { color: [0.03, 0.032, 0.04], ambient: 0.005, diffuse: 0.3, specular: 0.1, roughness: 0.02, reflection: 0.26 },
    lights: [
      { r: -1.0, u: 0.75, f: -0.45, color: [1.0, 0.84, 0.64], intensity: 1.5, size: 0.2, grid: 4 },
      { r: 1.1, u: 0.1, f: -0.6, color: [0.5, 0.62, 0.95], intensity: 0.18, size: 0, grid: 0, shadowless: true },
      { r: 0.7, u: 0.65, f: 1.0, color: [0.72, 0.84, 1.0], intensity: 1.35, size: 0.18, grid: 4 },
    ],
  },
  soft: {
    sky: [[0.94, 0.95, 0.97], [0.86, 0.88, 0.92], [0.78, 0.81, 0.86]],
    material: { ambient: 0.1, diffuse: 0.58, specular: 0.35, roughness: 0.03, metallic: 0.15, reflection: 0.03 },
    floor: { color: [0.78, 0.80, 0.84], ambient: 0.04, diffuse: 0.45, specular: 0.05, roughness: 0.05, reflection: 0.08 },
    lights: [
      { r: -0.55, u: 1.0, f: -0.75, color: [1.0, 0.97, 0.93], intensity: 1.15, size: 0.9, grid: 4 },
      { r: 0.95, u: 0.35, f: -0.9, color: [0.90, 0.95, 1.0], intensity: 0.7, size: 0.9, grid: 3, shadowless: true },
      { r: 0.3, u: 0.8, f: 0.9, color: [0.95, 0.97, 1.0], intensity: 0.4, size: 0.5, grid: 3 },
    ],
  },
}
const POV_QUALITY = {
  draft: { aa: '0.8', grid: (n) => Math.max(1, Math.round(n * 0.5)) },
  standard: { aa: '0.45', grid: (n) => n },
  high: { aa: '0.25', grid: (n) => Math.min(8, n + 2) },
}
const POV_TIMEOUT_MS = 180000
const povBinary = () => process.env.CAD_STUDIO_POVRAY || (process.platform === 'win32' ? 'povray.exe' : 'povray')

/** Build a POV-Ray 3.7 scene from the same world-space meshes the rasteriser uses. */
function buildPovScene(parts, instances, opts = {}) {
  const W = Math.max(16, Math.min(4000, Math.round(Number(opts.width) || 720)))
  const H = Math.max(16, Math.min(4000, Math.round(Number(opts.height) || 540)))
  const geo = collectRenderScene(parts, instances, opts.colors)
  if (!geo) return null
  const cam = cameraForBounds(geo.center, geo.radius, opts.camera)
  const preset = POV_PRESETS[opts.lighting] || POV_PRESETS.studio
  const quality = POV_QUALITY[opts.quality] || POV_QUALITY.standard
  const R = geo.radius
  const c = geo.center
  const aspect = W / H
  const th = 2 * Math.tan((cam.fov * Math.PI) / 360)
  const vec = (v) => `<${v.map((x) => Number(x).toFixed(5)).join(',')}>`
  const rgb = (v) => `<${v.map((x) => Number(x).toFixed(4)).join(',')}>`
  const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
  const mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s]
  const atRig = (l) => add(c, add(mul(cam.right, l.r * R), add(mul(cam.up, l.u * R), mul(cam.forward, l.f * R))))
  const out = []
  out.push('#version 3.7;', 'global_settings { assumed_gamma 1.0 max_trace_level 8 }')
  out.push(`camera {\n  location ${vec(cam.position)}\n  direction ${vec(cam.forward)}\n  right ${vec(mul(cam.right, th * aspect))}\n  up ${vec(mul(cam.up, th))}\n}`)
  out.push(`background { color srgb ${rgb(preset.sky[1])} }`)
  out.push(`sky_sphere { pigment { gradient <0,0,1> color_map { [0.0 srgb ${rgb(preset.sky[0])}] [0.5 srgb ${rgb(preset.sky[1])}] [1.0 srgb ${rgb(preset.sky[2])}] } } }`)
  const mt = preset.material
  let triangles = 0
  for (let mi = 0; mi < geo.meshes.length; mi += 1) {
    const m = geo.meshes[mi]
    const tris = m.tris
    const faces = []
    for (let i = 0; i + 2 < tris.length; i += 3) faces.push(`<${tris[i]},${tris[i + 1]},${tris[i + 2]}>`)
    if (!faces.length) continue
    const verts = []
    const w = m.world
    for (let i = 0; i + 2 < w.length; i += 3) verts.push(vec([w[i], w[i + 1], w[i + 2]]))
    triangles += faces.length
    out.push(`#declare M${mi} = mesh2 {\n  vertex_vectors { ${verts.length}, ${verts.join(',')} }\n  face_indices { ${faces.length}, ${faces.join(',')} }\n}`)
    out.push(`object { M${mi} texture { pigment { srgb ${rgb(m.color)} } finish { ambient ${mt.ambient} diffuse ${mt.diffuse} specular ${mt.specular} roughness ${mt.roughness} metallic ${mt.metallic} reflection { ${mt.reflection} } } } }`)
  }
  if (!triangles) return null
  if (opts.floor !== false) {
    const f = preset.floor
    const floorZ = geo.bounds.min[2] - Math.max(0.001, R * 0.01)
    out.push(`plane { <0,0,1>, ${floorZ.toFixed(5)} texture { pigment { srgb ${rgb(f.color)} } finish { ambient ${f.ambient} diffuse ${f.diffuse} specular ${f.specular} roughness ${f.roughness} reflection { ${f.reflection} } } } }`)
  }
  for (const l of preset.lights) {
    const pos = atRig(l)
    const grid = l.size > 0 && l.grid > 0 ? quality.grid(l.grid) : 0
    const color = l.color.map((v) => (v * l.intensity).toFixed(4))
    let line = `light_source { ${vec(pos)} color rgb <${color.join(',')}>`
    if (grid > 0) {
      const toTarget = normVec([c[0] - pos[0], c[1] - pos[1], c[2] - pos[2]])
      let ax = crossVec(toTarget, [0, 0, 1])
      if (Math.hypot(ax[0], ax[1], ax[2]) < 1e-6) ax = [1, 0, 0]
      ax = normVec(ax)
      const ay = normVec(crossVec(toTarget, ax))
      const ss = l.size * R
      line += ` area_light ${vec(mul(ax, ss))}, ${vec(mul(ay, ss))}, ${grid}, ${grid} jitter`
    }
    if (l.shadowless) line += ' shadowless'
    line += ' }'
    out.push(line)
  }
  return {
    pov: out.join('\n') + '\n',
    triangles,
    camera: { azimuth: cam.azimuth, elevation: cam.elevation, distance: cam.distance, target: cam.target, fov: cam.fov, position: cam.position },
  }
}

/** Decode the uncompressed 24/32-bit true-colour TGA POV-Ray writes with +FT. */
function decodeTga(buf) {
  if (!buf || buf.length < 18) return null
  const idLen = buf[0]
  const mapType = buf[1]
  const imageType = buf[2]
  if (mapType !== 0 || imageType !== 2) return null
  const width = buf.readUInt16LE(12)
  const height = buf.readUInt16LE(14)
  const bpp = buf[16]
  const desc = buf[17]
  if (!width || !height || (bpp !== 24 && bpp !== 32)) return null
  const bytes = bpp / 8
  const start = 18 + idLen
  if (buf.length < start + width * height * bytes) return null
  const rgb = Buffer.alloc(width * height * 3)
  const topDown = (desc & 0x20) !== 0
  for (let y = 0; y < height; y += 1) {
    const srcRow = topDown ? y : height - 1 - y
    for (let x = 0; x < width; x += 1) {
      const s = start + (srcRow * width + x) * bytes
      const d = (y * width + x) * 3
      rgb[d] = buf[s + 2]
      rgb[d + 1] = buf[s + 1]
      rgb[d + 2] = buf[s]
    }
  }
  return { rgb, width, height }
}

function runPovrayProcess(args, timeoutMs) {
  return new Promise((resolvePromise) => {
    let child
    try {
      child = spawn(povBinary(), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolvePromise({ ok: false, error })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(result)
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      finish({ ok: false, timeout: true, error: new Error(`povray 超过 ${Math.round(timeoutMs / 1000)} 秒未完成`) })
    }, timeoutMs)
    child.stdout.on('data', (chunk) => { stdout = (stdout + chunk).slice(-6000) })
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-6000) })
    child.on('error', (error) => finish({ ok: false, error }))
    child.on('close', (code, signal) => {
      if (code === 0) finish({ ok: true, stdout, stderr })
      else finish({ ok: false, exitCode: code, signal, error: new Error(`povray 退出码 ${code ?? signal}`), stderr: stderr || stdout })
    })
  })
}

/** Render one POV scene to an RGB buffer; temp files are cleaned up either way. */
async function povRenderRgb(sceneText, width, height, quality) {
  const q = POV_QUALITY[quality] || POV_QUALITY.standard
  const dir = await mkdtemp(join(tmpdir(), 'cad-pov-'))
  try {
    const scenePath = join(dir, 'scene.pov')
    const outPath = join(dir, 'out.tga')
    writeFileSync(scenePath, sceneText)
    const r = await runPovrayProcess([
      `+I${scenePath}`, `+O${outPath}`, '+FT', `+W${width}`, `+H${height}`,
      `+A${q.aa}`, '+AM2', '-D', '+P', '+Q9',
    ], POV_TIMEOUT_MS)
    if (!r.ok) return r
    let raw
    try {
      raw = readFileSync(outPath)
    } catch {
      return { ok: false, error: new Error('povray 没有写出图像文件'), stderr: r.stderr }
    }
    const img = decodeTga(raw)
    if (!img || img.width !== width || img.height !== height) {
      return { ok: false, error: new Error('povray 输出的图像无法解析或尺寸不符'), stderr: r.stderr }
    }
    return { ok: true, rgb: img.rgb }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

export function apply(ctx, config) {
  const resolved = normalizeConfig(config)
  /**
   * Model documents belong to the session's workspace: an explicit `modelsDir`
   * wins, otherwise <session cwd>/cad-models, otherwise the container-global
   * directory (tests and sessions without a workspace).
   */
  const modelsDirFor = (exec) => {
    if (resolved.modelsDir) return resolved.modelsDir
    const workspace = sessionWorkspace(exec)
    return workspace ? join(workspace, MODELS_DIRNAME) : GLOBAL_MODELS_DIR
  }
  const state = sharedState(resolved, ctx.logger)
  const bridge = state.bridge
  ctx.logger?.info?.('cad-studio: freecadcmd %s', bridge.status().binary ?? '(not found)')

  // The exported model layout is `<model>/parts/b12-create_prim.step`, so the
  // file name alone says nothing useful in a tab strip. Prefer the model folder
  // and keep the part stem as a suffix, so two parts of one model still differ.
  const modelLabelOf = (path) => {
    const segs = String(path).split('/').filter(Boolean)
    const base = segs[segs.length - 1] || String(path)
    const stem = base.replace(/\.[^.]+$/, '')
    const parent = segs[segs.length - 2] || ''
    const model = segs[segs.length - 3] || ''
    if (parent === 'parts' && model) return `${model} · ${stem}`
    return stem
  }

  /** Read a model file, describe it, and publish one static instance. */
  const openPath = async (path) => {
    const label = modelLabelOf(path)
    const ext = /\.[A-Za-z0-9]+$/.exec(path)?.[0].slice(1).toLowerCase() ?? ''
    if (!SUPPORTED_FILE_EXTS.includes(ext)) {
      return {
        ok: false,
        code: 'unsupported',
        error: ext ? `unsupported file type: .${ext}` : 'unsupported file type: (no extension)',
        hint: `cad_studio_open 只读 ${SUPPORTED_FILE_EXTS.map((e) => `.${e}`).join(' / ')}；换一个格式，或先用 FreeCAD 转出 STEP。`,
      }
    }
    if (!existsSync(path)) return fail('file_missing', `没有这个文件：${path}`, undefined, { candidates: fileCandidates(path) })
    // FreeCAD 0.20's Part.read handles BREP/IGES/STEP but NOT STL — mesh formats
    // go through the Mesh module. Mixing them up is exactly what produced
    // "Unknown extension" on a .stl click.
    const meshBranch = ext === 'stl'
    // Reopening the same file reuses the scene it already produced. Without
    // this, every look at a STEP appended another identical row to the model
    // picker (a source file has one identity: path + mtime + size).
    let source = null
    try {
      const info = await stat(path)
      source = { path, mtime: info.mtimeMs, bytes: info.size, key: `${path}|${info.mtimeMs}|${info.size}` }
      const prev = bridge.history.find((h) => h.source && h.source.key === source.key)
      if (prev && existsSync(join(FreeCadBridge.dataDir, 'scenes', `${prev.id}.json`))) {
        return {
          ok: true,
          path,
          format: ext,
          kind: meshBranch ? 'mesh' : 'brep',
          volume: prev.volume,
          triangles: prev.triangles,
          title: prev.title,
          sceneId: prev.id,
          reused: true,
        }
      }
    } catch {}
    const py = `
_p = ${JSON.stringify(path)}
if ${JSON.stringify(ext)} == "stl":
    import Mesh
    _m = Mesh.Mesh(_p)
    _verts = [c for v in _m.Points for c in (v.x, v.y, v.z)]
    _tris = [i for f in _m.Facets for i in f.PointIndices]
    _vol = float(_m.Volume) if getattr(_m, "Volume", None) else 0.0
    _xs = _verts[0::3] or [0.0]
    _ys = _verts[1::3] or [0.0]
    _zs = _verts[2::3] or [0.0]
    _bb = {"x": [min(_xs), max(_xs)], "y": [min(_ys), max(_ys)], "z": [min(_zs), max(_zs)]}
    _faces = 0
else:
    _shape = Part.Shape()
    _shape.read(_p)
    _mesh_ = _mesh(_shape)
    _verts, _tris = _mesh_["verts"], _mesh_["tris"]
    _vol = round(_shape.Volume, 3)
    _bb = _bounds(_shape)
    _faces = len(_shape.Faces)
__out = {
    "ok": True,
    "path": _p,
    "format": ${JSON.stringify(ext)},
    "kind": ${JSON.stringify(meshBranch ? 'mesh' : 'brep')},
    "volume": _vol,
    "triangles": len(_tris) // 3,
    "faces": _faces,
    "bounds": _bb,
    "title": ${JSON.stringify(label)},
    "scene": {
        "parts": [{"id": "p1", "verts": _verts, "tris": _tris, "volume": _vol}],
        "instances": [{"name": ${JSON.stringify(label)}, "part": "p1", "rot": [1,0,0, 0,1,0, 0,0,1], "translate": [0, 0, 0]}],
    },
}
`
    return bridge.run(`${PRELUDE}\n${py}`, { title: label, source })
  }

  // ---- Agent tools -------------------------------------------------------

  // Every tool call belongs to a session: stamp it on the published scene so
  // the panel's live tab can follow its own session instead of the process.
  const sessionOf = (exec) => {
    const id = exec?.agent?.session?.id ?? exec?.agent?.session?.header?.id ?? ''
    return typeof id === 'string' ? id : ''
  }
  // Output schemas declared by each tool are the stable field set, not the
  // exhaustive one (issue #66 item 3): every schema gets the shared failure
  // fields and an explicit "partial" note so a model does not read a missing
  // key as "impossible". Success-only extras are documented in the render.
  const OUT_FAIL_PROPS = {
    ok: { type: 'boolean' },
    code: { type: 'string' },
    error: { type: 'string' },
    hint: { type: 'string' },
    allowed: { type: 'array' },
    available: { type: 'array', items: { type: 'string' } },
    candidates: { type: 'array', items: { type: 'string' } },
    stderr: { type: 'string' },
    stdout: { type: 'string' },
    traceback: { type: 'string' },
    timedOut: { type: 'boolean' },
    warn: { type: 'string' },
    warnings: { type: 'array' },
    installGuide: { type: 'object' },
  }
  const declaredOutput = (definition) => {
    const out = definition.output
    if (!out || !out.schema || typeof out.schema !== 'object') return out
    const schema = out.schema
    return {
      ...out,
      schema: {
        ...schema,
        description: schema.description || 'partial：列出的字段是稳定字段；失败对象另带 code/error/hint（有时 allowed/available/candidates/installGuide），更多字段见 render 文本。',
        properties: { ...OUT_FAIL_PROPS, ...(schema.properties ?? {}) },
      },
    }
  }
  const withTimeoutProp = (definition) => {
    const params = definition.parameters && typeof definition.parameters === 'object' ? definition.parameters : { type: 'object', properties: {} }
    const properties = { ...(params.properties ?? {}) }
    if (!properties.timeoutMs) {
      properties.timeoutMs = { type: 'number', description: 'Per-call kernel timeout in milliseconds (default 180000; min 5000; only tools that run FreeCAD are affected).' }
    }
    return { ...params, properties }
  }
  const tool = (definition) => ctx.effect(() => ctx.tools.register({
    ...definition,
    parameters: withTimeoutProp(definition),
    output: declaredOutput(definition),
    execute: async (args, exec) => {
      const session = sessionOf(exec)
      const firstUse = (out) => {
        if (!out || typeof out !== 'object' || Array.isArray(out)) return out
        const key = session || '__no-session__'
        if (guideSeenSessions.has(key)) return out
        guideSeenSessions.add(key)
        if (out.installGuide) return out
        const guide = installGuideFor(bridge)
        return guide ? { ...out, installGuide: guide } : out
      }
      const out = await (async () => {
      // #66 item 6: a per-call timeout overrides the configured default for
      // this one tool invocation; it is stripped before the tool sees args.
      let callTimeout = null
      if (args && typeof args === 'object' && Object.prototype.hasOwnProperty.call(args, 'timeoutMs')) {
        const t = Number(args.timeoutMs)
        if (!Number.isFinite(t) || t < 5000) {
          return fail('bad-input', `timeoutMs 需要 ≥ 5000 的毫秒数（收到 ${JSON.stringify(args.timeoutMs)}）`, '例如 timeoutMs: 60000')
        }
        callTimeout = Math.min(3600000, Math.floor(t))
        const { timeoutMs: _drop, ...rest } = args
        args = rest
      }
      bridge.currentSession = session
      // A tool is working right now: the panel watches this to show itself on
      // the live tab (and only for the session that is actually running).
      if (!bridge.running) bridge.runningSince = Date.now()
      bridge.runningTool = definition.name
      bridge.currentTimeoutMs = callTimeout
      bridge.running = (bridge.running || 0) + 1
      bridge.runningSession = session
      try {
        // Reject an out-of-enum argument before it reaches Python: the model
        // gets bad-input + allowed[], not a KeyError from the kernel (#64).
        let useArgs = args
        for (let guard = 0; guard < 16; guard += 1) {
          const bad = enumViolation(definition, useArgs)
          if (!bad) break
          if (bad.got !== undefined) {
            return fail('bad-input', `${bad.param} 必须是 ${bad.allowed.join(' / ')}（收到 ${JSON.stringify(bad.got)}）`, undefined, { allowed: bad.allowed })
          }
          const next = { ...(useArgs ?? {}) }
          const m = /^(.+)\[(\d+)\]$/.exec(bad.param)
          if (m) {
            if (Array.isArray(next[m[1]])) { const arr = [...next[m[1]]]; arr[Number(m[2])] = bad.value; next[m[1]] = arr }
          } else {
            next[bad.param] = bad.value
          }
          useArgs = next
        }
        const out = await definition.execute(useArgs, exec)
        if (out && typeof out === 'object' && out.ok === false && !TOOL_FAIL_CODES.has(out.code)) {
          return { ...out, code: 'internal' }
        }
        return out
      } catch (error) {
        return failOf(error)
      } finally {
        bridge.running = Math.max(0, (bridge.running || 1) - 1)
        if (!bridge.running) {
          bridge.runningSession = ''
          bridge.runningTool = ''
          bridge.runningSince = 0
        }
        bridge.currentTimeoutMs = null
      }
      })()
      return firstUse(out)
    },
  }))

  tool({
    name: 'cad_studio_env',
    description: 'Report the CAD Studio runtime: whether freecadcmd is available, its path, whether the optional POV-Ray renderer is installed, and the latest published scene. When FreeCAD or POV-Ray is missing, includes installGuide (steps plus a prompt asking the user whether to install).',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', properties: { available: { type: 'boolean' }, binary: { type: 'string' }, povray: { type: 'boolean' }, povrayBinary: { type: 'string' }, scenes: { type: 'number' }, latest: { type: 'string' }, schemaVersion: { type: 'number' }, stateLegacy: { type: 'boolean' }, queue: { type: 'number' }, running: { type: 'number' }, runningTool: { type: 'string' }, runningSession: { type: 'string' }, elapsedMs: { type: 'number' }, installGuide: { type: 'object' } } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute: async () => {
      // The count must come from the same place the panel's list comes from:
      // `status().scenes` is only what this process published since boot, which
      // is 0 after a restart while state.json still lists every row.
      await bridge.hydrateHistory()
      const rows = bridge.listSceneRows()
      const base = bridge.status()
      const pov = povrayStatus()
      const guide = installGuideFor(bridge)
      return {
        ...base,
        scenes: rows.length,
        latest: (bridge.latest && bridge.latest.id) || (rows[0] && rows[0].id) || '',
        povray: pov.available,
        povrayBinary: pov.binary,
        ...(guide ? { installGuide: guide } : {}),
      }
    },
  })

  tool({
    name: 'cad_studio_selftest',
    description: 'Smoke-test the whole plugin end to end on this machine and return one report: FreeCAD kernel reachable, resident worker reused (same pid), box measure, check, joint solve, interference, sheet render, preview render. Use this first when a tool call fails or after installing/upgrading — it names the broken stage instead of leaving you to guess. Every case is a real call, not a hard-coded value.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          version: { type: 'string' },
          workerPid: { type: 'number' },
          cases: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, pass: { type: 'boolean' }, skipped: { type: 'boolean' }, detail: { type: 'string' }, ms: { type: 'number' } } } },
          failed: { type: 'number' },
        },
      },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    execute: async () => {
      let version = ''
      try { version = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8')).version || '' } catch {}
      const cases = []
      const runCase = async (name, fn) => {
        const t0 = Date.now()
        try {
          const r = await fn()
          cases.push({ name, pass: Boolean(r && r.pass), ...(r?.skipped ? { skipped: true } : {}), detail: String(r?.detail ?? ''), ms: Date.now() - t0 })
        } catch (error) {
          cases.push({ name, pass: false, detail: String(error?.message ?? error), ms: Date.now() - t0 })
        }
      }
      const status = bridge.status()
      await runCase('kernel', async () => ({ pass: status.available === true, detail: status.binary || status.error || '' }))
      let workerPid = 0
      const codeSrc = async (code) => {
        const info = await srcFrom({ code })
        if (!info?.py) throw new Error(info?.error || 'source did not resolve to Python')
        return info.py
      }
      await runCase('worker.reuse', async () => {
        const probe = `${PRELUDE}\nimport os\n__out = {"ok": True, "pid": os.getpid()}\n`
        const a = await bridge.run(probe, { publish: false, publishHint: false, title: 'selftest' })
        const b = await bridge.run(probe, { publish: false, publishHint: false, title: 'selftest' })
        workerPid = Number(a?.pid) || 0
        return { pass: Boolean(a?.ok && b?.ok && workerPid > 0 && Number(b?.pid) === workerPid), detail: `pid ${a?.pid ?? '?'} → ${b?.pid ?? '?'}${a?.error ? ` ${a.error}` : ''}` }
      })
      const boxSrc = await codeSrc('import Part\nscene = Part.makeBox(20, 30, 40)\n')
      await runCase('measure', async () => {
        const r = await bridge.run(pyScript('measure.py', boxSrc, ['__rho = 0', '__pair = False', '__from = None', '__to = None']), { title: 'selftest measure', publish: false, publishHint: false })
        return { pass: r?.ok === true && Math.abs(Number(r.volume) - 24000) < 0.01, detail: `volume ${r?.volume}${r?.error ? ` ${r.error}` : ''}` }
      })
      await runCase('check', async () => {
        const r = await bridge.run(pyScript('check.py', boxSrc, ['__wall = 0', '__floor = 0.001', '__label = "selftest"']), { title: 'selftest check', publish: false, publishHint: false })
        return { pass: r?.ok === true && Array.isArray(r.problems) && r.problems.length === 0, detail: (r?.problems || []).join('; ') || 'no problems' }
      })
      await runCase('joint', async () => {
        const solved = assembleScene({
          id: 'selftest', title: 'selftest', center: [0, 0, 0], explode: 0,
          parts: [{ id: 'p', verts: [0, 0, 0, 10, 0, 0, 0, 10, 0, 0, 0, 10], tris: [0, 1, 2] }],
          base: [
            { name: 'a', part: 'p', rot: [1, 0, 0, 0, 1, 0, 0, 0, 1], translate: [0, 0, 0], center: [0, 0, 0] },
            { name: 'b', part: 'p', rot: [1, 0, 0, 0, 1, 0, 0, 0, 1], translate: [10, 0, 0], center: [10, 0, 0] },
          ],
          joints: [{ id: 'slide', instance: 'b', type: 'linear', axis: [1, 0, 0], value: 5 }],
          mates: [],
        })
        const b = solved.instances.find((i) => i.name === 'b')
        return { pass: Math.abs(Number(b?.translate?.[0]) - 15) < 1e-6, detail: `b.x=${b?.translate?.[0]}` }
      })
      let caseDir = ''
      await runCase('interference', async () => {
        caseDir = await mkdtemp(join(tmpdir(), 'cad-selftest-'))
        const a = join(caseDir, 'a.step')
        const b = join(caseDir, 'b.step')
        const src = await codeSrc('import Part\nscene = Part.makeBox(20, 20, 20)\n')
        const ra = await writeShapeFile(a, src)
        const rb = await writeShapeFile(b, src)
        if (!ra?.ok || !rb?.ok) return { pass: false, detail: `export failed: ${ra?.error || rb?.error || ''}` }
        const py = assemblyScript(
          [{ name: 'a', path: a }, { name: 'b', path: b }],
          [
            { name: 'A', part: 'a', m: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0] },
            { name: 'B', part: 'b', m: [1, 0, 0, 0, 1, 0, 0, 0, 1, 10, 0, 0] },
          ],
          null, true, true,
        )
        const r = await bridge.run(py, { title: 'selftest interference', publish: false, publishHint: false })
        return { pass: r?.ok === true && Array.isArray(r.interference) && r.interference.length > 0, detail: `${(r?.interference || []).length} overlapping pair(s)${r?.error ? ` ${r.error}` : ''}` }
      })
      await runCase('sheet.render', async () => {
        if (!caseDir) caseDir = await mkdtemp(join(tmpdir(), 'cad-selftest-'))
        const svg = join(caseDir, 'selftest.svg')
        const r = await sheetToolDef.execute({ code: 'import Part\nscene = Part.makeBox(10, 10, 10)\n', target: svg, size: 'A4', title: 'selftest' }, {})
        return { pass: r?.ok === true && existsSync(svg) && statSync(svg).size > 0, detail: `scale ${r?.scale ?? '?'}${r?.error ? ` ${r.error}` : ''}` }
      })
      await runCase('preview.render', async () => {
        if (!findBrowser()) return { pass: true, skipped: true, detail: 'no browser installed (no_browser is expected)' }
        if (!caseDir) caseDir = await mkdtemp(join(tmpdir(), 'cad-selftest-'))
        const svg = join(caseDir, 'selftest.svg')
        if (!existsSync(svg)) {
          const s = await sheetToolDef.execute({ code: 'import Part\nscene = Part.makeBox(10, 10, 10)\n', target: svg, size: 'A4', title: 'selftest' }, {})
          if (!s?.ok) return { pass: false, detail: `sheet failed: ${s?.error || ''}` }
        }
        const png = join(caseDir, 'selftest.png')
        const r = await rasterizeSvg(svg, png, 400)
        return { pass: r?.ok === true && existsSync(png) && statSync(png).size > 0, detail: `${r?.width}×${r?.height}${r?.error ? ` ${r.error}` : ''}` }
      })
      const failed = cases.filter((c) => !c.pass).length
      return { ok: failed === 0, version, workerPid, cases, failed }
    },
  })

  tool({
    name: 'cad_studio_legacy',
    description: 'Read the old dsh-cad document store (/app/.dsh-cad, op logs) that cad_studio_doc cannot see: action=list reports every document with its op mix and body count, action=show prints one document\'s op summary and body names. This is read-only; to bring an old model into CAD Studio, export it to STEP once (exports/ already holds the migrated ones) and assemble from the file.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'show'], description: 'list (default) or show.' },
        doc: { type: 'string', description: 'Document id or title (show only).' },
        dir: { type: 'string', description: 'Store directory (default /app/.dsh-cad).' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, documents: { type: 'number' } } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute: async ({ action, doc, dir: storeDir }) => {
      const root = typeof storeDir === 'string' && storeDir ? storeDir : '/app/.dsh-cad'
      const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'))
      const summarise = (entry) => {
        const ops = Array.isArray(entry.ops) ? entry.ops : []
        const kinds = {}
        for (const op of ops) kinds[op.kind] = (kinds[op.kind] || 0) + 1
        return { ops: ops.length, kinds, bodies: Array.isArray(entry.bodyNames) ? entry.bodyNames.length : 0 }
      }
      let index = { docs: [] }
      try { index = await readJson(join(root, 'index.json')) } catch {}
      const docs = Array.isArray(index.docs) ? index.docs : []
      const loaded = []
      for (const meta of docs) {
        try {
          const entry = await readJson(join(root, 'docs', `${meta.id}.json`))
          loaded.push({ id: meta.id, title: meta.title ?? '', updatedAt: meta.updatedAt ?? '', ...summarise(entry), entry })
        } catch {
          loaded.push({ id: meta.id, title: meta.title ?? '', updatedAt: meta.updatedAt ?? '', ops: 0, kinds: {}, bodies: 0, missing: true })
        }
      }
      const kind = String(action ?? 'list')
      if (kind === 'list') {
        return {
          ok: true,
          dir: root,
          documents: loaded.length,
          items: loaded.map((d) => ({ id: d.id, title: d.title, updatedAt: d.updatedAt, ops: d.ops, bodies: d.bodies, kinds: d.kinds, ...(d.missing ? { missing: true } : {}) })),
        }
      }
      if (kind === 'show') {
        const key = String(doc ?? '').trim()
        const hit = loaded.find((d) => d.id === key || d.title === key)
        if (!hit) return { ok: false, code: 'missing', error: `没有这个文档：${key}（可用 ${loaded.map((d) => d.title || d.id).join(', ') || '（无）'}）` }
        const ops = Array.isArray(hit.entry?.ops) ? hit.entry.ops : []
        // Newest bodies first: booleans target them by id, so this is the order
        // in which a replayer would resolve them.
        const tail = ops.slice(-12).map((op) => ({ kind: op.kind, bodyId: op.bodyId ?? op.target ?? '', name: op.name ?? '', prim: op.prim ?? '' }))
        return { ok: true, id: hit.id, title: hit.title, version: hit.entry?.version ?? null, ops: ops.length, kinds: hit.kinds, bodies: hit.entry?.bodyNames ?? [], tail }
      }
      return { ok: false, code: 'bad-input', error: `不支持的 action：${kind}（list / show）` }
    },
  })

  tool({
    name: 'cad_studio_undo',
    description: 'Undo the last change. scope=auto prefers the assembly stack (joint value, joint add/remove, explode factor), otherwise falls back to the model document stack; pass model for doc scope.',
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['auto', 'assembly', 'scene', 'doc'], description: 'default auto' },
        model: { type: 'string', description: 'document name, for doc scope' },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => [{ type: 'text', text: renderUndo(value) }] },
    async execute(args, exec) {
      const scope = typeof args.scope === 'string' ? args.scope : 'auto'
      const kind = scope === 'auto' ? undefined : scope
      const undone = await bridge.undoSession(kind)
      if (undone) return defined({ ok: true, scope: undone.kind, undone: undone.label, assembly: undone.assembly, scene: undone.scene, model: undone.model, remaining: bridge.sessionUndo.length, redo: bridge.sessionRedo.length })
      if (scope !== 'doc') return { ok: false, code: 'conflict', error: scope === 'assembly' ? '装配层没有可撤销的操作' : scope === 'scene' ? '场景列表没有可撤销的操作' : '没有可撤销的操作' }
      const target = typeof args.model === 'string' && args.model ? args.model : ''
      if (!target) return { ok: false, code: 'bad-input', error: '文档撤销需要 model 名称（可用 cad_studio_doc list 查看）' }
      try {
        const out = await runFeatureAction({ model: target, action: 'undo' }, modelsDirFor(exec))
        return { ok: out?.ok !== false, scope: 'doc', model: target, undone: 'doc', ...out }
      } catch (error) {
        return { ok: false, code: 'kernel_failed', error: `文档撤销失败：${String(error?.message ?? error)}（脚本模型请用 cad_studio_doc revert）` }
      }
    },
  })

  tool({
    name: 'cad_studio_redo',
    description: 'Redo the last undone change, same scopes as cad_studio_undo.',
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['auto', 'assembly', 'scene', 'doc'], description: 'default auto' },
        model: { type: 'string', description: 'document name, for doc scope' },
      },
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => [{ type: 'text', text: renderUndo(value) }] },
    async execute(args, exec) {
      const scope = typeof args.scope === 'string' ? args.scope : 'auto'
      const kindR = scope === 'auto' ? undefined : scope
      const redone = await bridge.redoSession(kindR)
      if (redone) return defined({ ok: true, scope: redone.kind, redone: redone.label, assembly: redone.assembly, scene: redone.scene, model: redone.model, remaining: bridge.sessionRedo.length, undo: bridge.sessionUndo.length })
      if (scope !== 'doc') return { ok: false, code: 'conflict', error: scope === 'assembly' ? '装配层没有可重做的操作' : '没有可重做的操作' }
      const target = typeof args.model === 'string' && args.model ? args.model : ''
      if (!target) return { ok: false, code: 'bad-input', error: '文档重做需要 model 名称' }
      try {
        const out = await runFeatureAction({ model: target, action: 'redo' }, modelsDirFor(exec))
        return { ok: out?.ok !== false, scope: 'doc', model: target, redone: 'doc', ...out }
      } catch (error) {
        return { ok: false, code: 'kernel_failed', error: `文档重做失败：${String(error?.message ?? error)}（脚本模型请用 cad_studio_doc revert）` }
      }
    },
  })

  tool({
    name: 'cad_studio_scene',
    description: 'Maintain the model list the panel shows (the persisted scene history): action=list / get / delete / rename / prune. Use delete to clear probe scenes that a measurement run left behind, and rename when a scene title is a file path or a part id.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'delete', 'rename', 'prune'], description: 'list (default) / get one row by id / delete / rename / prune (drop every row with no geometry).' },
        id: { type: 'string', description: 'Scene id, e.g. scene-12. Required for delete and rename.' },
        ids: { type: 'array', items: { type: 'string' }, description: 'Delete several rows at once (a refit can leave a dozen); same as calling delete once per id.' },
        title: { type: 'string', description: 'New title (rename only).' },
        keep: { type: 'integer', minimum: 0, description: 'prune only: keep the newest N scenes; older rows are removed too (omit = only drop rows with no geometry).' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, scenes: { type: 'number' } } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute: async ({ action, id, title, ids, keep }) => {
      const kind = String(action ?? 'list')
      // A fresh process starts with an empty in-memory list; the rows live in
      // state.json until the next publish hydrates them.
      await bridge.hydrateHistory()
      if (kind === 'list') {
        const rows = bridge.listSceneRows().map((r) => ({
          ...r,
          // A row with no triangles and no volume is a shell: it cannot be opened,
          // has nothing to relink, and only clutters the panel's model list.
          stale: (r.triangles ?? 0) === 0 && (r.volume ?? 0) === 0,
        }))
        return { ok: true, scenes: rows.length, latest: bridge.latest ? bridge.latest.id : '', stale: rows.filter((r) => r.stale).map((r) => r.id), items: rows }
      }
      if (kind === 'get') {
        const key = String(id ?? '').trim()
        if (!key) return { ok: false, code: 'bad-input', error: 'get 需要 id（例如 scene-12）' }
        let row = bridge.listSceneRows().find((r) => r.id === key)
        // Recovery path (#51): a row missing from the in-memory list but present
        // in its payload file is still a real scene — serve it rather than lie.
        if (!row) row = await bridge.sceneRowFromDisk(key)
        if (!row) return { ok: false, code: 'missing', error: `没有 ${key} 这条记录` }
        return { ok: true, scene: { ...row, stale: (row.triangles ?? 0) === 0 && (row.volume ?? 0) === 0 } }
      }
      if (kind === 'delete') {
        // One id keeps the old return shape ({removed: 'scene-3'}) so existing
        // callers and scripts do not have to learn a new one.
        if (!Array.isArray(ids) || !ids.length) return bridge.removeScene(id)
        const list = ids.map(String)
        const removed = []
        const failed = []
        for (const key of list) {
          if (!key) continue
          try { await bridge.removeScene(key); removed.push(key) } catch (err) { failed.push({ id: key, error: String(err?.message ?? err) }) }
        }
        return { ok: failed.length === 0, removed, failed, scenes: bridge.history.length, latest: bridge.latest ? bridge.latest.id : '' }
      }
      if (kind === 'prune') {
        const rows = bridge.listSceneRows()
        const doomed = rows.filter((r) => (r.triangles ?? 0) === 0 && (r.volume ?? 0) === 0).map((r) => r.id)
        // #66 item 5: `keep: N` keeps only the newest N non-empty rows; the rest
        // are pruned as well. Without it, prune stays "drop empty rows only".
        if (Number.isInteger(keep) && keep >= 0) {
          const keepIds = new Set([...rows]
            .filter((r) => !doomed.includes(r.id))
            .sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')))
            .slice(0, keep)
            .map((r) => r.id))
          for (const r of rows) if (!keepIds.has(r.id) && !doomed.includes(r.id)) doomed.push(r.id)
        }
        const removed = []
        for (const key of doomed) { try { await bridge.removeScene(key); removed.push(key) } catch { /* keep going: one bad row must not block the rest */ } }
        return { ok: true, removed, scenes: bridge.history.length, latest: bridge.latest ? bridge.latest.id : '' }
      }
      if (kind === 'rename') return bridge.renameScene(id, title)
      return { ok: false, code: 'bad-input', error: `不支持的 action：${kind}（list / get / delete / rename / prune）`, allowed: ['list', 'get', 'delete', 'rename', 'prune'] }
    },
  })

  tool({
    name: 'cad_studio_doctor',
    description: 'Environment self-check for CAD Studio: reports every prerequisite (FreeCAD/OCCT kernel, optional POV-Ray renderer, data directory, disk space, model directory) with what is wrong, what to do about it, and which capabilities are currently available. When something is missing, the result also carries installGuide — ask the user whether to install it. Run this before blaming a modelling failure on the model.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (args, value) => [{ type: 'text', text: renderDoctor(value) }] },
    execute: async () => {
      const diag = diagnose(bridge, bridge.getConfig())
      const st = bridge.status()
      const guide = installGuideFor(bridge)
      return {
        ready: diag.ready,
        kernel: diag.kernel.available ? [diag.kernel.binary, diag.kernel.version].filter(Boolean).join(' · ') : '',
        checks: diag.checks.map((c) => `${c.ok ? 'ok' : (c.required ? 'FAIL' : 'warn')} ${c.label}: ${c.detail}${c.fix ? ` — ${c.fix}` : ''}`),
        capabilities: diag.capabilities,
        // #66 item 6: the worker is a single serial process; show what is
        // running and how long it has been running so a queued call is visible.
        queue: st.queue,
        running: st.running,
        runningTool: st.runningTool,
        runningSession: st.runningSession,
        elapsedMs: st.elapsedMs,
        schemaVersion: st.schemaVersion,
        stateLegacy: st.stateLegacy,
        ...(guide ? { installGuide: guide } : {}),
      }
    },
  })

  tool({
    name: 'cad_studio_setup',
    description: 'Check whether freecadcmd (required kernel) or the optional povray renderer is installed, and when missing install it through the system package manager (apt/dnf/pacman/brew on Linux/macOS, winget/choco on Windows; POV-Ray has verified packages on apt/dnf/pacman/brew only). action=check reports binary, version, package manager, exact command and, when missing, installGuide with steps and a user prompt to ask about installing; action=install starts the installer in the background and returns at once (needs root on apt); action=status reports progress and the tail of the installer output. component defaults to freecad; pass "povray" for the optional ray-traced renderer.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['check', 'install', 'status'], description: 'check (default), install (starts a background install and returns at once), or status (progress of that install).' },
        component: { type: 'string', enum: ['freecad', 'povray'], description: 'Which component: "freecad" (default, required kernel) or "povray" (optional ray-traced renderer used by renderer:"povray").' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          component: { type: 'string' },
          available: { type: 'boolean' },
          binary: { type: 'string' },
          version: { type: 'string' },
          packageManager: { type: 'string' },
          command: { type: 'string' },
          canInstall: { type: 'boolean' },
          reason: { type: 'string' },
          installed: { type: 'boolean' },
          alreadyInstalled: { type: 'boolean' },
          log: { type: 'string' },
          installGuide: { type: 'object' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute: async (args) => {
      const component = args.component || 'freecad'
      const status = component === 'povray' ? povrayStatus() : setupStatus(bridge)
      const guide = status.available ? null : installGuideFor(bridge, { components: [component] })
      if ((args.action || 'check') === 'install') {
        const out = startInstall(bridge, { component })
        const clean = { ...out, component }
        for (const key of ['log', 'reason', 'source']) if (!clean[key]) delete clean[key]
        clean.installed = Boolean(clean.available) && !clean.alreadyInstalled
        if (guide && !clean.installGuide) clean.installGuide = guide
        return clean
      }
      const clean = { ...status, component }
      for (const key of ['source']) if (!clean[key]) delete clean[key]
      if (!clean.reason) delete clean.reason
      if (guide) clean.installGuide = guide
      return clean
    },
  })

  tool({
    name: 'cad_studio_run',
    description: 'Run a FreeCAD Python script in freecadcmd headless. Bind the shape to show to a variable named `scene` (e.g. `scene = Part.makeBox(80,40,10)`) — it is tessellated and published to the CAD Studio panel; the result reports sceneId and published. Put extra data in the `__out` dict (or `__out["scene"]` for full control of parts/instances/colors). Measurement/verification scripts should pass publish:false — otherwise every probe becomes a row in the model list. Pass `script` instead of `code` to run a .py file (workspace-relative or absolute): it runs with cwd = the script directory (relative paths resolve there; the result reports `script` and `cwd`), its sibling modules and `sys`/`os` are importable, and `__name__` is "__main__".',
    parameters: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'FreeCAD Python source. Import Part/Import yourself; helpers describe(path)/_mesh(shape) are preloaded.' },
        script: { type: 'string', description: 'Path to a FreeCAD Python script file (workspace-relative or absolute). Runs the file with cwd = its directory (relative paths resolve there; result reports `script` and `cwd`); sibling .py modules and `sys`/`os` are importable, and `__name__` is "__main__". Use either script or code, not both.' },
        title: { type: 'string', description: 'Panel title for the published scene.' },
        publish: { type: 'boolean', description: 'Publish the bound shape as a panel scene (default true). Pass false for a probe that only measures.' },
        check: {
          type: 'array',
          items: { type: 'string' },
          description: 'Files the script wrote: each is re-read after the run and reported as {path, exists, bytes, solids, volume, valid}. A 1.6 KB STEP shell shows up here as valid:false instead of passing silently.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, sceneId: { type: 'string' }, stderr: { type: 'string' } } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute: async (args, exec) => {
      const files = Array.isArray(args.check) ? args.check.filter((x) => typeof x === 'string' && x) : []
      const workspaceDir = sessionWorkspace(exec)
      let source = typeof args.code === 'string' ? args.code : ''
      let scriptFile = null
      let scriptDir = null
      if (typeof args.script === 'string' && args.script.trim()) {
        if (source.trim()) return { ok: false, code: 'bad-input', error: 'script 和 code 二选一：不要同时给' }
        const want = args.script.trim()
        const abs = want.startsWith('/') || /^[A-Za-z]:[\\/]/.test(want) || want.startsWith('\\\\')
        const resolved = abs ? want : join(workspaceDir || process.cwd(), want)
        if (!existsSync(resolved)) return { ok: false, code: 'file_missing', error: `没有这个脚本：${want}`, candidates: fileCandidates(resolved) }
        try {
          source = readFileSync(resolved, 'utf8')
        } catch (error) {
          return { ok: false, code: 'file_missing', error: `读不了脚本 ${resolved}：${error?.message ?? error}` }
        }
        scriptFile = resolved
        scriptDir = dirname(resolved)
      } else if (!source.trim()) {
        return { ok: false, code: 'bad-input', error: 'run 需要 code（内联 Python）或 script（脚本文件路径）' }
      }
      const guard = files.length
        ? `
# Re-read what the script wrote: FreeCAD's Part.export on a compound can emit a
# 1.6 KB STEP that parses back as a null shape, and the call still returns ok.
import os as _os
_checks = []
for _p in ${JSON.stringify(files)}:
    _e = {"path": _p, "exists": _os.path.isfile(_p)}
    if _e["exists"]:
        _e["bytes"] = _os.path.getsize(_p)
        try:
            if _p.lower().rsplit(".", 1)[-1] in ("step", "stp", "brep", "iges", "igs"):
                _s = Part.Shape()
                _s.read(_p)
                _e["solids"] = len(_s.Solids)
                _e["volume"] = round(float(_s.Volume), 3)
                _e["valid"] = bool(_s.Solids) and float(_s.Volume) > 0.0
            else:
                _e["valid"] = _e["bytes"] > 200
        except Exception as _err:
            _e["valid"] = False
            _e["error"] = str(_err)
    else:
        _e["valid"] = False
    _checks.append(_e)
__out = dict(globals().get("__out") or {})
__out["files"] = _checks
`
        : ''
      // #46 item 46.3: an allowlist, not a blacklist. The tool advertises a
      // modelling sandbox; a bare `import subprocess` turns it into a shell and
      // the panel copy runs on the same box as the agent. Deny by default, name
      // what is allowed, and catch the __import__/importlib escape hatch too.
      const RUN_IMPORTS = new Set(['Part', 'Import', 'Mesh', 'MeshPart', 'FreeCAD', 'Draft',
        'Sketcher', 'PartDesign', 'math', 'json', 'statistics', 'itertools', 'functools',
        'datetime', 're', 'collections', 'copy'])
      const importFind = []
      const importRe = /^[ \t]*(?:from[ \t]+([A-Za-z_][\w.]*)[ \t]+import|import[ \t]+([^\n]+))/gm
      // Script mode runs a workspace .py file: besides the inline allowlist it
      // may import sys/os and sibling modules from the script (or workspace)
      // directory. Inline code keeps the strict list.
      const SCRIPT_IMPORTS = new Set(['sys', 'os', 'pathlib', 'shutil', 'glob', 'time', 'traceback', 'tempfile', 'typing', 'dataclasses', 'enum', 'string', 'io'])
      const allowedTop = (top) => {
        if (RUN_IMPORTS.has(top)) return true
        if (!scriptFile) return false
        if (SCRIPT_IMPORTS.has(top)) return true
        for (const dir of [scriptDir, workspaceDir].filter(Boolean)) {
          try {
            if (existsSync(join(dir, `${top}.py`)) || existsSync(join(dir, top))) return true
          } catch {}
        }
        return false
      }
      let im
      while ((im = importRe.exec(source))) {
        if (im[1]) {
          const top = im[1].split('.')[0]
          if (!allowedTop(top)) importFind.push(im[1])
        } else {
          for (const mod of im[2].split(',').map((x) => x.trim().split(/\s+as\s+/)[0]).filter(Boolean)) {
            const top = mod.split('.')[0]
            if (!allowedTop(top)) importFind.push(mod)
          }
        }
      }
      if (importFind.length) {
        return { ok: false, code: 'bad-input', error: `run 只允许这些模块：${[...RUN_IMPORTS].join(', ')}${scriptFile ? '（脚本模式另允许 sys/os 与脚本目录里的 .py 模块）' : ''}。被拒：${[...new Set(importFind)].join(', ')}（FreeCAD 写文件用 Part.export([shape], path)；Import/Export 模块在 headless 下不落盘；要跑 shell 请用 bash）` }
      }
      if (/__import__\s*\(|importlib/.test(source)) {
        return { ok: false, code: 'bad-input', error: 'run 不允许 __import__/importlib 动态导入：白名单只对 import 语句生效，动态导入会绕过它' }
      }
      let wrapped
      let scriptCwd = null
      if (scriptFile) {
        // #73: the worker inherits the DSH process cwd (the install dir), so a
        // script's relative paths would land in the host's lib/. Run scripts in
        // their own directory instead; the inline mode keeps the old cwd.
        scriptCwd = scriptDir || workspaceDir || process.cwd()
        wrapped = `${PRELUDE}
__name__ = "__main__"
__file__ = ${JSON.stringify(scriptFile)}
import os as __cad_os
__cad_os.chdir(${JSON.stringify(scriptCwd)})
import sys as __cad_sys
for __cad_dir in ${JSON.stringify([scriptDir, workspaceDir].filter(Boolean))}:
    if __cad_dir and __cad_dir not in __cad_sys.path:
        __cad_sys.path.insert(0, __cad_dir)
${source}
${guard}`
      } else {
        wrapped = `${PRELUDE}\n${source}\n${guard}`
      }
      const out = await bridge.run(wrapped, {
        title: args.title,
        publish: args.publish !== false,
      })
      if (out && typeof out === 'object') {
        if (args.publish === false) {
          // The script may still have bound `scene`; make the contract explicit.
          out.published = false
        }
        if (scriptFile) {
          out.script = scriptFile
          out.cwd = scriptCwd
        }
      }
      return out
    },
  })

  tool({
    name: 'cad_studio_open',
    description: 'Open a STEP/STP/BREP/FCStd file, report its geometry, and publish it to the CAD Studio panel.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Absolute path of the model file.' } },
      required: ['path'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, sceneId: { type: 'string' }, volume: { type: 'number' }, triangles: { type: 'number' } } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute: async (args) => openPath(args.path),
  })

  // ---- Artifact tools (export / drawing / measure / assembly) -------------

  const extOf = (p) => (/\.[A-Za-z0-9]+$/.exec(p ?? '')?.[0].slice(1).toLowerCase() ?? '')

  /** Python lines that leave the source shapes in `_shapes`. */
  const shapesFrom = ({ source, code }) => {
    if (source) {
      if (extOf(source) === 'stl') {
        return `import Mesh, MeshPart
_mesh = Mesh.Mesh(${JSON.stringify(source)})
_shapes = [Part.Shape().makeShapeFromMesh(_mesh.Topology, 0.05)]
`
      }
      return `_src = Part.Shape()
_src.read(${JSON.stringify(source)})
_shapes = [_src]
`
    }
    return `${code}
_shapes = []
for _name in ("export_shapes", "shapes"):
    _v = globals().get(_name)
    if isinstance(_v, (list, tuple)) and _v:
        _shapes = list(_v)
        break
if not _shapes:
    for _name in ("scene", "shape", "result", "part"):
        _c = globals().get(_name)
        if _c is not None and hasattr(_c, "tessellate"):
            _shapes = [_c]
            break
`
  }

  // Tools that take (source | code) also accept `model`: the geometry already
  // lives in a saved document, and making callers rebuild it from a file path is
  // how the same shape ends up described twice.
  // An assembly is geometry the kernel must not re-derive from a file path by
  // hand: its instances carry solved joint/mate poses, and a caller who copies
  // those numbers into `code` gets a silently wrong compound (issue #6).
  const assemblyShapes = (record) => {
    if (!record.spec) {
      return { error: `${record.id} 没有记录来源文件（0.24 之前建的装配）；用 cad_studio_deps {action:'rebuild', assembly:'${record.id}', parts:[{name,path},…]} 补记一次`, code: 'assembly_incomplete' }
    }
    const byName = new Map(record.spec.parts.map((part) => [part.name, part]))
    const items = assembleScene(record).instances.map((inst) => {
      const file = byName.get(inst.part)
      return { name: inst.name, part: inst.part, path: file?.path ?? '', rot: inst.rot, translate: inst.translate }
    })
    const py = pyScript('assembly.py', '', [
  'import Part, FreeCAD, json as _json',
  `_ITEMS = _json.loads(${JSON.stringify(JSON.stringify(items))})`,
])
    return {
      py,
      meta: { assembly: record.id, title: record.title, instances: items.length, parts: record.spec.parts.length },
    }
  }

  // `model=` may name a document or an assembly, and `assembly=` names the
  // latter explicitly. Both resolve to a python prelude that binds `_shapes`.
  const srcFrom = async ({ source, code, model, assembly }) => {
    const provided = [source, code, model, assembly].filter((v) => (typeof v === 'string' ? v.trim() !== '' : v != null && v !== ''))
    if (provided.length > 1) return { error: '只能给一个几何来源（source / model / assembly / code 四选一）', code: 'bad-input' }
    if (typeof source === 'string' && source.trim() && !existsSync(source)) {
      return { error: `没有这个文件：${source}`, code: 'file_missing', candidates: fileCandidates(source) }
    }
    const explicit = String(assembly ?? '').trim()
    const looksLikeAssembly = typeof model === 'string' && /^asm-\d+$/i.test(model.trim())
    if (explicit || looksLikeAssembly) {
      const want = explicit || model.trim()
      // After a restart assemblies are lazy; sheet/export/check named an
      // assembly before anything hydrated it and got assembly_not_found
      // (issue #56 item 2) even though the record is on disk.
      await bridge.hydrateAssemblies()
      let record
      try {
        record = findAssembly(want)
      } catch (error) {
        // findAssembly() throws its human message; keep the same text but tag
        // it so prompts/tests can branch without matching Chinese (#42), and
        // forward its machine-readable extras (available[]).
        return { error: String(error?.message ?? error), code: 'assembly_not_found', ...(error?.extra ?? {}) }
      }
      if (!record) return { error: `没有这个装配：${want}`, code: 'assembly_not_found', available: [...bridge.assemblies.keys()] }
      if (record.incomplete) {
        const d = record.incompleteDetail ?? {}
        return {
          error: `装配 ${record.id} 上次重建不完整（${d.wanted ?? '?'} → ${d.placed ?? '?'} 个实例），不能导出半成品；先用 cad_studio_assembly {assembly:"${record.id}"} 重建补齐`,
          code: 'assembly_incomplete',
        }
      }
      return assemblyShapes(record)
    }
    if (typeof model === 'string' && model) {
      const doc = await modelShapes(model)
      if (doc) return { py: doc }
      // A title is an acceptable name too, but only when it is unambiguous.
      try {
        await bridge.hydrateAssemblies()
        const record = findAssembly(model)
        if (record) return assemblyShapes(record)
      } catch {}
      // A named one-shot build publishes a scene keyed `model:<name>` but has no
      // document. Replay the ops it stored instead of claiming no model was
      // passed at all (issue #39).
      const key = `model:${model}`
      const row = bridge.history.find((h) => h.docKey === key)
      if (row) {
        let payload = null
        try { payload = JSON.parse(await readFile(join(FreeCadBridge.dataDir, 'scenes', `${row.id}.json`), 'utf8')) } catch {}
        const ops = payload?.buildOps?.ops
        if (Array.isArray(ops) && ops.length) {
          // Same bridge modelShapes() does: a document binds `scene`, while the
          // sheet/section/measure preludes read `_shapes`.
          const head = featuresScript(ops, null, { sketches: payload.buildOps?.sketches ?? {} })
          return { py: `${head}
_shapes = []
for _n in ("scene", "_shape", "shape", "result"):
    _cand = globals().get(_n)
    if _cand is not None and hasattr(_cand, "tessellate"):
        _shapes = [_cand]
        break
` }
        }
        return { error: `「${model}」是 cad_studio_build 生成的场景模型（${row.id}），没有留下可重放的参数；用 source= 指向它导出的文件，或改用 cad_studio_doc 建可编辑的文档模型`, code: 'scene_model' }
      }
      return { error: `没有这个模型、装配或场景模型：${model}（用 cad_studio_doc list 看文档，cad_studio_scene list 看场景，cad_studio_deps list 看装配）`, code: 'missing' }
    }
    const py = shapesFrom({ source, code })
    return py ? { py } : null
  }

  // Machine-readable failure: the message is for the model, `code` is for the
  // prompt/tests (issue #42 asked for doc_not_found/scene_model/file_missing…).
  const failFrom = (srcInfo) => {
    const { error, code, hint, ...extra } = srcInfo
    return fail(code ?? 'kernel_failed', error, hint, extra)
  }

  const writeShapeFile = (target, src, opts = {}) => {
    const minVolume = Number.isFinite(opts.minVolume) && opts.minVolume > 0 ? Number(opts.minVolume) : 0
    const alsoStl = Boolean(opts.alsoStl)
    // Coplanar seams survive a chain of fuse/cut: the solid is right, the face
    // count (and the STEP size) is 3-6x too big. removeSplitter merges them.
    const unify = opts.unify !== false
    const py = pyScript('export.py', src, [
  `__target = ${JSON.stringify(target)}`,
  `__minv = ${minVolume}`,
  `__unify = ${unify ? 'True' : 'False'}`,
  `__also = ${alsoStl ? 'True' : 'False'}`,
])
    return bridge.run(py, { title: `export → ${target}`, publish: false, publishHint: false })
  }

  tool({
    name: 'cad_studio_export',
    description: 'Export geometry to STEP/STP/BREP/IGES/STL. Give either `source` (an existing model file) or `code` (FreeCAD Python that binds `scene` or `export_shapes`).',
    parameters: {
      type: 'object',
      properties: {

        ...GEOM_SOURCE_PROPS,
        target: { type: 'string', description: 'Absolute output path; the extension picks the format (.step/.stp/.brep/.iges/.igs/.stl).' },
        overwrite: { type: 'boolean', description: 'Overwrite the target if it already exists (default false: an existing file is a conflict).' },
        minVolume: { type: 'number', description: 'Drop solids smaller than this (mm³). Use it to keep round wires and dust out of a print file; the return says how many were filtered.' },
        alsoStl: { type: 'boolean', description: 'Also write an STL next to the target (a light file for viewers that do not read STEP). Works for every input path, including model=; the return carries stl.{path,bytes,facets}, or warnings when the sidecar could not be written.' },
        check: { type: 'array', items: { type: 'string' }, description: 'Paths to read back after writing (e.g. the file you just exported): each gets {exists, bytes, solids, faces, shells, volume, valid}. A file that opens but is invalid is the failure this catches.' },
        unify: { type: 'boolean', description: 'Merge coplanar seams left by fuse/cut before writing (default true). A boolean chain can leave 174 faces where 64 is right; volume is identical either way, so only faces/bytes show it. Pass false to keep the raw topology.' },
      },
      required: ['target'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, path: { type: 'string' }, bytes: { type: 'number' } } },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    execute: async ({ target, source, code, model, assembly, minVolume, alsoStl, unify, check, overwrite }) => {
      if (!target || extOf(target) === '') {
        return { ok: false, code: 'bad-input', error: `target 需要带扩展名（${SUPPORTED_FILE_EXTS.map((e) => `.${e}`).join(' / ')}）` }
      }
      // The writer only knows these formats; rejecting an unknown extension
      // here turns "unsupported export format" into the closed `unsupported`
      // code instead of a kernel_failed traceback (#64 item 1).
      if (!SUPPORTED_FILE_EXTS.includes(extOf(target))) {
        return fail('unsupported', `不支持的导出格式：.${extOf(target)}`, SUPPORTED_HINT, { allowed: SUPPORTED_FILE_EXTS.map((e) => `.${e}`) })
      }
      if (existsSync(target) && overwrite !== true) {
        return fail('conflict', `目标文件已存在：${target}`, '加 overwrite:true 覆盖，或换一个 target', { candidates: [target] })
      }
      if (alsoStl) {
        const side = target.replace(/\.[^./\\]+$/, '.stl')
        if (side !== target && existsSync(side) && overwrite !== true) {
          return fail('conflict', `目标文件已存在：${side}`, '加 overwrite:true 覆盖，或换一个 target', { candidates: [side] })
        }
      }
      const givenSources = [source, code, model, assembly].filter((v) => typeof v === 'string' && v.trim() !== '')
      if (givenSources.length > 1) return { ok: false, code: 'bad-input', error: '只能给一个几何来源（source / model / assembly / code 四选一）' }
      const docFile = typeof model === 'string' && model
        ? bridge.modelsCandidates().map((d) => join(d, `${model}.json`)).find((f) => existsSync(f))
        : ''
      if (docFile && !assembly) {
        const dirs = bridge.modelsCandidates()
        const dir = dirs.find((d) => existsSync(join(d, `${model}.json`))) || dirs[0]
        const doc = await readModel(model, dir)
        bridge.noteModelsDir(dir)
        const exported = await exportModelStep(doc, target, { unify, alsoStl })
        return { ...exported, source: `model:${model}` }
      }
      const srcInfo = await srcFrom({ source, code, model, assembly })
      if (!srcInfo) return { ok: false, code: 'bad-input', error: 'pass either source (a model file), model (a saved document), assembly or code (FreeCAD Python)' }
      if (srcInfo.error) return failFrom(srcInfo)
      const src = srcInfo.py
      if (!src) return { ok: false, code: 'bad-input', error: 'pass either source (a model file) or code (FreeCAD Python)' }
      const out = await writeShapeFile(target, src, { minVolume, alsoStl, unify })
      // Keep the two numbers apart on purpose: `volume` is what was written,
      // `sourceVolume` is what the input held. Mixing them is how a batch export
      // gets mistaken for the part it produced.
      const result = { ...out, source: typeof source === 'string' ? source : '' }
      if (srcInfo.meta) { result.assembly = srcInfo.meta.assembly; result.instances = srcInfo.meta.instances; result.parts = srcInfo.meta.parts }
      // A written file is a claim: read it back so "exported" means "opens, has
      // solids and is valid", not "the write returned 0".
      const probes = Array.isArray(check) ? check.filter((x) => typeof x === 'string' && x.trim()) : []
      if (probes.length) {
        result.check = []
        for (const file of probes) {
          const back = await bridge.run(pyScript('describe.py', '', [
  'import os, Part',
  `_p = ${JSON.stringify(String(file))}`,
]), { title: 'read back', publish: false, publishHint: false })
          result.check.push(back.ok
            ? { path: back.path, exists: back.exists === true, bytes: back.bytes ?? 0, solids: back.solids ?? 0, faces: back.faces ?? 0, shells: back.shells ?? 0, volume: back.volume ?? 0, valid: back.valid === true }
            : { path: String(file), exists: true, error: back.error ?? 'read back failed', valid: false })
        }
      }
      return result
    },
  })

  const sheetToolDef = {
    name: 'cad_studio_sheet',
    description: 'Write a drawing sheet you can hand to a shop: sheet frame, title block, arranged HLR views (first- or third-angle), overall dimensions in mm, SVG (and optional DXF). Views are oriented to the usual convention (front = width x height, top = width x depth, right = depth x height) by measuring the projection basis instead of assuming it.',
    parameters: {
      type: 'object',
      properties: {

        ...GEOM_SOURCE_PROPS,
        ...SHEET_OPTION_PROPS,
        target: { type: 'string', description: 'Absolute .svg output path.' },
        overwrite: { type: 'boolean', description: 'Overwrite the target if it already exists (default false: an existing file is a conflict).' },
      },
      required: ['target'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, path: { type: 'string' }, scale: { type: 'number' } } },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    execute: async ({ target, source, code, model, assembly, size, projection, views, scale, title, number, material, frame, dims, dxf, bom, materials, holes, overwrite }) => {
      if (!target || extOf(target) !== 'svg') return { ok: false, code: 'bad-input', error: 'target must be a .svg path' }
      if (existsSync(target) && overwrite !== true) return fail('conflict', `目标文件已存在：${target}`, '加 overwrite:true 覆盖，或换一个 target', { candidates: [target] })
      if (dxf) {
        const side = target.replace(/\.svg$/i, '.dxf')
        if (existsSync(side) && overwrite !== true) return fail('conflict', `目标文件已存在：${side}`, '加 overwrite:true 覆盖，或换一个 target', { candidates: [side] })
      }
      const srcInfo = await srcFrom({ source, code, model, assembly })
      if (!srcInfo) return { ok: false, code: 'bad-input', error: 'pass either source (a model file), model (a saved document), assembly or code (FreeCAD Python)' }
      if (srcInfo.error) return failFrom(srcInfo)
      const src = srcInfo.py
      const wanted = Array.isArray(views) && views.length ? views : ['front', 'top', 'right']
      const matMap = materials && typeof materials === 'object' ? materials : {}
      // Title block fallback: the drawn thing's name, not the output file's
      // temp name (issue #56 item 3).
      const titleText = typeof title === 'string' && title.trim()
        ? title
        : (srcInfo.meta?.title
          || (typeof model === 'string' && model ? model : '')
          || (typeof assembly === 'string' && assembly ? assembly : '')
          || (typeof source === 'string' && source ? basename(source).replace(/\.[^.]+$/, '') : ''))
      const py = pyScript('sheet.py', src, [
  `__mat = ${JSON.stringify(JSON.stringify(matMap))}`,
  `__size = ${JSON.stringify(String(size || 'A3').toUpperCase())}`,
  `__wanted = ${JSON.stringify(wanted)}`,
  `__frame = ${frame === false ? 'False' : 'True'}`,
  `__projection = ${JSON.stringify(String(projection || 'first').toLowerCase())}`,
  `__scale = ${Number.isFinite(scale) && Number(scale) > 0 ? Number(scale) : 0}`,
  `__dims = ${dims === false ? 'False' : 'True'}`,
  `__dimsDefault = ${dims === undefined ? 'True' : 'False'}`,
  `__bom = ${bom === false ? 'False' : 'True'}`,
  `__holes = ${holes === false ? 'False' : 'True'}`,
  `__titleText = ${JSON.stringify(titleText)}`,
  `__target = ${JSON.stringify(target)}`,
  `__number = ${JSON.stringify(typeof number === 'string' ? number : '')}`,
  `__material = ${JSON.stringify(typeof material === 'string' ? material : '')}`,
])
      const out = await bridge.run(py, { title: `sheet → ${target}`, publish: false, publishHint: false })
      if (out && out.ok && dxf) {
        const side = target.replace(/\.svg$/i, '.dxf')
        const py2 = pyScript('sheet_dxf.py', src, [
  `__side = ${JSON.stringify(side)}`,
])
        const d = await bridge.run(py2, { title: `sheet dxf → ${side}`, publish: false, publishHint: false })
        if (d && d.ok) out.dxf = { path: d.path, bytes: d.bytes }
      }
      if (out && out.ok && Object.keys(matMap).length) {
        // materials is keyed by the part name in the BOM; a Chinese label that
        // matches nothing used to be dropped without a word (issue #49).
        const known = new Set((out.bom || []).map((r) => String(r?.name ?? r?.part ?? '')))
        const unknown = Object.keys(matMap).filter((k) => !known.has(k))
        if (unknown.length) {
          const w = `materials 里这些名字没进 BOM：${unknown.join('、')}（键必须是 BOM 里的零件名，装配实例名不算）`
          out.warn = out.warn ? `${out.warn}；${w}` : w
        }
      }
      return out
    },
  }
  tool(sheetToolDef)

  tool({
    name: 'cad_studio_measure',
    description: 'Measure a model: volume, surface area, bounding box, centroid, face/edge counts, and optionally the distance between two points.',
    parameters: {
      type: 'object',
      properties: {

        ...GEOM_SOURCE_PROPS,
        from: { type: 'array', items: { type: 'number' }, description: 'First point [x,y,z] for a distance measurement.' },
        to: { type: 'array', items: { type: 'number' }, description: 'Second point [x,y,z].' },
        density: { type: 'number', description: 'Material density in g/cm3 (e.g. 2.70 aluminium, 1.24 PLA, 7.85 steel) — adds mass in grams.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: {
        ok: { type: 'boolean' }, volume: { type: 'number' }, area: { type: 'number' },
        bounds: { type: 'object', properties: { x: { type: 'array', items: { type: 'number' } }, y: { type: 'array', items: { type: 'number' } }, z: { type: 'array', items: { type: 'number' } } } },
        size: { type: 'array', items: { type: 'number' } }, centroid: { type: 'array', items: { type: 'number' } },
        faces: { type: 'number' }, edges: { type: 'number' },
        density_g_cm3: { type: 'number' }, mass_g: { type: 'number' }, distance: { type: 'number' },
      } },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    execute: async ({ source, code, model, assembly, from, to, density }) => {
      if (!source && !code && !model && !assembly) return { ok: false, code: 'bad-input', error: 'pass source (a model file), model (a saved document), assembly or code (FreeCAD Python)' }
      const srcInfo = await srcFrom({ source, code, model, assembly })
      if (!srcInfo) return { ok: false, code: 'bad-input', error: 'pass either source (a model file), model (a saved document), assembly or code (FreeCAD Python)' }
      if (srcInfo.error) return failFrom(srcInfo)
      const src = srcInfo.py
      const pair = Array.isArray(from) && Array.isArray(to) && from.length === 3 && to.length === 3
      const py = pyScript('measure.py', src, [
  `__rho = ${Number.isFinite(density) ? density : 0}`,
  `__pair = ${pair ? 'True' : 'False'}`,
  `__from = ${pair ? JSON.stringify(from) : 'None'}`,
  `__to = ${pair ? JSON.stringify(to) : 'None'}`,
])
      return bridge.run(py, { title: 'measure', publish: false, publishHint: false })
    },
  })

  tool({
    name: 'cad_studio_check',
    description: 'Check a model before you export or print it: is it a valid solid, is every shell closed, how many solids/shells/faces, volume per solid, and a plain-language list of problems (零体积 / 外壳未闭合 / 几何无效 / 没有实体). Run this instead of trusting a file size.',
    parameters: {
      type: 'object',
      properties: {

        ...GEOM_SOURCE_PROPS,
        minVolume: { type: 'number', description: 'Flag solids below this volume in mm3 as suspicious (default 0.001).' },
        minWall: { type: 'number', description: 'Opt-in thin-wall check (mm): flag parallel planar faces closer than this (default 0 = off). A 0.4 mm wall prints as a gap, not a wall.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: {
        ok: { type: 'boolean' }, checked: { type: 'number' }, volume: { type: 'number' },
        problems: { type: 'array', items: { type: 'string' } },
        solids: { type: 'array', items: { type: 'object', properties: {
          index: { type: 'number' }, type: { type: 'string' }, nonManifoldEdges: { type: 'number' },
          boundaryEdges: { type: 'number' }, volume: { type: 'number' }, area: { type: 'number' },
          solids: { type: 'number' }, shells: { type: 'number' }, faces: { type: 'number' }, edges: { type: 'number' },
          valid: { type: 'boolean' }, closed: { type: 'boolean' }, thinWalls: { type: 'array', items: { type: 'number' } },
        } } },
      } },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    execute: async ({ source, code, model, assembly, minVolume, minWall }) => {
      if (!source && !code && !model && !assembly) return { ok: false, code: 'bad-input', error: 'pass source (a model file), model (a saved document), assembly or code (FreeCAD Python)' }
      const floor = Number.isFinite(minVolume) ? Number(minVolume) : 0.001
      const wall = Number.isFinite(minWall) && Number(minWall) > 0 ? Number(minWall) : 0
      const srcInfo = await srcFrom({ source, code, model, assembly })
      if (!srcInfo) return { ok: false, code: 'bad-input', error: 'pass either source (a model file), model (a saved document), assembly or code (FreeCAD Python)' }
      if (srcInfo.error) return failFrom(srcInfo)
      const src = srcInfo.py
      // The "没有实体" message used to always say 文件 even when the caller
      // passed code= or an assembly; name what was actually inspected (#64).
      const label = String(source ?? '').trim() ? `文件 ${source}`
        : String(model ?? '').trim() ? `模型「${model}」`
        : String(assembly ?? '').trim() ? `装配「${assembly}」`
        : 'code'
      // Volume 0 with ShapeType "Solid" is a real failure mode on this kernel
      // (lofting two faces, revolving about an axis perpendicular to the profile),
      // so a file that opens and has faces can still be unprintable. Say it here.
      const py = pyScript('check.py', src, [
  `__wall = ${JSON.stringify(wall)}`,
  `__floor = ${JSON.stringify(floor)}`,
  `__label = ${JSON.stringify(label)}`,
])
      const out = await bridge.run(py, { title: 'check', publish: false, publishHint: false })
      // No shape at all is the caller's code's problem, not a kernel failure
      // (#68 item 2): keep the machine-readable code and surface the problems.
      if (out && out.ok === false) {
        if (!out.hint && Array.isArray(out.problems) && out.problems.length) out.hint = out.problems.slice(0, 3).join('；')
        if (out.checked === 0 && Array.isArray(out.problems) && out.problems.some((p) => /没有实体/.test(String(p))) && (!out.code || out.code === 'kernel_failed')) out.code = 'bad-input'
      }
      return out
    },
  })

  tool({
    name: 'cad_studio_unfold',
    description: 'Unfold a solid made of flat faces into a 2D net (板金展开): every planar face is laid flat next to the one it shares an edge with, without stretching — a net you can cut and fold. Curved faces (cylinders, fillets, bends) are reported as skipped, not invented. Writes DXF (polylines, mm) or SVG; areas are reported so a net that came out wrong is visible.',
    parameters: {
      type: 'object',
      properties: {

        ...GEOM_SOURCE_PROPS,
        target: { type: 'string', description: 'Absolute path: .dxf (polylines) or .svg (outline).' },
        overwrite: { type: 'boolean', description: 'Overwrite the target if it already exists (default false: an existing file is a conflict).' },
        deflection: { type: 'number', description: 'Curve sampling for the outline, mm (default 0.25).' },
        holes: { type: 'boolean', description: 'Include inner wires (holes) as separate closed outlines (default true).' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, unfolded: { type: 'number' }, areaModel: { type: 'number' }, areaFlat: { type: 'number' }, curvedSkipped: { type: 'number' }, target: { type: 'string' } } },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    execute: async ({ source, code, model, assembly, target, deflection = 0.25, holes = true, overwrite }) => {
      if (!source && !code && !model && !assembly) return { ok: false, code: 'bad-input', error: 'pass source (a model file), model (a saved document), assembly or code (FreeCAD Python)' }
      const absTarget = target ? String(target) : ''
      if (absTarget && !(absTarget.startsWith('/') || /^[A-Za-z]:[\\/]/.test(absTarget))) return { ok: false, code: 'bad-input', error: 'target must be an absolute path' }
      if (absTarget && existsSync(absTarget) && overwrite !== true) return fail('conflict', `目标文件已存在：${absTarget}`, '加 overwrite:true 覆盖，或换一个 target', { candidates: [absTarget] })
      const srcInfo = await srcFrom({ source, code, model, assembly })
      if (!srcInfo) return { ok: false, code: 'bad-input', error: 'pass either source (a model file), model (a saved document), assembly or code (FreeCAD Python)' }
      if (srcInfo.error) return failFrom(srcInfo)
      const src = srcInfo.py
      const py = pyScript('unfold.py', src, [
  `_DEFL = float(${Number.isFinite(deflection) ? deflection : 0.25})`,
  `_HOLES = ${holes === false ? 'False' : 'True'}`,
  `_TARGET = ${absTarget ? JSON.stringify(absTarget) : 'None'}`,
])
      return bridge.run(py, { title: 'unfold', publish: false, publishHint: false })
    },
  })

  /**
   * FreeCAD's mesh writer prints a whole "saving...... (0 %)\\r(1 %)" bar on
   * stdout; one mesh call then costs ~1 KB of log and drowns the answer (#54.1).
   * Quiet mode keeps one meaningful line; a failure keeps the tail after
   * "saving" so the real error still reaches the caller.
   */
  const tidyStdout = (text) => String(text ?? '')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line
      && !/^saving[.\s]*$/i.test(line)
      && !/^saving\.*\s*\(?\s*\d+(\.\d+)?\s*%\)?$/i.test(line)
      && !/^\(\s*\d+(\.\d+)?\s*%\)$/.test(line))
  const quietRunResult = (res, quiet) => {
    if (!res || typeof res !== 'object' || typeof res.stdout !== 'string' || !res.stdout) return res
    const raw = res.stdout
    if (res.ok === false) return { ...res, stdout: raw.replace(/\r/g, '\n').trim().slice(-200) }
    if (!quiet) return res
    const lines = tidyStdout(raw)
    return { ...res, stdout: lines.length ? lines[lines.length - 1].slice(0, 200) : '' }
  }

  tool({
    name: 'cad_studio_mesh',
    description: 'Turn a solid into a printable mesh and clean it up: dedupe coincident points/facets, fix deformations, harmonize normals, optionally fill small holes or decimate to a facet budget, then write an STL. Reports facets/points before and after so you can see what the repair actually changed.',
    parameters: {
      type: 'object',
      properties: {

        ...GEOM_SOURCE_PROPS,
        target: { type: 'string', description: 'Write the STL here (absolute path).' },
        overwrite: { type: 'boolean', description: 'Overwrite the target if it already exists (default false: an existing file is a conflict).' },
        deflection: { type: 'number', description: 'Linear deflection in mm (smaller = finer, default 0.2).' },
        angular: { type: 'number', description: 'Angular deflection in radians (default 0.5).' },
        targetSize: { type: 'integer', description: 'Decimate down to at most this many facets (optional).' },
        fillHoles: { type: 'integer', minimum: 0, description: 'Merge holes bounded by at most this many edges (integer, 0 = skip). Not a length: fillupHoles takes an edge count.' },
        repair: { type: 'boolean', description: 'Dedupe points/facets, fix deformations, harmonize normals (default true).' },
        quiet: { type: 'boolean', description: 'Suppress FreeCAD\'s "saving...... (N %)" progress bar on stdout (default true); pass false to keep the raw stream. On failure the tail after "saving" is kept so the real error line survives.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, facets: { type: 'number' }, points: { type: 'number' }, bytes: { type: 'number' } } },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    execute: async ({ source, code, model, assembly, target, deflection, angular, targetSize, fillHoles, repair, quiet, overwrite }) => {
      if (!source && !code && !model && !assembly) return { ok: false, code: 'bad-input', error: 'pass source (a model file), model (a saved document), assembly or code (FreeCAD Python)' }
      if (!target) return { ok: false, code: 'bad-input', error: 'target 是必填的：STL 写到哪里' }
      if (extOf(target) !== 'stl') return { ok: false, code: 'bad-input', error: `target 必须是 .stl 文件（收到：${target}）`, allowed: ['.stl'] }
      if (existsSync(target) && overwrite !== true) return fail('conflict', `目标文件已存在：${target}`, '加 overwrite:true 覆盖，或换一个 target', { candidates: [target] })
      const defl = Number.isFinite(deflection) ? Number(deflection) : 0.2
      const ang = Number.isFinite(angular) ? Number(angular) : 0.5
      const size = Number.isInteger(targetSize) && targetSize > 0 ? targetSize : 0
      const hole = Number.isFinite(fillHoles) ? Math.max(0, Math.round(Number(fillHoles))) : 0
      const doRepair = repair !== false
      const srcInfo = await srcFrom({ source, code, model, assembly })
      if (!srcInfo) return { ok: false, code: 'bad-input', error: 'pass either source (a model file), model (a saved document), assembly or code (FreeCAD Python)' }
      if (srcInfo.error) return failFrom(srcInfo)
      const src = srcInfo.py
      // Meshing is a different pipeline from the BRep checks: a shape can be a
      // valid solid and still mesh into duplicated points / flipped normals.
      const py = pyScript('mesh.py', src, [
  `__defl = ${JSON.stringify(defl)}`,
  `__ang = ${JSON.stringify(ang)}`,
  `__repair = ${doRepair ? 'True' : 'False'}`,
  `__hole = ${JSON.stringify(hole)}`,
  `__size = ${JSON.stringify(size)}`,
  `__target = ${JSON.stringify(String(target))}`,
])
      return quietRunResult(await bridge.run(py, { title: 'mesh', publish: false, publishHint: false }), quiet !== false)
    },
  })

  // ---- Preview: rasterise a sheet so the agent can SEE its own drawing ------
  // A sheet is only worth anything if the agent can check it: the 0.36 bugs
  // (view outside the frame, arcs drawn as diagonals) were invisible in every
  // return value and only showed up in a rendered PNG (issue #42).
  const BROWSER_NAMES = ['msedge', 'microsoft-edge', 'microsoft-edge-stable',
    'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome']
  const whichSync = (name) => {
    const sep = process.platform === 'win32' ? ';' : ':'
    const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : ['']
    for (const dir of String(process.env.PATH ?? '').split(sep)) {
      if (!dir) continue
      for (const ext of exts) {
        const p = join(dir, name + ext)
        try { if (statSync(p).isFile()) return p } catch {}
      }
    }
    return null
  }
  const findBrowser = () => {
    const env = String(process.env.CAD_STUDIO_BROWSER ?? '').trim()
    if (env && existsSync(env)) return env
    const cands = []
    if (process.platform === 'win32') {
      for (const base of [process.env['PROGRAMFILES'], process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]) {
        if (!base) continue
        cands.push(join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
        cands.push(join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'))
      }
    } else {
      cands.push('/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable',
        '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
        '/usr/bin/chromium', '/usr/bin/chromium-browser')
      // Playwright's browser cache: the one browser a dev container is likely to
      // already have, without asking anyone to install Chrome.
      try {
        const cache = join(homedir(), '.cache', 'ms-playwright')
        for (const name of readdirSync(cache)) {
          if (!name.startsWith('chromium-')) continue
          cands.push(join(cache, name, 'chrome-linux64', 'chrome'))
          cands.push(join(cache, name, 'chrome-linux', 'chrome'))
        }
      } catch {}
    }
    for (const c of cands) if (existsSync(c)) return c
    for (const n of BROWSER_NAMES) { const p = whichSync(n); if (p) return p }
    return null
  }
  const rasterizeSvg = async (svgPath, target, width) => {
    const browser = findBrowser()
    if (!browser) {
      return { ok: false, code: 'no_browser', error: '没有找到可用的浏览器（msedge/chrome/chromium）。装一个，或用 CAD_STUDIO_BROWSER 指向它的可执行文件' }
    }
    let text = ''
    try { text = await readFile(svgPath, 'utf8') } catch { return { ok: false, code: 'file_missing', error: `读不到 SVG：${svgPath}` } }
    const mw = /width="([\d.]+)mm"/.exec(text)
    const mh = /height="([\d.]+)mm"/.exec(text)
    if (!mw || !mh) {
      return { ok: false, code: 'kernel_failed', error: '这张 SVG 没写 mm 尺寸（width/height），没法确定视口；请用 sheet 的产物，或给 width 且改用它产生的图' }
    }
    const W = Math.max(200, Math.round(Number(width) > 0 ? Math.min(4000, Number(width)) : 1200))
    const H = Math.max(200, Math.round((W * Number(mh[1])) / Number(mw[1])))
    mkdirSync(dirname(target), { recursive: true })
    // A millimetre-sized SVG opened directly renders at 96 dpi (1 mm = 3.78 px),
    // so a 420 mm sheet comes out ~1587 px wide and a 1200 px window crops it.
    // Wrapping it in an <img> with an explicit CSS width makes the window
    // decide the scale, so "width: 1200" means the whole sheet fits.
    // #73: the wrapper lives in the system temp dir and is removed in a
    // finally; before, it was left beside the PNG as <name>-wrap.html.
    const wrap = join(tmpdir(), `cad-studio-preview-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.html`)
    const srcUrl = `file://${resolve(svgPath).replace(/\\/g, '/')}`
    writeFileSync(wrap, `<!doctype html><meta charset="utf-8"><body style="margin:0;overflow:hidden;background:#fff"><img src="${srcUrl}" style="width:${W}px;height:${H}px;display:block"></body>`)
    try {
      const args = ['--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
        '--hide-scrollbars', '--force-device-scale-factor=1', '--default-background-color=FFFFFFFF',
        `--window-size=${W},${H}`, `--screenshot=${target}`,
        `file://${resolve(wrap).replace(/\\/g, '/')}`]
      const code = await new Promise((done) => {
        const child = spawn(browser, args, { stdio: 'ignore' })
        const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch {} done(124) }, 120000)
        child.on('error', () => { clearTimeout(timer); done(-1) })
        child.on('exit', (c) => { clearTimeout(timer); done(c ?? -1) })
      })
      if (code !== 0 || !existsSync(target)) {
        return { ok: false, code: 'no_browser', error: `浏览器没有产出截图（exit ${code}，${browser}）` }
      }
      return { ok: true, image: target, width: W, height: H, bytes: statSync(target).size, published: false, browser }
    } finally {
      await unlink(wrap).catch(() => {})
    }
  }

  tool({
    name: 'cad_studio_preview',
    description: 'Rasterise a drawing to PNG so you can SEE it before handing it to anyone: renders the sheet (frame, views, dimensions, BOM) into an image and returns its path. Read-only: never publishes a scene. A sheet you have not looked at is a sheet you have not checked — the 0.36 view-out-of-frame and arc-as-diagonal bugs were invisible in the JSON.',
    parameters: {
      type: 'object',
      properties: {

        ...GEOM_SOURCE_PROPS,
        ...SHEET_OPTION_PROPS,
        svg: { type: 'string', description: 'An existing sheet/drawing SVG to rasterise. Omit to render a sheet from source/model/assembly first.' },
        target: { type: 'string', description: 'Absolute .png output path. Default: next to the SVG.' },
        format: { type: 'string', enum: ['png', 'svg'], description: 'png (default) or svg (just returns the SVG path).' },
        width: { type: 'number', description: 'Image width in px, default 1200 (cap 4000). Height follows the sheet aspect.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, image: { type: 'string' }, width: { type: 'number' }, height: { type: 'number' }, bytes: { type: 'number' }, published: { type: 'boolean' } } },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    execute: async ({ svg, source, code, model, assembly, target, format, width, size, title, number, material, materials, scale, projection, views, frame, dims, bom, holes, dxf }) => {
      const want = String(format ?? 'png').toLowerCase()
      let svgPath = typeof svg === 'string' && svg ? svg : null
      if (svgPath && !existsSync(svgPath)) return fail('file_missing', `没有这张 SVG：${svgPath}`, undefined, { candidates: fileCandidates(svgPath) })
      const altSources = [source, code, model, assembly].filter((v) => typeof v === 'string' && v.trim() !== '')
      if (svgPath && altSources.length) return { ok: false, code: 'bad-input', error: '给 svg 就不要再给 source / code / model / assembly' }
      if (altSources.length > 1) return { ok: false, code: 'bad-input', error: '只能给一个几何来源（source / code / model / assembly 四选一）' }
      if (!svgPath) {
        if (!altSources.length) return { ok: false, code: 'bad-input', error: '给 svg，或者 source / code / model / assembly 四选一' }
        const tmp = join(tmpdir(), `cad-preview-${process.pid}-${Date.now()}.svg`)
        // The title must come from the thing being drawn, never from the temp
        // SVG's file name (issue #56 item 3: cad-preview-<pid>-<ts> ended up in
        // the title block).
        let sheetTitle = typeof title === 'string' && title.trim() ? title : ''
        if (!sheetTitle) {
          try {
            if (source) {
              sheetTitle = basename(source).replace(/\.[^.]+$/, '')
            } else if (assembly) {
              await bridge.hydrateAssemblies()
              const rec = findAssembly(assembly)
              sheetTitle = rec?.title || rec?.id || assembly
            } else if (model) {
              const isAsm = /^asm-\d+$/i.test(String(model).trim()) || (() => {
                try { return Boolean(findAssembly(model)) } catch { return false }
              })()
              if (isAsm) {
                await bridge.hydrateAssemblies()
                const rec = findAssembly(model)
                sheetTitle = rec?.title || rec?.id || model
              } else {
                sheetTitle = model
              }
            }
          } catch { sheetTitle = assembly || model || '' }
        }
        const sheet = await sheetToolDef.execute({
          source, code, model, assembly, target: tmp, size: size ?? 'A3', title: sheetTitle,
          number, material, materials, scale, projection, views, frame, dims, bom, holes, dxf,
        }, {})
        if (!sheet?.ok) return { ok: false, code: sheet?.code ?? 'kernel_failed', error: sheet?.error ?? 'sheet 出图失败' }
        svgPath = sheet.path
      }
      if (want !== 'png') return { ok: true, image: svgPath, published: false, format: 'svg' }
      const png = typeof target === 'string' && /\.png$/i.test(target) ? target : svgPath.replace(/\.svg$/i, '.png')
      const out = await rasterizeSvg(svgPath, png, width)
      return out.ok ? { ...out, format: 'png', svg: svgPath } : out
    },
  })

  // ---- Shaded 3D render / joint animation (issue #71) ----------------------

  // Python tail that turns `_shapes` into the published-scene shape
  // ({parts:[{id,verts,tris}], instances:[{name,part,rot,translate}]}) so the
  // JS rasteriser can draw a single-shape source (STEP/STL/model/code).
  const RENDER_MESH_TAIL = `
import json as __json
__parts = []
__instances = []
__k = 0
for _sh in _shapes:
    _m = _mesh(_sh)
    if not _m["verts"] or not _m["tris"]:
        continue
    __k += 1
    _pid = "p%d" % __k
    try:
        _vol = round(float(_sh.Volume), 3)
    except Exception:
        _vol = 0.0
    __parts.append({"id": _pid, "verts": _m["verts"], "tris": _m["tris"], "volume": _vol})
    __instances.append({"name": _pid, "part": _pid, "rot": [1, 0, 0, 0, 1, 0, 0, 0, 1], "translate": [0, 0, 0]})
__out = {"ok": True, "parts": __parts, "instances": __instances}
`

  const parseImageSize = (raw) => {
    if (raw === undefined || raw === null || String(raw).trim() === '') return { width: 720, height: 540 }
    const m = /^\s*(\d{2,4})\s*[x×X*]\s*(\d{2,4})\s*$/.exec(String(raw))
    if (!m) throw new ToolFailure('bad-input', `size 格式应为 WxH，例如 "720x540"：${raw}`)
    return { width: Math.max(16, Math.min(4000, Number(m[1]))), height: Math.max(16, Math.min(4000, Number(m[2]))) }
  }

  const RENDER_CAMERA_PROPS = {
    type: 'object',
    description: 'Camera: azimuth/elevation in degrees, optional distance, look-at target and vertical fov. Omit for the default 3/4 view that fits the geometry; pass the camera returned by cad_studio_render to keep the same view.',
    properties: {
      azimuth: { type: 'number', description: 'Degrees around Z (default 45).' },
      elevation: { type: 'number', description: 'Degrees above the XY plane (default 30).' },
      distance: { type: 'number', description: 'Camera distance from the target; omit to fit the geometry.' },
      target: { type: 'array', items: { type: 'number' }, description: 'Look-at point [x,y,z]; default bbox centre.' },
      fov: { type: 'number', description: 'Vertical field of view in degrees (default 30).' },
    },
    additionalProperties: false,
  }

  // renderer:"povray" turns the same geometry into a POV-Ray scene and spawns
  // the external povray binary (PATH or CAD_STUDIO_POVRAY). These are optional
  // parameters on the existing tools, not a new tool and not a FreeCAD addon.
  const POV_RENDER_PROPS = {
    renderer: { type: 'string', enum: ['raster', 'povray'], description: 'Renderer: "raster" (default; built-in zero-dependency shaded preview) or "povray" (ray-traced image with area lights, soft shadows and a reflective floor; needs the povray executable in PATH or CAD_STUDIO_POVRAY, spawned as a child process).' },
    lighting: { type: 'string', enum: ['studio', 'dramatic', 'soft'], description: 'Light rig for renderer:"povray" (default "studio").' },
    quality: { type: 'string', enum: ['draft', 'standard', 'high'], description: 'Sampling quality for renderer:"povray" (default "standard").' },
  }
  const POV_FLOOR_PROP = { type: 'boolean', description: 'Draw a reflective floor for renderer:"povray" (default true).' }

  const failFromPov = (r) => {
    const err = r?.error
    if (err?.code === 'ENOENT') {
      return fail('unavailable', `没有找到 povray 可执行文件（${process.env.CAD_STUDIO_POVRAY || povBinary()}）`, '安装 POV-Ray 3.7 并让 povray 在 PATH 中（Linux: apt-get install povray；macOS: brew install povray；Windows: 安装后把 povray.exe 的目录加入 PATH），或设置 CAD_STUDIO_POVRAY 为可执行文件路径；省略 renderer 用默认光栅渲染', { available: ['raster'], installGuide: installGuideFor(bridge, { components: ['povray'] }) })
    }
    if (r?.timeout) return fail('render_failed', 'povray 渲染超时（180 秒）', '降低 size/quality，减少 steps（animate）或改用默认的 raster 渲染')
    const detail = String(r?.stderr || r?.stdout || '').trim().slice(-1200)
    return fail('render_failed', `povray 渲染失败：${err?.message || '未知错误'}`, detail || '检查 povray 是否能在本机正常运行（povray --version）；需要时改用默认的 raster 渲染')
  }

  // Resolve a geometry source to parts+instances for the rasteriser. An
  // assembly is solved in JS (assembleScene) — the same numbers the panel
  // shows; anything else runs the kernel once and meshes `_shapes`.
  const renderSceneFrom = async (info) => {
    if (info.meta?.assembly) {
      const record = findAssembly(info.meta.assembly)
      const scene = assembleScene(record)
      return { parts: scene.parts, instances: scene.instances, title: record.title }
    }
    const r = await bridge.run(`${PRELUDE}\n${info.py}\n${RENDER_MESH_TAIL}`, {
      title: 'render',
      publish: false,
      publishHint: false,
    })
    if (!r.ok) return r
    return { parts: r.parts || [], instances: r.instances || [], title: info.meta?.title || '' }
  }

  tool({
    name: 'cad_studio_render',
    description: 'Render a shaded 3D PNG of a model document, source file, assembly or FreeCAD Python code. Instances keep their part colours (a palette when unset); a directional light + pinhole camera give a simple 3D look. Pass renderer:"povray" for a ray-traced image (area lights, soft shadows, reflective floor; spawns the external povray binary). The default 3/4 view fits the geometry, and the returned camera can be passed to cad_studio_animate to keep the same view. Read-only: never publishes a scene.',
    parameters: {
      type: 'object',
      properties: {
        ...GEOM_SOURCE_PROPS,
        camera: RENDER_CAMERA_PROPS,
        size: { type: 'string', description: 'Image size WxH, e.g. "720x540" (default 720x540).' },
        output: { type: 'string', description: 'Absolute .png path. Default: a temp file under the data directory.' },
        colors: { type: 'boolean', description: 'Use part colours (default true). false = uniform grey.' },
        ...POV_RENDER_PROPS,
        floor: POV_FLOOR_PROP,
        overwrite: { type: 'boolean', description: 'Overwrite output if it exists (default false).' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          image: { type: 'string' },
          width: { type: 'number' },
          height: { type: 'number' },
          triangles: { type: 'number' },
          bytes: { type: 'number' },
          camera: {
            type: 'object',
            properties: {
              azimuth: { type: 'number' },
              elevation: { type: 'number' },
              distance: { type: 'number' },
              target: { type: 'array', items: { type: 'number' } },
              fov: { type: 'number' },
              position: { type: 'array', items: { type: 'number' } },
            },
          },
          published: { type: 'boolean' },
          renderer: { type: 'string', description: '"raster" or "povray"' },
        },
      },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    execute: async (args) => {
      const size = parseImageSize(args.size)
      const srcInfo = await srcFrom({ source: args.source, code: args.code, model: args.model, assembly: args.assembly })
      if (!srcInfo) return fail('bad-input', '给一个几何来源：source / code / model / assembly')
      if (srcInfo.error) return failFrom(srcInfo)
      const geo = await renderSceneFrom(srcInfo)
      if (!geo) return fail('bad-input', '没有可渲染的几何')
      if (geo.error) return failFrom(geo)
      const renderer = args.renderer === 'povray' ? 'povray' : 'raster'
      let rgb
      let triangles
      let camera
      if (renderer === 'povray') {
        const scene = buildPovScene(geo.parts, geo.instances, {
          width: size.width,
          height: size.height,
          camera: args.camera,
          colors: args.colors,
          lighting: args.lighting,
          quality: args.quality,
          floor: args.floor,
        })
        if (!scene) return fail('bad-input', '没有可渲染的三角形：几何为空（检查 source / model / assembly）')
        const r = await povRenderRgb(scene.pov, size.width, size.height, args.quality)
        if (!r.ok) return failFromPov(r)
        rgb = r.rgb
        triangles = scene.triangles
        camera = scene.camera
      } else {
        const rendered = renderGeometry(geo.parts, geo.instances, {
          width: size.width,
          height: size.height,
          camera: args.camera,
          colors: args.colors,
        })
        if (!rendered) return fail('bad-input', '没有可渲染的三角形：几何为空（检查 source / model / assembly）')
        rgb = rendered.rgb
        triangles = rendered.triangles
        camera = rendered.camera
      }
      const png = encodePng(rgb, size.width, size.height)
      let outPath
      if (typeof args.output === 'string' && args.output.trim()) {
        outPath = resolve(args.output.trim())
        if (!/\.png$/i.test(outPath)) return fail('bad-input', `render 的 output 必须是 .png 文件：${args.output}`, '用 .png 扩展名，或省略 output 用临时文件')
        if (existsSync(outPath) && args.overwrite !== true) return fail('conflict', `目标文件已存在：${outPath}`, '加 overwrite:true 覆盖，或换一个 output', { candidates: [outPath] })
      } else {
        outPath = join(tmpdir(), `cad-render-${process.pid}-${Date.now()}.png`)
      }
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(outPath, png)
      return {
        ok: true,
        image: outPath,
        width: size.width,
        height: size.height,
        triangles,
        bytes: png.length,
        camera,
        published: false,
        renderer,
      }
    },
  })

  const EASINGS = {
    linear: (x) => x,
    'ease-in': (x) => x * x,
    'ease-out': (x) => 1 - (1 - x) * (1 - x),
    'ease-in-out': (x) => (x < 0.5 ? 2 * x * x : 1 - ((-2 * x + 2) ** 2) / 2),
    smoothstep: (x) => x * x * (3 - 2 * x),
  }
  const EASING_NAMES = Object.keys(EASINGS)
  const LOOP_NAMES = ['once', 'repeat', 'pingpong']
  const KEY_ITEM_SCHEMA = {
    type: 'object',
    properties: {
      t: { type: 'number', minimum: 0, maximum: 1, description: 'Normalized time in 0..1 over one pass (not seconds).' },
      value: { type: 'number', description: 'Joint value at this key (degrees or mm); clamped to the joint range.' },
      easing: { type: 'string', enum: EASING_NAMES, description: 'Ease from this key toward the next (default: the track/global easing).' },
    },
    required: ['t', 'value'],
    additionalProperties: false,
  }
  const easeValue = (name, x) => (EASINGS[name] ?? EASINGS.linear)(Math.min(1, Math.max(0, x)))
  // Value of one track at normalized phase: a from→to ramp (eased as a whole)
  // or piecewise keyframes (each segment eased by its starting key / the track).
  const valueOnTrack = (p, phase) => {
    if (!p.keys) return p.from + (p.to - p.from) * easeValue(p.easing, phase)
    const ks = p.keys
    if (phase <= ks[0].t) return ks[0].value
    if (phase >= ks[ks.length - 1].t) return ks[ks.length - 1].value
    for (let i = 0; i < ks.length - 1; i += 1) {
      const a = ks[i], b = ks[i + 1]
      if (phase >= a.t && phase <= b.t) {
        const x = (phase - a.t) / (b.t - a.t)
        return a.value + (b.value - a.value) * easeValue(a.easing ?? p.easing, x)
      }
    }
    return ks[ks.length - 1].value
  }

  tool({
    name: 'cad_studio_animate',
    description: 'Animate an assembly joint: step through `steps` poses along a timeline, render each pose with the shaded 3D renderer and write a looping GIF (and optionally the per-frame PNGs). Drive each joint with a from→to ramp (degrees for revolute, mm for linear) or keyframes (`keys: [{t, value, easing?}]`, t in 0..1; `easing` = linear|ease-in|ease-out|ease-in-out|smoothstep). `loop` controls the timeline: once (default, frames span 0..1), repeat (one full cycle without a duplicate end frame) or pingpong (0→1→0). Pass renderer:"povray" for ray-traced frames (area lights, soft shadows, reflective floor; spawns the external povray binary once per frame — use quality:"draft" and modest steps for previews). Use `joint` (one id) or `joints` ([{id,from,to}|{id,keys}]) to drive one or several joints; omit both to animate every joint. Read-only: never publishes a scene.',
    parameters: {
      type: 'object',
      properties: {
        assembly: { type: 'string', description: 'Assembly id (asm-3) or its unique title.' },
        joint: { type: 'string', description: 'Joint id to animate. Default: every joint of the assembly. Top-level `keys` requires naming one joint.' },
        joints: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Joint id.' },
              from: { type: 'number', description: 'Start value (degrees for revolute, mm for linear).' },
              to: { type: 'number', description: 'End value (degrees for revolute, mm for linear).' },
              keys: { type: 'array', items: KEY_ITEM_SCHEMA, description: 'Keyframes for this joint (alternative to from/to; t strictly increasing 0..1).' },
              easing: { type: 'string', enum: EASING_NAMES, description: 'Easing for this joint (overrides top-level easing).' },
            },
            required: ['id'],
            additionalProperties: false,
          },
          description: 'Several joints to animate together, each with its own from/to or keys. With a hierarchy, parent and child tracks may be phased independently (e.g. hip and knee).',
        },
        from: { type: 'number', description: 'Start value for the single `joint` (degrees or mm). Default: joint min.' },
        to: { type: 'number', description: 'End value for the single `joint`. Default: joint max.' },
        keys: { type: 'array', items: KEY_ITEM_SCHEMA, description: 'Keyframes for the single `joint` (alternative to from/to; requires `joint` when several joints exist).' },
        easing: { type: 'string', enum: EASING_NAMES, description: 'Default easing between from/to endpoints or between keys (default linear).' },
        loop: { type: 'string', enum: LOOP_NAMES, description: 'Timeline reach: once (default, frames span 0..1), repeat (one full cycle, wraps to the first frame) or pingpong (0→1→0).' },
        steps: { type: 'number', description: 'Number of frames (default 24, clamped to 2..240).' },
        camera: RENDER_CAMERA_PROPS,
        size: { type: 'string', description: 'Frame size WxH, e.g. "720x540" (default 720x540).' },
        gif: { type: 'string', description: 'Absolute .gif output path. Default: a temp file under the data directory.' },
        frames: { type: 'string', description: 'Optional directory: also write frame-000.png ... for every pose.' },
        fps: { type: 'number', description: 'GIF frame rate (default 12).' },
        colors: { type: 'boolean', description: 'Use part colours (default true).' },
        ...POV_RENDER_PROPS,
        floor: POV_FLOOR_PROP,
        overwrite: { type: 'boolean', description: 'Overwrite gif/frames if they exist (default false).' },
      },
      required: ['assembly'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          gif: { type: 'string' },
          frames: { type: 'number', description: 'Per-frame PNGs written when the optional `frames` directory was given; 0 means none were requested (the GIF still has `steps` frames).' },
          steps: { type: 'number' },
          width: { type: 'number' },
          height: { type: 'number' },
          triangles: { type: 'number' },
          delayCs: { type: 'number' },
          camera: { type: 'object' },
          published: { type: 'boolean' },
          loop: { type: 'string', description: 'Timeline mode used: once, repeat or pingpong.' },
          easing: { type: 'string', description: 'Default easing used for tracks without a per-joint easing.' },
          renderer: { type: 'string', description: '"raster" or "povray"' },
        },
      },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    execute: async (args) => {
      const steps = Math.max(2, Math.min(240, Math.round(Number(args.steps) || 24)))
      const size = parseImageSize(args.size)
      await bridge.hydrateAssemblies()
      let record
      try {
        record = findAssembly(args.assembly)
      } catch (error) {
        return failOf(error)
      }
      if (record.incomplete) {
        const d = record.incompleteDetail ?? {}
        return fail('assembly_incomplete', `装配 ${record.id} 上次重建不完整（${d.wanted ?? '?'} → ${d.placed ?? '?'} 个实例），先用 cad_studio_assembly {assembly:"${record.id}"} 重建补齐`)
      }
      const all = record.joints || []
      if (!all.length) return fail('bad-input', `装配 ${record.id} 没有关节：先用 cad_studio_joint 声明一个关节`, undefined, { available: [] })
      const clampTo = (joint, value) => Math.min(joint.max, Math.max(joint.min, value))
      const easingName = args.easing === undefined ? 'linear' : String(args.easing).trim()
      if (!Object.hasOwn(EASINGS, easingName)) return fail('bad-input', `不支持的 easing：${args.easing}`, undefined, { available: EASING_NAMES })
      const loop = args.loop === undefined ? 'once' : String(args.loop).trim()
      if (!LOOP_NAMES.includes(loop)) return fail('bad-input', `不支持的 loop：${args.loop}`, undefined, { available: LOOP_NAMES })
      const easeFor = (raw) => {
        const name = raw === undefined ? easingName : String(raw).trim()
        return Object.hasOwn(EASINGS, name) ? name : null
      }
      const parseKeys = (raw, joint) => {
        if (!Array.isArray(raw) || !raw.length) return { error: 'keys 必须是非空数组：[{t: 0..1, value, easing?}]' }
        const keys = []
        for (let i = 0; i < raw.length; i += 1) {
          const k = raw[i] ?? {}
          const at = Number(k.t)
          const value = Number(k.value)
          if (!Number.isFinite(at) || at < 0 || at > 1) return { error: `keys[${i}].t 必须在 0..1 之间（0=起点，1=终点）` }
          if (!Number.isFinite(value)) return { error: `keys[${i}].value 必须是数字（度或毫米）` }
          if (keys.length && at <= keys[keys.length - 1].t) return { error: `keys 的 t 必须严格递增：keys[${i}].t=${at}` }
          let easing
          if (k.easing !== undefined) {
            easing = easeFor(k.easing)
            if (!easing) return { error: `keys[${i}].easing 不支持：${k.easing}`, available: EASING_NAMES }
          }
          keys.push({ t: at, value: clampTo(joint, value), ...(easing ? { easing } : {}) })
        }
        return { keys }
      }
      const plan = []
      const addTrack = (joint, spec) => {
        let easing = easingName
        if (spec.easing !== undefined) {
          easing = easeFor(spec.easing)
          if (!easing) return fail('bad-input', `关节 ${joint.id} 的 easing 不支持：${spec.easing}`, undefined, { available: EASING_NAMES })
        }
        if (spec.keys !== undefined) {
          if (spec.from !== undefined || spec.to !== undefined) {
            return fail('bad-input', `关节 ${joint.id} 的 keys 不能和 from/to 同时用：二选一`, '关键帧用 keys；线性往返用 from/to')
          }
          const parsed = parseKeys(spec.keys, joint)
          if (parsed.error) return fail('bad-input', `关节 ${joint.id} 的 ${parsed.error}`, undefined, parsed.available ? { available: parsed.available } : undefined)
          plan.push({ joint, keys: parsed.keys, easing })
          return null
        }
        const from = Number.isFinite(Number(spec.from)) ? Number(spec.from) : joint.min
        const to = Number.isFinite(Number(spec.to)) ? Number(spec.to) : joint.max
        plan.push({ joint, from: clampTo(joint, from), to: clampTo(joint, to), easing })
        return null
      }
      if (Array.isArray(args.joints) && args.joints.length) {
        if (args.keys !== undefined || args.from !== undefined || args.to !== undefined) {
          return fail('bad-input', '给了 joints 就别再给顶层 from/to/keys：每个关节的区间或关键帧写在 joints 项里', '单关节用 joint + from/to 或 joint + keys')
        }
        for (const spec of args.joints) {
          const j = all.find((x) => x.id === spec.id)
          if (!j) return fail('bad-input', `装配里没有这个关节：${spec.id}`, undefined, { available: all.map((x) => x.id) })
          const bad = addTrack(j, spec)
          if (bad) return bad
        }
      } else {
        const targets = typeof args.joint === 'string' && args.joint.trim()
          ? all.filter((j) => j.id === args.joint.trim())
          : all
        if (!targets.length) return fail('bad-input', `装配里没有这个关节：${args.joint}`, undefined, { available: all.map((x) => x.id) })
        if (args.keys !== undefined && targets.length !== 1) {
          return fail('bad-input', '顶层 keys 只能配 `joint` 指定一个关节；多关节请用 joints 项各自的 keys', undefined, { available: targets.map((j) => j.id) })
        }
        for (const j of targets) {
          const bad = addTrack(j, args)
          if (bad) return bad
        }
      }
      const fps = Math.max(1, Math.min(60, Number(args.fps) || 12))
      const delayCs = Math.max(2, Math.round(100 / fps))
      let gifPath
      if (typeof args.gif === 'string' && args.gif.trim()) {
        gifPath = resolve(args.gif.trim())
        if (!/\.gif$/i.test(gifPath)) return fail('bad-input', `animate 的 gif 必须是 .gif 文件：${args.gif}`, '用 .gif 扩展名，或省略 gif 用临时文件')
        if (existsSync(gifPath) && args.overwrite !== true) return fail('conflict', `目标文件已存在：${gifPath}`, '加 overwrite:true 覆盖，或换一个 gif', { candidates: [gifPath] })
      } else {
        gifPath = join(tmpdir(), `cad-animate-${process.pid}-${Date.now()}.gif`)
      }
      const frameDir = typeof args.frames === 'string' && args.frames.trim() ? resolve(args.frames.trim()) : null
      if (frameDir && existsSync(join(frameDir, 'frame-000.png')) && args.overwrite !== true) {
        return fail('conflict', `帧目录里已有 frame-000.png：${frameDir}`, '加 overwrite:true 覆盖，或换一个 frames 目录', { candidates: [join(frameDir, 'frame-000.png')] })
      }
      const renderer = args.renderer === 'povray' ? 'povray' : 'raster'
      const gifPalette = renderer === 'povray' ? POV_GIF_PALETTE : GIF_PALETTE
      const frames = []
      let frozenCamera = null
      let triangles = 0
      for (let k = 0; k < steps; k += 1) {
        // once: both endpoints inclusive; repeat/pingpong: a full loop in
        // `steps` frames, so frame steps-1 -> 0 wraps without a duplicate pose.
        let phase = k / (steps - 1)
        if (loop === 'repeat') phase = k / steps
        else if (loop === 'pingpong') {
          const u = k / steps
          phase = u < 0.5 ? u * 2 : (1 - u) * 2
        }
        const rec = { ...record, joints: record.joints.map((j) => ({ ...j })) }
        for (const p of plan) {
          const target = rec.joints.find((x) => x.id === p.joint.id)
          if (target) target.value = valueOnTrack(p, phase)
        }
        const scene = assembleScene(rec)
        let rgb
        let renderedCamera
        if (renderer === 'povray') {
          const povScene = buildPovScene(scene.parts, scene.instances, {
            width: size.width,
            height: size.height,
            camera: frozenCamera ?? args.camera,
            colors: args.colors,
            lighting: args.lighting,
            quality: args.quality,
            floor: args.floor,
          })
          if (!povScene) return fail('bad-input', '没有可渲染的三角形：装配没有几何')
          const r = await povRenderRgb(povScene.pov, size.width, size.height, args.quality)
          if (!r.ok) return failFromPov(r)
          rgb = r.rgb
          renderedCamera = povScene.camera
          triangles = povScene.triangles
        } else {
          const rendered = renderGeometry(scene.parts, scene.instances, {
            width: size.width,
            height: size.height,
            camera: frozenCamera ?? args.camera,
            colors: args.colors,
          })
          if (!rendered) return fail('bad-input', '没有可渲染的三角形：装配没有几何')
          rgb = rendered.rgb
          renderedCamera = rendered.camera
          triangles = rendered.triangles
        }
        if (!frozenCamera) frozenCamera = renderedCamera
        if (frameDir) {
          const fp = join(frameDir, `frame-${String(k).padStart(3, '0')}.png`)
          mkdirSync(dirname(fp), { recursive: true })
          writeFileSync(fp, encodePng(rgb, size.width, size.height))
        }
        frames.push(gifIndex(rgb, size.width, size.height, gifPalette))
      }
      mkdirSync(dirname(gifPath), { recursive: true })
      writeFileSync(gifPath, encodeGif(frames, size.width, size.height, delayCs, gifPalette))
      return {
        ok: true,
        gif: gifPath,
        frames: frameDir ? steps : 0,
        steps,
        width: size.width,
        height: size.height,
        triangles,
        delayCs,
        camera: frozenCamera,
        published: false,
        loop,
        easing: easingName,
        renderer,
        ...(frameDir ? { frameDir } : {}),
      }
    },
  })

  tool({
    name: 'cad_studio_section',
    description: `Cross-section of a solid: slice it with a plane and report closed loops, area and perimeter; optionally write the outline as SVG (for laser/CNC nesting). Axis is X/Y/Z, at is the plane offset in mm.`,
    parameters: {
      type: 'object',
      properties: {

        ...GEOM_SOURCE_PROPS,
        axis: { type: 'string', enum: ['X', 'Y', 'Z'], description: 'Plane normal axis (default Z).' },
        at: { type: 'number', description: 'Plane offset along that axis, mm (default 0).' },
        target: { type: 'string', description: 'Write an SVG outline here (absolute path).' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, loops: { type: 'number' }, area: { type: 'number' }, perimeter: { type: 'number' }, rings: { type: 'array', description: 'Per-loop area/perimeter/centre and whether it is a hole' } } },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    execute: async ({ source, code, model, assembly, axis = 'Z', at = 0, target }) => {
      if (!source && !code && !model && !assembly) return { ok: false, code: 'bad-input', error: 'pass source (a model file), model (a saved document), assembly or code (FreeCAD Python)' }
      const absTarget = target ? String(target) : ''
      if (absTarget && !(absTarget.startsWith('/') || /^[A-Za-z]:[\\/]/.test(absTarget))) return { ok: false, code: 'bad-input', error: 'target must be an absolute path' }
      const srcInfo = await srcFrom({ source, code, model, assembly })
      if (!srcInfo) return { ok: false, code: 'bad-input', error: 'pass either source (a model file), model (a saved document), assembly or code (FreeCAD Python)' }
      if (srcInfo.error) return failFrom(srcInfo)
      const src = srcInfo.py
      const py = pyScript('section.py', src, [
  `_AX = ${JSON.stringify(String(axis || 'Z').toUpperCase())}`,
  `__at = ${Number.isFinite(at) ? at : 0}`,
  `__svg = ${target && !/\.dxf$/i.test(String(target)) ? JSON.stringify(String(target)) : 'None'}`,
  `__dxf = ${target && /\.dxf$/i.test(String(target)) ? JSON.stringify(String(target)) : 'None'}`,
])
      return bridge.run(py, { title: 'section', publish: false, publishHint: false })
    },
  })

  // ---- Declarative features: the common jobs without writing Python ------
  // A list of ops applied in order. `run` stays the escape hatch; this is the
  // path for "60×40×20 的盒子挖个 φ16 通孔、倒 2mm 圆角".

  const FEATURE_KINDS = ['box', 'cylinder', 'sphere', 'cone', 'torus', 'hole', 'extrude', 'revolve', 'loft', 'sweep', 'fuse', 'cut', 'common', 'fillet', 'chamfer', 'shell', 'pattern_linear', 'pattern_circular', 'translate', 'rotate', 'mirror']

  tool({
    name: 'cad_studio_build',
    description: `Build a part from declarative ops in one shot (no Python, no document), publish it and optionally export STEP. Op kinds are the same list cad_studio_edit documents. Ops run in order: the first primitive starts the body, later ones fuse into it, and fillet/chamfer/shell/pattern/translate/rotate/mirror rewrite it.`,
    parameters: {
      type: 'object',
      properties: {
        ops: {
          type: 'array',
          description: `Ordered ops. Examples — box {kind:"box",size:[60,40,20],at?}; cylinder {kind:"cylinder",r,h,at?,axis?}; cone {kind:"cone",r1?,r2,h,at?,axis?}; sphere {kind:"sphere",r,at?}; torus {kind:"torus",r1,r2,at?}; cut/fuse/common {kind:"cut",with:<primitive op>}; fillet {kind:"fillet",r,edges?:[[x,y,z]…] | "vertical" | "all"}; chamfer {kind:"chamfer",d,edges?:same}; shell {kind:"shell",t,open?:"none"|"top"|"bottom"}; pattern_linear {kind:"pattern_linear",delta:[dx,dy,dz],count}; pattern_circular {kind:"pattern_circular",axis?,at?,angle?,count}; translate {kind:"translate",v:[x,y,z]}; rotate {kind:"rotate",axis?,at?,deg}; mirror {kind:"mirror",normal?,at?}.`,
          items: { type: 'object' },
        },
        title: { type: 'string', description: 'Panel title for the published scene.' },
        name: { type: 'string', description: 'Model name: the scene is listed under it and keyed as model:<name>, like a document. Optional.' },
        export: { type: 'string', description: 'Optional .step/.stp path to also write the result.' },
        sketches: { type: 'object', description: 'Sketches by name: {S1:{geometry:[{id,type,...}],constraints:[{id,type,...}]}}. A feature extrudes one with {kind:"extrude",sketch:"S1"}.' },
      },
      required: ['ops'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, sceneId: { type: 'string' }, volume: { type: 'number' }, features: { type: 'number' } } },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    execute: async ({ ops, name, title, sketches, export: exportPath }) => {
      if (!Array.isArray(ops) || !ops.length) return { ok: false, code: 'bad-input', error: 'ops 不能为空：至少给一个图元' }
      const unknown = ops.find((op) => !op || !FEATURE_KINDS.includes(op.kind))
      if (unknown) return { ok: false, code: 'bad-input', error: `不支持的特征：${unknown?.kind ?? '(空)'}（可用 ${FEATURE_KINDS.join(' / ')}）` }
      const py = featuresScript(ops, exportPath, { sketches })
      // A named one-shot build behaves like a document scene: it is listed under
      // its name and the persisted pointer keeps its docKey, so the saved look
      // survives a restart (issue #36). Unnamed builds stay doc-less on purpose:
      // there is no document for the pointer to name.
      return bridge.run(py, {
        title: title ?? name ?? 'feature',
        docKey: name ? `model:${name}` : '',
        // No document backs a one-shot build, so the ops ride in the scene payload:
        // they are what `model=<name>` replays for measure / sheet / export (#39).
        meta: name ? { buildOps: { ops, sketches: sketches && typeof sketches === 'object' ? sketches : {} } } : null,
      })
    },
  })

  tool({
    name: 'cad_studio_changes',
    description: 'The change ledger of one model: who changed what, when (会话 / 面板 / 外部). Every write — through a tool or through the panel — bumps a revision and appends one readable row. Tool results already carry a digest of what you missed ("自你上次之后，面板改了 N 处"); call this when you want the whole history, e.g. before rewriting a feature a human may have just edited.',
    parameters: {
      type: 'object',
      properties: {
        model: { type: 'string', description: '模型名' },
        limit: { type: 'number', description: '最近几条（默认 20，最多 60）' },
      },
      required: ['model'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, model: { type: 'string' }, rev: { type: 'number' }, total: { type: 'number' } } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute: async (args, exec) => {
      try {
        const dir = modelsDirFor(exec)
        const doc = await readModel(args.model, dir)
        const limit = Number.isFinite(args.limit) ? Math.max(1, Math.min(60, Math.round(args.limit))) : 20
        return {
          ok: true,
          model: doc.name,
          rev: Number(doc.rev) || 0,
          total: doc.changes.length,
          rows: changeRows(doc.changes.slice(-limit)),
        }
      } catch (error) {
        return failOf(error)
      }
    },
  })

  tool({
    name: 'cad_studio_assembly',
    description: 'Assemble parts by file reference (STEP/IGES/BREP), publish the assembly to the panel, and optionally export it as one STEP. Each part file is read once; instances share the same geometry.',
    parameters: {
      type: 'object',
      properties: {
        parts: {
          type: 'array',
          description: 'Unique part files: [{name, path}].',
          items: { type: 'object', properties: { name: { type: 'string' }, path: { type: 'string' }, color: { type: 'array', items: { type: 'number' } } }, required: ['name', 'path'] },
        },
        instances: {
          type: 'array',
          description: 'Placements: [{name, part, at:[x,y,z], rot?:[rx,ry,rz] degrees, pivot?}]. rot turns the part about ITS OWN ORIGIN (the file origin), then it is moved to at — not about its centre. Pass pivot:"center" to rotate about the part bbox centre, or pivot:[x,y,z] for an explicit point. Each instance comes back with its world bbox, so a pose that landed somewhere unexpected is visible without a second measure call.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              part: { type: 'string' },
              at: { type: 'array', items: { type: 'number' } },
              rot: { type: 'array', items: { type: 'number' } },
              pivot: { description: '"center" (part bbox centre), or [x,y,z] in the part frame. Omitted = the part origin, the historical behaviour.' },
            },
            required: ['name', 'part'],
          },
        },
        target: { type: 'string', description: 'Optional .step/.stp output path for the whole assembly.' },
        title: { type: 'string', description: 'Panel title.' },
        measure: { type: 'boolean', description: 'Return per-instance bbox / volume / solid count, and the total volume.' },
        interference: { type: 'boolean', description: 'Return the instance pairs that actually overlap (bbox prefilter, then a boolean common).' },
        assembly: { type: 'string', description: 'Rebuild this assembly in place: an id (asm-3) or its title. "new" forces a second copy. Joints, mates and the saved look survive a rebuild.' },
        follow: { type: 'boolean', description: 'Watch the part files and rebuild automatically when one changes. Off by default: the panel reports drift, and a person clicks 重建. Auto-fire is for a build loop, not for someone orbiting the model.' },
        joints: {
          type: 'array',
          description: 'Joints to declare up front: [{id?, instance, type:"revolute"|"linear"|"cylindrical"|"planar"|"ball", axis?, origin?, value?, min?, max?, parent?}]. Rotating about the instance centre is the default; pass origin for a hinge. Pass parent (another joint id) to link this joint into a kinematic chain; axis/origin stay in the rest frame, and each instance may carry only one joint in hierarchy mode.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              instance: { type: 'string' },
              type: { type: 'string', enum: ['revolute', 'linear', 'cylindrical', 'planar', 'ball'] },
              axis: { type: 'array', items: { type: 'number' } },
              origin: { type: 'array', items: { type: 'number' } },
              value: { type: 'number' },
              min: { type: 'number' },
              max: { type: 'number' },
              parent: { type: 'string' },
            },
            required: ['instance'],
          },
        },
      },
      required: ['parts', 'instances'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, sceneId: { type: 'string' }, instances: { type: 'number' }, assembly: { type: 'string' } } },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    execute: async ({ parts, instances, target, title, assembly, joints, measure, interference, follow }) => {
      // Resolve the target record FIRST: a rebuild is allowed to omit parts and
      // instances (they live in record.spec), and the solved pose needs the
      // record's joints before anything is tessellated.
      let reuse = null
      let reusedBy = ''
      let sameTitle = []
      const wantsNew = String(assembly ?? '').trim().toLowerCase() === 'new'
      const asmArg = typeof assembly === 'string' ? assembly.trim() : ''
      if (asmArg && !wantsNew) {
        if (/^asm-/i.test(asmArg)) {
          try { reuse = await bridge.loadAssembly(asmArg) } catch {}
          if (!reuse) {
            await bridge.hydrateAssemblies().catch(() => {})
            const available = [...bridge.assemblies.keys()]
            return fail('assembly_not_found', `没有这个装配：${asmArg}（可用 ${available.join(', ') || '（无）'}）`, '用 cad_studio_deps {action:"list"} 看现有装配；新建装配请省略 assembly 或传 "new"', { available })
          }
        } else {
          // A title here used to always mint a new record: re-running a build to
          // refresh the geometry piled up asm-8/9/11 sharing one title, and the
          // caller believed it had refreshed the one on screen. Rebuild in place
          // instead; `assembly:'new'` asks for a second copy on purpose.
          sameTitle = await bridge.findAssembliesByTitle(asmArg)
          const live = sameTitle.find((record) => bridge.scenes.has(record.sceneId))
          reuse = live ?? sameTitle[0] ?? null
          if (reuse) reusedBy = 'title'
          else if ((!Array.isArray(parts) || !parts.length) && (!Array.isArray(instances) || !instances.length)) {
            // Unknown name with no geometry to build from: this was never a new
            // assembly, the caller is asking about one that is not there (#64).
            await bridge.hydrateAssemblies().catch(() => {})
            const available = [...bridge.assemblies.keys()]
            return fail('assembly_not_found', `没有这个装配：${asmArg}（可用 ${available.join(', ') || '（无）'}）`, '用 cad_studio_deps {action:"list"} 看现有装配；新建装配请省略 assembly 或传 "new"', { available })
          }
        }
      }
      // Omitting them on a rebuild means "the same build as last time".
      const specParts = reuse?.spec?.parts ?? null
      const specInstances = reuse?.spec?.instances ?? null
      if ((!Array.isArray(parts) || !parts.length) && reuse) parts = specParts
      if ((!Array.isArray(instances) || !instances.length) && reuse) instances = specInstances
      if (!Array.isArray(parts) || !parts.length) return { ok: false, code: 'bad-input', error: 'parts must be a non-empty array（新建装配必须给 parts；原地重建可以省略）' }
      if (!Array.isArray(instances) || !instances.length) return { ok: false, code: 'bad-input', error: 'instances must be a non-empty array（新建装配必须给 instances；原地重建可以省略）' }
      // Only referenced parts are read and tessellated: an export set often
      // carries bodies no instance places, and pushing those into the scene
      // bloats the payload and mislabels the part count.
      const referenced = new Set(instances.map((i) => i.part))
      const missing = [...referenced].filter((name) => !parts.some((p) => p.name === name))
      if (missing.length) return { ok: false, code: 'bad-input', error: `instances reference unknown parts: ${missing.slice(0, 5).join(', ')}` }
      const used = parts.filter((p) => referenced.has(p.name))
      // What gets measured and what gets published must be the SAME pose. The
      // scene is the solved one (base placement + joints + mates + explode), so
      // the geometry/measure/interference run is fed that pose too — otherwise
      // interference reports on a pose nobody is looking at.
      // Placements passed this time become the new base. Solving the OLD record's
      // joints on top of them is the only way an in-place rebuild can honour
      // added or removed instances, so when the caller spoke we skip the ghost
      // solve and republish on the new base below.
      const gaveInstances = Array.isArray(instances) && instances.length > 0 && instances !== specInstances
      let solved = null
      if (reuse && !gaveInstances) {
        const ghost = { ...reuse, joints: (reuse.joints ?? []).map((j) => ({ ...j })), mates: (reuse.mates ?? []).map((m) => ({ ...m })) }
        for (const spec of joints ?? []) {
          try { bridge.setJoint(ghost, spec) } catch {}
        }
        try {
          solved = assembleScene(ghost).instances.map((inst) => ({ name: inst.name, part: inst.part, m: [...inst.rot, ...inst.translate] }))
        } catch { solved = null }
      }
      const ranPose = solved ?? instances
      const py = assemblyScript(used, ranPose, target, measure, interference)
      const asmId = reuse ? reuse.id : bridge.reserveAssemblyId()
      const out = await bridge.run(py, { title: title ?? (wantsNew ? 'assembly' : (reuse?.title ?? 'assembly')), docKey: `asm:${asmId}` })
      if (!out.ok || !out.sceneId) return out
      // A rebuild that places fewer instances than it was asked for used to look
      // like a clean one, and export then wrote a half assembly (#54.5).
      const wantInstances = Array.isArray(ranPose) ? ranPose.length : 0
      const placedInstances = Number(out.instances)
      const incomplete = Number.isFinite(placedInstances) && placedInstances < wantInstances
      if (incomplete) {
        out.incomplete = true
        out.warn = [out.warn, `实例数 ${wantInstances} → ${placedInstances}：重建不完整，导出会被拒绝`].filter(Boolean).join('；')
      }
      // The base is what joints are anchored to: the un-driven placements. A
      // published solved pose must never become the base, or the next drive
      // applies the joint twice.
      const baseFromSpec = (insts) => insts.map((i) => {
        const rot = eulerMatrix(i.rot ?? [0, 0, 0])
        const translate = (i.at ?? [0, 0, 0]).map(Number)
        return { name: i.name, part: i.part, rot, translate, center: instanceCenter(bridge.scenes.get(out.sceneId).parts, { part: i.part, rot, translate }) }
      })
      let scene = bridge.scenes.get(out.sceneId)
      if (!scene) return out
      const record = reuse
        ? bridge.rebaseAssembly(reuse, {
          title: title || reuse.title,
          sceneId: out.sceneId,
          scene,
          base: gaveInstances ? baseFromSpec(instances) : reuse.base,
          // The source list follows the rebuild: same files, new placements.
          spec: { parts: used.map((p) => ({ name: p.name, path: p.path, ...(p.color ? { color: p.color } : {}) })), instances },
        })
        : bridge.registerAssembly({
          id: asmId,
          // `assembly:'new'` is a verb, not a title: it used to be stored as the
          // literal string "new" (asm-4/asm-5), so a later rebuild by title could
          // not find itself. Any other string is a title — that is how callers
          // have always named an assembly.
          title: wantsNew
            ? (title || 'assembly')
            : (String(assembly ?? '').trim() || title || 'assembly'),
          sceneId: out.sceneId,
          scene,
          joints: [],
          spec: { parts: used.map((p) => ({ name: p.name, path: p.path, ...(p.color ? { color: p.color } : {}) })), instances },
          base: baseFromSpec(instances),
        })
      record.incomplete = incomplete
      if (incomplete) record.incompleteDetail = { wanted: wantInstances, placed: placedInstances }
      else delete record.incompleteDetail
      if (record.droppedJoints || record.droppedMates) {
        out.warn = [out.warn, `原地重建移除了 ${record.droppedJoints} 个关节、${record.droppedMates} 个 mate（它们指向的实例已不存在）`]
          .filter(Boolean).join('；')
      }
      for (const spec of joints ?? []) {
        try {
          bridge.setJoint(record, spec)
        } catch (error) {
          out.jointWarning = String(error?.message ?? error)
        }
      }
      // A new assembly that declared joints never went through the solved path;
      // republish once so what the panel gets is the driven pose, not the base.
      if (!solved && record.joints.length) {
        const published = await bridge.republishAssembly(record)
        out.sceneId = published.id
        scene = bridge.scenes.get(out.sceneId)
        // measure/interference were computed against the base pose: redo them on
        // the solved one, otherwise the first call after declaring joints lies.
        if (measure || interference) {
          const posed = assembleScene(record).instances.map((inst) => ({ name: inst.name, part: inst.part, m: [...inst.rot, ...inst.translate] }))
          const again = await bridge.run(assemblyScript(used, posed, '', measure, interference), { publish: false })
          if (again.ok) {
            if (again.measure) out.measure = again.measure
            if (again.interference) out.interference = again.interference
          }
        }
      }
      scene.assembly = {
        id: record.id,
        title: record.title,
        explode: 0,
        joints: record.joints.map((j) => ({ id: j.id, instance: j.instance, type: j.type, value: round6(j.value), min: round6(j.min), max: round6(j.max), ...(j.parent ? { parent: j.parent } : {}) })),
      }
      // persist() only rewrites state.json; the scene file was written at publish
      // time, when assembly was still null. Without this write a panel reload (or
      // another session) opens the scene with no joints and no title.
      try {
        const packedScene = await bridge.packScene(out.sceneId, scene)
        await bridge.rewriteSceneFile(out.sceneId, packedScene)
        if (bridge.latest && bridge.latest.id === out.sceneId) bridge.latest.scene = packedScene
      } catch {}
      await bridge.persist()
      out.assembly = record.id
      out.joints = record.joints.length
      if (reusedBy) {
        out.reused = true
        out.note = `按标题原地重建 ${record.id}（关节、mate、外观都保留）`
      } else if (wantsNew) {
        out.reused = false
      }
      if (follow !== undefined) record.follow = Boolean(follow)
      if (record.follow) bridge.watchAssembly(record)
      if (sameTitle.length > 1) {
        const others = sameTitle.filter((r) => r.id !== record.id).map((r) => r.id)
        out.warn = `同名装配共有 ${sameTitle.length} 条（${sameTitle.map((r) => r.id).join(', ')}），本次重建 ${record.id}；${others.join(', ')} 是历史壳记录，用 cad_studio_deps {action:'prune'} 一次清掉。`
      }
      return out
    },
  })

  // ---- Joints, motion and exploded views ---------------------------------
  // A joint is a rigid transform applied on top of an instance's base
  // placement, so motion never touches the geometry: re-placing is a matrix
  // multiply, and the panel can drive it frame by frame.

  const findAssembly = (id) => {
    const key = typeof id === 'string' ? id.trim() : ''
    if (key && bridge.assemblies.has(key)) return bridge.assemblies.get(key)
    // Convenience: a unique title, or the newest assembly when none is given.
    const all = [...bridge.assemblies.values()]
    const ids = all.map((a) => a.id)
    if (key) {
      const byTitle = all.filter((a) => a.title === key)
      if (byTitle.length === 1) return byTitle[0]
      const available = byTitle.length ? byTitle.map((a) => a.id) : ids
      throw new ToolFailure('assembly_not_found', `没有这个装配：${key}（可用 ${ids.join(', ') || '（无）'}）`, undefined, { available })
    }
    if (!all.length) throw new ToolFailure('assembly_not_found', '还没有装配：先 cad_studio_assembly 建一个', undefined, { available: [] })
    return all[all.length - 1]
  }

  // ---- Dependencies: which files a model is made of, and relinking them ---
  // An assembly stores the part files it read. Moving or re-exporting a STEP
  // breaks the next rebuild, and the failure only surfaces deep in a Python
  // traceback, so the files are listed with their state and can be repointed.

  // The assembly total lives on the scene ROW (`history`), the same number
  // `scene list` and `measure.totalVolume` use — the in-memory scene object does
  // not carry it. Falls back to summing placed instances when the row is gone.
  const sceneVolumeOf = (sceneId) => {
    const row = bridge.history.find((h) => h.id === sceneId)
    if (row && Number.isFinite(Number(row.volume))) return round6(Number(row.volume))
    const scene = bridge.scenes.get(sceneId)
    const byId = new Map((scene?.parts ?? []).map((p) => [p.id, Number(p.volume) || 0]))
    return round6((scene?.instances ?? []).reduce((n, i) => n + (byId.get(i.part) ?? 0), 0))
  }

  const specRows = (record) => (record.spec?.parts ?? []).map((p) => {
    const scene = bridge.scenes.get(record.sceneId)
    // Per-part volume, NOT a share of the assembly: with 5 parts and 6 instances
    // the two differ, and reading one as the other is the mistake this field name
    // used to invite. The assembly total lives one level up (`totalVolume`).
    const partVolume = round6(Number((scene?.parts ?? []).find((x) => x.id === p.name)?.volume ?? 0))
    let exists = false
    let bytes = 0
    let modified = ''
    let mtimeMs = 0
    try {
      const st = statSync(p.path)
      exists = st.isFile()
      bytes = st.size
      mtimeMs = st.mtimeMs
      modified = new Date(st.mtimeMs).toISOString()
    } catch {}
    // Newer than the build that read it: the part moved on, this assembly did not.
    const builtAt = Number(record.spec?.builtAt ?? 0)
    return {
      part: p.name,
      path: p.path,
      exists,
      bytes,
      modified,
      changed: Boolean(exists && builtAt && mtimeMs > builtAt + 1000),
      partVolume,
      color: Array.isArray(p.color) ? p.color : null,
      instances: (record.spec?.instances ?? []).filter((i) => i.part === p.name).map((i) => i.name),
    }
  })

  // relink: swap one part's file, then re-run the same build so the model keeps
  // its id, joints, mates and saved look. Shared by the tool and the panel route.
  // relink: swap one part's file, then re-run the same build so the model keeps
  // its id, joints, mates and saved look. Shared by the tool and the panel route.
  const relinkPart = async ({ assembly, part, path }) => {
      let record
      try { record = findAssembly(assembly) } catch (error) { return failOf(error) }
      if (!record.spec) return { ok: false, code: 'conflict', error: `${record.id} 没有记录来源文件（不是用 cad_studio_assembly 建的）` }
      const name = String(part ?? '').trim()
      const next = String(path ?? '').trim()
      if (!name) return { ok: false, code: 'bad-input', error: 'relink 需要 part（零件名）' }
      if (!next) return { ok: false, code: 'bad-input', error: 'relink 需要 path（新的文件路径）' }
      const idx = record.spec.parts.findIndex((p) => p.name === name)
      if (idx < 0) return { ok: false, code: 'missing', error: `这个装配里没有零件：${name}（有 ${record.spec.parts.map((p) => p.name).join(', ')}）` }
      if (!existsSync(next)) return fail('file_missing', `文件不存在：${next}`, undefined, { candidates: fileCandidates(next) })
      const before = { ...record.spec.parts[idx] }
      const volumeBefore = sceneVolumeOf(record.sceneId)
      record.spec.parts[idx] = { ...before, path: next }
      const py = assemblyScript(record.spec.parts, record.spec.instances, '', false, false)
      const out = await bridge.run(py, { title: record.title, docKey: `asm:${record.id}` })
      if (!out.ok || !out.sceneId) {
        record.spec.parts[idx] = before   // a bad file must not leave the model pointing at it
        return { ok: false, code: 'kernel_failed', error: out.error ?? '重新读取文件失败', stderr: out.stderr ?? '' }
      }
      const scene = bridge.scenes.get(out.sceneId)
      if (!scene) {
        record.spec.parts[idx] = before
        return { ok: false, code: 'kernel_failed', error: '重新读取后没有拿到场景' }
      }
      bridge.rebaseAssembly(record, { title: record.title, sceneId: out.sceneId, scene })
      const published = await bridge.republishAssembly(record)
      return {
        ok: true,
        assembly: record.id,
        sceneId: published.id,
        part: name,
        from: before.path,
        to: next,
        instances: record.spec.instances.length,
        partVolume: round6(Number(scene.parts.find((p) => p.id === name)?.volume ?? 0)),
        volumeBefore,
        volumeAfter: sceneVolumeOf(published.id),
        volumeDelta: round6(sceneVolumeOf(published.id) - volumeBefore),
        missingParts: specRows(record).filter((f) => !f.exists).map((f) => f.part),
      }
  }

  tool({
    name: 'cad_studio_deps',
    description: 'List the part files a model was built from (existence, size, mtime, which instances use each) or repoint one of them with relink and rebuild the model in place. Only assemblies record their sources; a feature-built part has none.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'relink', 'rebuild', 'delete', 'prune', 'follow', 'unfollow'], description: 'Default: list. delete forgets one assembly record; prune forgets every record whose scene is gone; follow/unfollow turns automatic rebuild on file change on or off.' },
        assembly: { type: 'string', description: 'Assembly id (asm-1) or unique title. Omitted: every assembly for `list`, newest for `relink`.' },
        part: { type: 'string', description: 'Part name to repoint (relink).' },
        path: { type: 'string', description: 'New file path for that part (relink).' },
        parts: { type: 'array', items: { type: 'object' }, description: 'rebuild: the source list to record, [{name, path}] — assemblies built before 0.24 have no spec, and their source files cannot be inferred, so they have to be stated once.' },
        instances: { type: 'array', items: { type: 'object' }, description: 'rebuild: optional placement list [{name, part, at, rot}]; omitted keeps the ones already on the record.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, models: { type: 'array' }, missing: { type: 'number' } } },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    execute: async ({ action, assembly, part, path, parts, instances }) => {
      const mode = action ?? 'list'
      if (mode === 'list') {
        await bridge.hydrateHistory()
        if (!assembly) await bridge.hydrateAssemblies()
        const records = assembly
          ? [(() => { try { return findAssembly(assembly) } catch { return null } })()].filter(Boolean)
          : [...bridge.assemblies.values()]
        if (!records.length) {
          await bridge.hydrateAssemblies().catch(() => {})
          const available = [...bridge.assemblies.keys()]
          return fail('assembly_not_found', assembly ? `没有这个装配：${assembly}（可用 ${available.join(', ') || '（无）'}）` : '还没有装配', '用 cad_studio_assembly 建一个；或 cad_studio_deps {action:"list"} 看现有装配', { available })
        }
        const models = records.map((r) => {
          const files = specRows(r)
          return {
            assembly: r.id,
            title: r.title,
            sceneId: r.sceneId,
            tracked: Boolean(r.spec),
            // Same number the panel and `scene list` show: read it from the
            // scene, never re-sum the parts (a shared part appears per instance).
            totalVolume: sceneVolumeOf(r.sceneId),
            files,
            missingParts: files.filter((f) => !f.exists).map((f) => f.part),
            // Files edited after the build: the geometry on screen is older.
            changedParts: files.filter((f) => f.changed).map((f) => f.part),
            drift: r.drift ?? null,
            follow: Boolean(r.follow),
            sceneAlive: bridge.sceneAlive(r.sceneId),
            // An assembly built before sources were recorded cannot relink: the
            // part files are unknown, not missing. Say so instead of an empty list.
            ...(r.spec ? {} : { hint: '这个装配没有记录来源文件（0.24 之前建的）。用 action=rebuild 并给 parts:[{name,path}] 记一次，之后 relink 就能用。' }),
          }
        })
        const missing = models.reduce((n, m) => n + m.missingParts.length, 0)
        const changed = models.reduce((n, m) => n + m.changedParts.length, 0)
        const shells = models.filter((m) => !m.sceneAlive).map((m) => m.assembly)
        return {
          ok: true,
          models,
          missing,
          changed,
          ...(shells.length ? { shells, hint: `有 ${shells.length} 条记录的场景已删除（${shells.join(', ')}），用 action:'prune' 一次清掉。` } : {}),
        }
      }
      if (mode === 'rebuild') {
        let record
        try { record = findAssembly(assembly) } catch (error) { return failOf(error) }
        if (!Array.isArray(parts) || !parts.length) return { ok: false, code: 'bad-input', error: 'rebuild 需要 parts:[{name,path}]（这个装配的源文件清单）' }
        const spec = parts.map((raw) => {
          const name = String(raw?.name ?? '').trim()
          const file = String(raw?.path ?? '').trim()
          if (!name) throw new ToolFailure('bad-input', 'parts 里每一项都要有 name')
          if (!file || !existsSync(file)) throw new ToolFailure('file_missing', `零件 ${name} 的文件不存在：${file || '(空)'}`, undefined, { candidates: file ? fileCandidates(file) : [] })
          return { name, path: file, ...(raw.color !== undefined ? { color: raw.color } : {}) }
        })
        const placed = Array.isArray(instances) && instances.length ? instances : (record.spec?.instances ?? [])
        const volumeBefore = sceneVolumeOf(record.sceneId)
        if (!placed.length) return { ok: false, code: 'bad-input', error: 'rebuild 还需要 instances（或先有一次用 cad_studio_assembly 建的实例布局）' }
        const out = await bridge.run(assemblyScript(spec, placed, '', false, false), { title: record.title, docKey: `asm:${record.id}` })
        if (!out.ok || !out.sceneId) return { ok: false, code: 'kernel_failed', error: out.error ?? '重新读取文件失败', stderr: out.stderr ?? '' }
        const scene = bridge.scenes.get(out.sceneId)
        if (!scene) return { ok: false, code: 'kernel_failed', error: '重新读取后没有拿到场景' }
        record.spec = { parts: spec, instances: placed }
        bridge.rebaseAssembly(record, { title: record.title, sceneId: out.sceneId, scene })
        const published = await bridge.republishAssembly(record)
        return {
          ok: true,
          assembly: record.id,
          sceneId: published.id,
          tracked: true,
          files: specRows(record).length,
          instances: placed.length,
          totalVolume: sceneVolumeOf(published.id),
          volumeBefore,
          volumeAfter: sceneVolumeOf(published.id),
          volumeDelta: round6(sceneVolumeOf(published.id) - volumeBefore),
        }
      }
      if (mode === 'delete') {
        if (!assembly) return { ok: false, code: 'bad-input', error: 'delete 需要 assembly（asm-N 或标题）' }
        let record
        try { record = findAssembly(assembly) } catch (error) { return failOf(error) }
        const had = await bridge.forgetAssembly(record.id)
        return { ok: had, removed: record.id, title: record.title, note: '场景还在，需要的话用 cad_studio_scene {action:"delete"} 一起删。' }
      }
      if (mode === 'follow' || mode === 'unfollow') {
        let record
        try { record = findAssembly(assembly) } catch (error) { return failOf(error) }
        record.follow = mode === 'follow'
        if (record.follow) bridge.watchAssembly(record)
        else bridge.unwatchAssembly(record.id)
        await bridge.persist()
        return { ok: true, assembly: record.id, follow: record.follow }
      }
      if (mode === 'prune') {
        await bridge.hydrateAssemblies()
        const gone = await bridge.pruneAssemblies()
        return { ok: true, removed: gone, count: gone.length }
      }
      return relinkPart({ assembly, part, path })
    },
  })

  tool({
    name: 'cad_studio_joint',
    description: 'Declare, list or remove joints on a published assembly. A revolute joint rotates its instance about (axis, origin); a linear joint slides it along axis. Pass `parent` to hang this joint off another joint: the child then rides the parent chain (axis/origin are in the rest frame), so a robot arm or pedalling leg moves as one linked mechanism. Each instance may have at most one joint while a hierarchy is in use. Driving a joint republishes the scene.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['set', 'list', 'remove'], description: 'Default: set.' },
        assembly: { type: 'string', description: 'Assembly id (asm-1) or its label. Default: newest.' },
        joint: { type: 'string', description: 'Deprecated alias of `id` (kept for older prompts).' },
        instance: { type: 'string', description: 'Instance name the joint moves (set).' },
        type: { type: 'string', enum: ['revolute', 'linear', 'cylindrical', 'planar', 'ball'], description: 'Default: revolute. cylindrical rotates and holds a fixed slide; planar/ball drive one number too (documented limitation).' },
        axis: { type: 'array', items: { type: 'number' }, description: 'Rotation/slide axis in world space. Default [0,0,1] revolute / [1,0,0] linear.' },
        origin: { type: 'array', items: { type: 'number' }, description: 'Point the rotation axis passes through. Default: the instance centre.' },
        value: { type: 'number', description: 'Current value in degrees (revolute) or mm (linear).' },
        min: { type: 'number', description: 'Lower end of the travel range: degrees for revolute, mm for linear. Driving clamps to it.' },
        max: { type: 'number', description: 'Upper end of the travel range (same unit as min).' },
        id: { type: 'string', description: 'Joint id: set creates/uses this id (default revolute-1 / linear-1), remove picks the joint to drop. `joint` is accepted as an alias.' },
        parent: { type: 'string', description: 'Parent joint id (set): this joint rides the parent joint\'s motion. Axis and origin remain in the undeformed rest frame of the assembly. Omit to make it a root. In hierarchy mode each instance may carry only one joint; joints already used as a parent by another joint cannot be removed until their children are removed or re-parented.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, assembly: { type: 'string' }, sceneId: { type: 'string' } } },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    execute: async ({ action, assembly, joint, id: idArg, ...spec }) => {
      // One name for the joint: `id` (0.45.0). `joint` stays as an alias.
      joint = joint ?? idArg
      let record
      try {
        record = findAssembly(assembly)
      } catch (error) {
        return failOf(error)
      }
      const mode = action ?? 'set'
      if (mode === 'list') {
        return {
          ok: true,
          assembly: record.id,
          title: record.title,
          sceneId: record.sceneId,
          explode: record.explode,
          joints: record.joints.map((j) => ({ id: j.id, instance: j.instance, type: j.type, axis: j.axis.map(round6), origin: j.origin.map(round6), value: round6(j.value), min: round6(j.min), max: round6(j.max), ...(j.parent ? { parent: j.parent } : {}) })),
        }
      }
      if (mode === 'remove') {
        const before = record.joints.length
        if (!record.joints.some((j) => j.id === joint)) return { ok: false, code: 'missing', error: `没有这个关节：${joint ?? '(未指定)'}` }
        // Removing a joint that other joints hang off would orphan or silently
        // detach a chain. Refuse and name the children so the caller can fix
        // the hierarchy deliberately.
        const kids = record.joints.filter((j) => j.parent === joint)
        if (kids.length) return { ok: false, code: 'conflict', error: `关节 ${joint} 还有子关节（${kids.map((j) => j.id).join(', ')}）：先移除它们或改挂 parent 再删`, hint: '先 cad_studio_joint set 给子关节换 parent 或 remove 子关节' }
        const editRm = bridge.beginAssemblyEdit(record, 'joint remove')
        record.joints = record.joints.filter((j) => j.id !== joint)
        const published = await bridge.republishAssembly(record)
        bridge.endAssemblyEdit(editRm, record)
        return { ok: true, assembly: record.id, removed: joint, sceneId: published.id, joints: record.joints.length }
      }
      const edit = bridge.beginAssemblyEdit(record, 'joint')
      let stored
      try {
        stored = bridge.setJoint(record, { ...spec, id: joint ?? spec.id })
      } catch (error) {
        return failOf(error)
      }
      const published = await bridge.republishAssembly(record)
      bridge.endAssemblyEdit(edit, record)
      return {
        ok: true,
        assembly: record.id,
        sceneId: published.id,
        joint: { id: stored.id, instance: stored.instance, type: stored.type, axis: stored.axis.map(round6), origin: stored.origin.map(round6), value: round6(stored.value), min: round6(stored.min), max: round6(stored.max), ...(stored.parent ? { parent: stored.parent } : {}) },
        joints: record.joints.length,
      }
    },
  })

  tool({
    name: 'cad_studio_drive',
    description: 'Drive a joint to a new value (degrees for revolute, mm for linear) and republish the assembly scene. This is the motion step: the geometry is untouched, only instance placements are re-solved.',
    parameters: {
      type: 'object',
      properties: {
        assembly: { type: 'string', description: 'Assembly id (asm-3) or unique title: instances use the solved joint/mate pose.' },
        joint: { type: 'string', description: 'Joint id. Default: the assembly\'s first joint.' },
        value: { type: 'number', description: 'New value (clamped to the joint range).' },
      },
      required: ['value'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, sceneId: { type: 'string' }, value: { type: 'number' } } },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    execute: async ({ assembly, joint, value }) => {
      let record
      try {
        record = findAssembly(assembly)
      } catch (error) {
        return failOf(error)
      }
      if (!record.joints.length) return { ok: false, code: 'missing', error: '这个装配还没有关节：先 cad_studio_joint set 建一个' }
      const id = joint ?? record.joints[0].id
      const edit = bridge.beginAssemblyEdit(record, 'drive')
      const moved = bridge.driveJoint(record, id, value)
      if (!moved) return { ok: false, code: 'missing', error: `没有这个关节：${id}（现有 ${record.joints.map((j) => j.id).join(', ')}）` }
      const published = await bridge.republishAssembly(record)
      bridge.endAssemblyEdit(edit, record)
      // The caller needs to know where the part ended up, not just the angle: a
      // joint solved from a different pivot is visually obvious but silent. The
      // joint object carries no pose — the published scene does.
      // publishScene returns { id, stats } — the placements live in memory.
      const posed = (bridge.scenes.get(published.id)?.instances ?? []).find((inst) => inst.name === moved.instance) ?? null
      return {
        ok: true,
        assembly: record.id,
        sceneId: published.id,
        joint: moved.id,
        instance: moved.instance,
        value: round6(moved.value),
        translate: posed ? posed.translate.map(round6) : null,
        rot: posed ? posed.rot.map(round6) : null,
        instances: published.stats.instances,
        volume: round6(published.stats.volume),
      }
    },
  })

  tool({
    name: 'cad_studio_mate',
    description: 'Place an assembly instance against another with a mate: concentric (axes collinear, axial distance = offset), flush (faces touch), or distance (faces `offset` apart along the axis). A mate is solved once per republish and then holds — it is not a driven joint. Use cad_studio_drive for the moving degrees of freedom.',
    parameters: {
      type: 'object',
      properties: {
        assembly: { type: 'string', description: 'Assembly id (asm-3) or unique title: instances use the solved joint/mate pose.' },
        action: { type: 'string', enum: ['set', 'list', 'remove'], description: 'Default: set.' },
        id: { type: 'string', description: 'Mate id (remove / replace). Default: mate-<n>.' },
        type: { type: 'string', enum: ['concentric', 'flush', 'distance'], description: 'concentric: make two axes collinear (offset = axial gap). flush: two faces touch. distance: faces hold `offset` apart along the axis.' },
        a: { type: 'string', description: 'Instance name that moves.' },
        b: { type: 'string', description: 'Instance name that stays put.' },
        axis: { type: 'array', items: { type: 'number' }, description: 'Mate axis. Default [0,0,1].' },
        offset: { type: 'number', description: 'mm: axial distance (concentric) or face gap (distance). flush requires 0.' },
        side: { type: 'number', description: '+1 puts `a` on the positive side of `b` (default), -1 the negative side.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, sceneId: { type: 'string' } } },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    execute: async ({ assembly, action, id, type, a, b, axis, offset, side }) => {
      let record
      try {
        record = findAssembly(assembly)
      } catch (error) {
        return failOf(error)
      }
      const list = () => (record.mates ?? []).map((m) => ({ ...m, axis: m.axis.map(round6) }))
      const want = action ?? 'set'
      if (want === 'list') {
        return { ok: true, assembly: record.id, sceneId: record.sceneId, mates: list(), instances: record.base.map((x) => x.name) }
      }
      if (want === 'remove') {
        const target = String(id ?? '')
        const edit = bridge.beginAssemblyEdit(record, `mate remove ${target}`)
        const gone = bridge.removeMate(record, target)
        if (!gone) {
          const have = (record.mates ?? []).map((m) => m.id).join(', ') || '（没有）'
          return { ok: false, code: 'missing', error: `没有这个约束：${target}（现有 ${have}）` }
        }
        const published = await bridge.republishAssembly(record)
        bridge.endAssemblyEdit(edit, record)
        return { ok: true, assembly: record.id, sceneId: published.id, removed: gone.id, mates: list(), instances: published.stats.instances }
      }
      let value
      try {
        value = normalizeMate(record, { id, type, a, b, axis, offset, side })
      } catch (error) {
        return failOf(error)
      }
      const edit = bridge.beginAssemblyEdit(record, `mate ${value.type} ${value.a}→${value.b}`)
      bridge.setMate(record, value)
      const published = await bridge.republishAssembly(record)
      bridge.endAssemblyEdit(edit, record)
      return {
        ok: true,
        assembly: record.id,
        sceneId: published.id,
        mate: { ...value, axis: value.axis.map(round6) },
        mates: list(),
        instances: published.stats.instances,
        volume: round6(published.stats.volume),
      }
    },
  })

  tool({
    name: 'cad_studio_explode',
    description: 'Exploded view: push every instance radially away from the assembly centre by `factor` (0 = assembled, 0.5 = half the distance outward). Republished scene only — geometry and exports are untouched.',
    parameters: {
      type: 'object',
      properties: {
        assembly: { type: 'string', description: 'Assembly id (asm-3) or unique title: instances use the solved joint/mate pose.' },
        factor: { type: 'number', description: '0 assembled … 4 fully exploded. Default 1.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, sceneId: { type: 'string' }, explode: { type: 'number' } } },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }],
    },
    execute: async ({ assembly, factor }) => {
      let record
      try {
        record = findAssembly(assembly)
      } catch (error) {
        return failOf(error)
      }
      const edit = bridge.beginAssemblyEdit(record, 'explode')
      const next = bridge.setExplode(record, factor ?? 1)
      if (next === null) return { ok: false, code: 'bad-input', error: 'factor 必须是数字' }
      const published = await bridge.republishAssembly(record)
      bridge.endAssemblyEdit(edit, record)
      return { ok: true, assembly: record.id, sceneId: published.id, explode: round6(next), instances: published.stats.instances }
    },
  })


  // ---- Model documents: the state that makes "chat and draw" incremental ----
  // A model is {name, params, script, history}. Every rebuild replays the same
  // script against the current params, so "把高度改成 120" is a one-field edit
  // instead of the agent re-sending (and me re-deriving) the whole script.

  const MODEL_NAME = /^[\p{L}\p{N}_-]{1,60}$/u
  const modelFile = (name, dir) => join(dir, `${name}.json`)

  const checkName = (raw) => {
    const value = String(raw ?? '').trim()
    if (!MODEL_NAME.test(value)) {
      throw new ToolFailure('bad-input', '模型名只能用中英文、数字、下划线或连字符（1–60 字）')
    }
    return value
  }

  // ---- folders -------------------------------------------------------------
  // A "disk drive" for models: folders are plain paths stored next to the model
  // files (not in the scene pointer), so they travel with a models dir and stay
  // valid when the panel runs in another process. Storage stays flat on disk — a
  // folder is metadata, not a directory — which keeps names, history and scene
  // pointers intact when a document moves.
  const FOLDER_FILE = '.folders.json'
  const normalizeFolder = (raw) => {
    if (raw === undefined || raw === null) return ''
    const parts = String(raw).replace(/\\/g, '/').split('/').map((x) => x.trim()).filter(Boolean)
    if (!parts.length) return ''
    for (const seg of parts) {
      if (seg === '.' || seg === '..') throw new ToolFailure('bad-input', '文件夹路径不能包含 . 或 ..')
      if (seg.length > 40) throw new ToolFailure('bad-input', `文件夹名太长（每段最多 40 字）：${seg}`)
    }
    const path = parts.join('/')
    if (path.length > 120) throw new ToolFailure('bad-input', '文件夹路径太长（最多 120 字）')
    return path
  }
  const folderParents = (path) => {
    const out = []
    const segs = String(path).split('/').filter(Boolean)
    for (let i = 1; i <= segs.length; i += 1) out.push(segs.slice(0, i).join('/'))
    return out
  }
  const readFolders = async (dir) => {
    try {
      const raw = JSON.parse(await readFile(join(dir, FOLDER_FILE), 'utf8'))
      return Array.isArray(raw.folders) ? raw.folders.map(String).filter(Boolean) : []
    } catch {
      return []
    }
  }
  const writeFolders = async (dir, list) => {
    const uniq = [...new Set(list.map(String).filter(Boolean))].sort()
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, FOLDER_FILE), JSON.stringify({ version: 1, folders: uniq }, null, 2), 'utf8')
    return uniq
  }
  // Folders that documents actually live in show up even if nobody created them
  // explicitly, so a hand-edited file can never make its folder invisible.
  const folderInventory = async (dir) => {
    const used = new Set(await readFolders(dir))
    let names = []
    try {
      names = (await readdir(dir)).filter((f) => f.endsWith('.json') && !f.startsWith('.')).map((f) => f.slice(0, -5))
    } catch { names = [] }
    const docs = []
    for (const n of names) {
      try {
        const doc = JSON.parse(await readFile(modelFile(n, dir), 'utf8'))
        const folder = typeof doc.folder === 'string' ? doc.folder : ''
        if (folder) folderParents(folder).forEach((x) => used.add(x))
        docs.push({ name: n, folder })
      } catch { /* an unreadable file must not fail the whole listing */ }
    }
    for (const f of [...used]) folderParents(f).forEach((x) => used.add(x))
    return { folders: [...used].sort(), docs }
  }

  const readModel = async (name, dir) => {
    const key = checkName(name)
    let text
    try {
      text = await readFile(modelFile(key, dir), 'utf8')
    } catch {
      throw new ToolFailure('missing', `没有这个模型：${key}（可先 cad_studio_doc list 看看有哪些）`)
    }
    const doc = JSON.parse(text)
    assertNotNewerSchema(doc, `模型文档 ${key}`, modelFile(key, dir), DOC_SCHEMA_VERSION)
    if (doc.schemaVersion === undefined) doc.migratedFrom = doc.schema ?? 1
    doc.schemaVersion = DOC_SCHEMA_VERSION
    doc.params = doc.params && typeof doc.params === 'object' ? doc.params : {}
    doc.paramMeta = normalizeParamMeta(doc.paramMeta, doc.params)
    doc.history = Array.isArray(doc.history) ? doc.history : []
    // Two document shapes share one file format: a Python script with params, or
    // a declarative feature list. Older files predate the field and are scripts.
    doc.kind = doc.kind === 'features' ? 'features' : 'script'
    doc.features = Array.isArray(doc.features) ? doc.features : []
    // Schema 2 keeps the list under `graph.nodes`; `features` stays the in-memory
    // name so every caller keeps working. Reading an old file migrates it.
    if (doc.graph && Array.isArray(doc.graph.nodes)) doc.features = doc.graph.nodes
    if (!doc.sketches || typeof doc.sketches !== 'object' || Array.isArray(doc.sketches)) doc.sketches = {}
    doc.schema = 2
    // Named dimensions/expressions (schema 2): only finite numbers survive.
    doc.vars = doc.vars && typeof doc.vars === 'object' && !Array.isArray(doc.vars)
      ? Object.fromEntries(Object.entries(doc.vars).filter(([, v]) => Number.isFinite(v)))
      : {}
    doc.tip = typeof doc.tip === 'string' && doc.tip ? doc.tip : null
    doc.undo = Array.isArray(doc.undo) ? doc.undo : []
    doc.redo = Array.isArray(doc.redo) ? doc.redo : []
    // Change ledger: every write bumps `rev` and appends one readable row, and
    // `seen` records how far each side (tool vs panel) has caught up. A human's
    // edit is therefore visible to the agent on its very next tool result.
    doc.rev = Number.isFinite(doc.rev) ? doc.rev : 0
    doc.changes = Array.isArray(doc.changes) ? doc.changes : []
    doc.seen = doc.seen && typeof doc.seen === 'object' && !Array.isArray(doc.seen) ? doc.seen : {}
    doc.folder = typeof doc.folder === 'string' ? normalizeFolder(doc.folder) : ''
    for (const f of doc.features) {
      if (!f || typeof f !== 'object') continue
      if (typeof f.suppressed === 'boolean') f.enabled = f.suppressed !== true
      // Older docs picked up a stray params.suppressed from a normalizer bug;
      // it changed the op hash for no geometric reason, so drop it on read.
      if (f.params && typeof f.params === 'object' && 'suppressed' in f.params) delete f.params.suppressed
    }
    return doc
  }

  const writeModel = async (doc, dir) => {
    await mkdir(dir, { recursive: true })
    doc.schema = 2
    doc.schemaVersion = DOC_SCHEMA_VERSION
    // Only feature documents have a graph; a script document is code-not-data.
    if (Array.isArray(doc.features)) {
      doc.graph = { tip: doc.tip ?? null, nodes: doc.features }
      for (const f of doc.features) f.suppressed = f.enabled === false
    }
    const body = JSON.stringify(doc, null, 2)
    await writeFile(modelFile(doc.name, dir), body, 'utf8')
    return doc
  }

  /* ------------------------------------------------------------------ */
  /* Change ledger — who changed what, so the other side finds out.      */
  /* ------------------------------------------------------------------ */

  /** Spoken in the reader's language: a person reads 面板, the agent 会话. */
  // The persisted pointer carried only {id,title,at} for a long time while the
  // panel resolves appearance, the change ledger and the deps list from docKey.
  // Whenever a pointer leaves this module (route or memory), back-fill it from
  // the matching history row so an old state.json heals on read.
  function pointerRow(parsed, id) {
    const rows = Array.isArray(parsed?.history) ? parsed.history : []
    const wanted = id || parsed?.latest?.id
    const row = rows.find((r) => r && r.id === wanted)
    if (row) return { ...row }
    return parsed?.latest ?? null
  }

  const CHANGE_BY = { agent: '会话', panel: '面板', external: '外部' }

  /** Append one row and bump the revision; callers write the file after this. */
  const recordChange = (doc, { by, kind, detail }) => {
    const who = CHANGE_BY[by] ? by : 'agent'
    // A freshly built document object never went through readModel, so the
    // ledger fields may not exist yet.
    if (!Array.isArray(doc.changes)) doc.changes = []
    if (!doc.seen || typeof doc.seen !== 'object') doc.seen = {}
    doc.rev = (Number(doc.rev) || 0) + 1
    doc.changes.push({
      rev: doc.rev,
      at: new Date().toISOString(),
      by: who,
      kind: String(kind),
      detail: String(detail || kind).slice(0, 240),
    })
    if (doc.changes.length > 60) doc.changes.splice(0, doc.changes.length - 60)
    return doc.changes[doc.changes.length - 1]
  }

  /** Rows the given side has not caught up with — never its own. */
  const pendingChanges = (doc, by) => {
    const seen = Number((doc.seen || {})[by] ?? 0)
    return (doc.changes || []).filter((c) => c.rev > seen && c.by !== by)
  }

  /**
   * Read-before-write. A digest attached to the result arrives too late when the
   * very next call is a write — the damage is done before the agent reads it. So
   * a write from one side is refused once when the other side changed the model
   * since that side last looked. The agent re-issues with ifRev (the revision it
   * just saw) or force, which is the explicit "yes, overwrite that".
   */
  const foreignWriteGuard = (doc, by, args) => {
    const pending = pendingChanges(doc, by)
    if (!pending.length) return null
    if (args && args.force === true) return { ok: true, rows: changeRows(pending) }
    const ifRev = Number(args && args.ifRev)
    if (Number.isFinite(ifRev) && ifRev === Number(doc.rev)) return { ok: true, rows: changeRows(pending) }
    return { ok: false, rows: changeRows(pending) }
  }

  /** The refusal a guarded write returns: no file touched, rows in hand. */
  const guardRefusal = (doc, guard, by) => {
    const latest = guard.rows[guard.rows.length - 1]
    return {
      ok: false,
      code: 'conflict',
      needsReview: true,
      model: doc.name,
      conflict: { rev: Number(doc.rev) || 0, rows: guard.rows },
      hint: `${latest.by}刚在这个模型上改了 ${guard.rows.length} 处（最新一条：${latest.detail}），这次改动没有执行。看清楚了再重发：带 ifRev=${Number(doc.rev) || 0} 表示在最新版上改，或 force=true 表示认可覆盖。`,
    }
  }

  /** One line a human can read, so the digest means something without a lookup. */
  const changeRows = (rows) => rows.map((c) => ({
    rev: c.rev,
    at: c.at,
    by: CHANGE_BY[c.by] ?? c.by,
    kind: c.kind,
    detail: c.detail,
  }))

  /**
   * Attach "what you missed" to a tool result and mark the caller caught up.
   * This rides on the result the agent was going to read anyway, so a human
   * edit reaches it before its next write — no extra round trip and no
   * message injection into the session.
   */
  const withChanges = async (doc, by, out, dir) => {
    const pending = pendingChanges(doc, by)
    const rows = changeRows(pending)
    const digest = { rev: Number(doc.rev) || 0, pending: rows.length, rows }
    if (rows.length) {
      const first = rows[0]
      digest.hint = `自你上次看到这个模型后，${first.by}改了 ${rows.length} 处：${first.detail}${rows.length > 1 ? ' 等' : ''}。先看清楚再动，别把人的改动覆盖掉。`
      doc.seen = doc.seen && typeof doc.seen === 'object' ? doc.seen : {}
      doc.seen[by] = doc.rev
      try { await writeModel(doc, dir) } catch {}
    }
    return { ...out, changes: digest }
  }

  /** Public view of a feature list: what the panel renders as editable rows. */
  const publicFeatures = (doc) => doc.features.map((f) => ({
    id: f.id,
    kind: f.kind,
    label: f.label ?? '',
    params: f.params ?? {},
    enabled: f.enabled !== false,
    suppressed: f.enabled === false,
  }))

  /** Feature objects to flat ops (`{kind, ...params}`) for the Python emitter. */
  /**
   * Nodes to evaluate, in order, honouring `tip` (rollback bar) and suppression.
   *
   * A suppressed node is not "skip and keep going": everything after it was
   * built on a shape that no longer exists, so evaluation stops there and the
   * rest is reported as blocked. This mirrors FreeCAD/Onshape rather than
   * silently computing against the wrong shape.
   */
  const featureOps = (doc, { stopAtSuppressed = true } = {}) => {
    const list = Array.isArray(doc.features) ? doc.features : []
    const tipAt = doc.tip ? list.findIndex((f) => String(f.id) === String(doc.tip)) : -1
    const end = tipAt >= 0 ? tipAt + 1 : list.length
    const ops = []
    for (let i = 0; i < end; i += 1) {
      const f = list[i]
      if (!f) continue
      // Suppression skips the node. Until typed selectors land (Phase 2) we
      // cannot tell whether a later node depended on its outputs, so skipping
      // is the honest default: the graph shows it as skipped, and a node that
      // really needed it will fail loudly instead of silently reading something
      // else. (Stopping the whole chain would break the common "mute one fillet
      // and keep working" case.)
      if (f.enabled === false) {
        if (stopAtSuppressed) ops.push({ kind: '__skip__', _id: f.id, _label: f.label || '' })
        continue
      }
      const where = `特征 ${f.id}${f.label ? `（${f.label}）` : ''} ${f.kind}`
      ops.push({ kind: f.kind, ...resolveParams(f.params ?? {}, doc.vars, where), _id: f.id, _label: f.label || '' })
    }
    return ops
  }

  const FEATURE_FIELDS = ['id', 'kind', 'label', 'params', 'enabled', 'suppressed']

  /**
   * Accept both shapes: `{kind:'box', params:{size:…}}` and the flatter
   * `{kind:'box', size:…}` an agent tends to write.
   */
  // Sketches live in the same document as the features, so one file is the
  // whole model: geometry + constraints in, wires out at rebuild time.
  const normalizeSketches = (raw, base = {}) => {
    const out = { ...(base && typeof base === 'object' ? base : {}) }
    if (raw === undefined) return out
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ToolFailure('bad-input', 'sketches 必须是 {名字: {geometry:[…], constraints:[…]}}')
    for (const [name, sk] of Object.entries(raw)) {
      if (sk === null) { delete out[name]; continue }
      if (!sk || typeof sk !== 'object') throw new ToolFailure('bad-input', `sketch ${name} 必须是对象`)
      const geometry = Array.isArray(sk.geometry) ? sk.geometry : []
      const constraints = Array.isArray(sk.constraints) ? sk.constraints : []
      if (!geometry.length) throw new ToolFailure('bad-input', `sketch ${name} 的 geometry 不能为空`)
      for (const g of geometry) {
        if (!g || typeof g.type !== 'string') throw new ToolFailure('bad-input', `sketch ${name} 的 geometry 每项都要有 type（line/circle/arc）`)
      }
      for (const c of constraints) {
        if (!c || typeof c.type !== 'string') throw new ToolFailure('bad-input', `sketch ${name} 的 constraints 每项都要有 type`)
      }
      out[name] = { geometry, constraints }
    }
    return out
  }

  const normalizeFeature = (doc, raw) => {
    if (!raw || typeof raw !== 'object') throw new ToolFailure('bad-input', 'feature 必须是对象（至少给 kind）')
    const kind = String(raw.kind ?? '')
    if (!FEATURE_KINDS.includes(kind)) {
      throw new ToolFailure('bad-input', `不支持的特征：${kind || '(空)'}（可用 ${FEATURE_KINDS.join(' / ')}）`)
    }
    const params = raw.params && typeof raw.params === 'object' ? { ...raw.params } : {}
    for (const [k, v] of Object.entries(raw)) if (!FEATURE_FIELDS.includes(k)) params[k] = v
    let maxId = 0
    for (const f of doc.features) {
      const hit = /^f(\d+)$/.exec(String(f.id ?? ''))
      if (hit) maxId = Math.max(maxId, Number(hit[1]))
    }
    const id = /^f\d+$/.test(String(raw.id ?? '')) ? String(raw.id) : `f${maxId + 1}`
    const label = String(raw.label ?? '').slice(0, 40)
    // Validate here, not in FreeCAD: a missing `with` used to surface as
    // "第 10 步（cut）失败：'with'" — a KeyError with no idea which row to fix.
    const num = (v) => typeof v === 'number' && Number.isFinite(v)
    const pos = (v) => num(v) && v > 0
    const triple = (v) => Array.isArray(v) && v.length === 3 && v.every(num)
    const where = `特征 ${id}${label ? `（${label}）` : ''} ${kind}`
    const need = (cond, hint) => {
      if (!cond) throw new ToolFailure('bad-input', `${where}：${hint}`)
    }
    const tool = (v) => v && typeof v === 'object' && ['box', 'cylinder', 'sphere', 'cone', 'torus', 'hole', 'extrude', 'revolve'].includes(String(v.kind))
    // Expressions are legal in the document, numbers at validation time.
    let probe = params
    try { probe = resolveParams(params, doc.vars, where) } catch (error) { throw new ToolFailure('bad-input', `${where}：${error.message}`) }
    // `at` is either a point or an anchor on a face ({ref, offset}).
    if (probe.at && typeof params.at === 'object' && !Array.isArray(probe.at)) {
      need(probe.at.ref && typeof params.at.ref === 'object', 'at.ref 需要一个面选择器（如 {axis:"Z",mode:"aligned",dir:"+",type:"plane"}）')
      need(probe.at.offset === undefined || triple(probe.at.offset), 'at.offset 需要 [x,y,z]')
    }
    const withs = probe.with
    if (kind === 'box') need(triple(probe.size) && probe.size.every(pos), '需要 size:[dx,dy,dz]（三个正数）')
    else if (kind === 'cylinder') need(pos(probe.r) && pos(probe.h), '需要 r>0 与 h>0')
    else if (kind === 'sphere') need(pos(probe.r), '需要 r>0')
    else if (kind === 'cone') need(num(probe.r1) && num(probe.r2) && pos(probe.h), '需要 r1 / r2 / h>0')
    else if (kind === 'torus') need(pos(probe.r1) && pos(probe.r2), '需要 r1>0（主半径）与 r2>0（管半径）')
    else if (kind === 'extrude') {
      // `return` here would return from normalizeFeature itself and push
      // `undefined` into doc.features (that cost me a crash on feature.id).
      const fromSketch = typeof probe.sketch === 'string' && probe.sketch
      if (fromSketch) {
        need(pos(probe.h) || triple(probe.dir), `${where} extrude：给 sketch 时仍需要 h>0 或 dir:[dx,dy,dz]`)
      } else {
        const points = Array.isArray(probe.points) ? probe.points : []
        need(points.length >= 3, '需要 points（至少 3 个 [x,y] 或 [x,y,z] 剖面点；或给 sketch:"S1" 用文档里的草图）')
        need(points.every((q) => Array.isArray(q) && q.length >= 2 && q.slice(0, 3).every(num)), 'points 的每个点都要是数字数组')
        need(pos(probe.h) || triple(probe.dir), '需要 h>0（沿 +Z 挤出）或 dir:[dx,dy,dz]（任意方向）')
      }
    } else if (kind === 'loft') {
      const sections = probe.sections
      need(Array.isArray(sections) && sections.length >= 2, `${where} loft：需要至少两个 sections，例如 [{sketch:"S1"},{sketch:"S2",at:[0,0,40]}]`)
      for (const sec of sections) {
        need(sec && typeof sec === 'object' && typeof sec.sketch === 'string' && sec.sketch, `${where} loft：每个 section 都要有 sketch 名字`)
        if (sec.at !== undefined) need(Array.isArray(sec.at) && sec.at.length === 3 && sec.at.every((v) => Number.isFinite(v)), `${where} loft：section.at 必须是 [x,y,z]`)
      }
    } else if (kind === 'sweep') {
      need(typeof probe.sketch === 'string' && probe.sketch, `${where} sweep：需要 sketch（截面轮廓）`)
      const path = probe.path
      need(Array.isArray(path) && path.length >= 2, `${where} sweep：需要 path，至少两个点 [[x,y,z], …]`)
      for (const pt of path) need(Array.isArray(pt) && pt.length === 3 && pt.every((v) => Number.isFinite(v)), `${where} sweep：path 的每一项都必须是 [x,y,z]`)
    } else if (kind === 'revolve') {
      const points = Array.isArray(probe.points) ? probe.points : []
      need(points.length >= 2, '需要 points（至少 2 个 [x,z] 剖面点）')
    } else if (kind === 'fuse' || kind === 'cut' || kind === 'common') {
      const list = Array.isArray(withs) ? withs : withs ? [withs] : []
      need(list.length > 0, `需要 with 子图元（{kind:"box",size:[…]}，或用数组一次减/并多个）`)
      need(list.every(tool), 'with 里的每一项都要是图元（box/cylinder/sphere/cone/torus/hole/extrude/revolve），且带 kind')
    } else if (kind === 'hole') {
      // The kernel subtracts a hole only inside {kind:"cut", with:{…}}; a bare
      // hole step used to be skipped without a word and the plate came out solid.
      throw new ToolFailure('bad-input', `${where}：hole 不能单独当一个特征，写成 {kind:"cut", with:{kind:"hole", at:[x,y,z], r:r 或 d:d, depth:d}}`)
    } else if (kind === 'fillet') need(pos(probe.r), '需要 r>0')
    else if (kind === 'chamfer') need(pos(probe.d), '需要 d>0')
    else if (kind === 'shell') need(pos(probe.t), '需要 t>0（壁厚）')
    else if (kind === 'pattern_linear') need(triple(probe.delta) && num(probe.count) && probe.count >= 2, '需要 delta:[dx,dy,dz] 与 count>=2')
    else if (kind === 'pattern_circular') need(num(probe.count) && probe.count >= 2, '需要 count>=2')
    else if (kind === 'translate') need(triple(probe.v), '需要 v:[dx,dy,dz]')
    else if (kind === 'rotate') need(num(probe.deg), '需要 deg（角度）')
    return {
      id,
      kind,
      label,
      params: JSON.parse(JSON.stringify(params)),
      enabled: raw.enabled !== false,
    }
  }

  /**
   * Rebuild a model. Script documents replay `script` against `params`; feature
   * documents re-emit the whole feature list — which is why editing one feature
   * is cheap and cannot leave the model half-updated.
   */
  /**
   * Per-node status for the panel and for the caller: ok / failed / blocked /
   * skipped. Derived from what the kernel actually executed, not guessed.
   */
  // True when this step hangs off a face (`at.ref`) instead of absolute XYZ.
  const anchoredOn = (params) => {
    if (!params || typeof params !== 'object') return false
    const has = (v) => Boolean(v && typeof v === 'object' && v.ref)
    if (has(params.at)) return true
    const w = params.with
    return Array.isArray(w) ? w.some((x) => has(x?.at)) : has(w?.at)
  }

  const graphView = (doc, out) => {
    const list = Array.isArray(doc.features) ? doc.features : []
    const errors = Array.isArray(out?.errors) ? out.errors : []
    const failedAt = new Map(errors.map((e) => [String(e.id), e]))
    const executed = Number.isFinite(out?.executed) ? Number(out.executed) : null
    const tipAt = doc.tip ? list.findIndex((f) => String(f.id) === String(doc.tip)) : -1
    const end = tipAt >= 0 ? tipAt + 1 : list.length
    let why = ''
    const nodes = list.map((f, i) => {
      const base = { id: f.id, kind: f.kind, label: f.label ?? '', suppressed: f.enabled === false }
      if (i >= end) return { ...base, status: 'skipped', message: '在回滚点之后' }
      if (why) return { ...base, status: 'blocked', message: why }
      // Skipping is not a failure: the node is not evaluated, the tree keeps
      // building (see featureOps).
      if (base.suppressed) return { ...base, status: 'skipped', message: '被抑制（跳过）' }
      const err = failedAt.get(String(f.id))
      if (err) { why = `因为 ${f.id} 失败`; return { ...base, status: 'failed', message: err.message } }
      if (executed !== null && i >= executed) { why = `因为 ${f.id} 没有执行`; return { ...base, status: 'blocked', message: why } }
      return { ...base, status: 'ok', message: '' }
    })
    // Dependencies are a chain, not a secret: features are evaluated in order
    // and each one consumes the shape the previous one produced. Saying so
    // out loud is what lets the panel answer "what breaks if I change this?"
    // without inventing a graph we do not have.
    const withDeps = nodes.map((n, i) => ({
      ...n,
      dependsOn: i > 0 ? [String(nodes[i - 1].id)] : [],
      dependents: i + 1 < nodes.length ? [String(nodes[i + 1].id)] : [],
      // An anchored primitive (`at.ref`) also follows the face it names, which
      // is the only non-sequential edge we support today.
      anchored: anchoredOn(list[i]?.params),
    }))
    // "Which feature ate how much" is the question the feature list kept
    // failing: toggling each node and measuring cost one round trip per node
    // (issue #54.3). The kernel reports the running volume per feature; expose
    // it as volumeAfter plus the delta against the previous executed node.
    const vols = out?.nodeVolumes && typeof out.nodeVolumes === 'object' ? out.nodeVolumes : null
    let prevVolume = null
    const withVolumes = withDeps.map((n) => {
      let volumeAfter = null
      if (vols && n.status === 'ok' && Number.isFinite(Number(vols[n.id]))) volumeAfter = round6(Number(vols[n.id]))
      const volumeDelta = volumeAfter !== null && prevVolume !== null ? round6(volumeAfter - prevVolume) : null
      if (volumeAfter !== null) prevVolume = volumeAfter
      return { ...n, volumeAfter, volumeDelta }
    })
    return { tip: doc.tip ?? null, nodes: withVolumes }
  }

  /**
   * The published scene doubles as the panel's view of the document: it carries
   * params, their descriptions, the feature list and the tip. A rebuild that
   * decides "nothing changed, skip the kernel" still has to refresh that surface,
   * otherwise a description edit would never reach the drawer.
   */
  const writeSceneSurface = async (doc, sceneId, graph) => {
    const scene = sceneId ? bridge.scenes?.get(sceneId) : null
    if (!scene) return null
    if (graph) scene.graph = graph
    scene.params = doc.params ?? {}
    scene.paramMeta = doc.paramMeta ?? {}
    if (doc.kind === 'features') {
      scene.features = publicFeatures(doc)
      scene.sketches = doc.sketches ?? {}
      scene.tip = doc.tip ?? null
    }
    try {
      const packed = await bridge.packScene(sceneId, scene)
      await bridge.rewriteSceneFile(sceneId, packed)
      if (bridge.latest && bridge.latest.id === sceneId) bridge.latest.scene = packed
    } catch { /* the scene is already published; stale JSON meta is not fatal */ }
    return scene
  }

  const rebuild = async (doc, dir, { note } = {}) => {
    const isFeatures = doc.kind === 'features'
    // Incremental recompute (DESIGN §5.3): hash the op chain once, find the
    // deepest BREP prefix already on disk, and let the kernel start there.
    // A rebuild of an unchanged document skips the kernel entirely.
    let cache = null
    let resume = null
    let hashes = []
    if (isFeatures) {
      const ops = featureOps(doc)
      hashes = chainHashes(ops, JSON.stringify(doc.sketches ?? {}))
      const cacheDir = brepCacheDir()
      try { await mkdir(cacheDir, { recursive: true }) } catch {}
      cache = { dir: cacheDir, hashes }
      for (let k = hashes.length - 1; k >= 0; k -= 1) {
        const candidate = join(cacheDir, `f_${hashes[k]}.brep`)
        if (existsSync(candidate)) { resume = { index: k + 1, brep: candidate }; break }
      }
      const fullHash = hashes[hashes.length - 1] ?? ''
      const keep = doc.stats?.sceneId && bridge.scenes?.has(doc.stats.sceneId)
      if (fullHash && keep && doc.stats?.hash === fullHash) {
        // Nothing changed and the scene is still live: no kernel run at all — but
        // the document's editable surface may still have changed (a param renamed,
        // a description added), so refresh what the panel reads before returning.
        const sameGraph = graphView(doc, { errors: [], executed: hashes.length, nodeVolumes: doc.stats?.nodeVolumes })
        await writeSceneSurface(doc, doc.stats.sceneId, sameGraph)
        try { await bridge.persist() } catch {}
        return {
          ok: true, evaluated: true, cached: hashes.length, computed: 0, name: doc.name, dir,
          graph: sameGraph,
          errors: [], run: doc.run, params: doc.params, paramMeta: doc.paramMeta ?? {},
          volume: doc.stats.volume,
          triangles: doc.stats.triangles, sceneId: doc.stats.sceneId, bounds: doc.stats.bounds,
          note: doc.note, revalidated: true,
        }
      }
    }
    // A fuse/cut chain leaves coplanar seams: the volume is right, the face count
    // and the STEP size are not. Feature chains are emitted clean, script models
    // are not, so only they get the tail (doc.unify === false opts out).
    const unifyTail = doc.unify === false ? '' : `
try:
    _sc = globals().get("scene")
    if _sc is not None and hasattr(_sc, "removeSplitter"):
        _u = _sc.removeSplitter()
        if _u is not None and hasattr(_u, "Solids") and len(_u.Solids):
            scene = _u
except Exception:
    pass
try:
    if globals().get("scene") is not None:
        _o = globals().get("__out")
        if not isinstance(_o, dict):
            _o = {}
            __out = _o
        _o["faces"] = len(globals()["scene"].Faces)
except Exception:
    pass
`
    const code = isFeatures
      ? featuresScript(featureOps(doc), null, { cache, resume, sketches: doc.sketches })
      : `${PRELUDE}\nP = ${JSON.stringify(doc.params ?? {})}\n${scriptBody(doc.script)}\n${unifyTail}`
    // The scene carries the document's editable surface: the panel reads params
    // (and their descriptions) off the published meta rather than a second call.
    const paramMeta = doc.paramMeta ?? {}
    const meta = isFeatures
      ? { model: doc.name, features: publicFeatures(doc), sketches: doc.sketches ?? {}, tip: doc.tip ?? null, params: doc.params ?? {}, paramMeta }
      : { model: doc.name, params: doc.params ?? {}, paramMeta }
    doc.run = (doc.run ?? 0) + 1
    doc.updatedAt = new Date().toISOString()
    // One row per model: a rebuild rewrites the model's existing scene.
    const out = await bridge.run(code, {
      title: doc.name,
      meta,
      docKey: `model:${doc.name}`,
      sceneId: doc.stats?.sceneId || '',
    })
    if (out.ok === false) {
      // "line 45" is only useful with the text of line 45 attached.
      const line = Number.isFinite(out.line) ? out.line : null
      const sourceLine = line && doc.script ? String(doc.script.split('\n')[line - 1] ?? '').trim() : ''
      return { ...out, name: doc.name, params: doc.params, graph: graphView(doc, out), ...(line ? { line, source_line: sourceLine } : {}) }
    }
    // run() returns volume/bounds but not triangle count, so read it back from
    // the row that was just published (a null here forced the panel to guess).
    const sceneId = out.sceneId ?? ''
    // A script model can only report through __out and print(); rebuild used to
    // drop both, so `doc update` answered with nothing but errors: [].
    const reported = { ...out }
    for (const k of ['ok', 'sceneId', 'published', 'volume', 'bounds', 'triangles', 'faces', 'errors',
      'executed', 'cached', 'computed', 'stderr', 'hint', 'title', 'measure', 'interference',
      'instances', 'parts', 'bytes', 'exported', 'files', 'stl', 'warn', 'stdout']) delete reported[k]
    const printed = typeof out.stdout === 'string' && out.stdout ? out.stdout : null
    const row = sceneId ? bridge.history.find((h) => h.id === sceneId) : null
    doc.stats = {
      volume: out.volume ?? null,
      triangles: row?.triangles ?? null,
      faces: Number.isFinite(out.faces) ? out.faces : null,
      bounds: out.bounds ?? null,
      sceneId,
      at: doc.updatedAt,
      hash: hashes[hashes.length - 1] ?? '',
      cached: out.cached ?? 0,
      nodeVolumes: out.nodeVolumes && typeof out.nodeVolumes === 'object' ? out.nodeVolumes : {},
    }
    if (note) doc.note = note
    // The scene was published before the kernel reported which nodes failed, so
    // attach the statuses now: the panel paints dots from payload.graph.
    const graph = graphView(doc, out)
    const patched = await writeSceneSurface(doc, sceneId, graph)
    if (patched) patched.cache = { cached: out.cached ?? 0, computed: out.computed ?? null, of: hashes.length }
    if (patched) { try { await bridge.persist() } catch {} }
    await writeModel(doc, dir)
    if (isFeatures && hashes.length) {
      // Cheap housekeeping, off the hot path: a 400-file / 14-day cap keeps the
      // cache from growing without bound in a long-lived install.
      try { pruneBrepCache(brepCacheDir()) } catch {}
    }
    return {
      ok: true,
      evaluated: !(Array.isArray(out.errors) && out.errors.length > 0),
      name: doc.name,
      dir,
      graph,
      cached: out.cached ?? 0,
      computed: out.computed ?? null,
      errors: Array.isArray(out.errors) ? out.errors : [],
      run: doc.run,
      params: doc.params,
      volume: doc.stats.volume,
      triangles: doc.stats.triangles,
      faces: doc.stats.faces ?? null,
      sceneId: doc.stats.sceneId,
      published: Boolean(doc.stats.sceneId),
      ...(printed ? { stdout: printed } : {}),
      ...(Object.keys(reported).length ? { out: reported } : {}),
      updatedAt: doc.updatedAt,
    }
  }

  tool({
    name: 'cad_studio_doc',
    description: 'Read and edit a parametric model document (actions: list, show, create, update, patch, revert, delete, rename, duplicate, move). A model stores its Python script plus a params dict; updating params rebuilds the same script, so a follow-up edit ("把高度改成 120") only changes one field instead of rewriting the model. With kind="features" the document is a declarative feature list instead, editable one feature at a time via cad_studio_edit. The script sees the params as `P` (e.g. `h = P.get("高", 107)`) and must bind the shape to show to `scene`.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'show', 'create', 'update', 'patch', 'revert', 'delete', 'rename', 'duplicate', 'move'], description: 'list / show / create / update / patch / revert / delete / rename / duplicate / move. To change ONE constant or line, use patch (find/replace, the anchor must match exactly once) instead of re-sending the whole script with update; revert with rev:N restores the state recorded before revision N. update reports `defs` and warns about duplicate def names.' },
        folder: { type: 'string', description: 'Folder path for create / move ("鱼缸/背滤" or "" for the root). Folders are metadata: the model file never changes location, so moving never breaks history or exports.' },
        name: { type: 'string', description: 'Model name (中英文/数字/下划线/连字符).' },
        script: { type: 'string', description: 'FreeCAD Python source; reads params from `P`, binds the result to `scene`. Required for create unless kind is "features" or `from` is given.' },
        from: { type: 'string', description: 'create-only: import an existing STEP/IGES/BREP file as a script model. The generated script binds `scene` to that shape and the path is kept in params.source, so updates and exports keep working; feature-ise it later by rebuilding it as a feature list.' },
        kind: { type: 'string', enum: ['script', 'features'], description: 'script (default): a Python script + params. features: a declarative feature list you can edit one feature at a time (see cad_studio_edit).' },
        features: { type: 'array', items: { type: 'object' }, description: 'For kind="features": the initial feature list, each {kind, label?, params?} (flat params such as {kind:"box", size:[60,40,20]} also work).' },
        paramMeta: { type: 'object', description: 'Optional per-parameter documentation, e.g. {"高": {description: "托底到顶面的高度", unit: "mm"}}. Keys must be existing params; set a key to null to drop it. On update it is merged like params.' },
        params: { type: 'object', description: 'Parameter dict. On update these are merged into the existing params (set a key to null to delete it).' },
        spec: { type: 'object', description: 'Model content in one object for create/update: {script?, kind?, features?, sketches?, params?, paramMeta?, from?}. Same fields as the flat ones above; anything here wins over the flat form.' },
        note: { type: 'string', description: 'What this revision changed (kept in history).' },
        find: { type: 'string', description: 'For action="patch": the exact snippet to replace. Must match exactly once, or the call is refused with the hit count (0 = the snippet is not in the current script, >1 = make it longer).' },
        replace: { type: 'string', description: 'For action="patch": the replacement text (may be empty to delete the snippet).' },
        patches: { type: 'array', items: { type: 'object', properties: { find: { type: 'string' }, replace: { type: 'string' } }, required: ['find'] }, description: 'For action="patch": apply several find/replace pairs in order; each anchor must match exactly once.' },
        rev: { type: 'number', description: 'For action="revert": the revision index from doc show / cad_studio_changes (0 = the first recorded change). Restores the script/params/features recorded before that revision and reports before/after volume and faces. Omitted = revert the most recent change.' },
        to: { type: 'string', description: 'For action=rename / duplicate: the new model name.' },
        sketches: { type: 'object', description: 'For kind="features": named sketches stored in the document, e.g. {S1:{geometry:[{id:"g1",type:"line",p1:[0,0,0],p2:[80,0,0]}, …],constraints:[…]}}. A feature extrudes/revolves/lofts one with {kind:"extrude",sketch:"S1"}.' },
        export: { type: 'string', description: 'Also write the model out as STEP at this path (create / update / show). Saves the caller from re-implementing the feature emitter.' },
        ifRev: { type: 'number', description: 'Write guard. If someone edited this model in the panel since you last saw it, the write is refused once and tells you the revision; re-issue with ifRev=<that revision> to say "I saw those edits, write on top of them".' },
        force: { type: 'boolean', description: 'Write guard escape hatch: true means "I accept overwriting the panel edits I was just told about". Prefer ifRev — force skips the review.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, name: { type: 'string' }, sceneId: { type: 'string' }, models: { type: 'number' } } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute: async (args, exec) => {
      try {
        const dir = modelsDirFor(exec)
        // `spec` is the grouped form of the model content; flat keys still work.
        const spec = args && typeof args.spec === 'object' && args.spec ? args.spec : null
        const out = await runDocAction(spec ? { ...args, ...spec } : args, dir)
        if (args && typeof args.export === 'string' && args.export && args.name) {
          // A feature model is the source of truth; the STEP is a product. Do it
          // here so the caller never has to copy the emitter to their side.
          try {
            const doc = await readModel(args.name, dir)
            out.exported = await exportModelStep(doc, args.export)
          } catch (error) {
            out.exportError = String(error?.message ?? error)
          }
        }
        return out
      } catch (err) {
        // Tool errors are data, not exceptions: the agent needs to read the
        // message and try something else, and a throw would also skip cleanup.
        return failOf(err)
      }
    },
  })

  /**
   * Feature-list editing: the "chat and draw" loop at feature granularity.
   * Every mutating action rebuilds the whole list (one FreeCAD run, ~0.2–0.6 s),
   * so the model can never be left half-edited — a failed edit is rolled back.
   */
  /**
   * Journal a document creation so "undo" removes it again (and the scene row it
   * published). File bytes are captured after the write, so redo is a plain
   * restore-and-rebuild — no need to replay the tool arguments.
   */
  const journalDocCreate = async (key, dir, result) => {
    const file = modelFile(key, dir)
    let bytes = null
    try { bytes = await readFile(file) } catch { return }
    const sceneRow = result?.sceneId ? bridge.history.find((h) => h.id === result.sceneId) : null
    bridge.journal({
      kind: 'doc',
      label: `create ${key}`,
      record: { op: 'doc-create', model: key, dir, sceneId: sceneRow ? sceneRow.id : '' },
      undo: async () => {
        await unlink(file).catch(() => {})
        if (sceneRow) { try { await bridge.removeScene(sceneRow.id, { journal: false }) } catch {} }
        return { model: key }
      },
      redo: async () => {
        await writeFile(file, bytes)
        const doc = await readModel(key, dir)
        try { await rebuild(doc, dir, { note: 'redo create' }) } catch {}
        return { model: key }
      },
    })
  }

  /**
   * Rebuild one undo entry from a persisted journal record. Only document-level
   * operations are replayable: they are data (a name, a file, bytes). Assembly
   * and view journal entries are closures over live objects and stay
   * session-only — after a restart they are not in the stack at all, which is
   * honest: the panel then says there is nothing to undo instead of undoing
   * something else.
   */
  const restoredEntry = (record) => {
    const r = record || {}
    const retitle = async (target, other) => {
      const row = bridge.history.find((h) => h.docKey === `model:${other}` || h.title === other)
      if (row) {
        row.title = target
        if (row.docKey) row.docKey = `model:${target}`
        await bridge.persist()
      }
    }
    if (r.op === 'doc-create') {
      const file = modelFile(r.model, r.dir)
      return {
        undo: async () => {
          await unlink(file).catch(() => {})
          if (r.sceneId) { try { await bridge.removeScene(r.sceneId, { journal: false }) } catch {} }
          return { model: r.model }
        },
        redo: async () => {
          // Re-creating needs the emitter to publish again; let the caller do it.
          throw new ToolFailure('conflict', '重启后不能「重做创建」：请用 cad_studio_doc create 重新发布')
        },
      }
    }
    if (r.op === 'doc-delete') {
      const file = modelFile(r.model, r.dir)
      const bytes = Buffer.from(String(r.b64 || ''), 'base64')
      return {
        undo: async () => {
          await writeFile(file, bytes)
          try {
            const doc = await readModel(r.model, r.dir)
            await rebuild(doc, r.dir, { note: 'undo delete (restored journal)' })
          } catch {}
          return { model: r.model }
        },
        redo: async () => {
          await unlink(file).catch(() => {})
          return { model: r.model }
        },
      }
    }
    if (r.op === 'doc-rename') {
      const from = modelFile(r.from, r.dir)
      const to = modelFile(r.to, r.dir)
      const move = async (src, dst, name) => {
        const doc = JSON.parse(await readFile(src, 'utf8'))
        doc.name = name
        await writeModel(doc, r.dir)
        await unlink(dst).catch(() => {})
        return { model: name }
      }
      return {
        undo: async () => { const out = await move(to, from, r.from); await retitle(r.from, r.to); return out },
        redo: async () => { const out = await move(from, to, r.to); await retitle(r.to, r.from); return out },
      }
    }
    return null
  }

  // Restore the replayable journal once per plugin start (a hot reload keeps the
  // same bridge, so guard against stacking duplicates).
  if (bridge && !bridge.journalLoaded) {
    bridge.journalLoaded = true
    // Keep the promise: an undo issued before the file has been read would
    // otherwise see an empty stack and report "nothing to undo".
    bridge.journalReady = bridge.loadJournal(restoredEntry).catch(() => 0)
  }

  const runFeatureAction = async (args, dir) => {
    bridge.noteModelsDir(dir)
    // Same contract as runDocAction: the entry point states who is writing.
    const by = args.by === 'panel' ? 'panel' : 'agent'
    const action = String(args.action ?? 'list')
    const doc = await readModel(args.model, dir)
    if (doc.kind !== 'features') {
      throw new ToolFailure('bad-input', `${doc.name} 是脚本模型，没有特征列表（用 cad_studio_doc update 改 params，或新建 kind="features" 的模型）`)
    }
    if (action === 'list') {
      // The last rebuild stored the running volume per feature; list is a read,
      // so it reports that instead of re-running the kernel (#54.3).
      const graph = graphView(doc, { errors: [], executed: null, nodeVolumes: doc.stats?.nodeVolumes })
      const byId = new Map(graph.nodes.map((n) => [String(n.id), n]))
      const features = publicFeatures(doc).map((f) => {
        const node = byId.get(String(f.id))
        return { ...f, status: node?.status ?? 'unknown', volumeAfter: node?.volumeAfter ?? null, volumeDelta: node?.volumeDelta ?? null }
      })
      return { ok: true, model: doc.name, kind: doc.kind, features, sketches: doc.sketches ?? {}, graph, stats: doc.stats ?? null }
    }
    // Every other action writes — including undo/redo, which can undo a human's
    // edit as easily as the agent's own. Same read-before-write rule as above.
    const guard = by === 'agent' ? foreignWriteGuard(doc, by, args) : null
    if (guard && guard.ok === false) return guardRefusal(doc, guard, by)
    if (action === 'sketch') {
      // Sketches are document data (geometry + constraints), so editing one is
      // a document edit: same rollback rule as a feature edit, and the sketch
      // rides into the BREP cache hash so geometry actually changes.
      const raw = args.sketch && typeof args.sketch === 'object' ? args.sketch : {}
      const name = String(raw.name ?? '')
      if (!name) throw new ToolFailure('bad-input', 'sketch 需要 name（要改的草图名）')
      const beforeSketches = JSON.parse(JSON.stringify(doc.sketches ?? {}))
      const beforeStats = doc.stats ? JSON.parse(JSON.stringify(doc.stats)) : null
      doc.sketches = normalizeSketches({ [name]: raw.remove ? null : (raw.def ?? raw) }, doc.sketches ?? {})
      let result
      try {
        result = await rebuild(doc, dir, { note: `sketch ${name} ${raw.remove ? 'remove' : 'edit'}` })
      } catch (error) {
        doc.sketches = beforeSketches
        doc.stats = beforeStats
        await writeModel(doc, dir)
        return { ok: false, code: codeOf(error, 'kernel_failed'), evaluated: false, model: doc.name, action, error: String(error?.message ?? error), sketches: doc.sketches }
      }
      doc.history = Array.isArray(doc.history) ? doc.history : []
      doc.history.push({ at: new Date().toISOString(), note: `sketch ${name}`, params: null, run: result.ok !== false })
      doc.history = doc.history.slice(-20)
      recordChange(doc, { by, kind: 'feature.sketch', detail: `${raw.remove ? '删除' : '改'}草图 ${name}` })
      await writeModel(doc, dir)
      return await withChanges(doc, by, {
        ok: true,
        evaluated: result.ok !== false && (result.errors ?? []).length === 0,
        model: doc.name,
        kind: doc.kind,
        action,
        // A whole-emitter failure has no per-node error, only this message.
        error: result.ok === false ? String(result.error ?? 'rebuild failed') : '',
        features: publicFeatures(doc),
        sketches: doc.sketches ?? {},
        graph: result.graph,
        errors: result.errors ?? [],
        undo: doc.undo.length,
        redo: doc.redo.length,
        volume: doc.stats?.volume ?? null,
        triangles: doc.stats?.triangles ?? null,
        sceneId: doc.stats?.sceneId ?? '',
        run: doc.run,
        cached: result.cached ?? 0,
        computed: result.computed ?? null,
        revalidated: result.revalidated === true,
      }, dir)
    }

    const snapshot = () => JSON.parse(JSON.stringify({ features: doc.features, tip: doc.tip ?? null }))
    const restore = (snap) => {
      doc.features = JSON.parse(JSON.stringify(snap.features))
      doc.tip = snap.tip ?? null
    }
    const before = JSON.parse(JSON.stringify(doc.features))
    const undoSnap = snapshot()
    const feature = args.feature && typeof args.feature === 'object' ? args.feature : {}
    const wanted = String(args.id ?? feature.id ?? '')
    const findAt = () => doc.features.findIndex((f) => String(f.id) === wanted)

    if (action === 'add') {
      doc.features.push(normalizeFeature(doc, feature))
    } else if (action === 'update') {
      const at = findAt()
      if (at < 0) throw new ToolFailure('missing', `没有这个特征：${wanted || '(空)'}（现有 ${doc.features.map((f) => f.id).join(', ')}）`)
      const current = doc.features[at]
      const merged = normalizeFeature(doc, {
        ...current,
        ...feature,
        id: current.id,
        kind: feature.kind ?? current.kind,
        params: { ...(current.params ?? {}), ...(feature.params && typeof feature.params === 'object' ? feature.params : {}) },
      })
      doc.features[at] = merged
    } else if (action === 'remove') {
      const at = findAt()
      if (at < 0) throw new ToolFailure('missing', `没有这个特征：${wanted || '(空)'}`)
      doc.features.splice(at, 1)
    } else if (action === 'move') {
      const at = findAt()
      if (at < 0) throw new ToolFailure('missing', `没有这个特征：${wanted || '(空)'}`)
      const [item] = doc.features.splice(at, 1)
      const to = Number.isFinite(Number(args.to)) ? Math.max(0, Math.min(doc.features.length, Math.round(Number(args.to)))) : doc.features.length
      doc.features.splice(to, 0, item)
    } else if (action === 'toggle' || action === 'suppress') {
      const at = findAt()
      if (at < 0) throw new ToolFailure('missing', `没有这个特征：${wanted || '(空)'}`)
      // Suppression is document state, not a delete: the feature keeps its
      // params and its place, and everything downstream reports as blocked.
      const want = feature.enabled !== undefined ? feature.enabled !== false : doc.features[at].enabled === false
      doc.features[at].enabled = want
    } else if (action === 'tip') {
      if (!wanted) doc.tip = null
      else if (findAt() < 0) throw new ToolFailure('missing', `没有这个特征：${wanted}`)
      else doc.tip = wanted
    } else if (action === 'undo' || action === 'redo') {
      const from = action === 'undo' ? doc.undo : doc.redo
      const to = action === 'undo' ? doc.redo : doc.undo
      if (!from.length) throw new ToolFailure('conflict', action === 'undo' ? '没有可撤销的操作' : '没有可重做的操作')
      const entry = from.pop()
      to.push(entry)
      restore(action === 'undo' ? entry.before : entry.after)
    } else {
      throw new ToolFailure('bad-input', `未知 action：${action}（可用 list / add / update / remove / move / toggle）`)
    }
    if (!doc.features.length) throw new ToolFailure('conflict', '特征列表不能为空：至少留一个图元')

    const label = `${action} ${wanted || feature.kind || ''}`.trim()
    // What the edit did to the volume: captured before the rebuild overwrites
    // doc.stats, so "add/update" answers "this change added/removed X mm³" (#54.3).
    const volumeBefore = doc.stats?.volume ?? null
    const result = await rebuild(doc, dir, { note: label })
    if (result && typeof result === 'object') {
      result.volumeBefore = volumeBefore
      // volumeBefore is null when the document has never been built; Number(null)
      // is 0, so an unguarded isFinite() would report the whole volume as "added".
      if (volumeBefore != null && Number.isFinite(Number(result.volume)) && Number.isFinite(Number(volumeBefore))) {
        result.volumeDelta = round6(Number(result.volume) - Number(volumeBefore))
      }
    }
    if (result.ok === false) {
      // Keep the edit. A document that describes an unbuildable shape is more
      // useful than a silent rollback: the panel shows which node failed, and
      // undo is one keystroke away.
      await writeModel(doc, dir)
      // "ok" answers "did the document accept the edit"; the geometry answer
      // lives in evaluated/errors/graph. A reorder can legitimately leave the
      // tree unevaluable (a fillet moved above its body) and that must stay
      // visible rather than being rejected — you fix it by reading the graph.
      recordChange(doc, { by, kind: `feature.${action}`, detail: `${label}（求值失败）` })
      await writeModel(doc, dir)
      return await withChanges(doc, by, {
        ...result,
        ok: true,
        saved: true,
        evaluated: false,
        features: publicFeatures(doc),
        hint: '这条改动已存进文档，但求值失败——看 graph 里哪条是 failed，改好或撤销。',
      }, dir)
    }
    if (!['undo', 'redo'].includes(action)) {
      doc.undo.push({ at: new Date().toISOString(), action, target: wanted || feature.kind || '', before: undoSnap, after: snapshot() })
      doc.undo = doc.undo.slice(-50)
      doc.redo = []
    }
    doc.history.push({
      at: doc.updatedAt,
      note: `${action} ${wanted || feature.kind || ''}`.trim(),
      params: JSON.parse(JSON.stringify(doc.params)),
      features: JSON.parse(JSON.stringify(doc.features)),
      run: doc.run,
      prev: { script: doc.script, params: JSON.parse(JSON.stringify(doc.params)), features: before },
    })
    doc.history = doc.history.slice(-20)
    recordChange(doc, { by, kind: `feature.${action}`, detail: label })
    await writeModel(doc, dir)
    const out = await withChanges(doc, by, {
      ok: true,
      evaluated: result.ok !== false && (result.errors ?? []).length === 0,
      model: doc.name,
      kind: doc.kind,
      action,
      features: publicFeatures(doc),
      sketches: doc.sketches ?? {},
      graph: result.graph,
      errors: result.errors ?? [],
      undo: doc.undo.length,
      redo: doc.redo.length,
      volume: doc.stats?.volume ?? null,
      triangles: doc.stats?.triangles ?? null,
      sceneId: doc.stats?.sceneId ?? '',
      run: doc.run,
      // How much of the chain came from the BREP cache vs the kernel this time.
      cached: result.cached ?? doc.stats?.cached ?? 0,
      computed: result.computed ?? null,
      revalidated: result.revalidated === true,
    }, dir)
    if (guard && guard.rows.length) out.overwrote = guard.rows
    // The panel reads "this change added/removed X mm³" off the same response,
    // not by fetching the model again afterwards (#54.3).
    out.volumeBefore = volumeBefore
    if (result && typeof result === 'object' && result.volumeDelta !== undefined) out.volumeDelta = result.volumeDelta
    return out
  }

  const folderAction = async (args, dir) => {
    try {
        const action = String(args?.action ?? 'list')
        if (action === 'list') {
          const inv = await folderInventory(dir)
          const rows = inv.folders.map((path) => {
            const direct = inv.docs.filter((d) => d.folder === path).length
            const total = inv.docs.filter((d) => d.folder === path || d.folder.startsWith(`${path}/`)).length
            return { path, docs: direct, total }
          })
          const loose = inv.docs.filter((d) => !d.folder).length
          return { ok: true, dir, folders: rows, root: { docs: loose }, models: inv.docs.length }
        }
        if (action === 'create') {
          const path = normalizeFolder(args?.path)
          if (!path) throw new ToolFailure('bad-input', 'create 需要 path（文件夹路径，例如 "鱼缸/背滤"）')
          const next = await writeFolders(dir, [...(await readFolders(dir)), ...folderParents(path)])
          return { ok: true, created: path, folders: next }
        }
        if (action === 'rename') {
          const from = normalizeFolder(args?.path)
          const to = normalizeFolder(args?.to)
          if (!from) throw new ToolFailure('bad-input', 'rename 需要 path（要改的文件夹）')
          if (!to) throw new ToolFailure('bad-input', 'rename 需要 to（新的文件夹路径）')
          const inv = await folderInventory(dir)
          if (!inv.folders.includes(from) && !inv.docs.some((d) => d.folder === from || d.folder.startsWith(`${from}/`))) {
            throw new ToolFailure('missing', `没有这个文件夹：${from}`)
          }
          let moved = 0
          for (const row of inv.docs) {
            if (row.folder === from || row.folder.startsWith(`${from}/`)) {
              const doc = await readModel(row.name, dir)
              doc.folder = to + row.folder.slice(from.length)
              recordChange(doc, { by: 'agent', kind: 'doc.move', detail: `文件夹改名：${from} → ${to}` })
              await writeModel(doc, dir)
              moved += 1
            }
          }
          const kept = (await readFolders(dir)).filter((f) => f !== from && !f.startsWith(`${from}/`))
          const next = await writeFolders(dir, [...kept, ...folderParents(to)])
          return { ok: true, renamed: { from, to }, moved, folders: next }
        }
        if (action === 'delete') {
          const path = normalizeFolder(args?.path)
          if (!path) throw new ToolFailure('bad-input', 'delete 需要 path（要删的文件夹）')
          const inv = await folderInventory(dir)
          const inside = inv.docs.filter((d) => d.folder === path || d.folder.startsWith(`${path}/`))
          if (inside.length) {
            throw new ToolFailure('conflict', `文件夹「${path}」里还有 ${inside.length} 个模型（${inside.slice(0, 5).map((d) => d.name).join('、')}${inside.length > 5 ? '…' : ''}），先移出去再删`)
          }
          const next = await writeFolders(dir, (await readFolders(dir)).filter((f) => f !== path && !f.startsWith(`${path}/`)))
          return { ok: true, deleted: path, folders: next }
        }
        throw new ToolFailure('bad-input', `不认识的 action：${action}（list / create / rename / delete）`)

    } catch (err) {
      return failOf(err)
    }
  }

  tool({
    name: 'cad_studio_folder',
    description: 'Organise models into folders (the drive-like view of the 模型 panel). Folders are plain paths ("鱼缸/背滤"), stored beside the models, and a document keeps its file, history and scene pointer when it moves — so moving is always safe. delete refuses while a folder still holds documents (move them out first, or delete them).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'create', 'rename', 'delete'], description: 'list / create / rename / delete' },
        path: { type: 'string', description: 'Folder path ("鱼缸/背滤"). Empty string means the root.' },
        to: { type: 'string', description: 'For action=rename: the new path.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, folders: { type: 'array', items: { type: 'object' } } } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute: async (args, exec) => {
      try {
        const dir = modelsDirFor(exec)
        return await folderAction(args, dir)
      } catch (err) {
        return failOf(err)
      }
    },
  })

  tool({
    name: 'cad_studio_edit',
    description: `Edit a feature-list model one feature at a time (the "边画边改" path): change one feature's parameters and the whole list is re-derived in ~0.2–0.6 s. Actions: list / add / update / remove / move / toggle (alias suppress) / tip / undo / redo / sketch (edit one document sketch and rebuild). Feature kinds: ${FEATURE_KINDS.join(', ')}. A feature is {kind, label?, params} — params hold that kind's fields (box: size:[dx,dy,dz], at?; cylinder: r,h,at?,axis?; cut/fuse/common: with:<primitive>; fillet: r, edges? ([[x,y,z]…] picks the edge nearest each point, or "vertical"/"z"/"x"/"y"/"horizontal"/"all"); chamfer: d, edges? (same); shell: t,open?; pattern_linear: delta,count; rotate: axis?,at?,deg; mirror: normal?,at?). Flat form ({kind:'box', size:[…]}) is accepted too.`,
    parameters: {
      type: 'object',
      properties: {
        model: { type: 'string', description: 'Feature-list model name (created with cad_studio_doc kind="features").' },
        action: { type: 'string', enum: ['list', 'add', 'update', 'remove', 'move', 'toggle', 'suppress', 'tip', 'undo', 'redo', 'sketch'], description: 'list: the table plus per-node errors. add: append `feature`. update: change fields of `feature.id`. remove/move: reposition by id (`to` = 0-based index). toggle/suppress: hide a feature without deleting it. tip: set the last evaluated feature. undo/redo: the document\'s own history. sketch: replace/remove one sketch (`sketch`).' },
        sketch: {
          type: 'object',
          description: 'With action:"sketch": {name, def:{geometry:[…],constraints:[…]}} replaces one sketch, {name, remove:true} deletes it. The document is rebuilt immediately; a constraint the solver cannot meet rolls the sketch back.',
          properties: { name: { type: 'string' }, remove: { type: 'boolean' }, def: { type: 'object' } },
          required: ['name'],
        },
        feature: { type: 'object', description: 'add: the feature to append. update/toggle: {id, ...fields to change}. remove/move: {id}.' },
        id: { type: 'string', description: 'Feature id (f1, f2 …); alternative to feature.id.' },
        to: { type: 'integer', description: 'move: target index (0-based). Default: to the end.' },
        ifRev: { type: 'number', description: 'Write guard: if the panel edited this model since you last saw it, the write is refused once with the revision; re-issue with ifRev=<that revision> to write on top of those edits.' },
        force: { type: 'boolean', description: 'Write guard escape hatch (accepts overwriting the panel edits you were just told about). Prefer ifRev.' },
      },
      required: ['model', 'action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, model: { type: 'string' }, sceneId: { type: 'string' }, volume: { type: 'number' }, features: { type: 'array' } } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute: async (args, exec) => {
      try {
        return await runFeatureAction(args, modelsDirFor(exec))
      } catch (err) {
        return failOf(err)
      }
    },
  })

  /**
   * Turn a model document into a STEP file without the caller re-implementing
   * the emitter. A feature model runs its own `featuresScript` (which already
   * knows how to export); a script model gets three extra lines appended.
   */
  /** Python source that rebuilds a saved model's shapes into `_shapes`. */
  async function modelShapes(name) {
    const dirs = bridge.modelsCandidates()
    const dir = dirs.find((d) => existsSync(join(d, `${name}.json`))) || dirs[0]
    if (!existsSync(join(dir, `${name}.json`))) return ''
    const doc = await readModel(name, dir)
    bridge.noteModelsDir(dir)
    const head = doc.kind === 'features'
      ? featuresScript(featureOps(doc), '', { sketches: doc.sketches })
      : `${PRELUDE}\nP = ${JSON.stringify(doc.params ?? {})}\n${scriptBody(doc.script)}\n`
    // The drawing/sheet/section scripts consume `_shapes`; a document binds its
    // result to `scene` (or `_shape`), so bridge the two here instead of asking
    // every caller to know which name a document happens to use.
    return `${head}
_shapes = []
for _n in ("scene", "_shape", "shape", "result"):
    _cand = globals().get(_n)
    if _cand is not None and hasattr(_cand, "tessellate"):
        _shapes = [_cand]
        break
`
  }

  async function exportModelStep(doc, target, opts = {}) {
    if (typeof target !== 'string' || !target) throw new ToolFailure('bad-input', 'export 需要目标路径，例如 /path/model.step')
    await mkdir(dirname(target), { recursive: true })
    const head = doc.kind === 'features'
      ? featuresScript(featureOps(doc), target, { sketches: doc.sketches })
      : `${PRELUDE}\nP = ${JSON.stringify(doc.params ?? {})}\n${scriptBody(doc.script)}\n`
    const unify = opts.unify !== false
    // `alsoStl` has to be handled here too: the source/code/assembly paths go
    // through writeShapeFile, which writes the STL, but a `model=` export never
    // touched it and reported ok:true with no STL at all (issue #53).
    const alsoStl = Boolean(opts.alsoStl)
    const targetJson = JSON.stringify(target)
    const stlTail = alsoStl ? `
import os as _os
_stl = _os.path.splitext(${targetJson})[0] + ".stl"
try:
    _verts, _facets = scene.tessellate(0.2)
    _lines = ["solid cad_studio"]
    for _f in _facets:
        _a, _b, _c = (_verts[_i] for _i in _f)
        _lines.append("facet normal 0 0 0\\n outer loop")
        for _p in (_a, _b, _c):
            _lines.append("  vertex %r %r %r" % (_p.x, _p.y, _p.z))
        _lines.append(" endloop\\nendfacet")
    _lines.append("endsolid cad_studio")
    _write_text(_stl, "\\n".join(_lines) + "\\n")
    __out["stl"] = {"path": _stl, "bytes": _os.path.getsize(_stl), "facets": len(_facets)}
except Exception as _e:
    __out["stl"] = None
    __out["stlError"] = str(_e)
` : ''
    const code = doc.kind === 'features'
      ? `${head}${stlTail}`
      : `${head}import os as _os
_os.makedirs(_os.path.dirname(${targetJson}) or ".", exist_ok=True)
${unify ? 'try:\n    if hasattr(scene, "removeSplitter"):\n        _u = scene.removeSplitter()\n        if _u is not None and len(_u.Solids):\n            scene = _u\nexcept Exception:\n    pass\n' : ''}Part.makeCompound([scene]).exportStep(${targetJson})
__out = {"ok": True, "exported": ${targetJson}, "volume": round(scene.Volume, 3),
         "bytes": _os.path.getsize(${targetJson})}${stlTail}`
    // publish:false — an export is a product, not a new row in the model list.
    const out = await bridge.run(code, { title: `${doc.name} → STEP`, publish: false })
    if (out.ok === false) return { ...out, model: doc.name, path: target }
    let bytes = Number(out.bytes ?? 0)
    try { bytes = (await stat(target)).size } catch {}
    // Read the written file back once: the return has to say what was actually
    // exported (solids/faces/shells), not what the script intended. Callers used
    // to have to start a second kernel just to count faces.
    let geom = null
    try {
      const probe = await bridge.run(`${PRELUDE}\n_s = Part.Shape()\n_s.read(${JSON.stringify(target)})\n__out = {"ok": True, "solids": len(_s.Solids), "faces": len(_s.Faces), "shells": len(_s.Shells), "volume": round(_s.Volume, 3)}\n`, { title: 'read back', publish: false })
      if (probe.ok && Number.isFinite(probe.faces)) geom = probe
    } catch { /* the export itself succeeded; the readback is extra evidence */ }
    const stl = out.stl && out.stl.path
      ? { path: String(out.stl.path), bytes: Number(out.stl.bytes ?? 0) || 0, facets: Number(out.stl.facets ?? 0) || 0 }
      : null
    return {
      ok: true, model: doc.name, path: target, bytes, valid: bytes > 200,
      volume: geom?.volume ?? out.volume ?? null,
      ...(geom ? { solids: geom.solids, faces: geom.faces, shells: geom.shells, fingerprint: { solids: geom.solids, faces: geom.faces, shells: geom.shells, volume: geom.volume } } : {}),
      ...(stl ? { stl } : {}),
      // A failed STL must not hide behind ok:true: the STEP is fine, the
      // sidecar is not, and the caller has to hear about it (#53).
      ...(out.stlError ? { warnings: [`stl not written: ${out.stlError}`] } : {}),
    }
  }

  /** One readable sentence per doc write, e.g. "改参数 高 从 20 到 30". */
  const describeDocUpdate = (args, doc) => {
    const parts = []
    if (args.params && typeof args.params === 'object') {
      const keys = Object.keys(args.params)
      if (keys.length) parts.push(`改参数 ${keys.slice(0, 4).join('、')}${keys.length > 4 ? ` 等 ${keys.length} 个` : ''}`)
    }
    if (Array.isArray(args.features)) parts.push(`整体重写特征列表（${args.features.length} 条）`)
    if (args.sketches) parts.push(`改草图 ${Object.keys(args.sketches).slice(0, 3).join('、')}`)
    if (args.vars) parts.push('改变量')
    if (typeof args.script === 'string' && args.script.trim()) parts.push('改脚本')
    if (!parts.length) parts.push('更新模型')
    return parts.join('；')
  }

  async function runDocAction(args, dir) {
      bridge.noteModelsDir(dir)
      // Who is writing. The panel's HTTP routes say so; a tool call is the agent.
      // Never inferred from the payload shape — the same function serves both.
      const by = args.by === 'panel' ? 'panel' : 'agent'
      let action = String(args.action ?? '')
      // Whole-script rewrites are the expensive way to change one constant, and
      // a hand-edited回传 is how a whole file gets clobbered. `patch` says what
      // to replace instead, and refuses an ambiguous anchor.
      if (action === 'patch') {
        const doc0 = await readModel(args.name, dir)
        if (!doc0.script) {
          return { ok: false, code: 'bad-input', error: `${doc0.name} 是特征文档，没有脚本可 patch；用 cad_studio_edit 改特征` }
        }
        const list = Array.isArray(args.patches) ? args.patches : [{ find: args.find, replace: args.replace }]
        let next = String(doc0.script)
        const applied = []
        for (const item of list) {
          const find = String(item?.find ?? '')
          const replace = String(item?.replace ?? '')
          if (!find) return { ok: false, code: 'bad-input', error: 'patch 需要 find（要唯一匹配的原文）' }
          const hits = next.split(find).length - 1
          if (hits !== 1) {
            return {
              ok: false,
              code: 'conflict',
              error: `find 在脚本里命中 ${hits} 次（必须恰好 1 次）：${JSON.stringify(find.length > 80 ? `${find.slice(0, 80)}…` : find)}`,
              hint: hits === 0 ? '把 find 换成脚本里真实存在的片段（doc show 能看当前脚本）' : '把 find 写长一点，让它只命中一处；或改用整段替换（action:"update" + script）',
            }
          }
          next = next.split(find).join(replace)
          applied.push(find.slice(0, 40))
        }
        action = 'update'
        args = { ...args, action: 'update', script: next, note: args.note ?? `patch ${applied.length} 处` }
      }
      if (action === 'list') {
        await mkdir(dir, { recursive: true })
        const names = (await readdir(dir)).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5))
        const models = []
        for (const n of names) {
          try {
            const doc = await readModel(n, dir)
            const row = bridge.history.find((h) => h.docKey === `model:${doc.name}` || h.title === doc.name)
            models.push({
              name: doc.name, kind: doc.kind, features: doc.features.length, params: doc.params, runs: doc.run ?? 0,
              folder: doc.folder ?? '',
              updatedAt: doc.updatedAt ?? '',
              // A features document records volume/faces at publish time but not the
              // triangle count; the scene row that publish created does have it.
              volume: doc.stats?.volume ?? row?.volume ?? null,
              triangles: doc.stats?.triangles ?? row?.triangles ?? null,
            })
          } catch { /* a hand-edited file that no longer parses is skipped, not fatal */ }
        }
        models.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
        return { ok: true, models: models.length, items: models, dir }
      }

      if (action === 'show') {
        const doc = await readModel(args.name, dir)
        return await withChanges(doc, by, {
          ok: true,
          name: doc.name,
          kind: doc.kind,
          folder: doc.folder ?? '',
          params: doc.params,
          paramMeta: doc.paramMeta ?? {},
          ...(typeof doc.script === 'string' ? { script: doc.script } : {}),
          ...(doc.kind === 'features' ? { features: publicFeatures(doc), graph: graphView(doc, { errors: [], executed: null }), tip: doc.tip ?? null, vars: doc.vars ?? {}, sketches: doc.sketches } : {}),
          runs: doc.run ?? 0,
          updatedAt: doc.updatedAt ?? '',
          stats: doc.stats ?? null,
          history: doc.history.slice(-10).map((h) => ({ at: h.at, note: h.note ?? '', params: h.params })),
        }, dir)
      }

      if (action === 'create') {
        const key = checkName(args.name)
        const wantFeatures = args.kind === 'features' || Array.isArray(args.features)
        const fromPath = typeof args.from === 'string' && args.from.trim() ? resolve(args.from) : ''
        if (!wantFeatures && !fromPath && (typeof args.script !== 'string' || !args.script.trim())) {
          throw new ToolFailure('bad-input', 'create 需要 script（FreeCAD Python，读 P、写 scene）、from（导入 STEP/IGES/BREP），或用 kind="features" 建特征列表模型')
        }
        if (fromPath && !existsSync(fromPath)) throw new ToolFailure('file_missing', `找不到要导入的文件：${fromPath}`)
        try {
          await readModel(key, dir)
          throw new ToolFailure('conflict', `模型已存在：${key}（要改的话用 action=update）`)
        } catch (err) {
          if (/模型已存在/.test(String(err.message))) throw err
        }
        if (wantFeatures) {
          const doc = {
            name: key,
            kind: 'features',
            features: [],
            // Vars must exist before the first feature is validated: dimensions
            // are allowed to be expressions over them.
            vars: normalizeVars(args.vars),
            sketches: normalizeSketches(args.sketches),
            params: args.params && typeof args.params === 'object' ? args.params : {},
            run: 0,
            createdAt: new Date().toISOString(),
            history: [],
          }
          for (const raw of Array.isArray(args.features) ? args.features : []) {
            doc.features.push(normalizeFeature(doc, raw))
          }
          if (!doc.features.length) throw new ToolFailure('bad-input', '特征模型至少要有一个 feature，例如 {kind:"box", size:[60,40,20]}')
          doc.folder = normalizeFolder(args.folder ?? '')
          doc.paramMeta = normalizeParamMeta(args.paramMeta, doc.params)
          const result = await rebuild(doc, dir, { note: args.note ?? 'create' })
          if (result.ok === false) return result
          doc.history.push({ at: doc.updatedAt, note: args.note ?? 'create', params: JSON.parse(JSON.stringify(doc.params)), features: JSON.parse(JSON.stringify(doc.features)), run: doc.run })
          recordChange(doc, { by, kind: 'doc.create', detail: `新建特征模型，${doc.features.length} 个特征` })
          await writeModel(doc, dir)
          await journalDocCreate(key, dir, result)
          return await withChanges(doc, by, { ...result, kind: 'features', features: publicFeatures(doc) }, dir)
        }
        // `from` turns a file into a document instead of a one-shot scene: the
        // shape is re-read on every rebuild, so params/notes/undo still apply and
        // a later feature rebuild can replace the import step.
        // STL is a mesh, not a BREP: 0.20's Import/Part.Shape().read refuses it
        // ("no supported file format") and there is no MeshPart.meshToShape here,
        // so the triangles are turned into faces and sewn into one shell. A
        // closed, valid shell is cast to a solid; an open mesh stays a shell and
        // is imported for inspection rather than pretended to be a solid.
        const isStl = /\.stl$/i.test(String(fromPath ?? ''))
        const stlScript = [
          'import Part, Mesh',
          'from FreeCAD import Vector',
          '_m = Mesh.Mesh(P["source"])',
          '_faces = []',
          '_skipped = 0',
          'for _f in _m.Facets:',
          '    _p = [Vector(*_f.Points[i]) for i in range(3)]',
          '    try:',
          '        _faces.append(Part.Face(Part.makePolygon(_p + [_p[0]])))',
          '    except Exception:',
          '        _skipped += 1',
          '_shell = Part.Shell(_faces)',
          '_shape = _shell',
          '_as = "shell"',
          'if _shell.isClosed():',
          '    try:',
          '        _solid = Part.Solid(_shell)',
          '        if _solid.isValid():',
          '            _shape = _solid',
          '            _as = "solid"',
          '    except Exception:',
          '        pass',
          'print("stl: facets %d, faces %d, skipped %d, imported as %s" % (len(_m.Facets), len(_faces), _skipped, _as))',
          'scene = _shape',
        ].join('\n')
        const doc = {
          name: key,
          kind: 'script',
          script: fromPath
            ? (isStl ? stlScript : ['import Part', '_shape = Part.Shape()', '_shape.read(P["source"])', 'scene = _shape'].join('\n'))
            : args.script,
          params: { ...(fromPath ? { source: fromPath } : {}), ...(args.params && typeof args.params === 'object' ? args.params : {}) },
          run: 0,
          createdAt: new Date().toISOString(),
          history: [],
          ...(fromPath ? { imported: fromPath, importedFormat: isStl ? 'stl' : 'brep' } : {}),
        }
        doc.folder = normalizeFolder(args.folder ?? '')
        doc.paramMeta = normalizeParamMeta(args.paramMeta, doc.params)
        const result = await rebuild(doc, dir, { note: args.note ?? 'create' })
        if (result.ok === false) return result
        doc.history.push({ at: doc.updatedAt, note: args.note ?? 'create', params: JSON.parse(JSON.stringify(doc.params)), run: doc.run })
        recordChange(doc, { by, kind: 'doc.create', detail: `新建${doc.kind === 'features' ? '特征模型' : '脚本模型'}，${doc.features?.length ?? 0} 个特征` })
        await writeModel(doc, dir)
        await journalDocCreate(key, dir, result)
        return result
      }

      if (action === 'update') {
        const doc = await readModel(args.name, dir)
        const guard = by === 'agent' ? foreignWriteGuard(doc, by, args) : null
        if (guard && guard.ok === false) return guardRefusal(doc, guard, by)
        if (args.vars !== undefined) doc.vars = normalizeVars(args.vars, doc.vars)
        if (args.sketches !== undefined) doc.sketches = normalizeSketches(args.sketches, doc.sketches)
        const before = {
          script: doc.script,
          params: JSON.parse(JSON.stringify(doc.params)),
          features: JSON.parse(JSON.stringify(doc.features)),
        }
        if (args.params && typeof args.params === 'object') {
          for (const [k, v] of Object.entries(args.params)) {
            if (v === null) delete doc.params[k]
            else doc.params[k] = v
          }
        }
        if (args.paramMeta && typeof args.paramMeta === 'object') {
          const merged = { ...(doc.paramMeta ?? {}) }
          for (const [k, v] of Object.entries(args.paramMeta)) {
            if (v === null) delete merged[k]
            else merged[k] = v
          }
          doc.paramMeta = normalizeParamMeta(merged, doc.params)
        } else {
          doc.paramMeta = normalizeParamMeta(doc.paramMeta, doc.params)
        }
        if (process.env.CAD_DEBUG_META) console.error('[upd]', doc.name, 'params', JSON.stringify(doc.params), 'pm', JSON.stringify(doc.paramMeta), 'argPM', JSON.stringify(args.paramMeta))
        if (Array.isArray(args.features)) {
          if (doc.kind !== 'features') throw new ToolFailure('bad-input', `${doc.name} 是脚本模型；要换成特征列表请新建一个 kind="features" 的模型`)
          doc.features = []
          for (const raw of args.features) doc.features.push(normalizeFeature(doc, raw))
          if (!doc.features.length) throw new ToolFailure('bad-input', 'features 不能为空：至少留一个图元')
        }
        if (typeof args.script === 'string' && args.script.trim()) doc.script = args.script
        const result = await rebuild(doc, dir, { note: args.note ?? 'update' })
        if (result.ok === false) {
          // A failed rebuild must not corrupt the document: put the old state back.
          doc.script = before.script
          doc.params = before.params
          doc.features = before.features
          await writeModel(doc, dir)
          return { ...result, reverted: true, hint: '这次修改没跑通，模型已回退到上一版；改完再试。' }
        }
        doc.history.push({ at: doc.updatedAt, note: args.note ?? 'update', params: JSON.parse(JSON.stringify(doc.params)), features: JSON.parse(JSON.stringify(doc.features)), run: doc.run, prev: before })
        doc.history = doc.history.slice(-20)
        recordChange(doc, { by, kind: 'doc.update', detail: describeDocUpdate(args, doc) })
        await writeModel(doc, dir)
        const out = await withChanges(doc, by, { ...result, kind: doc.kind, ...(doc.kind === 'features' ? { features: publicFeatures(doc) } : {}) }, dir)
        if (guard && guard.rows.length) out.overwrote = guard.rows
        // A whole-script update is the normal edit path, and two defs with the
        // same name silently overwrite each other — "I changed it and nothing
        // happened" cost a debugging round (#54.4). Name the defs and say when
        // one shadows another; the write still goes through, the warning does not.
        if (doc.script) {
          const defs = [...String(doc.script).matchAll(/^[ \t]*def[ \t]+([A-Za-z_]\w*)[ \t]*\(/gm)].map((m) => m[1])
          const dupes = [...new Set(defs.filter((d, i) => defs.indexOf(d) !== i))]
          out.defs = defs
          if (dupes.length) {
            out.warnings = [
              ...(Array.isArray(out.warnings) ? out.warnings : (out.warnings ? [String(out.warnings)] : [])),
              `duplicate def: ${dupes.join(', ')} — 后一份生效，前一份是死代码；改局部请用 action:"patch"`,
            ]
          }
        }
        return out
      }

      if (action === 'revert') {
        const doc = await readModel(args.name, dir)
        const guard = by === 'agent' ? foreignWriteGuard(doc, by, args) : null
        if (guard && guard.ok === false) return guardRefusal(doc, guard, by)
        const wantRev = Number.isInteger(args.rev) ? args.rev : null
        if (wantRev !== null) {
          if (wantRev < 0 || wantRev >= doc.history.length) {
            throw new ToolFailure('conflict', `rev 超出范围：0..${doc.history.length - 1}（这个模型有 ${doc.history.length} 条历史）`)
          }
          const entry = doc.history[wantRev]
          if (!entry?.prev) throw new ToolFailure('conflict', `第 ${wantRev} 版没有记录可回退的脚本状态`)
          const beforeStats = { volume: doc.stats?.volume ?? null, faces: doc.stats?.faces ?? null }
          doc.script = entry.prev.script
          doc.params = entry.prev.params ?? doc.params
          if (Array.isArray(entry.prev.features)) doc.features = JSON.parse(JSON.stringify(entry.prev.features))
          const reverted = await rebuild(doc, dir, { note: `revert to rev ${wantRev}` })
          recordChange(doc, { by, kind: 'doc.revert', detail: `回退到第 ${wantRev} 版（${entry.note ?? ''}）`.trim() })
          await writeModel(doc, dir)
          const outRev = await withChanges(doc, by, reverted, dir)
          outRev.reverted = wantRev
          outRev.before = beforeStats
          outRev.after = { volume: reverted.volume ?? null, faces: reverted.faces ?? null }
          return outRev
        }
        const last = doc.history.pop()
        if (!last) throw new ToolFailure('conflict', `${doc.name} 没有可回退的历史`)
        if (last.prev) {
          doc.script = last.prev.script
          doc.params = last.prev.params
          if (Array.isArray(last.prev.features)) doc.features = JSON.parse(JSON.stringify(last.prev.features))
        } else if (last.params) {
          doc.params = last.params
        }
        const result = await rebuild(doc, dir, { note: `revert to ${last.at}` })
        recordChange(doc, { by, kind: 'doc.revert', detail: `回退到 ${last.note ?? '上一版'}（${String(last.at).slice(11, 19)}）` })
        await writeModel(doc, dir)
        return await withChanges(doc, by, result, dir)
      }

      if (action === 'delete') {
        const key = checkName(args.name)
        const file = modelFile(key, dir)
        let bytes = null
        try { bytes = await readFile(file) } catch { throw new ToolFailure('missing', `没有这个模型：${key}`) }
        const sceneRow = bridge.history.find((h) => h.title === key || (h.docKey === `model:${key}`))
        bridge.journal({
          kind: 'doc',
          label: `delete ${key}`,
          // The bytes live in journal.json so "undo delete" still works after a
          // restart; models are small JSON documents.
          record: { op: 'doc-delete', model: key, dir, b64: bytes.toString('base64') },
          undo: async () => {
            await writeFile(file, bytes)
            const doc = await readModel(key, dir)
            try { await rebuild(doc, dir, { note: 'undo delete' }) } catch {}
            return { model: key }
          },
          redo: async () => {
            await unlink(file).catch(() => {})
            if (sceneRow) { try { await bridge.removeScene(sceneRow.id, { journal: false }) } catch {} }
            return { model: key }
          },
        })
        await unlink(file).catch(() => { throw new ToolFailure('missing', `没有这个模型：${key}`) })
        return { ok: true, name: key, deleted: true, dir }
      }

      if (action === 'move') {
        // Moving is metadata only: the file, its history and its scene pointer all
        // stay put, so a move can never invalidate a model or its undo stack.
        const doc = await readModel(args.name, dir)
        const guard = by === 'agent' ? foreignWriteGuard(doc, by, args) : null
        if (guard && guard.ok === false) return guardRefusal(doc, guard, by)
        const want = normalizeFolder(args.folder)
        const from = doc.folder ?? ''
        if (want !== from) {
          doc.folder = want
          recordChange(doc, { by, kind: 'doc.move', detail: `移到「${want || '根目录'}」` })
          await writeModel(doc, dir)
        }
        const inv = await folderInventory(dir)
        if (want) await writeFolders(dir, inv.folders)
        return { ok: true, name: doc.name, folder: want, movedFrom: from, folders: inv.folders }
      }

      if (action === 'rename') {
        const key = checkName(args.name)
        const to = checkName(args.to ?? args.newName)
        if (to === key) return { ok: true, name: key, renamed: false, dir }
        const from = modelFile(key, dir)
        const dest = modelFile(to, dir)
        const existing = await readModel(key, dir).catch(() => { throw new ToolFailure('missing', `没有这个模型：${key}`) })
        try { await readModel(to, dir); throw new ToolFailure('conflict', `目标名字已被占用：${to}`) } catch (err) { if (/已被占用/.test(String(err.message))) throw err }
        // The name lives inside the JSON too, so rewrite the document under the
        // new name instead of copying bytes: a byte copy would keep `name: old`
        // inside the file and the model list would keep showing the old name.
        const bytes = await readFile(from)
        existing.name = to
        await writeModel(existing, dir)
        await unlink(from).catch(() => {})
        const doc = await readModel(to, dir)
        const row = bridge.history.find((h) => h.docKey === `model:${key}` || h.title === key)
        if (row) {
          row.title = to
          if (row.docKey) row.docKey = `model:${to}`
          await bridge.persist()
        }
        const restore = async (target, other) => {
          const r = bridge.history.find((h) => h.docKey === `model:${other}` || h.title === other)
          if (r) { r.title = target; if (r.docKey) r.docKey = `model:${target}`; await bridge.persist() }
        }
        bridge.journal({
          kind: 'doc',
          label: `rename ${key} → ${to}`,
          record: { op: 'doc-rename', dir, from: key, to },
          undo: async () => {
            const back = await readModel(to, dir)
            back.name = key
            await writeModel(back, dir)
            await unlink(dest).catch(() => {})
            await restore(key, to)
            return { model: key }
          },
          redo: async () => {
            const fwd = await readModel(key, dir)
            fwd.name = to
            await writeModel(fwd, dir)
            await unlink(from).catch(() => {})
            await restore(to, key)
            return { model: to }
          },
        })
        return { ok: true, name: key, to, renamed: true, kind: doc.kind, dir }
      }

      if (action === 'duplicate') {
        const key = checkName(args.name)
        const to = checkName(args.to ?? args.newName)
        if (to === key) throw new ToolFailure('bad-input', '复制到自己：to 必须与 name 不同')
        const bytes = await readFile(modelFile(key, dir)).catch(() => { throw new ToolFailure('missing', `没有这个模型：${key}`) })
        try { await readModel(to, dir); throw new ToolFailure('conflict', `目标名字已被占用：${to}`) } catch (err) { if (/已被占用/.test(String(err.message))) throw err }
        await writeFile(modelFile(to, dir), bytes)
        const doc = await readModel(to, dir)
        // A copy starts its own line: no run history, no scene pointer, and no
        // undo stack borrowed from the original.
        doc.name = to
        doc.run = 0
        doc.history = []
        doc.createdAt = new Date().toISOString()
        doc.stats = {}
        delete doc.undo
        delete doc.redo
        const result = await rebuild(doc, dir, { note: `duplicate of ${key}` })
        if (result.ok === false) return result
        await journalDocCreate(to, dir, result)
        return { ...result, name: to, kind: doc.kind, copiedFrom: key, ...(doc.kind === 'features' ? { features: publicFeatures(doc) } : {}) }
      }

      throw new ToolFailure('bad-input', `未知 action：${action}`)
  }

  // ---- Panel routes ------------------------------------------------------

  const mountRoutes = () => ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    // 0.3.0 defaults route auth to 'required'. The panel fetches state and
    // images with ordinary browser requests (no bearer token), so keep the
    // historical credential-free behavior explicit.
    auth: 'anonymous',
    handler: async (req, res) => {
      if (!isTrusted(req, resolved.trustedHosts)) {
        res.writeHead(403, { 'content-type': 'text/plain' })
        res.end('forbidden host')
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const send = (status, body, type = 'application/json; charset=utf-8') => {
        res.writeHead(status, { 'content-type': type, 'cache-control': 'no-cache' })
        res.end(body)
      }
      const dir = FreeCadBridge.dataDir
      // Declared before any route branch: `const` is not hoisted, and a route
      // that calls bodyOf() while sitting above this line would hit the TDZ.
      const bodyOf = async () => {
        const raw = await new Promise((resolve) => {
          let data = ''
          req.on('data', (chunk) => { data += chunk; if (data.length > 1 << 20) req.destroy() })
          req.on('end', () => resolve(data))
          req.on('error', () => resolve(''))
        })
        try { return JSON.parse(raw) } catch { return null }
      }

      if (url.pathname === `${ROUTE_PREFIX}/state`) {
        // Runtime is live (the binary may have been installed after boot);
        // only the published scene pointer is persisted.
        bridge.refresh()
        const runtime = bridge.status()
        try {
          const parsed = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'))
          const setup = setupStatus(bridge, { withVersion: false })
          const diag = diagnose(bridge, resolved)
          diag.checks = diag.checks.map((c) => (c.id === 'kernel' ? { ...c, detail: runtime.available ? [runtime.binary, runtime.version].filter(Boolean).join(' · ') : c.detail } : c))
          return send(200, JSON.stringify({ runtime, setup, diag, config: { autoOpen: resolved.autoOpen }, latest: pointerRow(parsed), lastSession: parsed.lastSession ?? '', assemblies: parsed.assemblies ?? [], running: bridge.running || 0, runningSession: bridge.runningSession || '' }))
        } catch {
          const setup = setupStatus(bridge, { withVersion: false })
          const diag = diagnose(bridge, resolved)
          diag.checks = diag.checks.map((c) => (c.id === 'kernel' ? { ...c, detail: runtime.available ? [runtime.binary, runtime.version].filter(Boolean).join(' · ') : c.detail } : c))
          return send(200, JSON.stringify({ runtime, setup, diag, config: { autoOpen: resolved.autoOpen }, latest: null, lastSession: '', running: bridge.running || 0, runningSession: bridge.runningSession || '' }))
        }
      }
      // ---- docs drive: folders + the document browser ----------------------
      // One read that answers "what do I have, and where is it": the panel draws
      // a folder tree from it, and an agent can list the same inventory without
      // walking the models directory itself.
      if (url.pathname === `${ROUTE_PREFIX}/docs` && req.method === 'GET') {
        try {
          const dirs = bridge.modelsCandidates()
          const modelsDir = (resolved.modelsDir && existsSync(resolved.modelsDir)) ? resolved.modelsDir : (dirs.find((d) => existsSync(d)) || dirs[0] || modelsDirFor(undefined))
          const inv = await folderInventory(modelsDir)
          const rows = []
          for (const row of inv.docs) {
            try {
              const doc = await readModel(row.name, modelsDir)
              rows.push({
                name: doc.name, folder: doc.folder ?? '', kind: doc.kind,
                features: doc.features?.length ?? 0, rev: doc.rev ?? 0,
                updatedAt: doc.updatedAt ?? '',
                volume: doc.stats?.volume ?? null, triangles: doc.stats?.triangles ?? null,
                sceneId: doc.stats?.sceneId ?? null,
              })
            } catch { /* skip unreadable */ }
          }
          rows.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
          return send(200, JSON.stringify({ ok: true, dir: modelsDir, folders: inv.folders, docs: rows }))
        } catch (error) {
          return send(500, JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
        }
      }
      if (url.pathname === `${ROUTE_PREFIX}/docs/move` && req.method === 'POST') {
        const body = await bodyOf()
        if (!body || typeof body.name !== 'string' || !body.name) return send(400, JSON.stringify({ ok: false, error: 'name required' }))
        try {
          const dirs = bridge.modelsCandidates()
          const modelsDir = dirs.find((d) => existsSync(join(d, `${body.name}.json`))) || resolved.modelsDir || dirs[0] || modelsDirFor(undefined)
          const out = await runDocAction({ action: 'move', name: body.name, folder: body.folder ?? '', by: 'panel' }, modelsDir)
          return send(out.ok ? 200 : 400, JSON.stringify(out))
        } catch (error) {
          return send(400, JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
        }
      }
      if (url.pathname === `${ROUTE_PREFIX}/import` && req.method === 'POST') {
        // Bring an existing STEP/IGES/BREP file into the drive as a model. Same
        // code path as cad_studio_doc create {from}, so the panel and an agent
        // produce identical documents (and the path is kept in params.source).
        const body = await bodyOf()
        if (!body || typeof body.path !== 'string' || !body.path.trim()) return send(400, JSON.stringify({ ok: false, error: 'path required' }))
        try {
          const dirs = bridge.modelsCandidates()
          const modelsDir = resolved.modelsDir || dirs[0] || modelsDirFor(undefined)
          const name = typeof body.name === 'string' && body.name.trim()
            ? body.name.trim()
            : String(body.path).split('/').pop().replace(/\.[^.]*$/, '')
          const out = await runDocAction({ action: 'create', name, from: body.path, folder: body.folder ?? '', by: 'panel' }, modelsDir)
          return send(out.ok === false ? 400 : 200, JSON.stringify(out))
        } catch (error) {
          return send(400, JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
        }
      }
      if (url.pathname === `${ROUTE_PREFIX}/folders` && req.method === 'POST') {
        const body = await bodyOf()
        if (!body || typeof body.action !== 'string') return send(400, JSON.stringify({ ok: false, error: 'action required' }))
        try {
          const dirs = bridge.modelsCandidates()
          const modelsDir = resolved.modelsDir || dirs[0] || modelsDirFor(undefined)
          const out = await folderAction(body, modelsDir)
          return send(out.ok ? 200 : 400, JSON.stringify(out))
        } catch (error) {
          return send(400, JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
        }
      }

      if (url.pathname === `${ROUTE_PREFIX}/changes`) {
        // The panel's own copy of the ledger, so a person can see what the agent
        // did in their absence — the mirror image of the digest the agent gets.
        try {
          const u = new URL(url, 'http://127.0.0.1')
          const model = String(u.searchParams.get('model') || '').trim()
          if (!model) return send(400, JSON.stringify({ ok: false, error: 'model required' }))
          if (!bridge.modelsSeen.length) {
            try {
              const pointer = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'))
              if (typeof pointer.modelsDir === 'string' && pointer.modelsDir) bridge.noteModelsDir(pointer.modelsDir)
              if (Array.isArray(pointer.modelsDirs)) pointer.modelsDirs.forEach((d) => bridge.noteModelsDir(d))
            } catch {}
          }
          const candidates = resolved.modelsDir ? [resolved.modelsDir, ...bridge.modelsCandidates()] : bridge.modelsCandidates()
          const modelsDir = candidates.find((d) => existsSync(join(d, `${model}.json`))) || candidates[0]
          if (!modelsDir) return send(404, JSON.stringify({ ok: false, error: 'no models dir' }))
          const doc = await readModel(model, modelsDir)
          return send(200, JSON.stringify({
            ok: true,
            model: doc.name,
            rev: Number(doc.rev) || 0,
            rows: changeRows(doc.changes.slice(-20)),
          }))
        } catch (error) {
          return send(200, JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
        }
      }

      if (url.pathname === `${ROUTE_PREFIX}/scenes`) {
        // Model switcher feed: the persisted history is the truth, so a stale
        // route closure left by a hot reload still lists what is on disk.
        // Hydrating first is what lets the loader collapse rows that describe
        // the same source file (see hydrateHistory) before they are shown.
        await bridge.hydrateHistory()
        try {
          const parsed = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'))
          // `scenes` is the model list (kept for older panels); `history` is the
          // same array under the name the file uses. Counts live in `runtime`.
          return send(200, JSON.stringify({ latest: pointerRow(parsed), scenes: parsed.history ?? [], history: parsed.history ?? [] }))
        } catch {
          return send(200, JSON.stringify({ latest: null, scenes: [] }))
        }
      }
      if (url.pathname === `${ROUTE_PREFIX}/scenes/delete` && req.method === 'POST') {
        // Manual cleanup from the panel: drop a row the user does not want to
        // keep (a STEP opened just to look at it). The scene files go with it;
        // the model document is untouched, so nothing is lost that cannot be
        // rebuilt by opening or rebuilding it again.
        const body = await bodyOf().catch(() => null)
        const ids = Array.isArray(body && body.ids) ? body.ids : (body && body.id ? [body.id] : [])
        if (!ids.length) return send(400, JSON.stringify({ ok: false, error: 'need id or ids' }))
        await bridge.hydrateHistory()
        const removed = []
        for (const raw of ids) {
          const id = String(raw ?? '')
          if (!/^scene-\d+$/.test(id)) return send(400, JSON.stringify({ ok: false, error: `bad scene id: ${id}` }))
          try {
            const out = await bridge.removeScene(id)
            removed.push(out && out.removed ? out.removed : id)
          } catch (err) {
            return send(500, JSON.stringify({ ok: false, error: String(err && err.message ? err.message : err), removed }))
          }
        }
        return send(200, JSON.stringify({ ok: true, removed, ...(await bridge.status()) }))
      }
      if (url.pathname === `${ROUTE_PREFIX}/appearance` && req.method === 'POST') {
        // Colours / visibility picked by hand in the panel: stored per model so
        // a reload or a restart shows the same look.
        const body = await bodyOf()
        if (!body || typeof body.docKey !== 'string' || !body.docKey) return send(400, JSON.stringify({ error: 'bad request' }))
        try {
          const saved = await bridge.setAppearance(body.docKey, body.look ?? body.appearance ?? {})
          return send(200, JSON.stringify({ ok: true, docKey: body.docKey, appearance: saved }))
        } catch (error) {
          return send(200, JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
        }
      }
      if (url.pathname === `${ROUTE_PREFIX}/deps`) {
        // What the panel shows under "来源文件": which STEP each part came from
        // and whether it is still there.
        await bridge.hydrateHistory()
        const records = [...(await bridge.hydrateAssemblies()).values()]
        const models = records.map((r) => {
          const files = (r.spec?.parts ?? []).map((p) => {
            let exists = false
            let bytes = 0
            let modified = ''
            try {
              const st = statSync(p.path)
              exists = st.isFile()
              bytes = st.size
              modified = new Date(st.mtimeMs).toISOString()
            } catch {}
            const builtAt = Number(r.spec?.builtAt ?? 0)
            let mtimeMs = 0
            try { mtimeMs = statSync(p.path).mtimeMs } catch {}
            const changed = Boolean(exists && builtAt && mtimeMs > builtAt + 1000)
            return { part: p.name, path: p.path, exists, bytes, modified, changed }
          })
          return {
            assembly: r.id,
            title: r.title,
            tracked: Boolean(r.spec),
            files,
            missingParts: files.filter((f) => !f.exists).map((f) => f.part),
            changedParts: files.filter((f) => f.changed).map((f) => f.part),
            drift: r.drift ?? null,
            follow: Boolean(r.follow),
            sceneAlive: bridge.sceneAlive(r.sceneId),
          }
        })
        return send(200, JSON.stringify({ ok: true, models }))
      }
      if (url.pathname === `${ROUTE_PREFIX}/drift` && req.method === 'POST') {
        // The panel's 重建 button and its 自动跟随 switch. A rebuild re-reads the
        // part files and republishes the same assembly; it never renames it.
        const body = await bodyOf()
        const key = typeof body?.assembly === 'string' ? body.assembly : ''
        if (!key) return send(400, JSON.stringify({ ok: false, error: 'assembly required' }))
        try {
          await bridge.hydrateAssemblies()
          const record = findAssembly(key)
          const action = String(body.action ?? 'rebuild')
          if (action === 'follow' || action === 'unfollow') {
            record.follow = action === 'follow'
            if (record.follow) bridge.watchAssembly(record)
            else bridge.unwatchAssembly(record.id)
            await bridge.persist()
            return send(200, JSON.stringify({ ok: true, assembly: record.id, follow: record.follow }))
          }
          const out = await bridge.rebuildAssembly(record)
          return send(200, JSON.stringify(out))
        } catch (error) {
          return send(200, JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
        }
      }
      if (url.pathname === `${ROUTE_PREFIX}/relink` && req.method === 'POST') {
        const body = await bodyOf()
        if (!body || typeof body.part !== 'string' || typeof body.path !== 'string') return send(400, JSON.stringify({ error: 'bad request' }))
        try {
          const out = await relinkPart({ assembly: body.assembly, part: body.part, path: body.path })
          return send(200, JSON.stringify(out))
        } catch (error) {
          return send(200, JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
        }
      }
      if (url.pathname === `${ROUTE_PREFIX}/doctor`) {
        bridge.refresh()
        return send(200, JSON.stringify(diagnose(bridge, resolved)))
      }
      if (url.pathname === `${ROUTE_PREFIX}/setup`) {
        // The panel's "install FreeCAD" button; same code path as the tool so
        // both report identical fields.
        let action = 'check'
        let component = 'freecad'
        try { const b = await bodyOf(); action = b.action || 'check'; component = b.component || 'freecad' } catch {}
        const out = action === 'install'
          ? startInstall(bridge, { component })
          : (component === 'povray' ? povrayStatus() : setupStatus(bridge))
        return send(200, JSON.stringify(out))
      }

      if (url.pathname === `${ROUTE_PREFIX}/params` && req.method === 'POST') {
        // Same path as cad_studio_doc update: the panel edits a number, the doc
        // is rewritten and rebuilt, and a failed rebuild rolls the params back.
        const body = await bodyOf()
        if (!body || typeof body.model !== 'string' || !body.model) return send(400, JSON.stringify({ error: 'bad request' }))
        try {
          if (!bridge.modelsSeen.length) {
            try {
              const pointer = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'))
              if (typeof pointer.modelsDir === 'string' && pointer.modelsDir) bridge.noteModelsDir(pointer.modelsDir)
              if (Array.isArray(pointer.modelsDirs)) pointer.modelsDirs.forEach((d) => bridge.noteModelsDir(d))
            } catch {}
          }
          const candidates = resolved.modelsDir ? [resolved.modelsDir, ...bridge.modelsCandidates()] : bridge.modelsCandidates()
          const modelsDir = candidates.find((d) => existsSync(join(d, `${body.model}.json`))) || candidates[0] || modelsDirFor(undefined)
          const out = await runDocAction({ action: 'update', name: body.model, params: body.params ?? {}, paramMeta: body.paramMeta, by: 'panel' }, modelsDir)
          const entry = out && out.sceneId ? bridge.history.find((h) => h.id === out.sceneId) : null
          return send(200, JSON.stringify(entry ? { ...out, at: entry.at } : out))
        } catch (error) {
          return send(200, JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
        }
      }
      if (url.pathname === `${ROUTE_PREFIX}/feature` && req.method === 'POST') {
        // The panel edits features directly; the same code path as the tool, so
        // a slider/number edit and an agent edit produce identical documents.
        const body = await bodyOf()
        if (!body || typeof body.model !== 'string' || !body.model) return send(400, JSON.stringify({ error: 'bad request' }))
        try {
          // The panel posts without a session, so resolve the models dir the way
          // a tool would: explicit config, the last dir a tool used, or the one
          // recorded in the state pointer (a restart forgets the in-memory copy).
          // `dir` here is the plugin's data dir (scenes + pointer), not the
          // models dir — the pointer records where the session's models live.
          if (!bridge.modelsSeen.length) {
            try {
              const pointer = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'))
              if (typeof pointer.modelsDir === 'string' && pointer.modelsDir) bridge.noteModelsDir(pointer.modelsDir)
              if (Array.isArray(pointer.modelsDirs)) pointer.modelsDirs.forEach((d) => bridge.noteModelsDir(d))
            } catch {}
          }
          // The panel posts without a session, so pick the candidate dir that
          // actually holds this model (several workspaces may each have one).
          const candidates = resolved.modelsDir ? [resolved.modelsDir, ...bridge.modelsCandidates()] : bridge.modelsCandidates()
          const modelsDir = candidates.find((d) => existsSync(join(d, `${body.model}.json`))) || candidates[0] || modelsDirFor(undefined)
          const result = await runFeatureAction({ ...body, by: 'panel' }, modelsDir)
          // Tell the panel when the model was republished, so its poller can
          // recognise the in-place update it triggered itself.
          const entry = result && result.sceneId ? bridge.history.find((h) => h.id === result.sceneId) : null
          return send(200, JSON.stringify(entry ? { ...result, at: entry.at } : result))
        } catch (error) {
          return send(400, JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
        }
      }

      if (url.pathname === `${ROUTE_PREFIX}/select` && req.method === 'POST') {
        // Switch the visible model without republishing: only the pointer moves.
        const raw = await new Promise((resolve) => {
          let data = ''
          req.on('data', (chunk) => { data += chunk; if (data.length > 4096) req.destroy() })
          req.on('end', () => resolve(data))
          req.on('error', () => resolve(''))
        })
        let body = null
        try { body = JSON.parse(raw) } catch { body = null }
        const id = typeof body?.id === 'string' ? body.id : ''
        if (!/^scene-\d+$/.test(id)) return send(400, JSON.stringify({ error: 'bad scene id' }))
        // Reading a model must not rewrite what "latest" means: the live tab
        // follows modelling, the model tab is whatever the user opened. This
        // only resolves the id to its metadata.
        try {
          const parsed = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'))
          const entry = (parsed.history ?? []).find((h) => h.id === id)
          if (!entry) return send(404, JSON.stringify({ error: 'unknown scene' }))
          return send(200, JSON.stringify({ ok: true, scene: { id: entry.id, title: entry.title, at: entry.at, session: entry.session ?? '' } }))
        } catch {
          return send(404, JSON.stringify({ error: 'unknown scene' }))
        }
      }
      if (url.pathname === `${ROUTE_PREFIX}/assembly` && req.method === 'GET') {
        // Joints + explode for the panel's motion controls.
        const live = state.bridge
        let records = [...live.assemblies.values()]
        if (!records.length) {
          // A restarted process has no in-memory assemblies yet; the pointer
          // carries enough (placements + joints) to list and drive them.
          try {
            const pointer = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'))
            records = Array.isArray(pointer.assemblies) ? pointer.assemblies : []
          } catch {}
        }
        const list = records.map((a) => ({
          id: a.id,
          title: a.title,
          sceneId: a.sceneId,
          explode: a.explode,
          joints: (a.joints || []).map((j) => ({ id: j.id, instance: j.instance, type: j.type, value: round6(j.value), min: round6(j.min), max: round6(j.max), ...(j.parent ? { parent: j.parent } : {}) })),
        }))
        return send(200, JSON.stringify({ assemblies: list }))
      }
      if ((url.pathname === `${ROUTE_PREFIX}/drive` || url.pathname === `${ROUTE_PREFIX}/explode`) && req.method === 'POST') {
        const raw = await new Promise((resolve) => {
          let data = ''
          req.on('data', (chunk) => { data += chunk; if (data.length > 8192) req.destroy() })
          req.on('end', () => resolve(data))
          req.on('error', () => resolve(''))
        })
        let body = null
        try { body = JSON.parse(raw) } catch { body = null }
        const live = state.bridge
        const record = await live.loadAssembly(typeof body?.assembly === 'string' ? body.assembly : null)
        if (!record) return send(404, JSON.stringify({ error: 'no assembly' }))
        // A drag sends many intermediate values. `final:false` is the mid-drag
        // case: it must NOT republish the scene (the whole point of #41 — a
        // 1.5 M-triangle assembly was rewritten and retransmitted 60×/s).
        // The placements alone describe the move; the client moves the groups.
        // Whichever request is final does the one real republish, and its undo
        // snapshot is taken from the pose the drag started at.
        if (url.pathname.endsWith('/drive')) {
          const jointId = typeof body?.joint === 'string' ? body.joint : record.joints[0]?.id
          const final = body?.final !== false
          const editLive = live.beginMotionEdit(record, 'drive')
          const moved = live.driveJoint(record, jointId, body?.value)
          if (!moved) return send(400, JSON.stringify({ error: 'bad joint or value' }))
          const placements = assembleScene(record).instances
          if (!final) {
            return send(200, JSON.stringify({ ok: true, pending: true, placements, joint: moved.id, value: round6(moved.value) }))
          }
          const published = await live.republishAssembly(record)
          live.endMotionEdit(record)
          return send(200, JSON.stringify({ ok: true, sceneId: published.id, at: published.stats.at, placements, joint: moved.id, value: round6(moved.value) }))
        }
        const final = body?.final !== false
        const editLive = live.beginMotionEdit(record, 'explode')
        const next = live.setExplode(record, body?.factor ?? 1)
        if (next === null) return send(400, JSON.stringify({ error: 'bad factor' }))
        const placements = assembleScene(record).instances
        if (!final) {
          return send(200, JSON.stringify({ ok: true, pending: true, placements, explode: round6(next) }))
        }
        const published = await live.republishAssembly(record)
        live.endMotionEdit(record)
        return send(200, JSON.stringify({ ok: true, sceneId: published.id, at: published.stats.at, placements, explode: round6(next) }))
      }
      if (url.pathname.startsWith(`${ROUTE_PREFIX}/scene/`)) {
        const id = decodeURIComponent(url.pathname.slice(`${ROUTE_PREFIX}/scene/`.length))
        if (id.endsWith('.dcs')) {
          // Binary geometry companion (docs/DESIGN-SCENE-BINARY.md). Served raw
          // so the browser can map typed arrays; gzip only when the client asked
          // for it, because quantised u16 data already compresses well.
          const base = id.slice(0, -4)
          if (!/^scene-\d+$/.test(base)) return send(400, JSON.stringify({ error: 'bad scene id' }))
          let buf = null
          try { buf = await readFile(join(dir, 'scenes', `${base}.dcs`)) } catch { buf = null }
          if (!buf) return send(404, JSON.stringify({ error: 'unknown scene' }))
          const gz = /gzip/.test(String(req.headers['accept-encoding'] || ''))
          const out = gz ? gzipSync(buf) : buf
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': out.length,
            'cache-control': 'no-cache',
            ...(gz ? { 'content-encoding': 'gzip' } : {}),
          })
          return res.end(out)
        }
        if (!/^scene-\d+$/.test(id)) return send(400, JSON.stringify({ error: 'bad scene id' }))
        try {
          const body = await readFile(join(dir, 'scenes', `${id}.json`), 'utf8')
          return send(200, body)
        } catch {
          return send(404, JSON.stringify({ error: 'unknown scene' }))
        }
      }
      if (url.pathname === `${ROUTE_PREFIX}/open` && req.method === 'POST') {
        // The sidebar file viewer asks the Host to open a path it cannot read
        // itself (the browser has no direct filesystem access).
        const raw = await new Promise((resolve) => {
          let data = ''
          req.on('data', (chunk) => { data += chunk; if (data.length > 8192) req.destroy() })
          req.on('end', () => resolve(data))
          req.on('error', () => resolve(''))
        })
        let body = null
        try { body = JSON.parse(raw) } catch { body = null }
        const path = typeof body?.path === 'string' ? body.path.trim() : ''
        // Windows paths are absolute without a leading slash (C:\\a\\b), so
        // accept both forms instead of rejecting every win32 file.
        const absolute = path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\')
        if (!path || path.includes('\u0000') || !absolute) {
          return send(400, JSON.stringify({ error: 'bad path' }))
        }
        try {
          const info = await stat(path)
          if (!info.isFile()) return send(400, JSON.stringify({ error: 'not a file' }))
        } catch {
          return send(404, JSON.stringify({ error: 'no such file' }))
        }
        try {
          const result = await openPath(path)
          return send(200, JSON.stringify(result))
        } catch (error) {
          return send(500, JSON.stringify({ error: String(error?.message ?? error) }))
        }
      }
      if (url.pathname.startsWith(`${ROUTE_PREFIX}/assets/`)) {
        const name = url.pathname.slice(`${ROUTE_PREFIX}/assets/`.length)
        if (!ASSET_NAME.test(name)) return send(400, JSON.stringify({ error: 'bad asset name' }))
        try {
          const body = await readFile(join(PLUGIN_DIR, 'assets', name))
          res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' })
          res.end(body)
        } catch {
          send(404, JSON.stringify({ error: 'unknown asset' }))
        }
        return
      }
      send(404, JSON.stringify({ error: 'not found' }))
    },
  })

  try {
    ctx.effect(mountRoutes)
  } catch (error) {
    // A hot reload cannot release a prefix route the previous instance left
    // behind; without a restart the panel route stays stale, so say so loudly.
    ctx.logger?.warn?.('cad-studio: route %s not remounted (%s); restart dsh web to reclaim it', ROUTE_PREFIX, String(error?.message ?? error))
  }
}

// Test seam: the platform-dependent discovery is pure over (platform, env), so
// the suite can assert the Windows rules without a Windows box.
export const __binSearch = { freeCadDirsUnder, searchDirs, pathDirs, probeBinary, commandExists, BINARY_NAMES, PACKAGERS }
export { FreeCadBridge }
