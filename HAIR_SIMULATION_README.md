# 头发模拟方案交接说明

> 基线：**0.4.30**（`a42c3a4`），已更新至共享求解器版本。已有 GLB 和 `viewer.json` 无需转换。
>
> 本文描述的是**当前代码实际运行**的头发方案，重点方便后续接手性能优化、参数调整或导入/查看页改动。历史变更记录见 [`开发设计文档.md`](开发设计文档.md) 第 38、39、46、51、53 节。

## 1. 一句话概括

头发不是逐根实时模拟，而是：

1. 导入阶段把 VaM 的引导发束展开成**蒙皮发带网格**，同时把渲染发丝按发根聚类成**多条合成骨链**；发带顶点按弧长绑定到骨链的 2 根骨骼。
2. 查看页用 **变步长 Verlet 质点链 + 关节刚度曲线 + 局部造型约束 + SHAKE 三对角长度约束 + 邻束软分离 + 移动解析碰撞体** 驱动这些合成骨链。
3. 物理默认按发链分片交给多个 **Web Worker** 并行求解；Worker 回传每根头发骨骼的位置与四元数，主线程写回场景中的骨骼对象，蒙皮和渲染仍由 Three.js 原生 `Skeleton` / SkinnedMesh 完成。
4. 每根链条的“有多硬”由每个头发材质各自的 **5 点刚性曲线**和全局 7 个物理滑杆决定；调好的参数按模型保存在 `viewer.json`。

```
VaM .assetbundle / 旧格式快照
        │  p2c_to_obj.py / assetbundle_to_glb.py
        ▼
头发粒子（strands × pointsPerStrand）+ 材质参数（_Length / _MaxSpread 等）
        │  scripts/p2c_to_glb.py: _build_hair_blob()
        ▼
GLB：
  ├─ 头发发带网格（POSITION / NORMAL / COLOR_0，3 个 root/mid/tip morph）
  ├─ 合成头发骨链（skin joints，名字 hairXX_cNNN_bK）
  ├─ 节点 extras.mbHair { bonesPerChain, chains[{system,chain,bones,joints}] }
  └─ 每个顶点 JOINTS_0 / WEIGHTS_0 绑定到所属链的两根骨骼
        │
        ▼
web/js/viewer.js: setupHairSystem()
  ├─ 记录静止头部/身体骨骼基准、碰撞体、发链静止数据
  ├─ 选择主线程 runLocalHair() 或 startHairWorkers()
  └─ 每帧 updateHairPhysics(dt)
        │  提交 qd / 头部位置 / 碰撞体 / 参数 / 曲线
        ▼
web/js/hair-solver.js（由 hair-worker.js × N 或主线程 runLocalHair 调用）
        │  snap: pts[n×3] + quats[n×4]
        ▼
applyHairSnapshot() 写回 ch.cur + bone.position/quaternion
        │
        ▼
Three.js Skeleton → hair 蒙皮 → 渲染
```

---

## 2. 代码地图与职责

| 区域 | 文件 / 函数 | 说明 |
| --- | --- | --- |
| 导入参数 | `web/js/app.js` 设置弹窗；`src/ModelBrowser/AppSettings.cs`；`src/ModelBrowser/Services/ConverterRunner.cs` | 头发细分密度、采样点数、发丝宽度、最多骨链数、每链骨骼数；作为转换命令行参数 |
| 几何/骨骼生成 | `scripts/p2c_to_glb.py`：`_build_hair_blob()`、`_cluster_chains()`、`_resample_chain_joints()`、`build_hair_arrays()` | 发丝展开、发带宽度、发尾收拢 morph、按发根聚类生成合成骨链与权重 |
| 旧格式拆包 | `scripts/p2c_to_obj.py`、`scripts/assetbundle_to_glb.py` | 从 VaM 快照/AssetBundle 读取头发粒子、材质和网格；最终交给 `p2c_to_glb.py` 导出 |
| 查看页初始化 | `web/js/viewer.js`：`setupHairSystem()`、`buildHairColliders()`、`setupHairBoneDriver()` | 读取 `extras.mbHair`；建立 `hairSystem`、碰撞体、骨骼对象映射和 Worker 驱动 |
| 共享求解器 | `web/js/hair-solver.js`：`MBHairSolver.create()`、`stepAll()`、`stepChain()`、`buildSnapshot()` | 每个实例独立持有 TypedArray 状态；单线程和 Worker 共用 |
| 求解器入口 | `web/js/viewer.js`：`runLocalHair()`；`web/js/hair-worker.js`：`onmessage` | 前者用于同步重置和主线程回退，后者只处理消息和缓冲回收 |
| Worker 调度/写回 | `web/js/viewer.js`：`startHairWorkers()`、`postHairToWorkers()`、`onHairWorkerMessage()`、`applyHairSnapshot()` | 分片、单批在途、缓冲回收、写回骨骼；失败回退主线程 |
| 每帧驱动 | `web/js/viewer.js`：`tick()` → `updateHairPhysics(dt)` | 缩略图跳过；物理关闭时走 `resetHairToHead()`；其余按 Worker/主线程分支 |
| 姿态/头部跟随 | `web/js/viewer.js`：`updateHairFrame()`、`resetHairToHead()`、`applyHairSnapshot()` | 计算头部位移/旋转 `qd`、更新碰撞体端点和骨骼；把发链点写回骨骼 |
| UI 参数 | `web/viewer.html` 的 `#hpRow` / `#hpMore` 等；`web/js/viewer.js` 的 `syncHairCfgUi()`、`createHairCurveBlock()`、`bindHairCfgUi()` | 全局 7 项滑杆、7 个刚性滑杆、物理线程下拉、每个头发材质的 5 点曲线编辑 |
| 参数持久化 | `web/js/viewer.js`：`flushViewerCfg()`、`normalizeHairCfg()`；`src/ModelBrowser/Services/HairConfig.cs`；`ViewerStateStore.cs` | 每个模型的 `viewer.json.hair`；后端清洗范围；复制/粘贴头发参数 |
| 发布 | `publish.ps1` / `web/` | 同源 `/js/hair-worker.js` 和 `/js/hair-solver.js` 均须可见，`viewer.html` 在 `viewer.js` 之前加载共享脚本 |

