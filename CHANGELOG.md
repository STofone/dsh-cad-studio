## 0.52.1

DSH 0.3.0 兼容适配（0.2.2 与 0.3.x 均可装）：

- **Web 路由保持匿名**：`/cad-studio/*` 的 `ctx.webServer.register` 显式加上 `auth: "anonymous"`。DSH 0.3.0 起路由默认 `required`，此前公开的路由必须声明，否则面板的状态、场景、图片请求会被拒（400）；这是 0.2.x 原行为的显式化。
- **版本范围**：`engines.dsh` 从 `>=0.2.2-rc.1 <0.3.0` 放宽到 `>=0.2.2-rc.1 <0.4.0`，兼容实测通过的 0.3.0-rc.4。
- **实测环境**：dsh-dev 升到 DSH 0.3.0-rc.4 + Node 24.22.3 + pnpm 12.18.0 + dsh-better-sidebar 0.36.0；验证会话创建、面板打开、`/cad-studio/state` 200、`cad_studio_env` 工具调用成功；无 GPU 的 headless 浏览器 WebGL 仍不可用（宿主环境限制，走降级提示，不是插件故障）。
- 回归基线不变：708 条。

## 0.52.0

可动机构基础能力（沿用现有工具，不新增工具，仍 31 个）：

- **关节父子层级**：`joints[]` 与 `cad_studio_joint` 增加可选 `parent`（指向已存在的父关节）；驱动父关节时子实例连同其轴/原点一起变换（`assembleScene` 递归累积父链的世界姿态；旋转绕父链移动后的轴、平移沿父链方向叠加），子关节自身驱动只动自己的实例。`joint {action:"list"}`、`drive` 与装配序列化都回传 `parent`；省略/清空 `parent` 回到独立关节。未知父关节、自身作父、成环、层级模式下同实例多关节（含进入层级前已存在的多关节实例）都返回 `bad-input`（带 `available` / 说明），失败不改动链；删除仍有子关节的父关节返回 `conflict` 并列出子关节；重建时丢失父关节的子关节会回到 root。
- **关键帧动画 + 缓动 + 循环**：`cad_studio_animate` 除 `from`/`to` 外支持 `keys: [{t, value, easing?}]`（`t` 0..1 严格递增；`keys` 与 `from`/`to` 互斥，顶层 `keys` 仅允许单目标 `joint`）；`easing` 可选 `linear` / `ease-in` / `ease-out` / `ease-in-out` / `smoothstep`（可顶层也可逐 key，逐 key 覆盖该段）；`loop` 可选 `once` / `repeat` / `pingpong`（`repeat` 相位 `k/steps` 让末帧接回首帧，`pingpong` `k/steps` 三角波避免重复端点）；省略时仍为 `once` + `linear`、`from`/`to` 旧行为。输出新增 `loop`/`easing`，未知枚举 `bad-input` 带 `allowed`，越界/乱序 `t` 也报 `bad-input`。
- **文档与回归**：README 能力表/已知限制/Agent 约定/接口约定同步（708 条基线）；test/harness.mjs 增加 22 条：层级链的姿态/平移父链/回传 parent/持久化、各类非法父与冲突、关键帧三角往返、ease-in 中点验证、pingpong/repeat 闭环、keys 与 from/to 互斥、乱序/越界 `t`、未知 easing/loop 的 `allowed`（8s 局部 ctx 捕获路由供 `loadSceneGeom` 使用）。

## 0.51.0

FreeCAD 出图路径完善：`cad_studio_render` / `cad_studio_animate` 增加可选的 POV-Ray 渲染器（沿用现有接口的新参数，不新增工具）：

- **`renderer:"povray"`**：把同一批世界坐标三角网格生成 POV-Ray 3.7 场景（`mesh2`、面积光 + 柔阴影、反射地板、渐变天空），由插件 spawn 外部 `povray` 渲染 TGA 后复用现有 PNG/GIF 编码器落盘；不安装、不加载任何 FreeCAD addon，FreeCAD 仍是建模内核。可执行文件查找：`CAD_STUDIO_POVRAY` 环境变量或 PATH；缺失返回 `unavailable` + `allowed:["raster"]`，异常/超时返回新错误码 `render_failed`，默认 `renderer:"raster"` 行为不变。
- **新可选参数**：`lighting`（`studio`/`dramatic`/`soft`，默认 `studio`）、`quality`（`draft`/`standard`/`high`，默认 `standard`）、`floor`（POV 是否画反射地板，默认 true）；`animate` 每帧各自 spawn 一次 `povray`（180 秒/帧超时），共用同一相机。
- **POV 调色板**：`animate {renderer:"povray"}` 的 GIF 用 256 色表（6×6×6 色立方 + 40 级灰阶，15-bit RGB 查表量化），避免 16 色预置表把柔阴影/渐变严重色带化；默认光栅 GIF 不变。
- **安装引导随反馈带出（不新增工具，仍 31 个）**：会话首次调用任一工具时，若缺 FreeCAD 或可选 POV-Ray，返回值附 `installGuide`（`missing` / `userPrompt`「需要我帮你安装吗？」/ `note` / 逐组件 `steps` / `canAutoInstall` / `autoInstall`），同一会话只附加一次；`renderer:"povray"` 缺 `povray`、`freecadcmd` 不可用时失败体每次带 `installGuide`（不终止会话，提示模型询问是否帮忙安装）；`doctor` 增加可选 POV-Ray 检查（`warn` 不挡 `ready`）并在结果/文本中带引导，`env` 增加 `povray` / `povrayBinary` / `installGuide`，`setup` 增加 `component:"povray"`（apt/dnf/pacman/brew 有已验证包；winget/choco 指引官网下载 + `CAD_STUDIO_POVRAY`）；`startInstall` 泛化为按组件安装，`/setup` 路由支持 `component`。
- **文档**：README 安装/自检/能力/已知限制/错误码表与回归基线 686 条。
- **回归**：677 → 681 → **686** 断言（POV 四条 + 安装引导五条：缺失 POV-Ray 失败体带引导、doctor 可选检查/引导/文本、setup povray 检查、env 可选状态/引导、首次使用每会话只附加一次；POV animate 用例改比 frame-000 与 frame-001，因为 0° 与 360° 是同姿态）；本机装有 `povray` 1:3.7.0.10-2+b2 时 POV 正例实跑，缺二进制时打印 NOTE 跳过。

