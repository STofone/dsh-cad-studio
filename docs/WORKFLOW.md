# 用 cad_studio 干活的工作流

这份文档是给「要正经画一个零件」的会话用的：几页字，省掉前几轮摸索。核心只有一句——**参数化优先、特征增量、出图先自己看**。

## 先选对入口

| 你的情况 | 用哪条 |
|---|---|
| 一次性几何、探针、验证体积 | `cad_studio_build` / `cad_studio_run` |
| 要改尺寸、要迭代、要给别人继续 | `cad_studio_doc`（`kind:"features"` 优先，脚本模型次之） |
| 多个零件装起来、要运动/爆炸/干涉 | `cad_studio_assembly` + `joint` / `mate` / `drive` |
| 外来的 STEP/IGES/STL | `cad_studio_open`（只读看）→ `cad_studio_doc {from:…}`（变可编辑） |
| 出图给车间 | `cad_studio_sheet` → **`cad_studio_preview` 看一眼** |

规则：

- `build(name:"X")` 造的场景模型能被 `model:"X"` 解析，但没有参数可改；正经零件用 `doc`。
- 装配的位姿用 `joint` / `drive`，**不要手改 `at` / `rot`**——`at` 是无关节时的静态摆放，跟关节求解不是一套。
- `assembly` 参数（不是 `model`）才能拿到求解后的关节位姿；`model:"asm-N"` 也行，但 `model:"标题"` 只在标题唯一时才算数。

## 配方 1：参数化零件（改尺寸 + 出图）

```text
1. cad_studio_doc {action:"create", kind:"features", name:"安装板", params:{长:120, 宽:80, 孔距:60},
     features:[
       {kind:"box", size:["$长","$宽",10]},                      ← 参数引用写法见 README「参数」
       {kind:"cut", with:{kind:"hole", d:6, at:[10,10,-1]}}, …
     ]}
2. 改一个参数：cad_studio_doc {action:"patch", name:"安装板", params:{长:150}}  ← 只重算受影响的特征
3. 确认体积：cad_studio_measure {model:"安装板"}（体积对不上就是有特征没生效，别接着往下走）
4. 出图：cad_studio_sheet {model:"安装板", target:"/work/安装板.svg", size:"A4", material:"6061-T6"}
5. 看图：cad_studio_preview {svg:"/work/安装板.svg", target:"/work/安装板.png"}  ← 没看过的图等于没检查
6. 导出：cad_studio_export {model:"安装板", target:"/work/安装板.step", check:["/work/安装板.step"]}
```

出图后重点看三样：视图有没有被图框/标题栏压住、尺寸是不是标在了该标的边上、BOM/孔位标注有没有落在几何上。

## 配方 2：钣金展开

```text
1. 板件用 sheet/box + fillet 建好（厚度一致、折弯用直棱）
2. cad_studio_unfold {model:"…", target:"/work/展开.dxf"}  → 返回 areaModel / areaFlat / curvedSkipped
3. areaFlat 与 areaModel 差太多或 curvedSkipped>0 时，说明有曲面板/曲面折弯，展开图不能直接用
4. cad_studio_sheet 出工艺图（可 frame:false 出纯三视图）
```

## 配方 3：装配 + 干涉 + 装配图

```text
1. cad_studio_assembly {assembly:"缸体", parts:[{name:"底座", path:"…/底座.step"}, …],
     instances:[{name:"d1", part:"底座", at:[0,0,0]}, …], measure:true}
2. cad_studio_joint {assembly:"缸体", instance:"摆杆", type:"revolute", axis:[0,0,1],
     origin:[0,0,40], min:-120, max:120}
3. cad_studio_drive {assembly:"缸体", value:90}      ← 转动到工作位
4. cad_studio_check  {assembly:"缸体"}               ← 边界/非流形边、零体积
5. cad_studio_sheet  {assembly:"缸体", target:"/work/装配.svg", materials:{"摆杆":"6061-T6"}}
     → 自动带 BOM 明细表 + 球标
6. cad_studio_preview {svg:"/work/装配.svg", target:"/work/装配.png"}
```

## 常见坑（都是真踩过的）

- **`hole` 的半径写 `r`，直径写 `d`**；`hole` 单独出现不合法，必须 `{kind:"cut", with:{kind:"hole", …}}`。
- 布尔/导出前跑 `cad_studio_check`：`nonManifoldEdges>0` 或 `closed:false` 的结果打印机/工厂都不认。
- `sheet` 的 `scale` 是「画在纸上的倍数」：`0.5` = 1:2。显式给的比例放不下时会降到标准序列并 `clipped:true`，看 `warn`。
- 装配 `deps` 漂移（`changed:true`）时，`cad_studio_deps {action:"relink"}` 指新文件，别重建装配丢了关节。
- 跑 `test/harness.mjs` 时 `TMPDIR` 必须是**新的空目录**，否则数据目录会带上上一轮的场景。