---

## 3. 导入阶段：发丝网格与合成骨链

### 3.1 关键参数

这些是**导入/转换参数**（不是查看页实时物理参数）。修改只影响之后重新导入的模型，已有 GLB 的骨链数量不会变化。

| 设置 | 代码字段 | 默认值 | 合法范围（后端） | 作用 |
| --- | --- | --- | --- | --- |
| 头发细分密度 | `HairDensity` | 10 | 1–40 | 每根引导发束展开成多少条发丝/飘带；影响顶点数与发丝密度 |
| 发丝采样点数 | `HairPoints` | 48 | 4–96 | 每根发丝沿长度采样点数；影响网格平滑度与顶点数，不增加骨骼数 |
| 发丝宽度 | `HairWidth` | 0（自动 = 0.45 mm） | 0–5 mm | 发带宽；0 为按源根间距/默认值的自动策略 |
| 每套头发最多骨链数 | `HairChainsMax` | 48 | 8–192 | 每个头发系统聚成几条合成骨链；越大相邻发束越独立 |
| 每链骨骼数 | `HairBonesPerChain` | 12 | 4–32 | 每条合成骨链的关节数；越大弯曲越细腻，同时直接增加发链总关节数 |

转换脚本的默认常量是 `HAIR_BONE_CHAINS_MAX = 48`、`HAIR_BONES_PER_CHAIN = 12`；`ConverterRunner` 总是把后台设置作为 `--hair-chains` / `--hair-bones` 传给 Python，并传 `--hair-density` / `--hair-points`；`--hair-width` 只在大于 0 时传。脚本侧允许的更宽范围是 chains 2–256、bones 2–48，应用设置层收窄为 8–192、4–32。

> 现有模型的实际骨链数由导入时参数 + 模型头发系统数决定，而不是只由“当前设置”决定。截止本文整理时，本机设置是 `hairDensity=12, hairPoints=24, hairWidth=0.4, hairChainsMax=32, hairBonesPerChain=32, viewerHairWorkers=0`；当前数据中模型大致为 3–9 套头发系统、192–512 条发链、6,144–16,384 个发关节（`vamgs sarah elf` 当前 `20261230-191905-8132` 为 9 套 / 432 链 / 13,824 关节、32 骨/链）。这些数字只是本机快照，不是代码常量。

### 3.2 发丝几何（`_build_hair_blob`）

- 输入是 VaM 快照里的 `hair[hi].strands`、`pointsPerStrand`、`particles` 及头发材质参数。
- `_MaxSpread`（VaM HairOpt 的横向扩散）被限制在 **0.03 m** 内（`HAIR_SPREAD_MAX`），避免异常导出把发丝甩成半米光晕。
- `_Length` 是三档重心权重，按头皮三角形重心采样限制发丝长度；全零或 max < **0.03** 的系统按不可见跳过（`HAIR_MIN_LENGTH_FRACTION`）。
- 有头皮三角形时走重心混合分支：每个三角形生成 `round(S × density / 三角形数)` 条发丝，混合相邻引导线；否则单引导线飘带分支。两个分支都在发根处做邻域半径散布（`_guide_root_radii`），避免根聚成黑点。
- 每条发丝是一条双面三角带，`hairPoints` 控制沿长度采样数，宽度随发根间距/`hairWidth` 自动缩放；输出 `COLOR_0` 带发丝颜色亮度变化。
- 每条发带顶点额外写入 **3 个 morph target**（Bernstein 权重分段的发根 / 发中 / 发尾收拢位移）。查看页材质面板的「发根 / 发中 / 发尾」滑条（-100%～+100%，负值扩散、正值收拢）驱动 `morphTargetInfluences[0..2]`，这只影响外观，不参与物理。

### 3.3 合成骨链