## 0.50.1

按 2026-12-21 的 #73 复测四条：

- **`run script` 的 cwd 改为脚本目录**（#73 ①）：脚本包装开头 `os.chdir(脚本目录)`（无脚本目录时工作区），返回值带 `script` 与该 `cwd`；worker 在每个 job 结束后恢复原 cwd，内联 `code` 的 cwd 不受脚本影响。之前 cwd 是 DSH 安装目录，`os.makedirs("exports")`、`Part.export(..., "part.step")` 这类相对路径会写进宿主 `lib/`。
- **`preview(svg=…)` 不再残留 `<target>-wrap.html`**（#73 ②）：wrapper 写到系统临时目录（pid+时间戳+随机名）并在 `finally` 删除，目标目录只剩 PNG。
- **修正 `run` 拒绝提示**（#73 ③）：去掉 `Import.export`（headless 下 `Import.export([shape], path)` 返回 `None` 且不落盘，脚本仍 `ok:true`），改为 `Part.export([shape], path)`，并注明 Import/Export 模块在 headless 下不落盘；README 同步。
- **文案与描述**（#73 ④）：`package.json` 描述 30 → 31 个工具；`animate` 的 `steps` 注明夹到 2..240，`frames` 输出注明是「写出的逐帧 PNG 数」（未传 `frames` 目录时为 0，GIF 帧数看 `steps`）。
- 回归：672 → **677** 断言全过（新增 5 条：script cwd/相对路径落点/结果字段、内联 cwd 不变、preview 无残留 wrapper、拒绝提示、工具数与注册表一致）。

## 0.50.0

按 2026-12-18 的 #70 复测四条与 #71 功能请求：

- **`cad_studio_render`**（#71 ①）：把模型/来源/装配渲成着色 PNG（`camera{azimuth,elevation,distance,target,fov}`、`size:"720x540"`，默认自动取景不裁切），装配按实例颜色着色；纯 JS 软渲染 + 手写 PNG 编码，不依赖浏览器。
- **`cad_studio_animate`**（#71 ①）：驱动关节（revolute/linear/cylindrical/planar）出逐帧 PNG 与循环 GIF（`joint`/`from`/`to`/`steps`/`fps`/`frames`/`gif`；GIF 手写 LZW，240×180、8 帧、loop 0，frame-000 与 frame-003 实际不同）。
- **`cad_studio_run` 支持 `script`**（#71 ②）：传工作区相对/绝对 `.py` 路径，自动把脚本目录加入 `sys.path`、允许 `sys`/`os` 与同级 `.py` 导入、`__name__ == "__main__"` 可判断；内联 `code` 的模块白名单不变（`sys`/`os` 仍 `bad-input`）；脚本缺失 `file_missing` 带 `candidates`。
- **`env.stateLegacy` 清零**（#70 ②）：`_persist()` 写入带 `schemaVersion` 的 state.json 后把 `stateLegacy` 置 false；旧格式读入时仍报 true。
- **`doctor` 文本与结果补齐**（#70 ③）：`renderDoctor` 增加 `queue: N waiting, M running · <tool> <ms>` 与 `state: schemaVersion N` 行；返回对象带 `runningSession`/`schemaVersion`/`stateLegacy`。
- **装配球标避让**（#70 ④）：`py/sheet.py` 球标按四侧候选、视图标签与尺寸文字包围盒都算障碍、引线交叉数为 0 时优先，圆与文字/几何间距 ≥ r+1.2mm。
- **npm 包文件**（#70 ①）：`package.json` 的 `files` 加入 `LICENSE` 与 `docs`，README 的相对链接目标都在 tarball 里；README 同步 `render`/`animate`/`run script` 说明与 672 条回归基线。
- 回归：661 → **672** 断言全过（新增 11 条：#70 四项、球标避让/交叉、render 尺寸与颜色数、animate 帧与闭环、run script/缺失/内联拒绝）；dsh-dev 容器同套 harness 复验。

## 0.49.0

按 2026-12-18 的两个 issue（#68 三条复测缺陷 + #66 的 5/6 后续项）：

- **`file_missing.candidates` 只列调用者目录**（#68 ①）：去掉 `readdirSync(process.cwd())` 兜底，不再把 DSH 安装目录的 `bin.js`、无关 png 当候选（上限仍 8 条，同目录相似名优先）。
- **`check(code=…)` 无实体归 `bad-input`**（#68 ②）：`checked:0` 且 problems 含「没有实体」时 `code:"bad-input"`，problems 同时写进 `hint`；真正的 FreeCAD 异常（如 `raise RuntimeError`、fillet `StdFail_NotDone`）仍是 `kernel_failed`。
- **装配图球标避让几何**（#68 ③）：球标不再固定偏 `(+9,-9) mm`；从实例锚点沿 16 个方向射线，放到视图框外并避开其他视图框、BOM 表、标题栏与彼此（圆与框/圆间距 ≥ r+1.2mm / 2r+2mm），引线仍从锚点出发。
- **写文件工具默认不覆盖**（#66 ⑤）：`export`/`sheet`/`mesh`/`unfold` 的 `target` 已存在 → `conflict` + `candidates`，除非显式 `overwrite:true`；`sheet` 的 `dxf`、`export` 的 `alsoStl` 副产物同样检查。
- **`scene prune --keep N`**（#66 ⑤）：只保留最新 N 条非空场景（省略 `keep` 仍只清无几何空行）。
- **持久层带 `schemaVersion`**（#66 ⑤）：`state.json`/场景文件/模型文档写 `schemaVersion: 2`（文档保留旧 `schema: 2`）；读到更高版本 → `conflict`（带文件与版本），旧格式读入标 `stateLegacy`/`migratedFrom`。
- **单次调用 `timeoutMs` + 队列可观测**（#66 ⑥）：所有工具 schema 注入可选 `timeoutMs`（≥5000，只影响该次调用，wrapper 剥离后再传给工具）；`env`/`doctor` 返回 `queue`/`running`/`runningTool`/`runningSession`/`elapsedMs`。
- 回归：645 → **661** 断言全过（新增 16 条：#68 三条、overwrite 冲突×2、schemaVersion×3、prune keep、timeoutMs×2、env/doctor 队列）；README 同步错误码表与 Agent 约定。

