# dsh-cad-studio

[![npm](https://img.shields.io/npm/v/dsh-cad-studio)](https://www.npmjs.com/package/dsh-cad-studio)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![dsh](https://img.shields.io/badge/dsh-%3E%3D0.2.2--rc.3-4b5563)](https://github.com/deepseek-ai/dsh)

**在 DSH 的右侧栏里做真几何的 CAD** —— 会话里写参数、改特征，面板里旋转、点选、调颜色，出 STEP/STL/DXF/SVG/图纸/展开图。

- **几何是 OCCT 算的**：插件把 Python 交给 `freecadcmd` 跑，不是把网格拼出来假装是实体；体积、面数、干涉、包围盒都能当证据用。
- **模型是文档，不是操作日志**：`cad_studio_doc` 存参数 + 特征图，改一个数就从那一条往下重算；场景只是渲染缓存，删了能重建。
- **人和会话改同一个模型**：面板的每一次改动都进改动账本（`rev` + `changes[]`），会话下次动手前会被告知「人改了什么」，不会被静默覆盖。

> 需要 FreeCAD（`freecadcmd`）。没有的话插件会给出三步引导 + 一条安装命令，见[安装](#安装)。

## 目录

- [动一下看看](#动一下看看) · [安装](#安装) · [能力](#能力) · [界面](#界面)
- 建模：[子形状选择器](#子形状选择器) · [增量重算](#增量重算) · [特征挂在面上](#特征挂在面上-atref) · [变量与表达式](#变量与表达式) · [参数说明](#参数说明)
- 装配：[依赖关系](#依赖关系哪些东西会互相影响) · [装配直接进导出/检查/测量/出图](#装配直接进导出--检查--测量--出图) · [原地重建与体积口径](#原地重建装配deps-的体积口径) · [实例旋转中心与 pivot](#实例的旋转绕哪pivot0440)
- 编辑：[改脚本不用整段重贴](#改脚本不用整段重贴patch0440) · [回退到某一版](#回退到某一版revert-rev0440) · [脚本报错会说是哪一行](#脚本报错会说是哪一行0440)
- 数据：[场景几何的二进制传输](#场景几何的二进制传输) · [场景 JSON 协议](#场景-json-协议) · [数据放在哪](#数据放在哪) · [模型文档的网盘视图](#模型文档的网盘视图)
- 其它：[Windows 支持](#windows-支持) · [已知限制](#已知限制) · [接口约定](#接口约定与踩过的坑) · [开发](#开发) · [修复记录](#修复记录)

## 动一下看看

一块 60×40 的支架，两件装配（其中一件转了 20°），在面板里旋转、选中、切前视/等轴：

![面板里的 3D 视口](docs/demo.gif)

颜色来自 STEP 文件本身；在「零件」里点一行会在视口里框出该实例，在「选中项」里能单独改它的颜色、显隐、透明度。

## 安装

需要本机有 `freecadcmd`（FreeCAD ≥ 0.20）。装插件不等于装 FreeCAD——它是外部程序，200 MB 上下，不随 npm 包分发。Linux / macOS / Windows 都一样：先有 FreeCAD，再让插件找到它。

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

配置项（cordis 配置）：

| 键 | 默认 | 说明 |
|---|---|---|
| `freecadPath` | `''`（自动探测 5 个位置） | `freecadcmd` 路径 |
| `timeoutMs` | `180000` | 单次脚本超时 |
| `modelsDir` | `''` | 模型工程目录；空 = 跟随调用会话工作区的 `cad-models/` |
| `dataDir` | `''`（= `$DSH_HOME/cad-studio`） | 场景/外观/撤销日志/BREP 缓存放哪；也可用环境变量 `CAD_STUDIO_DATA_DIR` |
| `autoOpen` | `'session'` | 面板何时自己占位右栏：`session` = 只有做 CAD 的会话（默认）、`always` = 每个会话、`off` = 从不（页签留在「+」菜单里） |
| `trustedHosts` | `[]` | 额外允许访问 `/cad-studio/*` 的主机名（本机回环默认允许） |

`autoOpen: 'session'` 的判据是宿主侧的两个信号：这个会话最近一次发布过场景（`lastSession`），或它拥有更早发布过的场景。也就是说——只有真正在这里建过模的对话，右栏才会自动让出位置；别的对话不受打扰。

## 装不上怎么办：安装即用与环境自检

插件本体零依赖（只有 JS + three.js），但**几何内核是外部程序**：`freecadcmd`（约 213 MB，
按平台编译，LGPL）。这是唯一一个「不能安装即用」的必要依赖，所以它必须有引导：

- **面板内引导**：内核缺失时，面板主体不是空白视口，而是三步卡片——① 点「安装 FreeCAD」
  （apt/dnf/pacman/brew/winget/choco 自动识别，非 root 会显示原因与手抄命令）② 装完点「重新检测」
  ③ 装在非标准位置就配 `freecadPath`。装好后面板自动恢复，无需重启。
- **给 AI 的自检**：`cad_studio_doctor` 返回每一项前置条件的 `ok / detail / fix` 与
  当前能力开关（modeling / assembly / drawing / measure / export / incremental）；
  `cad_studio_setup` 负责实际安装。**报错先自检**，别把环境问题当成模型问题。
- **可选能力**：全部随内核可用，没有第二个需要单独安装的可选项；出图（HLR→SVG）、
  测量、STEP/STL 导出都在进程内完成。若将来引入外部可选件，同样走「状态检测 + 安装引导」。

## 能力

| 领域 | 能做什么 |
|---|---|
| 建模 | 声明式特征（box / cylinder / sphere / cone / torus / extrude / revolve / loft / sweep / fuse / cut / common / fillet / chamfer / shell / pattern / translate / rotate / mirror），草图 + 约束驱动，拔模挤出；也可以 `cad_studio_run` 直接跑任意 FreeCAD Python |
| 模型文档 | `cad_studio_doc` 两种模型：`script`（自由脚本）与 `features`（特征图）。改一条特征整表重算、失败整表回滚；支持改名、复制、`from:"…/x.step"` 把已有 STEP 变成可编辑文档 |
| 装配 | `cad_studio_assembly` 按 STEP 文件引用零件，同名原地重建保住关节/mate/外观；`joint` / `mate` / `drive` / `explode` 做运动与爆炸图；`deps` 管来源文件（漂移检测、relink、rebuild、prune） |
| 出图 | `drawing`（HLR → SVG 三视图）、`sheet`（图框 + 标题栏 + 三视图 + 尺寸，A4/A3/A2，可出 DXF）、`section`（截面，孔取负）、`unfold`（板材展开图 DXF/SVG）、`export`（STEP/STL/BREP/IGES）、`mesh`（打印网格：去重/补洞/减面） |
| 检查 | `check`（有效实体 / 外壳闭合 / 体积 / 问题清单）、`measure`（体积/面积/包围盒/质心/按密度算质量）、`env` / `doctor` / `setup`（运行时自检与一键装 FreeCAD） |
| 场景 | `+` 菜单里每一行右侧有 `×` | 点一次变「删?」，再点一次删掉这一行与它的缓存（`scenes/scene-N.json`/`.dcs`）；模型文档不动，重新打开或重建即可回来。重复行也会在列表首次加载时自动折叠 |
| 协作 | `changes` 改动账本 + 写前守卫（人改过之后会话的写会被拒一次，带 `ifRev` 或 `force` 才覆盖）、跨重启的文档撤销、`scene`（场景列表/删除/改名/prune）、`legacy`（只读列出旧 dsh-cad 文档） |
| 面板 | 多页签（上限 5，各自记住相机与配色）、点选联动、色块换色、显隐 / 透明度 / 线框 / 隔离、标准视图与重新取景、网格 / 轮廓 / 光影、零件树、操作历史、文档网盘视图、参数说明悬浮卡 |

## 界面

都来自一个**测试实例**（合成的 `体验_特征 / 体验_参数化 / 体验_装配` 三个演示模型），并且**只截取面板元素**——图里没有真实工作区、会话或文件路径。

**装配 + 视口**：零件按实例配色，左侧图标条、页签、坐标轴、网格、等轴视图。

![装配与视口](https://raw.githubusercontent.com/STofone/dsh-cad-studio/main/docs/preview.png)

**选中项**：视口点选 ↔ 列表联动；点颜色方块直接换色（色块旁显示当前 hex）、显隐、透明度、隔离、线框、副本同透明度、重置。

![选中项](https://raw.githubusercontent.com/STofone/dsh-cad-studio/main/docs/props.png)

**声明式特征**：一条特征一行，改数值即整表重算；眼睛跳过该步，↑↓ 调顺序，× 删除。

![特征列表](https://raw.githubusercontent.com/STofone/dsh-cad-studio/main/docs/features.png)

**参数化脚本**：改 `params` 就重跑脚本，原地更新同一个场景（不新增模型行）。

![参数](https://raw.githubusercontent.com/STofone/dsh-cad-studio/main/docs/params.png)

**关节与爆炸**：每个关节都有数值框（可精确输入 0°）、归零按钮和滑杆；爆炸图一个滑杆。

![关节与爆炸](https://raw.githubusercontent.com/STofone/dsh-cad-studio/main/docs/motion.png)

**多页签**：最多 5 个模型页签，各自记住相机与配色；`+` 新增页签，文件夹图标切换当前页签。

![多页签](https://raw.githubusercontent.com/STofone/dsh-cad-studio/main/docs/tabs.png)

图标条（4× 放大）各按钮的含义：立方体=零件、台阶=特征、滑杆=选中项、环形箭头=运动、相机=视图、文件夹=模型、ⓘ=信息；尾部的表盘箭头是**操作历史**（0.27 起，把每一步外观改动列成一行，可点回任意一步）。

<img src="https://raw.githubusercontent.com/STofone/dsh-cad-studio/main/docs/rail.png" width="58" alt="图标条">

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

改 `w` 只需 `cad_studio_doc {"action":"update","vars":{"w":200}}`，所有依赖它的尺寸一起变
（100→200 实测体积 76858.41→147433.63 mm³）。表达式由 60 行 shunting-yard 在 JS 里算，
**绝不用 `eval`、也不交给 FreeCAD**：只接受 `数字 / 变量名 / + - * / ( ) / 一元负号`，
出现引号或函数调用的字符串一律当字面量并随后被类型校验拒掉。

## 参数说明

参数仍然是扁平的 `{名: 值}`（脚本用 `P["名"]` 读），人可读的含义放在同一份文档的 `paramMeta` 里：

```json
{ "高": { "description": "托底到顶面的高度", "unit": "mm" } }
```

`cad_studio_doc update` 会合并它（`null` 删一条），参数被删除时它的说明一并剔除。

面板「选中项」里不再为说明单独占一行：**鼠标悬浮在参数名为上**才弹出说明卡（带单位），没有说明的参数悬浮提示「还没有说明，点参数名添加」；点参数名即可就地编辑，回车保存、Esc 取消。这样参数列表仍然是每参数一行，窄面板里也不会被说明挤成两层。

## 依赖关系（哪些东西会互相影响）

`cad_studio_features {action:"list"}` 与 `cad_studio_doc {action:"show"}` 返回的 `graph.nodes`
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

- `cad_studio_sheet` 显式给 `scale` 时按**整块三视图**算能不能放下；放不下就降到可容纳的比例并返回 `clipped: true` + `warn`（以前只按单个视图估，俯视图会被挤出图框、压到标题栏上）；
- 装配场景落盘时把 `assembly` 元数据一起写回场景文件，重载面板不会再丢关节和标题；
- `measure / check / drawing / sheet / unfold / mesh / section / export` 默认不再往模型列表里塞一行（探针不再变成「场景」）；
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

## 实例的旋转绕哪、pivot（0.44.0）

`instances[].rot` 转的是**零件自己的原点**（文件里的原点），然后再把它搬到 `at`：

```
p' = R · p + at          ← 默认，历史行为
```

所以 `at` 是「零件原点落在哪」，不是「零件中心落在哪」。零件原点常常在角落或底面中心，于是 `rot:[0,0,180]` 之后几何会整体甩到 `at` 的另一侧——这不是 bug，但以前没有任何地方写明，也没有反馈，issue #20 就是这么踩的（`at:[787.5,92,46]` + 绕 Z 转 180°，箱体落到 Y 82.4–97.0，和多合一模块撞出 143.856 mm³）。

想要「绕自己中心转」就显式说：

```json
{"name":"网罩下","part":"网罩下_v3","at":[787.5,92,46],"rot":[0,0,180],"pivot":"center"}
```

`pivot` 收三种值：

| 值 | 旋转中心 | 等价公式 |
|---|---|---|
| 省略 / `"origin"` | 零件自身原点 | `p' = R·p + at` |
| `"center"` | 该零件包围盒中心 | `p' = R·(p−P) + at`，P = `BoundBox.Center` |
| `[x,y,z]` | 零件坐标系里的显式点 | 同上，P 由你给 |

**没有 `"world"`**：世界原点旋转与 `at` 的组合含义不唯一（转动中心是世界原点、还是 `at`？），不实现，传了会明确报错。

每一行实例现在都带世界包围盒，不用再单独 measure 一次就能看出位姿落错：

```json
{"name":"网罩下","part":"网罩下_v3","rot":[…],"translate":[787.5,92,46],
 "bbox":{"min":[749.9,76.9,13.9],"max":[825.1,107.1,78.1]}}
```

`bbox` 是放置后的轴对齐包围盒（`BoundBox`，曲线面会略松）；`cad_studio_assembly {measure:true}` 里那份 `bounds` 是 `optimalBoundingBox()`，更紧，两个都留是有意的。

## 改脚本不用整段重贴：`patch`（0.44.0）

改一个常数不该把 3 KB 脚本整段回传——那既是 token 也是风险：手改过一版再贴回去，很容易把别处的改动覆盖掉。`patch` 只说要换什么：

```json
{"action":"patch","name":"马克杯","find":"H = 85.0","replace":"H = 95.0"}
```

规则是**锚点必须恰好命中一次**：

- 命中 0 次 → `{ok:false, code:"conflict", error:"find 在脚本里命中 0 次…"}`，提示把 `find` 换成真实存在的片段；
- 命中 ≥2 次 → 同样拒绝，并给出次数，提示把 `find` 写长一点。

拒绝时**一个字节都不写**。要多处改就用 `patches:[{find,replace},…]`，按顺序应用，每条仍然要求唯一。特征文档（`kind:"features"`）没有脚本，`patch` 会直接告诉你改用 `cad_studio_features`。

## 回退到某一版：`revert {rev}`（0.44.0）

`doc show` / `cad_studio_changes` 能看到版本号，`revert` 可以指名回退：

```json
{"action":"revert","name":"马克杯","rev":16}
```

它取 `history[16].prev`（那次改动**之前**记录的脚本/参数/特征）重求值，并回报前后对比：

```json
{"reverted":16,"before":{"volume":142681.04,"faces":11},"after":{"volume":172133.471,"faces":11}}
```

不带 `rev` 仍是旧行为（回退最近一次改动并把它从历史里弹出）。

## 脚本报错会说是哪一行（0.44.0）

以前只得到一句 `unsupported operand type(s) for -: 'int' and 'Part.Solid'`，连是哪一行都不说。现在失败的返回值带三样：

```json
{"ok":false,
 "error":"TypeError: unsupported operand type(s) for -: 'int' and 'Part.Solid'",
 "line":3,
 "source_line":"boom = 1 - Part.Solid",
 "traceback":"Traceback (most recent call last):\n  File \"<script>\", line 3, in <module>\n…"}
```

实现方式是把用户脚本用 `exec(compile(src, "<script>", "exec"))` 跑（脚本里任何引号都不会破坏外壳），所以 `line` 就是你自己脚本的行号；`source_line` 是那一行的原文。脚本失败时文档照旧回滚到上一版，`reverted:true`。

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
| 文档 | 特征增删改、移动、抑制、回滚点、变量 | 面板 `Ctrl+Z` / 工具 `cad_studio_features {action:"undo"}` |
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
- **关节五类**（revolute / linear / cylindrical / planar / ball），mate 三类（同心 / 贴合 / 距离），没有完整约束求解器——不能拿它做机构动力学。
- **不做曲面造型**：Surface 工作台、PartDesign 的高级特征（放样壳、变半径圆角）没有封装；需要时用 `cad_studio_run` 直接写 FreeCAD Python。
- **出图自己拼 SVG**：FreeCAD 0.20/1.x 的 headless TechDraw 没有「导出整页 PDF/SVG」，所以 `sheet` / `drawing` 是我们按 HLR 片段 + 图框自己排的；标注能力比正式制图模块简单。
- **装配是文件级引用**，没有文件监视器：改了零件要重跑装配才看得到（或开 `follow:true` 让它盯文件）。
- **STL/OBJ 导入**需要 FreeCAD ≥ 0.21（0.20 缺 `MeshPart.meshToShape`）；DXF 可以读线框。

## 接口约定与踩过的坑

- **导出只走 `cad_studio_export`**。在 `cad_studio_run` 里直接 `Part.export([compound], path)` 会写出一个 1.6 KB 的 STEP 壳子，读回来是空形状，而脚本本身不报错。要么用 `cad_studio_export`，要么给 `cad_studio_run` 传 `check: ["/path/out.step"]`——它会在跑完后把这个文件读回来，回报 `{bytes, solids, volume, valid}`，壳子会显示 `valid:false`。
- **探查脚本别发布场景**。`cad_studio_run` 默认会把绑定的 `scene` 发布成面板里的一行；只是量体积/查干涉的脚本传 `publish: false`，否则模型列表会被探针卡片塞满（实测一次会话攒到 28 行）。已经混进去的用 `cad_studio_scene {action:"delete", id:"scene-12"}` 清。
- `cad_studio_export` 的返回里 `volume` / `solids` 是**真正写出去的那一套**，`sourceVolume` / `sourceSolids` 是输入侧的；`minVolume` 会按实体体积过滤（滤掉圆丝、灰尘），`alsoStl` 顺手写一份 STL。
- **布尔链会留共面裂面，`unify` 默认开**：逐次 `fuse`/`cut` 之后同一平面会留一圈缝，体积不变但面数与文件变大（实测托架 174→64 面、STEP 607 KB→274 KB）。`cad_studio_export` 写文件前对每个实体 `removeSplitter()`，传 `unify:false` 可保留原始拓扑；返回里的 `faces` / `shells` / `fingerprint: {solids, faces, shells, volume}` 就是用来核几何的——**别用 md5**，STEP 头带时间戳，同一件两次导出 md5 也不同。
- `cad_studio_assembly` 传 `measure: true` 会回每实例的 bbox/体积/实体数与总体积，`interference: true` 会回真正重叠的实例对（先用包围盒筛，再做布尔交）。
- 装配记录只认**它自己的场景**：场景被删掉之后记录不会被别的场景“借壳复活”（旧版会退回到最新场景的 parts，于是 prune 过的空壳又冒出来）。删场景后要清记录用 `cad_studio_deps {action:'prune'}`，单条用 `action:'delete'`。
- 部件文件改了但装配没重建时，`deps list` 会把它标成 `changed`（比 `spec.builtAt` 新）；这是提示，不是自动重建——自动把用户正在看的场景换掉更糟。
- **`fuse` / `cut` / `common` 的 `with` 可以是数组**：U 形围壁写成「一条 `fuse` 外块 + 一条 `cut` 带两个内腔」即可，不必拆成中间状态（中间状态是实心块，顺序错了会削到别处）。
- **`extrude` 支持 3D 剖面点与 `dir`**：三角棱柱写 `{kind:"extrude", points:[[0,0,0],[40,0,0],[0,30,0]], dir:[0,0,20]}`，不用再拿 `base`/`h` 手算覆盖范围。
- 特征参数在 `normalizeFeature` 阶段就校验，报错带行号与名字：`特征 f10（倒角_左后） cut：需要 with 子图元（…）`——不会再从 FreeCAD 里冒出一句 `第 10 步（cut）失败：'with'`。
- 删掉的面板行不会被下一次发布「复活」：`persist()` 会跟磁盘对账，只保留磁盘上还有的、或本进程发布过的行。

## 开发

```bash
# 453 条回归：无浏览器，stub cordis ctx 直接调工具（约 1 分钟）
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