- 所有展开后的发丝按**发根位置**用贪心最远点聚类（`_cluster_chains`）分成最多 `hair_chains` 个簇（这里 `hair_chains` 是**每套头发系统**的上限，不是整模型）。
- 每个簇计算一条按**绝对弧长**平均的中心线，覆盖簇内最长发丝，再重采样为 `B = hair_bones` 个关节（`hair%02d_c%03d_b%d`）。
- 每个发带顶点按弧长落在簇中心线的位置，绑定到相邻的 2 个关节（`JOINTS_0/WEIGHTS_0`），因此发根到发尾都由骨链带动；短于 5 cm 的链在运行时被标记为 `micro`，按刚性造型跟随头部。
- 导出时，头发关节追加在身体骨骼（和可选 `__mb_static`）之后，加入 skin 的 `joints`，并给每根发关节写入 `inverseBindMatrices`（当前导出的 IBM 为位置平移的逆转）。它们与身体骨骼一样是**场景根节点下的平铺节点**，不是 `head` 的子节点；查看页依赖这一“local TRS = world TRS”的约定。
- 节点 `extras.mbHair` 结构：

```json
{
  "bonesPerChain": 32,
  "chains": [
    { "system": 0, "chain": 0, "bones": 32, "joints": [[0.01, 1.55, 0.03], "..."] }
  ]
}
```

`setupHairSystem()` 通过节点名 `hair%02d_c%03d_b%d` 查找对应骨骼（同时兼容旧版两位链编号 `hair%02d_c%02d_b%d`）；找不到的关节会留空，但发链求解仍按其静止点运行。没有 `extras.mbHair` 的模型会隐藏「头发物理」面板，不进行头发质点模拟。

---

## 4. 查看页初始化与运行时数据

### 4.1 模型加载顺序（与头发相关的关键点）

`onModelLoaded()` 与头发相关的执行顺序：

1. `setupAnimations(gltf)`：只准备动画/记录初始 POSE，不提前套用。
2. `setupHairSystem(gltf)`：基于模型真正静止姿态建立头发基准、碰撞体、发链和 Worker 驱动；面板和 Worker 只在非缩略图模式启用。
3. `setupSkinPipeline()`：DQS、肘部权重/矫正、扭转辅助骨 `__twist_l/__twist_r`。
4. `applyDeferredInitialPose()`：套用模型初始 POSE/缩略图首个内嵌动作帧。
5. 包围盒/取景（查看页相机）。

> **不要随意把初始 POSE 提前到 `setupHairSystem()` 之前**：第 51 节曾因此导致头发基准把 posed head 当成 rest head，出现头发整体偏移。更改顺序后应做初始 POSE 与手动套用 POSE 的逐关节对照。

### 4.2 `hairSystem` 运行时结构

`window.__MB_HAIR`（仅在 `?debug=hair` 时暴露）大致是：

```js
hairSystem = {
  chains: [{
    rest: Vector3[], cur: Vector3[],
    seg: [{ dir, len }],
    reff: number[][],           // 每关节×每碰撞体的有效半径系数
    system, micro, hang, bundle, // bundle 为运行时邻束分组，不改变骨骼名
    bones: Bone[]                // 对应 Three.js 头发骨节点
  }],
  head, headRestP, headRestQ, invHeadRestQ, qd,
  colliders: [...], animBones: [...], scale,
  clouds: [], cloudFallback, // SDF 预留字段；当前为空
};
```

- 静止基准：`headRestP/Q` 是 setup 时头部骨骼的静止 TRS；`qd = head.quaternion × inv(headRestQ)`，每帧把发链静止点转到当前头部坐标系。身体碰撞体也通过各自的 `dq = bone.quaternion × inv(restQ)` 跟随。
- **当前碰撞体是解析几何**（`buildHairColliders()`），不是网格 SDF：
  - 头部：椭球（head 骨）；
  - 胸/背：椭球（chest 骨）；
  - 腰腹：椭球（`abdomen2` 优先，否则 `abdomen`）；
  - 髋部：椭球（hip 骨）；
  - 颈部：`neck → head` 胶囊；
  - 双侧手臂：`collar → shoulder → forearm → hand` 胶囊 + shoulder 球，半径约 0.042–0.052 m；
  - 所有半径按 `head↔hip` 静止距离 / 0.553 缩放（限制 0.5–2），再加 5 mm 皮面 margin；查看页的 `headRadius/bodyRadius` 滑杆再乘到头部/身体组。
- `buildBodySdf()` / `hairSdfPush()` / `clouds` 代码还在，但 `buildHairColliders()` 当前固定返回 `fit = { clouds: [], samples: [] }`，所以**当前不启用体素 SDF 碰撞**；看到这些函数时不要误以为它是主路径。
- 根关节 0 永远锁定；头部椭球对发根附近关节使用静止深度余量 `restNorm - 0.015`，避免把贴头/埋入的发根弹出头皮；身体椭球/胶囊/球使用完整体积半径。有效半径存放在 `reff`，并随碰撞体一起送给 Worker。

### 4.3 缩略图、嵌入卡片与物理开关