## 0.48.0

按 2026-12-18 的两个 issue（#64 / #66）把工具契约从「有 code」推进到「模型不解析中文也能走」：

- **枚举参数在进 Python 前拦截**（#64）：`tool()` 包装按参数 schema 的 `enum` 校验（含 `views[]` 数组元素），非法值直接 `bad-input` + `allowed[]`（`section axis:"Q"` → `allowed:["X","Y","Z"]`、`preview size:"A9"`、`sheet projection`/`views`、`preview format`、`joint`/`mate type` 等）；大小写不敏感时折回规范拼写（`size:"a4"` → `A4` 照常出图）。不再让非法枚举落进内核变 `kernel_failed`/空错误。
- **失败对象带机器可读答案**（#66）：`file_missing` 带 `candidates[]`（同目录近似名 + cwd 文件，≤8 个），覆盖 `source` / `deps relink` / `preview svg` / 装配零件文件；`assembly_not_found` 带 `available[]`（现有装配 id），覆盖 `assembly=` / `model:asm-*` / `joint`/`mate`/`drive`/`deps` / `build` 等入口（装配未 hydrate 时先加载再报）。
- **`export` / `mesh` 目标扩展名前置校验**：`export` 的 `.obj` 等给 `unsupported` + `allowed`（合法导出扩展名），缺扩展名给 `bad-input`；`mesh` 目标非 `.stl` 给 `bad-input` + `allowed:[".stl"]`；都不再落进内核报 RuntimeError。
- **`check` 的无实体提示按来源自称**：`code` / `model` / `assembly` / `source`（不再一律说「文件」）。
- **成功输出不再混入该层噪音**：一次性/常驻内核运行时重定向 fd1→fd2，并过滤 FreeCAD 启动横幅与 `Statistics on Transfer` 行；`export`/`mesh` 的 `stdout` 不再带 `saving......`。
- **新增 `cad_studio_selftest`**（#66 ①）：真跑 kernel / worker.reuse（两次同 pid）/ measure / check / joint / interference / sheet.render / preview.render，返回 `{ok, version, workerPid, cases[], failed}`，每项带 `ms` 与失败 detail；排障先 `selftest`（功能）+ `doctor`（环境）。
- **`output.schema` 收口**（#66 ③）：所有工具的 schema `properties` 合并共享失败字段（`ok/code/error/hint/allowed/available/candidates/stderr/stdout/traceback/timedOut/warn/warnings`），`description` 标注 `partial`；`measure` 补齐 `bounds/size/centroid/faces/edges/density_g_cm3/mass_g/distance`，`check` 补齐 `solids[]`（`thinWalls` 等）。
- **README**（#66 ④）：新增「错误码与可执行答案」表（code→何时出现→附带字段→示例）与「Agent 调用约定」一页纸。
- 回归：625 → **645** 断言全过（新增 20 条：枚举拦截×6、ext 校验×4、无实体文案、stdout 干净、assembly/deps/joint 的 `available`、`file_missing.candidates`、schema×4、selftest）；dsh-dev 容器同套 harness 复验。

## 0.47.0

按 2026-12-16 的接口评审（28 个工具的 schema 导出 vs 实际实现）统一了失败通道与参数形状：

- **失败统一带 `code`**：`{ok:false, code, error}` 覆盖全部工具。新增 `ToolFailure` / `fail(code, error)`；`tool()` 包装在 `execute` 外兜底——`throw` 转成对应 `code`（`ToolFailure` 用它自己的，其余 `internal`），返回 `ok:false` 但漏标 `code` 的补成 `internal`。词汇表：`bad-input` / `missing` / `file_missing` / `unsupported` / `scene_model` / `no_browser` / `assembly_not_found` / `assembly_incomplete` / `kernel_failed` / `conflict` / `internal`。原先只有 9 处带 `code`（`file_missing`×3、`no_browser`×2 等），现在 24 个工具 100+ 处失败返回全部带（#42 的后续）。
- **来源参数只定义一次**：8 个几何工具（export / sheet / measure / check / unfold / mesh / preview / section）的 `source` / `code` / `model` / `assembly` 改为共享 `...GEOM_SOURCE_PROPS`；sheet 与 preview 的 13 个出图选项（`size` 默认 A3、`projection`、`views`、`scale`、`title`、`number`、`material`、`frame`、`dims`、`dxf`、`bom`、`materials`、`holes`）改为共享 `...SHEET_OPTION_PROPS`。schema 文本单一来源，harness 断言两边逐字相等。
- **修复 export / sheet / build 的游离 schema 键**：`assembly:` 在 3 个工具定义里误写在顶层（post-`required` 位置、顶格缩进），不在 `properties` 里，JSON 校验会静默丢掉 `assembly`；`required:` 也有两处顶格。现在全部并入 properties，`additionalProperties:false` 恢复有效。
- **多来源互斥与存在性检查提前**：`source` / `model` / `assembly` / `code` 同时给两个 → `bad-input`；`source` 路径不存在 → `file_missing`；`open` 先判格式（`unsupported`）再看文件是否存在（`file_missing`）；`preview` 无 svg 且无来源 → `bad-input`，`svg` 与来源同给 → `bad-input`。
- **schema 收口**：`undo` / `redo` 补 `additionalProperties:false`；`scene` 描述更新为 `list/get/delete/rename/prune`（与实现一致，`get` 缺失 id → `missing`）；`doc` 未知 action → `bad-input`；`folder` 未知 action / 缺 path → `bad-input`，rename 不存在 → `missing`，delete 非空 → `conflict`。
- `bridge.run` 对内核失败统一 `code:"kernel_failed"`（含非 JSON payload / 超时 / worker 崩溃）；`openPath` 不存在 → `file_missing`。
- 回归：611 → 625 断言全过（新增 14 条失败码契约 + 既有断言补 `code` 字段）；dsh-dev 容器同套 harness 625/0。

