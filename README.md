# dsh-cad-studio

[![npm](https://img.shields.io/npm/v/dsh-cad-studio)](https://www.npmjs.com/package/dsh-cad-studio)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![dsh](https://img.shields.io/badge/dsh-%3E%3D0.2.2--rc.1%20%3C0.4.0-4b5563)](https://github.com/deepseek-ai/dsh)

**在 DSH 的右侧栏里做真几何的 CAD** —— 会话里写参数、改特征，面板里旋转、点选、调颜色，出 STEP/STL/DXF/SVG/图纸/展开图。

- **几何是 OCCT 算的**：插件把 Python 交给 `freecadcmd` 跑，不是把网格拼出来假装是实体；体积、面数、干涉、包围盒都能当证据用。
- **模型是文档，不是操作日志**：`cad_studio_doc` 存参数 + 特征图，改一个数就从那一条往下重算；场景只是渲染缓存，删了能重建。
- **人和会话改同一个模型**：面板的每一次改动都进改动账本（`rev` + `changes[]`），会话下次动手前会被告知「人改了什么」，不会被静默覆盖。

> 需要 FreeCAD（`freecadcmd`）。没有的话插件会给出三步引导 + 一条安装命令，见[安装](#安装)。

## 实测：一句话复刻金属鹈鹕

测试环境里把「最近deepseek-v4.1-flsh有一个很出圈的金属鹈鹕骑钻石自行车的 gif你看看能不能用dsh-cad-studio的建模工具复刻一个」发给会话，模型自己拆件、装配、渲染并交付。左边是会话与交付文件，右边是同一个测试环境里的 CAD 工作室——22 件装配保留在文档里，可直接旋转检查。

![测试环境会话与 CAD 工作室](https://raw.githubusercontent.com/STofone/dsh-cad-studio/main/docs/pelican-session.png)

同一轮产出的 800×800 / 90 帧 POV-Ray 循环 GIF（下图是 480px 预览版；完整版与 STEP、海报在测试工作区 `pelican-pov/out/`）：

![金属鹈鹕骑钻石自行车 GIF](https://raw.githubusercontent.com/STofone/dsh-cad-studio/main/docs/pelican-demo.gif)

## 目录

- [安装](#安装) · [能力](#能力)
- 建模：[子形状选择器](#子形状选择器) · [增量重算](#增量重算) · [特征挂在面上](#特征挂在面上-atref) · [变量与表达式](#变量与表达式) · [参数说明](#参数说明)
- 装配：[依赖关系](#依赖关系哪些东西会互相影响) · [装配直接进导出/检查/测量/出图](#装配直接进导出--检查--测量--出图) · [原地重建与体积口径](#原地重建装配deps-的体积口径)
- 编辑：[脚本模型：patch / revert / 报错行号](#编辑脚本模型的三件省事操作) · [实例旋转中心与 pivot](#实例的旋转绕哪pivot)
- 数据：[场景几何的二进制传输](#场景几何的二进制传输) · [场景 JSON 协议](#场景-json-协议) · [数据放在哪](#数据放在哪) · [模型文档的网盘视图](#模型文档的网盘视图)
- 其它：[Windows 支持](#windows-支持) · [已知限制](#已知限制) · [接口约定](#接口约定与踩过的坑) · [开发](#开发) · [修复记录](#修复记录)

## 安装

需要本机有 `freecadcmd`（FreeCAD ≥ 0.20）。装插件不等于装 FreeCAD——它是外部程序，200 MB 上下，不随 npm 包分发。Linux / macOS / Windows 都一样：先有 FreeCAD，再让插件找到它。

可选组件：3D 光线追踪出图用到外部 `povray`（POV-Ray 3.7），不装也能用默认光栅渲染。首次使用插件、或用到需要缺失组件的参数时，工具返回值会带 `installGuide`（含 `userPrompt` 让模型询问「需要我帮你安装吗？」与各平台步骤），不会因为缺组件直接终止会话。

装法二选一：

1. **让面板装**：打开右栏「CAD 工作室」→ 信息（i）→ 看到黄框点「自动安装 FreeCAD」。后端 `cad_studio_setup` 按平台识别包管理器并执行：Linux 用 apt / dnf / pacman（apt 需要 root）、macOS 用 brew、Windows 用 winget 或 choco（winget 装在用户态，不需要管理员）。
2. **自己装**：下面的命令装完后，插件配置里 `freecadPath` 留空即可——它自己按平台去找（Linux `/usr/bin`、`/usr/local/bin`、`/opt/freecad/bin`、`/snap/bin`、`/usr/lib/freecad*/bin`；macOS 的 `FreeCAD.app/Contents/MacOS/FreeCADCmd` 与 Homebrew；Windows 的 `C:\Program Files\FreeCAD*\bin\freecadcmd.exe`、`%LOCALAPPDATA%\Programs\FreeCAD\bin`、PATH）。

```bash
# Linux
apt install freecad        # Debian/Ubuntu；Fedora: dnf install freecad；Arch: pacman -S freecad
# macOS
brew install --cask freecad
```
```powershell
# Windows（任选其一；装完不用配路径，插件会扫 C:\Program Files\FreeCAD*\bin）
winget install --id FreeCAD.FreeCAD -e --accept-package-agreements --accept-source-agreements
choco install freecad -y
```

```bash
# 从 npm 装（推荐）
dsh plugin --profile web add dsh-cad-studio

# 或从源码目录装
dsh plugin --profile web add /path/to/dsh-cad-studio
# 装完重启 dsh 使 host 侧工具挂载；client 侧刷新页面即可
```

npm 包：<https://www.npmjs.com/package/dsh-cad-studio>（`dsh plugin` / DSH 插件市场按包名解析，发布到 npm 即可被装到）。

DSH 0.3.0 兼容（0.52.1）：`/cad-studio/*` 面板路由显式声明 `auth: "anonymous"`（0.3.0 起默认要求鉴权；此前公开的路由需要显式列出），`engines.dsh` 为 `>=0.2.2-rc.1 <0.4.0`。已在 DSH 0.3.0-rc.4（Node 24.22.3）的测试环境验证面板加载、`/cad-studio/state` 与工具调用；同时使用 `dsh-better-sidebar` 时请升到 0.36.0。

配置项（cordis 配置）：

| 键 | 默认 | 说明 |
|---|---|---|
| `freecadPath` | `''`（自动探测 5 个位置） | `freecadcmd` 路径 |
| `timeoutMs` | `180000` | 单次脚本超时（每次工具调用可传 `timeoutMs` 临时覆盖，最小 5000） |
| `modelsDir` | `''` | 模型工程目录；空 = 跟随调用会话工作区的 `cad-models/` |
| `dataDir` | `''`（= `$DSH_HOME/cad-studio`） | 场景/外观/撤销日志/BREP 缓存放哪；也可用环境变量 `CAD_STUDIO_DATA_DIR` |
| `autoOpen` | `'session'` | 面板何时自己占位右栏：`session` = 只有做 CAD 的会话（默认）、`always` = 每个会话、`off` = 从不（页签留在「+」菜单里） |
| `trustedHosts` | `[]` | 额外允许访问 `/cad-studio/*` 的主机名（本机回环默认允许） |
| `reuseWorker` | `true` | 复用同一个 `freecadcmd` 进程跑脚本，省掉每次约 1 秒冷启动；出异常自动降级为一次性进程。环境变量 `CAD_STUDIO_REUSE_WORKER=0` 可关 |
| `workerMaxJobs` | `400` | 单个常驻内核最多跑多少个任务后回收（内核状态被脚本改脏时总还有上限） |

`autoOpen: 'session'` 的判据是宿主侧的两个信号：这个会话最近一次发布过场景（`lastSession`），或它拥有更早发布过的场景。也就是说——只有真正在这里建过模的对话，右栏才会自动让出位置；别的对话不受打扰。

## 装不上怎么办：安装即用与环境自检

插件本体零依赖（只有 JS + three.js），但**几何内核是外部程序**：`freecadcmd`（约 213 MB，
按平台编译，LGPL）。这是唯一一个「不能安装即用」的必要依赖，所以它必须有引导：

- **面板内引导**：内核缺失时，面板主体不是空白视口，而是三步卡片——① 点「安装 FreeCAD」
  （apt/dnf/pacman/brew/winget/choco 自动识别，非 root 会显示原因与手抄命令）② 装完点「重新检测」
  ③ 装在非标准位置就配 `freecadPath`。装好后面板自动恢复，无需重启。
- **给 AI 的自检与安装指引**：`cad_studio_doctor` 返回每一项前置条件的 `ok / detail / fix` 与
  当前能力开关（modeling / assembly / drawing / measure / export / incremental）；
  `cad_studio_setup` 负责实际安装（`component:"povray"` 可装可选渲染器：apt/dnf/pacman/brew 有已验证包；Windows 无已验证包，按引导从官网下载并设 `CAD_STUDIO_POVRAY`）。**报错先自检**，别把环境问题当成模型问题。
- **首次使用与缺组件提醒**：会话里第一次调用任一工具时，若缺 FreeCAD 或可选 POV-Ray，返回值附
  `installGuide`——`missing`、`userPrompt`（模型应转告用户并询问是否需要帮忙安装）、`note`、逐组件
  `steps` 与 `canAutoInstall`/`autoInstall`；同一会话只附加一次。用到 `renderer:"povray"` 但缺
  `povray` 时返回 `unavailable` + `allowed:["raster"]` + `installGuide`，不终止会话，省略 `renderer`
  仍可用光栅渲染；`env` / `doctor` / `setup` 也带同样的引导。
- **可选能力**：几何建模、出图、测量仍随内核可用；唯一额外可选件是 POV-Ray（只服务
  `renderer:"povray"` 的光线追踪出图），缺失时按上面的 `installGuide` 引导安装。

## 能力

| 领域 | 能做什么 |
|---|---|
| 建模 | 声明式特征（box / cylinder / sphere / cone / torus / extrude / revolve / loft / sweep / fuse / cut / common / fillet / chamfer / shell / pattern / translate / rotate / mirror），草图 + 约束驱动，拔模挤出；也可以 `cad_studio_run` 直接跑任意 FreeCAD Python（`script` 传工作区脚本路径：cwd 为脚本目录、可导入同级 `.py` 模块与 `sys`/`os`；内联代码仍只允许 Part/Import/Mesh 等建模模块） |
| 模型文档 | `cad_studio_doc` 两种模型：`script`（自由脚本）与 `features`（特征图）。改一条特征整表重算、失败整表回滚；支持改名、复制、`from:"…/x.step"` 把已有 STEP 变成可编辑文档 |
| 装配 | `cad_studio_assembly` 按 STEP 文件引用零件，同名原地重建保住关节/mate/外观；`joint` 支持 `parent` 父子层级（子关节的轴/原点定义在静息装配坐标系，随父链一起变换；不传 `parent` 仍是普通独立关节）；`mate` / `drive` / `explode` 做运动与爆炸图；`deps` 管来源文件（漂移检测、relink、rebuild、prune） |
| 出图 | `sheet`（图框 + 标题栏 + 三视图 + 尺寸 + 标准比例，A4/A3/A2，可出 DXF；装配出 BOM 明细表 + 球标，单件出孔位中心线与 `4×Ø6 通孔` 标注）、`preview`（把出图渲成 PNG，agent 自己先看一眼；`source/model/assembly` 直接出图，`width` 是整张图的像素宽）、`section`（截面，孔取负）、`unfold`（板材展开图 DXF/SVG）、`export`（STEP/STL/BREP/IGES）、`mesh`（打印网格：去重/补洞/减面）、`render`（3D 着色 PNG：`camera{azimuth,elevation,distance,target,fov}`、`size`，默认自动取景；装配按实例着色；可选 `renderer:"povray"` 走 POV-Ray 光线追踪，配 `lighting`/`quality`/`floor`）、`animate`（驱动关节出逐帧 PNG 与循环 GIF：`joint`/`from`/`to`/`keys`（`[{t,value,easing?}]`，`t` 在 0..1 严格递增，`keys` 与 `from`/`to` 互斥）/`easing`（`linear`/`ease-in`/`ease-out`/`ease-in-out`/`smoothstep`）/`loop`（`once`/`repeat`/`pingpong`）/`steps`/`fps`/`frames`/`gif`；省略时仍是 `once` + `linear` 的旧行为；同样支持 `renderer:"povray"`，帧色表 256 色） |
| 检查 | `check`（有效实体 / 外壳闭合 / 边界边与非流形边 / 体积 / 问题清单）、`measure`（体积/面积/包围盒/质心/按密度算质量）、`env` / `doctor` / `setup`（运行时自检与一键装 FreeCAD；`setup component:"povray"` 装/查可选 POV-Ray；缺组件时结果带 `installGuide`） |
| 场景 | `+` 菜单里每一行右侧有 `×` | 点一次变「删?」，再点一次删掉这一行与它的缓存（`scenes/scene-N.json`/`.dcs`）；模型文档不动，重新打开或重建即可回来。重复行也会在列表首次加载时自动折叠 |
| 协作 | `changes` 改动账本 + 写前守卫（人改过之后会话的写会被拒一次，带 `ifRev` 或 `force` 才覆盖）、跨重启的文档撤销、`scene`（场景列表/删除/改名/prune）、`legacy`（只读列出旧 dsh-cad 文档） |
| 面板 | 多页签（上限 5，各自记住相机与配色）、点选联动、色块换色、显隐 / 透明度 / 线框 / 隔离、标准视图与重新取景、网格 / 轮廓 / 光影、零件树、操作历史、文档网盘视图、参数说明悬浮卡 |

## 子形状选择器

`fillet` / `chamfer` 的 `edges`、`shell` 的 `faces` 接受**谓词**（不存 id，每次重建重新选）：

```json
{"kind": "fillet", "r": 3, "edges": {"axis": "Z", "mode": "parallel", "type": "line"}}
{"kind": "shell", "t": 2, "faces": {"axis": "Z", "mode": "aligned", "dir": "+", "type": "plane"}}
```

字段：`axis`（X/Y/Z 或 [x,y,z]）、`mode`（`parallel` / `aligned` / `perpendicular`）、`dir`（`+`/`-`）、`type`（边 `line`/`circle`，面 `plane`/`cylinder`）、`radius`、`pick`（`max`/`min`）、`nth`、`near`（点）、`one`（要求恰好一个）、`tol`（默认 0.5 mm）。

选不中会**报错并在面板标红**：`选择器没有选中任何边：{"axis":"Z","type":"circle"}（当前形状有 12 条边）`。设计取舍见 `docs/RESEARCH-SELECTORS.md`。

## 增量重算

改一条特征不需要重跑整条链：每一步的 BREP 快照按「前缀哈希」缓存在 `$TMPDIR/dsh-cad-studio/cache/`，重算从最深命中的前缀恢复。

```
首次 17 条特征        354 ms
无改动的重建            1 ms   （完全不起内核进程，revalidated: true）
只改最后一条          264 ms   （16/17 来自缓存）
```

面板的特征页头会显示 `· 缓存 16/17`。缓存按 400 文件 / 14 天淘汰；`EMITTER_VERSION` 一变即整体失效（防止旧快照复活错误几何）。

## 特征挂在面上（`at.ref`）

图元的位置可以写成一个面选择器加偏移，而不是绝对坐标：

```json
{"kind": "fuse", "with": {"kind": "cylinder", "r": 10, "h": 12,
  "at": {"ref": {"axis": "Z", "mode": "aligned", "dir": "+", "type": "plane"},
         "offset": [0, 0, -6]}}}
```

板子从 16 厚改到 30 厚，凸台跟着顶面走（实测总面积增量恒为 100×80×14 = 112000 mm³）。
选择器选不中时会**明确报错**（`at.ref 没有选中任何面：{…}（当前形状有 6 个面）`），
不会静默落到原点。

## 变量与表达式

文档可以带一组命名的尺寸，特征的数值可以写表达式：

```json
{"vars": {"w": 100, "d": 80, "t": 10},
 "features": [
   {"kind": "box", "size": ["w", "d", "t"]},
   {"kind": "cut", "with": {"kind": "cylinder", "r": "w/10", "h": "t*3",
                            "at": ["w/2", "d/2", "-t"]}}]}
```

模型内容也可以整体塞进 `spec`（`{script?, kind?, features?, sketches?, params?, paramMeta?, from?}`），比平铺参数更好拼给脚本 —— 冲突时 `spec` 里的键胜过平铺键：

```json
{"action":"create","name":"box","spec":{"kind":"features","features":[{"kind":"box","size":[10,10,10]}]}}
```

改 `w` 只需 `cad_studio_doc {"action":"update","vars":{"w":200}}`，所有依赖它的尺寸一起变
（100→200 实测体积 76858.41→147433.63 mm³）。表达式由 60 行 shunting-yard 在 JS 里算，
**绝不用 `eval`、也不交给 FreeCAD**：只接受 `数字 / 变量名 / + - * / ( ) / 一元负号`，
出现引号或函数调用的字符串一律当字面量并随后被类型校验拒掉。

> **`vars` 怎么传**：变量表走 `cad_studio_doc` 的顶层 `vars`（或 `spec.vars`），特征里的数值用字符串表达式引用它们；
> 写进 `script` 正文里的 `vars = {...}` 不是变量声明，脚本只从 `P` 读参数（`P = params`）。

## 参数说明

参数仍然是扁平的 `{名: 值}`（脚本用 `P["名"]` 读），人可读的含义放在同一份文档的 `paramMeta` 里：

```json
{ "高": { "description": "托底到顶面的高度", "unit": "mm" } }
```

`cad_studio_doc update` 会合并它（`null` 删一条），参数被删除时它的说明一并剔除。

面板「选中项」里不再为说明单独占一行：**鼠标悬浮在参数名为上**才弹出说明卡（带单位），没有说明的参数悬浮提示「还没有说明，点参数名添加」；点参数名即可就地编辑，回车保存、Esc 取消。这样参数列表仍然是每参数一行，窄面板里也不会被说明挤成两层。

## 依赖关系（哪些东西会互相影响）

`cad_studio_edit {action:"list"}` 与 `cad_studio_doc {action:"show"}` 返回的 `graph.nodes`
里，每个节点带 `dependsOn / dependents / anchored`：特征是顺序求值链（`f3` 依赖 `f2`），
`anchored: true` 表示它还跟着某个面走。这是如实的表示——我们不假装有一个比实际更复杂的图。

## 装配直接进导出 / 检查 / 测量 / 出图

以前 `cad_studio_export / check / measure / drawing / sheet` 的 `model=` 只认 `<modelsDir>` 下的**模型文档**，装配只能靠调用方把 `cad_studio_deps` 里的实例位姿手抄成 compound 的 Python（抄错一个 `y` 就是一张看着正常、尺寸全错的图）。

现在这几个工具都接受：

```json
{ "assembly": "asm-3", "target": "/work/缸体.step" }
```

- `assembly` 可以是 `asm-N`，也可以是**唯一的标题**；`model:` 传 `asm-N` 或唯一标题也会解析到装配；
- 位姿用的是面板上正在显示的**求解后**位姿（关节、mate 都算进去），不是基础摆放；`cad_studio_drive` 之后再导出，得到的也是驱动后的位置；
- 返回里带 `assembly / instances / parts`，一眼能看出这份几何来自哪个装配、几个实例。
- 0.24 之前建的装配没有来源文件记录，会直接报错并给出 `cad_studio_deps {action:"rebuild", …}` 的补记方法，而不是导出一份错的。

`cad_studio_export` 另加 `check: ["<刚写的文件>"]`：写完再读回来，逐项报 `exists / bytes / solids / faces / shells / volume / valid`。「写成功」与「文件能打开且是有效实体」不再混为一谈。

同一版里几处小修：

- `cad_studio_sheet {frame:false}` 出一张**没有图框、没有标题栏**的纯三视图（原来的 `cad_studio_drawing` 就是它）；`frame` 默认 `true`，`dims` 默认跟随 `frame`。
- `cad_studio_sheet` 显式给 `scale` 时按**整块三视图**算能不能放下；放不下就降到可容纳的比例并返回 `clipped: true` + `warn`（以前只按单个视图估，俯视图会被挤出图框、压到标题栏上）；
- `cad_studio_sheet` 的比例按 **GB/T 14690 / ISO 5455 标准序列**降级：`{scale:1.5}` 放不下时给 `1:2`（不再是 1.1493），返回 `scaleKind: standard|fit`，警告说的是车间记法 `1:20` 而不是因子 `0.05`（#42）；
- `cad_studio_sheet {assembly:…}` 自动画 **BOM 明细表**（序号/名称/数量/材料/备注，`materials` 填材料）和视图上的**球标**；表放在四个角里最不压视图的那个（`bom:false` 可关）；
- `cad_studio_sheet` 单件出图会识别**通孔**：完整圆柱面且轴线全段无材料（圆角柱面、内腔不算），画中心十字，并按直径聚合成 `4×Ø6 通孔` 标注（`holes:false` 可关）；识别结果进 `holes` 数组；
- `cad_studio_preview` 把出图渲成 PNG（`{source|model|assembly|svg}`, `target`, `width`），agent 能亲眼检查图框/视图/标题栏；找不到浏览器时返回 `code:"no_browser"` 而不是失败，`CAD_STUDIO_BROWSER` 可指定可执行文件（#42）；
- 失败现在带机器可读 `code`（`assembly_not_found` / `scene_model` / `file_missing` / `no_browser` / `kernel_failed`），提示词可以按 `code` 分支而不是匹配中文；
- 装配场景落盘时把 `assembly` 元数据一起写回场景文件，重载面板不会再丢关节和标题；
- `measure / check / sheet / unfold / mesh / section / export` 默认不再往模型列表里塞一行（探针不再变成「场景」）；
- `cad_studio_doc` 的脚本模型：`print()` 的内容回到 `stdout`，`__out` 里的自定义字段回到 `out`，`triangles` 随重建刷新 —— 以前脚本唯一的诊断通道被丢掉了，只剩 `errors: []`。

## 原地重建装配、`deps` 的体积口径

两条都是「数看着对、其实错」的类型，所以单列：

**原地重建会真的用你这次给的 `instances`**（以前不是）。对已有装配传 `assembly` + 新的 `instances` 时，过去的实现先用**旧记录的基础摆放**跑一遍关节求解，再把这个结果当发布位姿，于是新加的实例既不摆放也不进 `deps`，还一声不响。现在：

- 显式传了 `instances`，就以它为新的基础摆放，发布前把关节/mate 叠上去；
- `spec.parts / spec.instances` 随重建一起刷新，`deps` 不再描述上一次构建；
- 实例被删掉时，指向它的关节与 mate 会被移除并**明确回报**：`warn: "原地重建移除了 1 个关节、0 个 mate（…）"`。

**`deps` 说清「谁是大数」**：

- 每条装配带 `totalVolume`，与 `cad_studio_scene {action:"list"}` 的 `volume`、`cad_studio_assembly {measure:true}` 的 `totalVolume` 三者同源、逐值相等；
- `files[]` 里原来的 `volume` 改名 `partVolume` —— 它从来不是「这个部件贡献给装配的体积」（5 个零件 6 个实例时两者差一个实例数），旧名字就是在诱导误读；
- `relink` / `rebuild` 返回 `volumeBefore / volumeAfter / volumeDelta`，判断「换了文件整体变小了 4,391.79」不用再去别处捞数。

## 编辑脚本模型的三件省事操作

- **改一段，不用整段重贴**：`{action:"patch", patches:[{find:"h = 95", replace:"h = 120"}]}`。`find` 必须在脚本里**唯一命中**，命中 0 次或多次都会拒绝（并告诉你命中了几次），避免"改错了地方还以为改对了"。
- **回退到某一版**：`{action:"revert", rev:7}` 用第 7 版记录下来的 `prev` 重算，返回前后 `volume/faces`，不是只改脚本字符串。
- **报错会说是哪一行**：脚本异常现在返回 `{ok:false, code:"kernel_failed", line, source_line, traceback}`，`line` 是脚本里的行号，`source_line` 是那一行的原文——不用再靠猜。

### 实例的旋转绕哪：`pivot`

`rot` 绕**零件自身原点**，不是实例中心，也不会因为 `at` 而改变旋转中心。

```json
{"name":"摆臂","part":"摆臂","at":[50,35,26],"rot":[0,0,45],"pivot":"center"}
```

- `pivot` 缺省 = 零件原点（和旧版一致）；
- `pivot:"center"` = 绕零件包围盒中心转；
- `pivot:[x,y,z]` = 绕显式点转；
- 每个实例回来都带 `bbox{min,max}`，位姿落到意想不到的地方时一眼能看出来，不用再补一次 `measure`。

## 场景几何的二进制传输

场景 JSON 现在只放元数据，网格放在同名的 `.dcs` 伴随文件里：
`DCS2` 容器 = `[magic][header JSON][u16 量化坐标 + u32 索引]`，
浏览器用 typed array 直接读，不再解析百万级十进制数字。

- 实测（鱼缸总体，4,684 三角）：旧 JSON **412 KB** → 现在 346 B + 94.6 KB（**4.35×**），
  gzip 上线后**11.25×**。
- 精度 = 零件包围盒跨度 / 65535（60 mm 零件约 0.0009 mm），远小于三角化弦差。
- 老场景（几何内联在 JSON 里）继续可读；`.dcs` 缺失时只跳过该零件，不会整块崩。
- 设计与取舍见 [`docs/DESIGN-SCENE-BINARY.md`](docs/DESIGN-SCENE-BINARY.md)。

## 场景 JSON 协议

```jsonc
{
  // 0.33 起几何不在这里：parts 只剩元数据，顶点/索引在同名 .dcs 二进制里
  "bin": { "file": "scene-12.dcs", "bytes": 94558, "parts": 1 },
  "parts": [{ "id": "p1", "verts": [...], "tris": [...], "volume": 1234.5 }],
  "instances": [{ "name": "底座", "part": "p1", "rot": [1,0,0, 0,1,0, 0,0,1], "translate": [0,0,0] }],
  "assembly": { "id": "asm-1", "title": "运动演示", "explode": 0,
                "joints": [{ "id": "hinge", "instance": "盖板", "type": "revolute",
                             "axis": [1,0,0], "origin": [0,0,40], "value": 0, "min": -90, "max": 90 }] }
}
```

`rot` 是行主序 3×3，`translate` 是 mm。几何按**逐面三角化**，平面与孔壁不共享顶点（避免法线平均出暗色扇形）。

### 撤销与重做

| 层 | 覆盖 | 谁能用 |
|---|---|---|
| 文档 | 特征增删改、移动、抑制、回滚点、变量 | 面板 `Ctrl+Z` / 工具 `cad_studio_edit {action:"undo"}` |
| 装配 | 关节值、关节增删、爆炸系数 | 工具 `cad_studio_undo` / `cad_studio_redo`（`scope: auto｜assembly｜doc`） |
| 外观 | 透明度、颜色、显隐、线框、隔离 | 面板 `Ctrl+Z` / 面板右上角 ↶↷（只活在这个浏览器页签里） |

`scope:auto` 先看装配栈，空则退回文档栈（文档栈要求给 `model`）。导出写文件、出工程图、删模型属于不可逆动作，不进任何栈。

### 视图撤销

透明度、颜色、显隐、线框这些**外观改动**也进撤销栈（服务端 `doc.undo` 只管文档结构，管不到它们）：同一目标 1.5 s 内的连续拖动合并成一条，切场景清空，最多 40 步。面板「活跃」时（焦点在面板内，或 8 s 内点过面板）按 `Ctrl/Cmd+Z` 撤销、`Shift+Ctrl/Cmd+Z` 或 `Ctrl+Y` 重做；面板右上角还有一对 ↶ / ↷ 按钮，没东西可撤销时是灰的。**左侧图标条里的「操作历史」**（表盘箭头图标）把整个栈列成一行一条（`隐藏 缸体_外包络`、`透明度 篮1_U纵10 40%`、`换色 … → #d55e00`），点任意一行直接跳到那一步，已撤销的步骤以灰行显示、再点一次就重做；最上面一行「回到最初的样子」一次性退回所有外观改动。输入框里的 `Ctrl+Z` 不劫持，「特征」页签里仍归文档撤销。

## 数据放在哪

| 内容 | 位置 | 说明 |
| --- | --- | --- |
| 模型文档（真源：参数/特征/草图/参数说明） | `<会话工作区>/cad-models/<名字>.json` | 跟随工作区，一直如此 |
| 场景缓存、页签指针、颜色、撤销日志、BREP 缓存 | `~/.dsh/cad-studio/`（即 `$DSH_HOME/cad-studio`） | **0.41.0 起**，不再用 `/tmp` |

0.40 及以前这些状态放在 `tmpdir()/dsh-cad-studio`，重启 dsh web 不受影响，但**重建容器（例如升级镜像）会连同场景、页签指针、配色和撤销记录一起丢掉**，而模型文档留在工作区里，于是面板看着像「全没了」。

改动：

- 默认目录 = `$DSH_HOME/cad-studio`（未设置 `DSH_HOME` 时 `~/.dsh/cad-studio`），它是挂载卷，升级镜像不受影响；
- 覆盖方式：插件配置 `dataDir`，或环境变量 `CAD_STUDIO_DATA_DIR`；
- 首次启动若新目录还没有 `state.json`、而旧的 `tmpdir()/dsh-cad-studio` 还在，会自动整份搬过来（已有的新目录永远优先，不会被覆盖）；
- 场景丢了也不算数据丢失：模型文档在，逐个 `cad_studio_doc { action: "update", name }` 就能重建并重新发布。

## 模型文档的「网盘」视图

模型不再是一个平铺列表：`cad_studio_folder` 与面板「模型」抽屉把文档组织成文件夹（路径就是名字，如 `鱼缸/背滤`），`cad_studio_doc {action:"move", folder:"…"}` 移动。要点：

- **移动只改元数据**：模型文件、历史、场景指针都不动，所以移动永远不会破坏一个模型或它的撤销栈；存储仍是平铺的（文件夹不是目录），改名/移动不产生文件搬移。
- **一条读接口**：`GET /cad-studio/docs` 一次返回 `{folders, docs:[{name, folder, kind, features, volume, triangles, sceneId, updatedAt}]}`，面板画树、agent 列清单都用它。
- **导入**：`POST /cad-studio/import {path, name?, folder?}` 与 `cad_studio_doc {action:"create", from:"…/x.step"}` 同一条路径，导入后 `params.source` 记住来源，后续 update/export 照常。
- **删文件夹**必须先清空（拒绝时列出里面还剩哪些模型），免得一个误删带走一批文档。

## Windows 支持

Windows 上插件的差别只有三处，都在 host 侧，面板 UI 完全一样：

- **找 FreeCAD**：按 `ProgramW6432` / `ProgramFiles` / `ProgramFiles(x86)` 扫 `FreeCAD*\bin\freecadcmd.exe`（版本号目录名会变，所以按前缀扫而不是写死 `FreeCAD 0.20`），另加 `%LOCALAPPDATA%\Programs\FreeCAD\bin` 与 PATH（Windows 上用 `;` 分隔，并补 `.exe/.cmd/.bat` 后缀）。找不到时的提示会给出 `C:\Program Files\FreeCAD 0.20\bin\freecadcmd.exe` 这样的具体位置，而不是一句 "not found"。
- **跑子进程**：加 `windowsHide`（否则每次建模都闪一个黑框）；超时不是 `SIGKILL` 而是 `taskkill /pid <pid> /T /F`——`freecadcmd.exe` 会派生 Python 子进程，只杀父进程会留下孤儿继续吃 CPU。
- **包管理器**：`winget` / `choco` 被认成可选安装器，面板的「自动安装 FreeCAD」在 Windows 上走它们。

在真的 Windows 机器上核对发现路径：

```powershell
node test\win-probe.mjs
```

它打印 `platform` / `searchDirs()` / 找到的 `binary` / doctor 的每一行。没装 FreeCAD 也应该能跑通（`available: false` + 提示里有路径），说明插件本身在 Windows 上是活的。

### 在真 Windows 上验证过（2026-11-27，Windows 11 build 26200 + FreeCAD 1.1.4）

新装一台 Windows、只做 `winget install --id FreeCAD.FreeCAD -e`，然后跑 `node test\win-probe.mjs`：

```
env.binary   C:\Program Files\FreeCAD 1.1\bin\freecadcmd.exe
env.available true
doctor.kernel C:\Program Files\FreeCAD 1.1\bin\freecadcmd.exe · 1.1.4
ok 运行平台: win32 x64 · 找的可执行文件: freecadcmd.exe / FreeCADCmd.exe
ok 数据目录（场景与缓存）: C:\Users\<user>\AppData\Local\Temp\dsh-cad-studio
ok 模型目录: 跟随会话工作区（<cwd>/cad-models）
```

三个只有真机才暴露的坑，都已经修在这个版本里：

1. **`winget` 会被误判成不存在**。`winget.exe` 是 App Execution Alias，`existsSync` 看不到它，于是 doctor 说「没找到包管理器」。现在 win32 上扫 PATH 失败后用 `where <cmd>` 兜底。
2. **新装的 Windows 直接 `winget install` 会报 `No package found matching input criteria`**（源索引还是空的）。自动安装前现在先跑一次 `winget source update`，并固定 `--source winget`。
3. **FreeCAD 的安装目录带空格和版本号**（`Program Files\FreeCAD 1.1`），按前缀 `FreeCAD*` 扫才能同时认 0.20 / 1.0 / 1.1；写死目录名的代码在 1.1 上会找不到。

已知限制：Win10 21H2 以下、无管理员权限、非 C 盘安装没有实测；`winget` 依赖 App Installer 版本，太老的系统里 `winget --version` 会失败，面板会退回提示手动安装（FreeCAD 官方 installer 也可，装完插件按上面的路径自动发现）。

## 已知限制

- **依赖外部 `freecadcmd`**（约 213 MB），不是纯 wasm/wasm 版内核；没有它只能看不能算。
- **草图约束覆盖 8 类**（coincident / concentric / horizontal / vertical / parallel / perpendicular / tangent / equal / symmetric / distance / radius / angle），不是完整的 Sketcher：没有自动分支选取，解不出来就报错回滚。
- **关节五类**（revolute / linear / cylindrical / planar / ball），mate 三类（同心 / 贴合 / 距离），没有完整约束求解器——不能拿它做机构动力学。关节可用 `parent` 挂在另一关节下组成链（层级模式下每个实例只能有一个关节，轴的朝向按父链旋转、origin 固定在静息坐标）；`animate` 的 `keys`/`easing`/`loop` 可让多个关节按同一时间线同步，但没有齿轮耦合、IK 或闭环约束求解。
- **不做曲面造型**：Surface 工作台、PartDesign 的高级特征（放样壳、变半径圆角）没有封装；需要时用 `cad_studio_run` 直接写 FreeCAD Python。
- **出图自己拼 SVG**：FreeCAD 0.20/1.x 的 headless TechDraw 没有「导出整页 PDF/SVG」，所以 `sheet` / `drawing` 是我们按 HLR 片段 + 图框自己排的；标注能力比正式制图模块简单。
- **装配是文件级引用**，没有文件监视器：改了零件要重跑装配才看得到（或开 `follow:true` 让它盯文件）。
- **STL/OBJ 导入**需要 FreeCAD ≥ 0.21（0.20 缺 `MeshPart.meshToShape`）；DXF 可以读线框。
- **内置渲染是预览级**：`render`/`animate` 的默认 `renderer:"raster"` 是逐三角平面着色 + 单方向光的软件光栅（无阴影/反射）；需要柔光阴影与反射地板时传 `renderer:"povray"`，插件会 spawn 外部 `povray`（PATH 里或 `CAD_STUDIO_POVRAY` 指定；本机没装时返回 `unavailable` 与 `installGuide`，不影响默认路径）。POV 场景由插件直接从同一批世界坐标网格生成，不加载 FreeCAD addon，也不新增工具；POV 动画的 GIF 用 256 色表，默认光栅 GIF 仍是 16 色表。首次使用任一工具时若缺 FreeCAD 或 POV-Ray，返回值也会带 `installGuide`（`userPrompt` 请模型询问用户是否安装，不视为失败）。

## 错误码与可执行答案

失败对象统一为 `{ok:false, code, error, hint?}`；`code` 是封闭集合（`TOOL_FAIL_CODES`），`tool()` 包装会把漏标的补成 `internal`。除文字 `error`/`hint` 外，能给出机器可读答案的对象还会带 `allowed` / `available` / `candidates`，调用方不必解析中文。

| code | 何时出现 | 附带的机器可读字段 | 示例 |
| --- | --- | --- | --- |
| `bad-input` | 参数缺失/冲突、未知 `action`/`kind`、枚举值不在 `enum` 里（进 Python 前就被拦下）、`target` 缺扩展名、`mesh` 目标不是 `.stl`、`timeoutMs < 5000`、`check` 读不出实体（`checked:0` 且 problems 含「没有实体」） | `allowed`（枚举参数的合法值） | `cad_studio_section {source:"a.step", axis:"Q"}` → `bad-input`, `allowed:["X","Y","Z"]`；`cad_studio_mesh {source:"a.step", target:"x.obj"}` |
| `missing` | 按名字查不到模型文档 / 场景 / 文件夹 / 子对象（`doc show`、`scene get` 等） | — | `cad_studio_doc {action:"show", name:"不存在"}` |
| `file_missing` | 给了路径但文件不存在（`source`、`from`、`svg`、`deps relink` 目标、装配零件文件等） | `candidates`（**仅调用者所在目录**的相似名，最多 8 个；不再混入 cwd 文件） | `cad_studio_check {source:"/tmp/typo.step"}` → `file_missing`, `candidates:[...]` |
| `unsupported` | 格式不支持：`open` 只读 step/stp/iges/igs/brep/stl；`export` 只写 step/stp/brep/iges/igs/stl（`.obj` 等在此被拒，不会再落进 Python 变成 `kernel_failed`） | `allowed`（导出合法扩展名） | `cad_studio_export {source:"a.step", target:"x.obj"}` → `unsupported`, `allowed:[".step",".stp",".brep",".iges",".igs",".stl"]` |
| `assembly_not_found` | `assembly=` / `model=asm-*` / `joint`/`mate`/`drive`/`deps` 指向不存在的装配；`assembly` 给了名字但查不到且没提供可新建的 `parts`+`instances` | `available`（现有装配 id 列表） | `cad_studio_joint {assembly:"asm-nope"}` → `assembly_not_found`, `available:["asm-7",...]` |
| `assembly_incomplete` | 装配重建少放了实例，或导出时装配记录缺来源文件/零件文件不可读 | — | 重建结果 `incomplete:true` 后再 `export` |
| `scene_model` | 场景内容不是可建模的模型（模型文档里没有可发布的几何） | — | — |
| `no_browser` | `cad_studio_preview` 找不到 msedge/chrome/chromium（或浏览器没产出截图）；设 `CAD_STUDIO_BROWSER` 或安装浏览器重试 | — | `cad_studio_preview {source:"a.step"}` |
| `unavailable` | 需要的可选外部程序不存在：`renderer:"povray"` 找不到 `povray`（设 `CAD_STUDIO_POVRAY` 或安装 POV-Ray 3.7），或 `setup install` 无法装 FreeCAD；结果带 `installGuide` 询问用户是否帮忙安装 | `allowed`（POV 渲染器缺失时为 `["raster"]`）、`installGuide` | `cad_studio_render {assembly:"…", renderer:"povray"}` |
| `render_failed` | `povray` 进程退出非 0、输出无法解析或单帧渲染超时（180 秒） | `stderr`（尾部） | `cad_studio_render {assembly:"…", renderer:"povray", quality:"high"}` |
| `kernel_failed` | FreeCAD 内核执行失败/超时/脚本抛异常/读不出实体（`check` 的「没有实体」归 `bad-input`，真正的内核异常仍归这里） | `stderr`/`traceback`/`timedOut`/`line` | `cad_studio_run {code:"raise ValueError('boom')"}` |
| `conflict` | 写冲突、参数合并/替换锚点歧义（`none`/`multiple`）、无可撤销操作、**写文件工具目标已存在且未传 `overwrite:true`**、持久化文件 `schemaVersion` 高于当前支持版本 | `candidates`（冲突的目标文件） | `cad_studio_export {source:"a.step", target:"已存在.step"}`；`cad_studio_doc {action:"patch", find:"x"}` 命中多处 |
| `internal` | 未归类异常（兜底）；出现即应提 issue 并带调用参数 | — | — |

**自检入口**：`cad_studio_selftest {}` 真跑一遍内核/常驻内核复用（pid 一致）/measure/check/关节求解/干涉判断/sheet 渲染/preview 渲染，返回 `{ok, version, workerPid, cases:[{name, pass, skipped?, detail, ms}], failed}`——报 bug 或升级后先贴这张表；`doctor` 查环境，`selftest` 查功能。

**输出 schema**：每个工具的 `output.schema` 列稳定字段并统一带失败字段（`code`/`error`/`hint`/`allowed`/`available`/`candidates`/`stderr`/`stdout`/`traceback`/`timedOut`/`warn`/`warnings`）；schema 的 `description` 明确标了 `partial`（其余字段见 render 文本或对应工具的返回说明）。`measure` 与 `check` 已覆盖真实返回字段（`bounds`/`size`/`centroid`/`faces`/`edges`/`density_g_cm3`/`mass_g`/`distance`；`checked`/`solids[]` 的 valid/closed/thinWalls 等）。

## Agent 调用约定（一页纸）

- **先选来源**：8 个几何工具（export / sheet / measure / check / unfold / mesh / preview / section）共用 `source`（模型文件路径）/ `code`（FreeCAD Python，绑 `scene` 或 `export_shapes`）/ `model`（保存的模型文档名/标题或 `asm-*`）/ `assembly`（装配 id 或标题）四选一；同时给两个 → `bad-input`。装配不必先手动 hydrate，工具会在 `assembly_not_found` 前自动加载。
- **模型文档用 `doc`**：`action:list/create/update/patch/show/delete/...`；改单个常量优先 `patch` 而不是整段 `update`；`update` 合并 `params`（`null` 删除一个键）；`features` 是特征图，`script` 是自由脚本。
- **装配流程**：`assembly`（`parts:[{name,path}]`, `instances:[{name,part,at|rot|pivot}]`, `joints`, `mate`）→ `joint`/`mate` 声明 → `drive` 驱动 → `explode`；`deps` 管来源文件；`assembly` 传已有 id/标题是原地重建，`assembly:"new"` 才新建副本。
- **关节层级与动画**：`joint` 的 `parent` 指向已存在的父关节，父关节驱动会带着子关节的轴与原点一起变换（`joint action:"list"` 和 `drive` 结果都回传 `parent`）；环、未知父关节、层级模式下同实例多关节会 `bad-input`；`animate` 用 `keys` 关键帧（可逐点 `easing`）、顶层 `easing`、`loop`（`once`/`repeat`/`pingpong`）编排动作，`from`/`to` 与 `keys` 不能同时给，顶层 `keys` 只接受单一目标关节。
- **出图**：`sheet` 出 SVG（`size: A4|A3|A2`、`projection: first|third`、`views`、`frame`、`dims`、`bom`、`holes`、`scale`、`materials`），需要看结果用 `preview` 渲 PNG；装配图球标会避开视图几何、BOM 表与彼此；`source` 不存在先看 `file_missing` 的 `candidates`，别拼路径重试。
- **写文件默认不覆盖**：`export` / `sheet` / `mesh` / `unfold` 的 `target` 已存在时返回 `conflict`（带 `candidates`），确认要覆盖传 `overwrite:true`；`sheet` 的 `dxf`、`export` 的 `alsoStl` 副产物同样适用。
- **场景清理**：`cad_studio_scene {action:"prune", keep:N}` 只保留最新 N 条（`keep` 省略 = 只清无几何的空行）。
- **超时与队列**：慢调用可传 `timeoutMs`（毫秒，≥5000，只影响该次调用）；`cad_studio_env` / `cad_studio_doctor` 返回 `queue`（排队数）、`running`、`runningTool`、`elapsedMs`。
- **持久化格式带版本**：`state.json` 与模型文档带 `schemaVersion: 2`；读到更高版本的文件返回 `conflict`（提示升级插件或迁移），不再 undefined 连带报错。
- **失败按 `code` 分支**：枚举错看 `allowed`，装配错看 `available`，路径错看 `candidates`；不要匹配中文文案，也不要换参数盲试。
- **自检**：工具报错先 `cad_studio_selftest {}`（功能）与 `cad_studio_doctor {}`（环境），把 JSON 贴进 issue 能直接定位阶段。
- **常见坑**：`run` 默认发布绑定的 `scene`（只看数传 `publish:false`）；`export`/`mesh`/`sheet`/`unfold` 需要绝对路径且扩展名正确；`source` 只读 step/stp/iges/igs/brep/stl；STL 导入需要 FreeCAD ≥ 0.21；`assembly` 重建时省略 `parts`/`instances` 会沿用上次记录。

## 接口约定与踩过的坑

- **导出只走 `cad_studio_export`**。在 `cad_studio_run` 里直接 `Part.export([compound], path)` 会写出一个 1.6 KB 的 STEP 壳子，读回来是空形状，而脚本本身不报错。要么用 `cad_studio_export`，要么给 `cad_studio_run` 传 `check: ["/path/out.step"]`——它会在跑完后把这个文件读回来，回报 `{bytes, solids, volume, valid}`，壳子会显示 `valid:false`。
- **探查脚本别发布场景**。`cad_studio_run` 默认会把绑定的 `scene` 发布成面板里的一行；只是量体积/查干涉的脚本传 `publish: false`，否则模型列表会被探针卡片塞满（实测一次会话攒到 28 行）。已经混进去的用 `cad_studio_scene {action:"delete", id:"scene-12"}` 清。
- `cad_studio_export` 的返回里 `volume` / `solids` 是**真正写出去的那一套**，`sourceVolume` / `sourceSolids` 是输入侧的；`minVolume` 会按实体体积过滤（滤掉圆丝、灰尘），`alsoStl` 顺手写一份 STL——**所有输入路径都生效（含 `model=`）**，返回 `stl: {path, bytes, facets}`；sidecar 写不出来时 STEP 照常落盘，`warnings` 里说明原因（#53）。
- `cad_studio_mesh` 的 `stdout` 默认不再带内核进度噪声（`saving......` 那一类），要看原始输出传 `quiet: false`（#54）。
- `fillet` / `chamfer` 可以点边：`edges: [[x,y,z], …]` 按「最近边」选中（离所有边都远就报错，不静默忽略），或 `edges: "vertical" | "x" | "y" | "horizontal" | "all"` 选一组；不传仍是旧行为（倒全部边）（#54）。
- `cad_studio_edit {action:"list"}` 的每个特征多两个数：`volumeAfter`（做完这一步的体积）与 `volumeDelta`（相对上一已执行特征的增减，切孔是负数），把「哪一步削掉了多少」直接从列表读出来（#54）。增量重算命中的缓存前缀也会从缓存的 brep 读回体积，不再显示 `null`。
- `cad_studio_doc` 整段更新会回报 `defs` 与同名 `def` 的告警（后一份生效、前一份是死代码）；要改一段常量优先用 `action:"patch"`，不用整段重贴（#54）。
- 装配重建/导出不再悄悄少放实例：重建结果比记录少时报 `warn` 且记录 `incomplete`，导出直接 `code:"assembly_incomplete"`；导出时有零件文件读不到也会拒绝而非导出半成品（#54）。
- **布尔链会留共面裂面，`unify` 默认开**：逐次 `fuse`/`cut` 之后同一平面会留一圈缝，体积不变但面数与文件变大（实测托架 174→64 面、STEP 607 KB→274 KB）。`cad_studio_export` 写文件前对每个实体 `removeSplitter()`，传 `unify:false` 可保留原始拓扑；返回里的 `faces` / `shells` / `fingerprint: {solids, faces, shells, volume}` 就是用来核几何的——**别用 md5**，STEP 头带时间戳，同一件两次导出 md5 也不同。
- `cad_studio_assembly` 传 `measure: true` 会回每实例的 bbox/体积/实体数与总体积，`interference: true` 会回真正重叠的实例对（先用包围盒筛，再做布尔交）。
- 装配记录只认**它自己的场景**：场景被删掉之后记录不会被别的场景“借壳复活”（旧版会退回到最新场景的 parts，于是 prune 过的空壳又冒出来）。删场景后要清记录用 `cad_studio_deps {action:'prune'}`，单条用 `action:'delete'`。
- 部件文件改了但装配没重建时，`deps list` 会把它标成 `changed`（比 `spec.builtAt` 新）；这是提示，不是自动重建——自动把用户正在看的场景换掉更糟。
- **`fuse` / `cut` / `common` 的 `with` 可以是数组**：U 形围壁写成「一条 `fuse` 外块 + 一条 `cut` 带两个内腔」即可，不必拆成中间状态（中间状态是实心块，顺序错了会削到别处）。
- **`extrude` 支持 3D 剖面点与 `dir`**：三角棱柱写 `{kind:"extrude", points:[[0,0,0],[40,0,0],[0,30,0]], dir:[0,0,20]}`，不用再拿 `base`/`h` 手算覆盖范围。
- 特征参数在 `normalizeFeature` 阶段就校验，报错带行号与名字：`特征 f10（倒角_左后） cut：需要 with 子图元（…）`——不会再从 FreeCAD 里冒出一句 `第 10 步（cut）失败：'with'`。
- 删掉的面板行不会被下一次发布「复活」：`persist()` 会跟磁盘对账，只保留磁盘上还有的、或本进程发布过的行。
- **`run` 不再每次冷启动一个 `freecadcmd`**：默认复用常驻内核（`reuseWorker`），跨任务保留的只有 FreeCAD 进程本身；每个任务的 globals 依然是全新的，脚本之间看不到彼此的变量。内核被脚本弄崩时下一次调用自动降级为一次性进程并重建内核。
- **`run script` 的 cwd 是脚本目录**（0.50.1）：传 `script` 时脚本在自身目录下运行（`os.chdir`），返回值带 `script` 与 `cwd`；内联 `code` 不改变 cwd。
- **headless 下写文件只用 `Part.export`**（0.50.1）：`Import.export([shape], path)` 在 freecadcmd 里返回 `None` 且不落盘（脚本仍 `ok:true`），不是可用写法；`cad_studio_export` 或 `Part.export([shape], path)` 才会真正写文件。
- **`run` 的模块白名单**：只放行 `Part` / `Import` / `Mesh` / `MeshPart` / `FreeCAD` / `Draft` / `Sketcher` / `PartDesign` 与 `math` / `json` / `statistics` 等纯计算库；`os` / `subprocess` / `sys` / `socket` 和 `__import__` 都会被拒（脚本跑在内核进程里，能开网络和文件的 API 也不该暴露给提示词）。
- **`check` 新增 `minWall`（最小壁厚，默认 0 = 关）**：对成对的平行平面量间距，`problems` 里会写「疑似薄壁：… 平行平面间距」并进 `thinWalls`；面数 >800 的复杂件自动跳过（启发式，不是精确厚度分析）。
- **失败统一为 `{ok:false, code, error}`**（0.47.0）：`code` 是封闭集合——`bad-input`（参数缺/冲突/未知 action/未知特征）、`missing`（按名字查不到模型/文档/场景/文件夹）、`file_missing`（给了路径但不存在）、`unsupported`（格式不支持）、`assembly_not_found`、`assembly_incomplete`、`scene_model`、`no_browser`、`kernel_failed`（FreeCAD 内核执行失败或超时）、`conflict`（写冲突/无可撤操作/锚点歧义）、`internal`（未归类的异常）。`tool()` 包装会把任何漏标 `code` 的 `ok:false` 补成 `internal`；提示词按 `code` 分支，不要再匹配中文（#42 的那套码只有一半工具在用，0.47.0 补齐到 24 个工具、100+ 处失败返回）。
- **来源参数只有一个口径**（0.47.0）：8 个几何工具（export / sheet / measure / check / unfold / mesh / preview / section）共用 `GEOM_SOURCE_PROPS`——`source` / `code` / `model` / `assembly` 四选一（同时给两个 → `bad-input`；给了不存在的路径 → `file_missing`）；sheet 与 preview 共用 `SHEET_OPTION_PROPS`——`size`（默认 A3）/ `projection` / `views` / `scale` / `title` / `number` / `material` / `frame` / `dims` / `dxf` / `bom` / `materials` / `holes`。schema 文本由一处定义，测试断言两份相等。
- `cad_studio_export` 的 schema 里那个游离的 `assembly` 键（0.46.x 顶格缩进、不在 `properties` 里，JSON 校验会把它丢掉）已并入共享来源；现在 `assembly` 在所有接受它的工具里都过 JSON 校验。
- `cad_studio_undo/redo` 的 schema 补上 `additionalProperties:false`；`cad_studio_scene` 的描述与实现对齐为 `action: list / get / delete / rename / prune`（`get` 缺 id → `missing`）。
- **写文件工具默认不覆盖**（0.49.0）：`export`/`sheet`/`mesh`/`unfold` 目标已存在 → `conflict` + `candidates`，除非显式 `overwrite:true`（副产物 `alsoStl`/`dxf` 同样检查）。
- **持久层带 `schemaVersion`**（0.49.0）：`state.json`/场景文件/模型文档写 `schemaVersion: 2`（模型文档同时保留旧的 `schema: 2`）；读到更高版本 → `conflict` 并指出文件与版本；旧格式读入时标 `stateLegacy`/`migratedFrom`。
- **装配图球标避让**（0.49.0）：球标不再固定偏 `(+9,-9) mm` 压在轮廓上，而是沿锚点射线放到视图框外，并避开其他视图、BOM 表、标题栏与彼此（引线仍指回实例锚点）。
- **`check` 无实体归 `bad-input`**（0.49.0）：`checked:0` 且 problems 含「没有实体」时给 `code:"bad-input"` 并把 problems 写进 `hint`；真正的内核异常仍为 `kernel_failed`。
- **`file_missing.candidates` 只列调用者目录**（0.49.0）：去掉 `process.cwd()` 兜底，避免把 DSH 安装目录文件当候选。
- `cad_studio_preview` 既没 `svg` 也没来源 → `code:"bad-input"`（以前误报 `file_missing`）；`svg` 与来源同时给 → `bad-input`。
- `cad_studio_open` 先判格式（`unsupported`）再查文件是否存在（`file_missing`）——所以不存在的 `.fcstd` 报的是格式不支持，不会先起内核。

## 开发

```bash
# 708 条回归：无浏览器，stub cordis ctx 直接调工具（约 3 分钟）
# TMPDIR 必须是「新的空目录」：harness 把 dataDir 隔离到 $TMPDIR/data，
# 复用同一个目录会把上一轮的场景/装配带进来，计数类断言就会假失败。
rm -rf /tmp/cad-h && mkdir -p /tmp/cad-h && TMPDIR=/tmp/cad-h node test/harness.mjs
node test/stale-bridge.mjs   # 热重载后旧 bridge 实例自愈

# 在一台测试实例上造三个"什么都能试"的模型（体验_特征 / 体验_参数化 / 体验_装配）
node scripts/dev-playground.mjs
# 把这条实例的模型列表收敛回这几个演示模型（探针跑多了会攒出几十行）
node scripts/dev-keep-demos.mjs --dry     # 先看要删哪些
node scripts/dev-keep-demos.mjs
# 重截 README 的截图（只截 [data-cad-panel-root]，需要能访问测试实例）
node scripts/shots.mjs --url http://127.0.0.1:3201 --token-file /tmp/dev-token.txt
```

> harness 用 `apply(ctx, { dataDir })` 把数据目录隔离到 `$TMPDIR/data`，所以 `TMPDIR` 必须指到临时目录——指到默认位置会写进 `~/.dsh/cad-studio`，把线上实例的场景和撤销记录混进去。

`test/replicate.mjs`、`scripts/*.mjs` 是造场景/验证用的夹具，按需改路径。截图脚本用 `window.__cadStudioAutoOpen.open()` 打开面板——宿主的页签启动器在不同版本里位置会变，这个钩子稳定些。

## 修复记录

0.37 之后修过的用户反馈都记在 [CHANGELOG.md](CHANGELOG.md)，含每条的复现与验证口径；有疑问直接在 [issues](https://github.com/STofone/dsh-cad-studio/issues) 里提，带 `index.js:行号` 与读数最好定位。

## License

MIT