- **缩略图模式**（`?thumb=1`）：仍执行 `setupHairSystem()` 以建立真实静止基准并让头发跟随初始 POSE/首个动作帧；但隐藏面板、不创建 Worker、不跑实时物理步进。缩略图是静态的静止/初始姿态发丝。
- **关系网嵌入卡片**（`?embed=1`）：不是缩略图，仍然初始化并运行头发 Worker 和实时物理；只是隐藏材质/头发参数面板，且不会保存查看配置（`isThumb || isEmbed` 时跳过 `viewer-state` PUT）。
- `hairPhysicsOn` 是查看页内存状态，默认 `true`；勾选框切换后立即 `resetHairToHead()`。**它不写入 `viewer.json`**，重新进入页面/切换模型会回到 true。
- 物理关闭：`updateHairPhysics()` 每帧调用 `resetHairToHead()`；`resetHairToHead()` 只在物理开启时执行碰撞投影，因此关闭时发丝严格保持静止造型随头部刚性移动，`headRadius/bodyRadius/collide` 滑杆不改变造型。
- 切换模型时 `teardownModelForSwitch()` 清空头发状态；`fetchViewerStateFor()` 先重置 `hairCfg` 默认值、再加载该模型 `viewer.json.hair`。

---

## 5. 共享求解器（`web/js/hair-solver.js`）

### 5.1 时间步

- `dt` 上限 0.05 s，最多 6 个等长子步，`h = dt / ceil(dt / (1/120))`（边界有浮点容差）。Worker 的 `pendingDt` 同样限到 0.05 s。
- `samplePose()` 在子步间线性插值头部位置与各碰撞体端点，四元数沿最短弧插值。直接使用新姿态做 `reset`，完成碰撞投影后 `prev.set(cur)`，避免将修正量带入初速度。

### 5.2 每子步流程（`stepAll` / `stepChain`）

先对同一 `bundle` 的发束两两计算软分离：仅比较对应采样点，目标间距取静止间距的 75% 与 `10 mm × scale` 的较小值。只排斥、不吸引，统一读上一步状态，避免先后顺序影响结果。然后对每条发链：

1. **根部锁定与积分**：每关节先计算头部旋转后的静止目标。`micro` 链直接整体跟随；`lockM[j]`（曲线达到 100%）的关节直接贴到静止目标并清零速度；其余自由关节做 Verlet：
   - 位移 = `(cur - prev) * keep + 分离位移`，限速 `HAIR_MAX_STEP * scale / HAIR_STEP`；
   - `keep = exp(-(0.45 + 2.1 * air) * weight * h) * h / 上一步时长`，避免帧率变化导致速度突变；
   - `prev = cur`，`v.y -= gAcc * h²`，`cur += v`；
   - `gAcc = 9.81 * gravity * scale`。
2. **链内摩擦**：用前后相邻关节的速度差做对称平滑。锁定点贡献头部实际运动速度；整条链同速平移时不引入额外阻力。平滑强度随子步时长换算。
3. **全局造型驱动**：`skProf` 来自 5 点 PCHIP 插值；`k = min(1, sk / (0.6 + 0.4*swing))`，`alpha = 1 - exp(-22*k*h²/HAIR_STEP)`，超过 80% 后叠加双 smoothstep。0% 无全局造型驱动，100% 硬锁。没有按材质索引暗加的刚度下限或重力减免。
4. **局部造型与抗折**：`transport()` 沿当前发束传递方向和绕轴旋转，`solveBending()` 用父段坐标系预测下一段切线，把误差按逆质量与段长分散到相邻三个点。抗折针对偏离原始卷曲的程度，不把原有卷曲本身当成折角。单次修正上限为较短相邻段长的 30%。
5. **3 轮约束**：先用包围盒排除远处碰撞体，再投影非锁定点，最后用 `solveLengths()` 线性化 SHAKE（三对角，最多 12 次扫描，误差阈值 `2e-4`）。锁定点逆质量为 0。
6. **最终碰撞与速度**：最后再投影一次。椭球法线取曲面梯度；球和椭球跟踪表面点的平移和旋转，胶囊按轴向参数混合两端速度。相对表面做库仑摩擦和法向回弹，再加回表面速度并编码到 `prev`。

核心常量（物理参数只在 `hair-solver.js` 定义）：

| 常量 | 值 | 含义 |
| --- | --- | --- |
| `HAIR_STEP` / `HAIR_MAX_SUBSTEPS` | `1/120` / `6` | 参考子步长 / 每帧最多子步 |
| `HAIR_G` | `9.81` | 重力基准 |
| `HAIR_ANG_RATE` | `22` | 关节驱动速率 |
| `HAIR_MAX_STEP` | `0.12` m | 参考子步最大质点位移（随时长与模型 `scale` 换算） |
| `HAIR_CONTACT_MU` | `0.55` | 接触库仑摩擦 |
| `HAIR_BEND_RATE` | `32` | 弯曲约束速率 |
| `HAIR_BEND_BASE` | `0.06` | 自由发束弱永久弯曲记忆 |
| `HAIR_KINK_ERROR` / `HAIR_KINK_RANGE` | `0.55` / `0.45` | 预测与实际单位切线的弦长误差门槛 / 过渡范围 |
| `HAIR_CURVE_N` | `5` | 刚性曲线控制点数 |
| `HAIR_SPREAD_MAX`（Python） | `0.03` m | 导入时 `_MaxSpread` 上限 |