## 0.46.4

- **Windows 上实测常驻内核可用，默认启用**：去掉 `process.platform !== 'win32'` 例外。在 win-cad 真机（FreeCAD 1.1.4 / Node 22.11）直接调用常驻路径验证：热任务复用同一进程（pid 10212）、超时 1.5 s 杀掉该 pid 且下一任务用新 pid（7860）成功、崩溃回退与恢复通过。Windows 之前 606 passed / 4 failed（全部是 worker 那组），修后预期 611/0。
- **一次性进程超时不再返回空错误**：原先 `_runOneShot` 定时器杀进程后 `close` 只回 `rc`，Windows 单次模式（以及 `reuseWorker:false`）超时得到 `error:""`；现在带 `timedOut` 标记并给出统一的「FreeCAD 内核执行超时（… ms），已终止内核进程，下一次调用会自动重启」。`bridge-worker.mjs` 增加一次 one-shot 超时断言。
- **修 Windows 一次性超时的 `kill EPERM`**：`killTree` 先 `taskkill /T /F` 再 `child.kill()`，后者在 Windows 上对已死 pid 异步抛 `kill EPERM`，被 `_runOneShot` 的 `error` 监听当成 spawn 失败 resolve，丢掉了 `timedOut`（真机表现为 `ms=1812 err=`）。现在 taskkill 成功不再重复 kill，`error` 分支带 `timedOut`，`run()` 里超时判定优先于 stderr 推导；harness 断言补 `timedOut` 标志。Windows 真机全量 harness **611 passed, 0 failed**。

## 0.46.3