> 方法参考：[AMD TressFX 局部与全局造型约束](https://gpuopen.com/download/TressFX5.0_DeveloperGuide.pdf)、[Discrete Elastic Rods 的平行传输](https://doi.org/10.1145/1360612.1360662)。这里是针对已有合成骨链的轻量实现，不依赖外部运行库，也不求解独立扭转自由度。

### 5.3 把质点结果变成骨骼

- **Worker 路径**：Worker 在 `snap` 中直接给出 `pts`（n×3）和 `quats`（n×4，局部骨朝向）。`applyHairSnapshot()` 把 `pts` 写入 `ch.cur`，并调用 `bone.position.copy(cur[j])`、`bone.quaternion.copy(quat)`。
- **主线程路径**：`runLocalHair()` 复用同一 `buildSnapshot()` 与 `applyHairSnapshot()`。骨骼旋转从 `qd` 开始，沿链逐段传递并对齐当前切线，末关节继承上一段；刚性段直接用 `qd`，保留绕发束轴的转动。物理关闭时跳过求解，所有骨骼均直接使用 `qd`。
- 这里的骨骼是场景根节点下的平铺节点（local = world），头发骨链不挂在 `head` 子节点；所以每帧直接写 `position/quaternion` 即可。**不要重设父子关系或把这些骨移出场景图，除非同时重做矩阵/蒙皮更新路径。**
- 头发的蒙皮在 `dqs-skinning.js` 中被排除在 DQS 之外（头发保持标准 LBS）；每个发带顶点只有 2 根所属链关节权重。

---

## 6. Worker 并行方案

### 6.1 线程数与分片

- 线程数优先级：URL `?hairworker=0`（禁用 Worker，主线程） > URL `?hairworkers=N`（调试指定） > `AppSettings.ViewerHairWorkers`（0=自动） > 自动公式 `min(6, max(2, round(hardwareConcurrency/2)))`。
- 仅当存在发链、`Worker` 可用、**发链数 ≥ 8 且总关节数 ≥ 240** 时创建 Worker；否则直接主线程。
- `bundleChains()` 将同系统、同采样数、发根距种子不超过 `45 mm × scale` 的普通链按最近距离组成最多 4 条的小组。运行时数组按组重排，不改骨骼绑定。按关节数平衡分片，**绝不拆组**；实际线程数可能低于指定值。
- 每个 Worker 只接收一次初始化：该切片链的 `rest / segLen / segDir / reff / bundle`、`headRestP`、`scale`、`nCols`、`start/end`。初始化完成后回 `ready`。
- 查看页「物理线程」下拉修改后立即 `startHairWorkers()` 重建，并在物理开启时重置发型；线程设置写回应用设置 `settings.json` 的 `viewerHairWorkers`，`localStorage.mb_hair_workers` 仅作首帧前缓存。
- 本机当前 24 逻辑处理器，自动值为 6；UI 选项上限 `min(32, max(8, hardwareConcurrency, 设置值))`，后端允许 0–64。

### 6.2 消息协议（`viewer.js` ↔ `hair-worker.js`）

| 方向 | 消息 | 关键字段 / 作用 |
| --- | --- | --- |
| 主 → Worker | `init` | `scale,nCols,start,end,headRestP,chains[{n,system,micro,rest,segLen,segDir,reff,bundle}]`；只发一次 |
| 主 → Worker | `frame` / `reset` | `seq,dt,hpx/hpy/hpz,qdx/qdy/qdz/qdw,cols,headRad,bodyRad,cfg,curves`；每帧 |
| Worker → 主 | `ready` | 本 Worker 切片初始化完成 |
| Worker → 主 | `snap` | `seq,start,end,pts (Float64Array n×3),quats (Float64Array n×4)`，两个 ArrayBuffer 走 transfer |
| 主 → Worker | `recycle` | 主线程使用完 `pts/quats` 后把两个 buffer transfer 回发送 Worker；Worker 池最多存 2 组 |
| Worker → 主 | `error` | 计算异常堆栈，主线程走回退 |

`cols` 是每帧的碰撞体打包数组（`Float64Array`，每个碰撞体 20 个数）：`kind(0 球/1 胶囊/2 椭球), grp(1=head), r, rx, ry, rz, pa[3], pb[3], dq[4], invDq[4]`。`cfg` 是 `{gravity,weight,air,swing,collide}`，`curves` 是 `{系统索引: [5个控制点]}`。

### 6.3 调度与回压

- 同一时刻只允许**一批在途**：`postHairToWorkers` 设 `inFlight=true`、`inFlightSeq=seq`、`acksLeft=workers.length`。
- 在途期间新帧不排队，只把 `dt` 累加到 `pendingDt`（上限 0.05 s）；收到所有 Worker 的 `snap` 且 `seq` 匹配后，`inFlight=false`，下一帧把累计 dt 一次发下去。
- `reset` 优先于普通 `frame`：物理重置/姿态切换后会设置 `pendingReset`；如果当前有在途批次，等本批完成再发 `reset`，否则立刻发。
- Worker 启动期间（`allowed && !ready && !failed`）：`updateHairPhysics()` 直接返回，发型保持在 setup/reset 时的静止姿态；就绪后先补发 `reset` 再开始 frame。
- Worker 失败（`onerror`、`error` 消息、`postMessage` 抛错）：`hairWorkerFail()` 终止全部 Worker、`failed=true`、回退主线程，并 `resetHairToHead()`。
- 清理/切换模型：`clearHairSystem()` → `stopHairWorkers()` 终止并清空状态。

### 6.4 数值等价性约束

Worker 和主线程运行同一份 TypedArray 求解代码。维护时需要注意：

- 组内软分离依赖完整分组，不能按任意链边界切片。姿态与输入时间序列相同时，分片不应影响结果。
- Worker 的 `qrotate()` 特意复制 Three.js `Vector3.applyQuaternion` 的运算顺序与非单位四元数缩放行为；不要随意换成自己写的旋转公式。
- `skProf` 用 `Float32Array`；`ensureCurves()` 用 JSON 签名检测曲线变化并失效曲线缓存。
- `solveLengths()` 的退化分支只用头部旋转后的 `segDir` 代替未定义方向，残差仍按真实段长计算。
- Worker 返回的是**局部骨四元数**（由关节当前方向相对静止方向算得）；主线程不要重复推导。
- 只做多线程、不要把头发骨移出场景图或另写 `Skeleton.update()`：第 38.2 节记录过一次直接写 `boneMatrices` 的失败尝试，因 `setupSkinPipeline()` 后来追加的 `__twist_r/__twist_l` 前臂辅助骨矩阵恒为 0，导致前臂包皮拉伸成尖锥，已整体回退。

---

## 7. 参数、UI 与持久化

### 7.1 每个模型的头发参数（`viewer.json.hair`）

结构与 `HairConfig` 对应（JSON 使用小驼峰字段名）：

```json
{
  "hair": {
    "gravity": 1.0,
    "weight": 1.0,
    "air": 1.0,
    "swing": 1.0,
    "collide": 0,
    "headRadius": 1.0,
    "bodyRadius": 1.0,
    "curves": {
      "0": [100, 64.2, 52.6, 27.8, 11.6],
      "1": [97.8, 76.6, 65, 51.8, 37.2]
    }
  }
}
```

| 参数 | 默认 | 当前作用 |
| --- | --- | --- |
| `gravity` | 1 | 重力倍率；`gAcc = 9.81 * gravity * scale` |
| `weight` | 1 | 惯性/阻尼倍率；同时进入速度阻尼和链内摩擦 |
| `air` | 1 | 空气阻力倍率；影响 `keep` 与链内摩擦 |
| `swing` | 1 | 关节刚度驱动的时间尺度 `driveScale = 1/(0.6+0.4*swing)`（越大越松、刘海摆幅越大） |
| `collide` | 0 | 接触回弹百分比；`bounce = min(1, 0.3*(collide/100)^2)`；0 为完全吸能垂落 |
| `headRadius` / `bodyRadius` | 1 | 头部 / 身体碰撞体半径倍率（下限 0.2） |
| `curves[system]` | 默认 `[12, 8.5, 5, 2.5, 0]` | 该头发系统沿发根→25%→50%→75%→发尾的刚性（0–100%），PCHIP 单调插值；曲线值 ≥ 99.9% 的关节为**硬锁定**（`lockM=1`） |

查看页 UI：

- 右侧「光照 / 材质」面板里的「头发物理」行只在存在 `mbHair` 时显示；勾选/取消对应 `hairPhysicsOn`。
- 「参数 ▾」展开 `#hpMore`：`gravity / weight / air / collide / headRadius / bodyRadius / swing` 七项滑杆，每项右侧有 `×2` 扩大上限按钮（上限保存在浏览器 `localStorage.mb_hair_slider_max`，与模型参数分开），以及「物理线程」下拉和「恢复默认」。
- 每个头发材质（名字 `^hair`）的「调」编辑器中还有 5 点刚性曲线编辑器，拖动控制点修改 `curves[system]`；控制点 100% 为硬锁，低于 100% 为弹簧驱动。面板实时保存：`scheduleSave()` 250 ms 去抖后 `PUT /api/models/<id>/viewer-state`；`pagehide` 时 flush；缩略图/嵌入模式不保存。
- 后端 `HairConfig.Normalize()` 会去掉非法曲线键/长度不为 5 的曲线，并把数值夹到允许范围（`gravity/air/swing` ≥0，`weight` ≥0.1，`headRadius/bodyRadius` ≥0.2，各值最多保留 3 位小数；默认回落 1/1/0 等）。
- 主界面模型卡片的「复制/粘贴」会把 `hair` 参数一起复制；粘贴时全局 7 项替换，`curves` 按头发材质名 `hairNN...` 匹配到目标系统索引，目标不存在的曲线跳过并提示（`ViewerStateStore.PasteHair`）。目标模型没有头发则整个头发配置跳过。

> 注意：当前数据中的很多模型已经在 `viewer.json` 保存了高刚性曲线（不少为 100% 或接近 100%），这些模型不会再使用 `HAIR_CURVE_DEFAULT`；排查“默认外观/默认手感”时应先看该模型的 `viewer.json.hair`。

### 7.2 导入设置 vs 运行参数

- `settings.json` 的 `HairDensity/HairPoints/HairWidth/HairChainsMax/HairBonesPerChain`：只影响导入/重导入时的 GLB 生成；已有模型重新打开不会变。
- `settings.json` 的 `ViewerHairWorkers`：查看页 Worker 线程数机器级偏好，0=自动。
- `viewer.json.hair`：每个模型运行时物理参数，可在查看页直接调整并即时生效，不需要重导入。
- 当前渲染/几何 morph 滑条（发根/发中/发尾）仍在 `materials.json` 的材质覆盖里，不是物理参数。

---

## 8. 调试、诊断与验证

### 8.1 URL 开关与全局接口

| 开关 / 接口 | 作用 |
| --- | --- |
| `?debug=hair` | 暴露 `window.__MB_HAIR`（`hairSystem`） |
| `?hairworker=0` | 禁用 Worker，强制主线程 `runLocalHair()`（回退基线） |
| `?hairworkers=N` | 调试指定 Worker 数；优先于用户设置/自动 |
| `?hairfreeze=1` | `tick()` 跳过每帧 `updateHairPhysics()`，适合冻结物理做确定性检查；手动 `window.__MB_HAIR_STEP(dt)` 仍可步进 |
| `window.__MB_HAIR_STEP(dt)` | 直接调用一次 `updateHairPhysics(dt)`（注意 Worker 模式下是异步发帧，不是同步等待） |
| `window.__MB_HAIR_WORKER_INFO()` | 返回 `{available,allowed,mode,workers,ready,failed,error,totalJoints,framesSent,framesApplied,readyMs,lastFrameMs}` |
| `window.__MB_FPS` / HUD 帧率 | 查看页每 0.5 s 统计的实际渲染帧率 |
| `?dqs=0` | 关闭 DQS（不是头发专属，但可用于排除皮肤/材质瓶颈） |

Worker 未就绪时 `mode='starting'`；Worker 运行中 `framesSent` 与 `framesApplied` 会增长（`framesApplied` 是所有 Worker 快照累计，通常 ≥ framesSent）。外部脚本若要同步读取 `ch.cur`，应使用 `?hairfreeze=1` + 手动步进/等待 `framesApplied`，或直接用 `?hairworker=0` 做确定性主线程对照。

### 8.2 建议的验证流程（改头发代码时）

1. 在隔离数据目录启动（`ModelBrowser.exe --data=<临时目录>`），用真实模型或导入测试模型；不要拿 `publish\data` 做破坏性测试。
2. 打开 `/view/<id>?debug=hair&hairfreeze=1&hairworker=0`，用 `__MB_HAIR_STEP(1/60)` 做固定步长基准；再开默认 Worker 模式，比较相同步数后的关节坐标/四元数、`framesApplied`、`__MB_HAIR_WORKER_INFO()` 和控制台错误。
3. 快速检查项：
   - Worker 正常进入 `mode='worker'` 且无 `error`；
   - 关闭/打开「头发物理」：关闭后发束随头部刚性、碰撞半径滑杆不再改变造型；重新打开再缩小半径应出现变化；
   - 手动套用 POSE、恢复原始姿态、设为初始 POSE 再重新加载：头发不偏离头部；
   - 切换模型后再切回：Worker 重建、`framesApplied` 增长、`__twist_r/__twist_l` 辅助骨矩阵非零（手臂不扭曲）；
   - `?thumb=1` 能置 `window.__THUMB_READY`（注意是 `__THUMB_READY`，不是 `__MB_...`）；缩略图只做静止/初始姿态跟随，不创建 Worker。
4. 确认发布目录同步了 `viewer.html`、`viewer.js`、`hair-solver.js` 和 `hair-worker.js`。只改 `web` 可发布前端，不需要重导模型。
5. 在仓库根目录执行 `node tests/hair_physics_selftest.js`（Node 18+，无需 npm 安装），可追加一个或多个含 `mbHair` 且达到多线程门槛的 GLB 路径。测试覆盖刚性跟随、可变步长、发尾回落、邻束分离、三类移动碰撞体、分片与单线程结果、关闭物理和缩略图初始化。只读取 GLB 的 JSON 块，用 Node 工作线程测试消息协议，不替代浏览器画面和帧率验收。

---

## 9. 性能现状与已知瓶颈（接手优先看）

### 9.1 当前性能瓶颈在主线程，不在物理求解线程

对 `vamgs sarah elf` 的一次历史隔离诊断（旧导入参数下为 576 条发链 / 18,432 根发关节、2474×1363 视口）：

- 主线程 `TaskDuration` 占实际耗时 **99.9%**；CPU Profile 中 `updateMatrixWorld`（含 Three.js 场景矩阵更新）约占 69.6% inclusive，`renderer.render` 约 64%，`applyHairSnapshot` 自身约 13.2%（含 Worker 消息处理约 25%）。
- 对照：默认 Worker 约 74 FPS；`hairfreeze=1` 约 110 FPS（冻结物理后仍不满，因为 1.8 万骨骼仍参与场景矩阵/Skeleton 更新）；主线程物理约 13.5 FPS；Worker 从 6 增到 12 反而降到约 63 FPS，单 Worker 该轮约 98 FPS。
- 结论：Worker 已经把求解移出主线程，但每帧主线程仍要：写回所有发链的 `cur`/骨位置/四元数、为所有头发骨骼更新 `matrixWorld`、执行 Three.js `Skeleton.update()`，以及每帧向每个 Worker 拷贝碰撞体/参数/快照。**盲目增加物理线程不会改善，甚至会因更多快照写回而更慢。**
- 降低发骨头数的直接办法：重新导入时降低 `hairBonesPerChain`（例如 32→12–16）或 `hairChainsMax`（例如 64→48）；代价是发束弯曲细腻度和相邻发束独立性下降。这是目前验证过的最直接路线，不改运行时代码。

> 以上数字是旧配置/特定模型/隔离视口的案例，当前模型可能已使用不同骨数；用相同方法复测时以 `__MB_HAIR_WORKER_INFO().totalJoints`、CPU Profile 和帧统计为准。

### 9.2 已验证失败/回退的优化方向

- **把头发骨移出场景图，覆盖 `Skeleton.update()` 只更新身体骨，Worker 直接写 `boneMatrices`**：曾导致前臂蒙皮严重拉伸。原因：`setupSkinPipeline()` 在建头发驱动之后才追加扭转辅助骨 `__twist_l/__twist_r`，自写 skeleton 更新漏掉它们。已经整体回退；新人若要重做，必须包含所有 `skeleton.bones`（含扭转辅助骨）、DQS/反射壳/蒙皮矩阵的完整状态，并做手臂与头发回归。
- **GPU 生成发丝（Hair Mesh / 体积壳）**：当前未采用。现有发丝是蒙皮飘带，若改 GPU 生成，需要重写发丝导出、蒙皮、morph、PBR/透明材质；历史加载实测中发丝几何/下载/解析只占小部分，主要成本另有着色器与贴图。属于独立架构阶段，不是当前热修方向。

### 9.3 当前边界/未完成事项

- 物理异步一批在途：主线程看到的 `ch.cur` 是上一批 Worker 结果，低帧率/卡顿时可能有 1 批延迟；Worker 启动前头发为 setup/reset 的静止造型。
- 身体碰撞使用椭球、胶囊和肩部球体。发束软分离只覆盖同组、相同采样序号的点，不处理跨组接触、单链自碰撞或连续线段碰撞；没有地面/衣服网格 SDF。
- 没有把头发瞬时物理状态纳入 POSE/模型状态保存：POSE 保存的是身体骨骼姿态，发丝在切换/重置/重载时从静止造型重建并回到物理；因此“套用 POSE 后发丝姿态”由模拟时间决定，不完全可复现。
- `prev`、`lockM`、`skProf` 和三对角缓存属于求解器实例，不在查看页 `ch.cur` 快照中。`hang` 仅为元数据；`clouds/SDF` 未启用。

---

## 10. 快速交接清单

1. **先看现有模型是什么状态**：读目标模型的 `viewer.json.hair`（曲线是否已调到 100%）、GLB 的 `extras.mbHair` 统计（系统数/链数/关节数/每链骨骼数）、`settings.json` 的导入参数和 `viewerHairWorkers`。
2. **只改外观手感**：调查看页 `viewer.json.hair` 或材质面板，不要重导；改默认曲线只影响没有保存曲线的新/重置模型。
3. **要减少主线程开销**：优先降低导入时的 `HairBonesPerChain`/`HairChainsMax` 并重导；评估再改运行时写回架构。
4. **要改物理公式**：修改 `web/js/hair-solver.js`，执行 `node tests/hair_physics_selftest.js`，有条件时加入实际模型路径。
5. **要改碰撞体**：`buildHairColliders()` 的解析几何 + `reff` 语义；同时同步 `packHairCols()` 的 20 数布局和 Worker `collidePoint()`。不要把已停用的 SDF 路径误当成当前碰撞实现。
6. **要改 UI/持久化**：`viewer.html`、`viewer.js`（`syncHairCfgUi`/`createHairCurveBlock`/`flushViewerCfg`）、`HairConfig.cs`、`ViewerStateStore.cs` 四处一起核对。
7. **要提交前**：确认发布目录前端已同步；分别对 `viewer.js`、`hair-worker.js` 和 `hair-solver.js` 运行 `node --check`，并在隔离数据里验证 Worker 正常、主线程回退、开关/重置/POSE/切模型流程。

---

### 历史文档索引

- [`开发设计文档.md`](开发设计文档.md) §38：Worker 并行首版、失败回退、等价性/性能数据、已知局限
- §39：物理线程数用户设置与 HUD 帧率
- §46：加载优化与头发物理关闭语义
- §51：初始 POSE 与头发基准偏移修复
- §53：无头缩略图头发跟随修复与耗时优化
- [`README.md`](README.md)：设置项说明、头发物理滑杆/曲线的使用说明