拢一遍 [#53](https://github.com/STofone/dsh-cad-studio/issues/53) 与 [#54](https://github.com/STofone/dsh-cad-studio/issues/54) 的五条，都是「看着成功、其实没做到」的类型：

- **`export {alsoStl:true}` 对所有输入路径生效**（#53）：`model=` / 文档导出走的是另一条分支，之前根本读不到 `alsoStl`，返回里没有 `stl`。现在 script / features / 装配三条路径都会在 STEP 旁边写 STL，返回 `stl:{path,bytes,facets}`；sidecar 失败不拖垮 STEP，原因进 `warnings`。
- **`mesh` 的 `stdout` 默认干净**（#54.1）：常驻内核下 FreeCAD 的 `saving......` 进度行混在输出里，agent 每次都要读噪音。默认过滤，`quiet:false` 保留原文；失败时仍给尾部日志。
- **`fillet` / `chamfer` 支持 `edges` 选择器**（#54.2）：`[[x,y,z],…]` 按最近边选（差 >1.0 直接报错，不再静默倒全部边），或 `vertical/x/y/horizontal/all` 选一组；旧的 dict 选择器不变。
- **特征列表带体积贡献**（#54.3）：`edit {action:"list"}` 每行给 `volumeAfter` / `volumeDelta`，切孔显示负值；`add` 也回 `volumeDelta`。增量重算命中缓存前缀时从 `f_<hash>.brep` 读回体积，不再 `null`。
- **`doc update` 报 `defs` 与重复 def 告警**（#54.4）：两个同名 `def` 会互相覆盖，过去表现为「改了但没生效」；现在返回 `defs`，重复时 `warnings` 点名。`patch` 冲突提示也引导改局部用 `patch`。
- **装配拒绝半成品**（#54.5）：重建实例数少于请求时 `warn` + `record.incomplete`，之后导出直接 `code:"assembly_incomplete"`；导出时有零件文件读不到也拒绝，不再少放实例写文件。
- 回归：576 → 595 断言全过（新增 19 条：alsoStl、mesh 静音、fillet 点选/族选/非法点、chamfer、volumeAfter/Delta、重复 def、装配缺件导出拒绝）。

## 0.46.2

修「新发布的场景不落行」（[#51](https://github.com/STofone/dsh-cad-studio/issues/51)）：

- **根因是写盘竞态**：`publishScene()` 与面板触发的 `persist()`（外观、装配关节、文档参数等七处调用点）都会「读 `state.json` → 合内存 → 写回」。两次写重叠时，后写者用的是自己读到的旧列表，于是刚发布的行被静默丢掉；`scenes/<id>.json` 又只由 `persist()` 写给 `latest` 那一行，行一丢，`.dcs` 就成了没有任何行指向的孤儿载荷——这正是 issue 里 `scene-81.json` 有几何却没有列表行的形态。
- **发布与持久化改为串行**：`publishScene()`、`persist()` 各走一条调用链（按调用顺序排队），id 分配、`packScene`、列表写回不再交错。顺带修掉 `scene-1` 复用：seq 恢复改成可 await 的一次性 promise，原来第二个发布在恢复的 `readdir` 期间读到 `seqRecovered=true` 却还是 `seq=0`，会分配一个属于旧场景的编号。
- **每个场景发布时立刻写自己的文件**：`scenes/<id>.json` 由发布路径原子写入（临时文件 + rename），并把**列表行本身**一起存进 payload（`row` 字段）。面板改外观 / 关节复位 / 文档补丁等重写场景文件时也会保留这只 `row`，改名会同步更新它。
- **丢行可恢复**：`hydrateHistory()` 启动时扫 `scenes/*.json`，带 `row` 的直接补回列表；0.46.x 写下的旧 payload 没有 `row`，则用 `docKey` / `parts[].volume` / 文件时间为它重建一只行。`scene get` 在内存与 `state.json` 都没有行时回退读 payload，不再把用户正看着的场景答成 `missing`。
- 回归：565 → 576 断言全过（新增 11 条：payload 带行、丢行后 `scene get` 恢复、并发发布 id 不撞、发布与改名重叠两边都保住、改名把行写回 payload）。现场数据副本验证：`/root/.dsh/cad-studio` 里孤儿 `scene-81.json` 能被恢复成「魔袋托架_150x60_加高50」并出现在列表里（只读副本上验证，未改现场）。

## 0.46.1

修 0.46.0 的两处回归（[#48](https://github.com/STofone/dsh-cad-studio/issues/48)、[#49](https://github.com/STofone/dsh-cad-studio/issues/49)）：

- **`preview` 主路径恢复**：`source` / `model` / `assembly` 分支调了一个不存在的 `tools.get()`，必抛 ReferenceError；改为直接调用 `sheet` 的实现。顺便修掉「毫米尺寸 SVG 按 96dpi 渲染、默认宽度只截左上一块」：现在先包一层 `<img width=…>` 再截图，`width` 就是整张图的宽度（A4 1200 → 1200×848，图框标题栏完整）。
- **`check` 不再把圆柱面接缝当边界边**：seam 边只属于一个面，但它是参数域接缝不是破洞；之前带孔零件一律报「4 条边界/非流形边」。`nonManifoldEdges` 与新增的 `boundaryEdges` 分开报，开口壳仍能抓。
- **孔位标注只认通孔**：圆角柱面（部分圆柱）与内腔（底座封住）不再被标成 `Ø16 通孔` / `1×Ø80 通孔`。判据改为「面面积 = 2πrh 整圆」+「轴线全段无材料」。
- **`section.rings[].center` 改用面积质心**：原来取采样顶点平均，100×60 矩形报 `[60,36]`；现在 `[50,30]`。
- 小项：`materials` 键匹配不到 BOM 时给 `warn`；装配标题栏材料未显式给时写「见明细表」；`package.json` 描述里的工具数改成 28。
- 回归：565 断言全过（Windows 本机竞态下的历史脏数据会污染计数，dev 容器 /tmp 干净跑才是准的）。

## 0.46.0

兑现 0.45.2 时自己揽下的四件后续（[#46](https://github.com/STofone/dsh-cad-studio/issues/46)）：

- **`run` 复用常驻 `freecadcmd` 内核**：默认开启（`reuseWorker`，Windows 除外），省掉每个任务约 1 秒冷启动；任务 globals 仍全新，脚本互不可见。内核异常退出自动降级一次性进程并在下一次调用重建，`workerMaxJobs`（默认 400）限制单个内核跑多少任务后回收。`CAD_STUDIO_REUSE_WORKER=0` 可关。
- **`run` 增加模块白名单**：只放行 `Part` / `Import` / `Mesh` / `MeshPart` / `FreeCAD` / `Draft` / `Sketcher` / `PartDesign` 与 `math` / `json` / `statistics` / `itertools` / `functools` / `datetime` / `re` / `collections` / `copy`；`os` / `subprocess` / `socket` 以及 `__import__` 直接拒绝（脚本跑在长期驻留的内核里，能开网络和文件的 API 也不该暴露给提示词）。
- **`check` 新增 `minWall`（默认 0 = 关）**：成对平行平面的间距低于阈值时进 `problems` 与 `thinWalls`；面数 >800 的复杂件跳过（启发式，不是精确厚度分析）。
- **出图金标准测试**：harness 把 `sheet.target` 的 SVG 视图按毫米坐标光栅化，在轮廓内逐像素核对宽度（传入外轮廓，实测挡住部分的宽度）、圆心坐标与虚线图案，并核对两块挡板与一个中心孔的相对投影位置；配一条“轻微偏移必须变红”的变异牙（把一行 polyline 平移 6 mm，防止断言恒真）。这一步同时抓出并修掉 `sheet` 的两个真错误：模板里 `translate(x y)` 与嵌套 `scale` 的书写顺序与 SVG 语义相反（`transform` 按书写顺序从右往左作用），以及变换解析只保留最后一个目标、套嵌 `<g transform>` 时丢掉父级。
- 内核细节：`os` 注入 job globals（prelude 依赖）、`PYTHONIOENCODING=utf-8`、worker 回包自身 try/except（防编码异常把内核打死）、`workerError()` 把 OCC 的 `sErrMsg` 与 `RuntimeError: x` 解成人类可读的 `error`，不再把整段 traceback 当错误。
- README 同步：回归 536 → 560；配置表补 `reuseWorker` / `workerMaxJobs`；补一条内核/白名单/最小壁厚的使用说明。

## 0.45.2

出图闭环（[#42](https://github.com/STofone/dsh-cad-studio/issues/42)）：agent 第一次能「看见」自己出的图，装配图能直接下单。

- **新增 `cad_studio_preview`**：把 sheet/drawing 的 SVG 渲成 PNG 返回路径（`{svg | source|model|assembly, target, width}`，默认宽 1200）。只读工具，不往模型列表里塞场景。找不到浏览器时返回 `code:"no_browser"` 而不是抛错；`CAD_STUDIO_BROWSER` 可指向 msedge/chrome/chromium，也会自动用 Playwright 缓存里的 chromium。
- **装配出图带 BOM 明细表 + 球标**：`sheet {assembly:…}` 在四个角里挑最不压视图的位置画（序号/名称/数量/材料/备注），每视图按实例投影画带引线的圆圈序号；`materials:{零件名:材料}` 填材料列，`bom:false` 可关。返回 `bom` 行与 `balloons` 数。
- **单件出图带孔位标注**：识别沿视图轴的圆柱面（通孔），画中心十字并按直径聚合成 `4×Ø6 通孔`；`holes:false` 可关，识别结果进 `holes` 数组。
- **`check` 加边界/非流形边计数**：`nonManifoldEdges`（正常实体每条边恰有 2 个面），>0 进 `problems`。体积和面数都看不出来的 T 形接缝/开缝，这一条能抓。
- **失败带机器可读 `code`**：`assembly_not_found` / `scene_model` / `file_missing` / `no_browser` / `kernel_failed`，提示词可以按 `code` 分支。
- **`sheet` 的警告改说车间记法**：`已按标准比例 1:20 出图`，不再写因子 `0.05`（harness 有 `/1:\d/` 断言）。
- 新增 [`docs/WORKFLOW.md`](docs/WORKFLOW.md)：入口选择 + 三条配方（参数化零件 / 钣金展开 / 装配干涉）+ 踩过的坑。
- `README` 修两处：回归条数 453→536；写明 harness 的 `TMPDIR` 必须是**新的空目录**（复用会把上一轮场景带进计数类断言，dsh-dev 实测 12 条假失败）。

## 0.45.1

- **`build(name:"X")` 造的场景模型可以被 `model="X"` 解析**：`measure` / `sheet` / `export` / `check` / `section` / `unfold` 都按场景里留下的 ops 重放，不再报「pass either source…」（#39）。场景记录里没有 ops 时给出指名道姓的错误，而不是装作没传参数。
- **场景 `instances[].bbox` 改用 `optimalBoundingBox()`**：圆环从偏大的 115.767 mm 回到真实的 100 mm；`pivot:"center"` 也改用同一个紧包围盒中心（#39）。
- **`hole` 接受 `r`（半径）**：提示里一直写 `r:r`，但内核只认 `d`，于是 `{kind:"cut", with:{kind:"hole", r:3}}` 静默不减料（板子出来一个孔都没有）。现在 `r` 与 `d` 等价（#39 顺带）。
- **单独一个 `hole` 特征不再静默跳过**：文档层和内核层都直接报错，并给出 `{kind:"cut", with:{kind:"hole", …}}` 的写法。

## 0.45.0（breaking）

- **工具改名**：`cad_studio_feature` → `cad_studio_build`、`cad_studio_features` → `cad_studio_edit`。旧名字不再注册；参数不变。
- **`cad_studio_drawing` 移除**：它出的是「无图框三视图」，现在用 `cad_studio_sheet {frame:false}`（同一套投影/比例/`extents`）。`sheet` 因此多了 `frame`（默认 `true`）。
- **`cad_studio_doc` 收口到 `spec`**：模型内容可以整包放进 `spec`（`{script?, kind?, features?, sketches?, params?, paramMeta?, from?}`），平铺参数仍可用，冲突时 `spec` 胜。
- **`cad_studio_joint` 统一用 `id`**：`joint` 保留为别名（旧调用不破）。
- **`cad_studio_scene` 新增 `action:"get"`**：按 id 取一行（带 `stale`），未命中返回 `{ok:false, code:"missing"}`。

### 工具签名（0.44.5）

- 工具签名（未发版）：`assembly` 之前只在 8+3 个工具的 `execute` 里被读取、却**没有出现在 schema**，宿主做参数校验时会被丢掉——「装配直接进导出/检查/测量/出图」在真实调用路径上其实不生效（测试直接调 `execute()` 所以全绿）。现已补进 11 个 schema，并加回归。
- 补齐/修正：`cad_studio_edit.action` 空描述、`cad_studio_setup` 仍说「装完会重新探测」（0.39 起是异步 `status`）、`joint.min/max`、`mate.type`、`drive/mate/explode.assembly` 无说明；`cad_studio_feature` 的描述不再重复枚举 op 种类（与 `features` 重复 200 余字）。


### 装配与导入

- `cad_studio_assembly` 直接回报 `totalVolume`（按每个摆放累加）、`partCount`、`partVolumes:[{name, volume, instances}]`；`parts` 仍是计数，老调用不受影响（#34）。
- 未知 op 的报错给正确写法：`{kind:"hole"}` → 提示写成 `{kind:"cut", with:{kind:"hole", …}}`，另含 `pocket`/`boolean`/`move` 的同类提示。
- `cad_studio_build` 收 `name`：给了就按文档场景落行（标题用 name、`docKey = model:<name>`），没给仍是无名几何（#36）。
- `cad_studio_doc {action:"create", from:"x.stl"}`：STL 走「三角面缝合成壳 → 闭合且有效则转实体」，开壳则如实作为壳导入；0.20 的 `Part.Shape().read` 不支持 STL（#多格式导入）。

# 更新日志

只记「用户能感觉到」的变化。每条后面括号里是它关掉的 issue / PR。

## 0.44.4

- 模型列表里每行都有删除入口：`+` 菜单里点 `×` 再点一次确认，就把这一行连同 `scenes/scene-N.json`/`.dcs` 删掉；模型文档不动，重新打开或重建即可回来。面板走新增的 `POST /cad-studio/scenes/delete`，和工具 `cad_studio_scene {action:"delete"}` 同一套语义（校验 `scene-<数字>`、先 hydrate 再删、删完回最新计数）。

## 0.44.3

- 修：模型列表不再「打开一次多一行」。每次从「文件」页签打开同一个 STEP 都会发布一个新场景，于是下拉里堆出十几条一模一样的 `网罩下排_v3.0`。现在每行带上来源身份（路径 + mtime + 大小），同一个没变过的文件直接复用已有场景；加载时也会把历史上重复的行折叠掉（同一来源保留最新一条，旧行连同 `.json`/`.dcs` 一起清理）。
- 折叠只在 `/scenes`（面板的模型列表）首次读取时做一次，随即写回 `state.json`，无需手工清理。

## 0.44.2

- 修：从「文件」页签打开 STEP 现在真的出图了。0.44.1 补的那次解码调用了 `decodeBin`，可它被定义在面板组件里，文件查看器看不到，于是页签里抛 `decodeBin is not defined`、画布依旧空着。定义提到模块作用域，两条打开路径共用一份。
- 修：`engines.dsh` 的下限从 `>=0.2.2-rc.3` 放宽到 `>=0.2.2-rc.1`。0.43.3 那道门槛把还在 rc.1 的测试环境整包跳过了（日志一行 `skipping profile bundle`），插件在那里根本没加载。
- 文件查看器根节点带 `data-cad-file-view`，便于端到端断言；harness 加两条源码守卫（`decodeBin` 必须在模块作用域、至少两条打开路径调用它）。

## 0.44.1

- 修 #23：从「文件」页签打开 STEP 后画布空白，还提示「页面版本与宿主版本不一致」。真因是这条打开路径拉完场景 JSON 没解码 `.dcs`（几何 0.33 起在二进制伴生文件里），零件全被跳过。补上解码，提示文案改成不误导的版本。（#23）

## 0.44.0

- 装配实例的 `rot` **绕零件自身原点**这件事写进文档了，并新增 `pivot`：`"center"` 绕零件包围盒中心、`[x,y,z]` 绕显式点；`"world"` 不实现（含义不唯一，传了明确报错）。每一行实例现在都带世界 `bbox`，位姿落错一眼能看出来。（#20）
- `cad_studio_doc {action:"patch"}`：只传 `{find, replace}` 改脚本，锚点必须恰好命中一次（0 次或多次都拒绝并给出次数，且不写任何字节）；多改动用 `patches:[…]`。整段重贴 3 KB 脚本这条路不用再走了。（#21）
- `cad_studio_doc {action:"revert", rev:N}`：回退到第 N 版（取该版记录的前一状态），回报 `before/after` 的 `volume`、`faces`。（#21）
- 脚本报错带 `line` / `source_line` / `traceback`：不再只有一句 `unsupported operand type(s)…`，直接指出自己脚本的第几行。（#21）

## 0.43.4

- 修 #15：`state.json` 的 `latest` 指针不再丢字段（`docKey`/`parts`/`volume`…）。面板按 `docKey` 取外观，取不到就退回调色板，于是手动挑的颜色/透明度/显隐看着像没保存，重启后尤其明显。（#15 / #16）
- README 加动图 `docs/demo.gif`（视口旋转、点行选中、切前视/等轴）。

## 0.43.3

- `package.json` 补 `engines`（`dsh >= 0.2.2-rc.3 < 0.3.0`、`node >= 20`）：以前没声明，装到太老的 DSH 上不会报错、只会莫名不工作。
- README 的工具数从 19 改成 28（漏更新，实际注册 28 个）；加本文件与 Releases 的入口。

## 0.43.2

- 面板改的外观（颜色、透明度、显隐、线框）真的存住了：面板发的是紧凑键 `{v,o,a,w}`，宿主只认长键，于是每次保存都被归一成空 look 再写回 —— 存一次抹一次；另外 700 ms 防抖在关抽屉时没有 flush，拖完立刻关那次请求直接丢。现在宿主两种拼写都收（长键优先），面板改发长键并在卸载 / `pagehide` / `visibilitychange` 时 flush。（#11 / #12）

## 0.43.1

- 原地重建装配接受新的 `instances`（之前被旧记录的 ghost 求解覆盖，新实例被静默丢掉），被丢掉的关节/mate 会在 `warn` 里点名。（#7 / #10）
- `cad_studio_deps` 报每条装配的 `totalVolume`、每个来源文件的 `partVolume`；`relink` / `rebuild` 回 `volumeBefore/volumeAfter/volumeDelta`。（#8 / #10）

## 0.43.0

- `export` / `check` / `measure` / `drawing` / `sheet` / `unfold` / `mesh` / `section` 接受 `assembly=`（`asm-N` 或唯一标题），按**求解后**的关节/mate 位姿出几何，不用再手抄 compound 位姿。（#6 / #9）
- `export` 增 `check: [path]` 回读校验；只读工具默认 `publish:false`，不再污染场景列表；文档脚本回传 `stdout` 与自定义 `out`；`triangles` 随参数刷新；`sheet` 显式 `scale` 放不下时按能放下的比例出图并回 `clipped`/`warn`。（#5 / #9）

## 0.42.0

- 配色三态「原色 / 朴素 / 鲜艳」：显式选朴素或鲜艳时优先于 STEP 文件自带颜色（之前装配体里带文件色的零件永远不会跟着变）。

## 0.41.2

- Windows 支持补齐到可验证：`searchDirs` 扫 `FreeCAD*` 版本化目录与 `%LOCALAPPDATA%\Programs`，`winget`（含 `source update` 与 `--source winget`）/`choco` 安装，`taskkill /T` 超时清理，`windowsHide`。
- 测试夹具去掉 POSIX 假设（会话路径、worker 路径、临时目录、`freecadcmd.exe` 匹配），Windows 11 + FreeCAD 1.1.4 上 408 条全绿。

## 0.41.1

- 删场景连 `.dcs` 一起清；别的进程删掉的场景不会被下一次发布写回。

## 0.41.0

- 默认数据目录从 `tmpdir()` 改到 `~/.dsh/cad-studio`（容器重建不再连带丢掉场景、颜色、撤销栈、BREP 缓存）；首次启动会自动迁移旧目录；`CAD_STUDIO_DATA_DIR` 或配置里的 `dataDir` 可覆盖。

## 0.40.0

- 装配的 `measure` / `interference` 按驱动后的位姿算（之前吃原始摆放，且会把面板位姿打回驱动前）；`drive` 回实例位姿；`assembly:"new"` 不再把标题存成字面量 `new`；原地重建不需要重发 `parts`/`instances`。（#3）

## 0.39.0

- `cad_studio_setup {action:"install"}` 改成后台任务，不再把 dsh 主线程占死十几分钟；新增 `action:"status"` 看进度与尾部日志。（#2）
- Windows 上按用户安装的 FreeCAD（`%LOCALAPPDATA%\Programs\FreeCAD*`）也能被找到。（#2）

## 0.38.0

- `measure` / `check` / `section` / `unfold` / `drawing` 都接受 `model=`；`drive` 回实例的平移与旋转。

## 0.37.0

- issue #1 的 7 条缺陷：文本产物统一 UTF-8（中文 Windows 不再乱码）、`sheet` 的圆弧不再被拆成折线、`drawing` 视图不再被裁/转 90°/上下镜像、bounds 改用 `optimalBoundingBox()`、`section` 的内孔面积取负并逐环回报、`mesh.fillHoles` 改按边数合并洞。（#1）

## 0.36.0

- Windows 支持：发现 `freecadcmd.exe`（`Program Files` 下带版本号的目录、`%LOCALAPPDATA%`、PATH），`winget` / `choco` 一键安装，`node test\win-probe.mjs` 自检。

## 附录：几个值得记住的缺陷

### issue #1 的 7 条缺陷

上游仓库 issue #1 报的 7 条，逐条的状态与验证方式：

| # | 缺陷 | 处理 |
|---|---|---|
| 1 | Windows 上找不到 `freecadcmd`、也没有包管理器 | 0.36.0 发现路径 + winget/choco；真机 Windows 11 验证 `env.binary=C:\Program Files\FreeCAD 1.1\bin\freecadcmd.exe` |
| 2 | 文本产物按系统码页写盘（中文 SVG 变乱码） | 所有文本走 `_write_text()`（UTF-8、`newline="\n"`），SVG 带 `<?xml version="1.0" encoding="UTF-8"?>` |
| 3 | `sheet` 把圆弧拆成垃圾折线、尺寸全错 | 不再解析 `d=`：每个视图一个矩阵包住原样片段，圆弧/样条原样保留；回归断言 100×60 与 `<circle` 保留 |
| 4 | `drawing` 视图被裁、前/右视转 90°、整图上下镜像 | 去掉整图 `scale(1,-1)`，每视图 `_view_place` 定位；前视 100×10、右视 60×10 成断言 |
| 5 | `bounds` 用 `BoundBox` 偏大 | 11 处改 `optimalBoundingBox()`（干涉粗筛仍用 `BoundBox`，那是包络判断） |
| 6 | `section` 把内孔也加进面积 | 按嵌套深度定符号，孔取负，并回报每环 `rings[{area,perimeter,center,hole}]` |
| 7 | `mesh.fillHoles` 传 float 给 `fillupHoles(int)` | schema 改 `integer`，语义写明「按边数上限合并洞」，浮点会四舍五入 |

附录 A 的工具面不一致也一并统一：`measure` / `check` / `section` / `unfold` 现在都接受 `model=`（不必先导出文件），`drawing` 也接受 `model=`；`cad_studio_drive` 的返回带上 `translate` / `rot`，能看出零件被驱动到哪里。

### issue #2：安装 FreeCAD 不再卡死 dsh

`cad_studio_setup action=install` 以前用 `spawnSync` 跑包管理器，**在 dsh web 的主线程上同步等**——装 FreeCAD（1 GB）期间所有会话、所有面板全停摆，最长 15 分钟（真机上表现为「dsh 卡死，只能手动结束进程」）。

现在：

- 安装是**后台任务**：`install` 立刻返回 `{ started: true, ... }`，事件循环不被占用；`action=status`（或 `setupStatus().install`）给 `{running, elapsedSec, ok, error, tail}`。
- 面板「安装 FreeCAD」按钮走同一条非阻塞路径。
- 超时上限 30 分钟，到点杀掉子进程并写清原因，而不是无声挂着。
- **装完能被发现**：winget 的 per-user 安装落在 `%LOCALAPPDATA%\Programs\FreeCAD 1.1\bin`（目录带版本号），原来只试固定名 `Programs\FreeCAD\bin`。现在 Program Files 与 `%LOCALAPPDATA%\Programs` 都用同一条「枚举 `FreeCAD*`」规则（`freeCadDirsUnder`）。
- winget 参数补 `--disable-interactivity`（NSIS 安装器仍可能自己弹窗）；Windows 上 doctor 的提示改成「按当前用户安装，不需要管理员」，不再说「需要 root」。

验证：`cad_studio_setup {action:"install"}` 在已装环境下 **44 ms** 返回；`freeCadDirsUnder('<local>/Programs')` 能列出 `FreeCAD 1.1\bin`。

### issue #3：检测吃的是驱动后的位姿

`measure` / `interference` 以前把**本次入参里的原始摆放**交给 Python，而面板显示的是**关节/mate/爆炸求解后**的位姿——两条真相源。于是把关节驱动到让两块完全重合，`interference` 照样报 `[]`，并且这次「看一眼检测」还会把面板场景写回原始摆放（关节滑条却仍是驱动值）。

现在：

- **检测与发布同一个位姿**：重建已有装配时，先用 `assembleScene(record)` 求出位姿（含本次 `joints` 入参），再把 3×3 + 平移作为矩阵交给 Python 建 `Placement`。`measure` 的 bounds、`interference` 的体积、面板里看到的，现在是同一次求解的结果。
- **检测不再改动位姿**：`base`（关节锚定的未驱动摆放）单独保留，发布出去的求解位姿绝不会被当成 `base` 写回——否则下一次驱动会把关节算两遍。调用检测前后，`scene.instances` 与 `joint.value` 都不变。
- **新建装配同时声明关节**：这条路径原来只在基础位姿上算检测，现在声明完关节会再算一次（`publish:false`，不多发场景）。
- **`cad_studio_drive` 回传位姿**：返回 `translate`（如线性关节滑到 `[0,0,0]`）与 9 个数的 `rot`，来自发布后的场景，而不是关节对象（它上面从来没有这两个字段）。
- **`assembly:"new"` 不再把标题写成 `new`**：`title` 现在会被采纳；其它字符串仍按「标题即名字」处理（历史行为）。
- **原地重建可以只给 id**：`{assembly:"asm-5", measure:true}` 不再要求重发 `parts` / `instances`，缺的参数从 `record.spec` 补全；显式传入的仍以调用方为准。

验证（`test/harness.mjs` 第 8g 节 12 条）：100×60×10 两块，B 在 z=30，线性关节 `-30` → `interference` 报 `[{a:"A",b:"B",volume:60000}]`、`measure` 里 B 的 bounds 为 `[0,0,0]..[100,60,10]`；再调一次检测后场景平移仍是 `[0,0,0]`、关节值仍是 `-30`；`drive` 回 `translate:[0,0,0]`、`rot` 长度 9。
