---
title: 【Unity】物理系统
toc: true
categories:
  - 技术笔记
  - Unity
cover: /img/covers/gen/Unity-物理系统.png
date: 2025-06-05
updated: 2026-12-16
tags:
  - Unity
  - 物理
  - PhysX
  - 碰撞检测
  - NavMesh
  - 性能优化
description: 系统梳理 Unity 3D 物理引擎（PhysX）与导航系统工程实践：FixedUpdate 固定步进与螺旋死亡防护、刚体/碰撞体触发矩阵与四类 CCD 防穿透机制、Layer 碰撞矩阵与零 GC 物理查询优化，以及 NavMesh 导航网格与动态障碍（NavMeshObstacle Carve）实战。
---

本文从引擎工程实践视角梳理 Unity 3D 物理系统（底层为 NVIDIA PhysX）与导航寻路的核心机制与性能避坑要点，共分为四个章节：**PhysX 物理管线与 `FixedUpdate` 固定步进机制**、**刚体/碰撞体触发规则与四类防穿透机制（CCD）**、**物理性能优化实战（碰撞矩阵、`NonAlloc` 与刚体休眠）**、**NavMesh 导航网格与动态障碍（`NavMeshObstacle`）实战**。

---

## 第 1 章：PhysX 物理管线与 `FixedUpdate` 固定步进机制

### 1.1 PhysX 单次物理步进内部阶段

Unity 的每一次物理模拟（`Physics.Simulate`）都在引擎 C++ 层的 PhysX 管线中按固定顺序推进，分为五个核心步骤：

![PhysX 物理单步管线与 FixedUpdate 时间累加器机制](/img/posts/phys-ch1-fixedupdate-pipeline.svg)

1. **Broad-Phase（宽相粗筛）**：利用空间加速树（如 Multi-Box Pruning / AABB Tree）快速筛出包围盒（AABB）发生重叠的潜在碰撞对，并在此阶段直接根据 **Layer Collision Matrix** 剔除不需要交互的层级组合。
2. **Narrow-Phase（窄相精确检测）**：仅对粗筛通过的候选碰撞对执行精确几何相交计算（如球体-胶囊体、OBB-OBB、GJK/SAT），产出具体的接触点、穿透深度与碰撞法线。
3. **Constraint Solver（约束求解器）**：综合刚体质量、弹力、摩擦力与各类关节（Joint）约束，迭代计算冲量并修正速度，消除刚体之间的非法穿透。
4. **Integrate（数值积分）**：依据求解后的线速度与角速度更新每个刚体的位姿，并将最终变换同步写回 Unity 的 `Transform`。
5. **Callbacks（脚本回调派发）**：向 C# 业务层依次派发 `OnTriggerEnter/Stay/Exit` 与 `OnCollisionEnter/Stay/Exit` 事件。

---

### 1.2 固定步长、插值防抖与“螺旋死亡”防护

为什么物理逻辑必须写在 `FixedUpdate()` 而不是 `Update()` 中？因为渲染帧率随画面复杂度剧烈波动（从 30 FPS 到 120 FPS 不等），如果物理积分直接使用变长的 `Time.deltaTime`，重力加速度曲线、弹跳高度与约束稳定性在不同设备上会完全失控。

Unity 采用**时间累加器（Time Accumulator）**把物理步长锁定在 **`Fixed Timestep`（默认 `0.02s` 即 50Hz）**：
- **插值防抖（Interpolation）**：当显示器跑在 60 FPS 或 120 FPS 而物理只跑 50 FPS 时，某些渲染帧会执行 0 次 `FixedUpdate`，相机紧跟该刚体移动时会出现肉眼可见的微抖动。此时应对主角或被跟拍的刚体开启 **`Rigidbody.interpolation = RigidbodyInterpolation.Interpolate`**（根据上一物理帧与当前物理帧位姿做平滑插值，仅引入 1 物理帧极微延迟，彻底消除画面抖动）。
- **螺旋死亡（Spiral of Death）与熔断上限**：如果场景突然卡顿导致单渲染帧耗时 120ms，下一帧时间累加器会试图连续执行 6 次 `FixedUpdate` 来追赶进度；连跑 6 次物理又让这一帧拖慢到 180ms，导致下一帧要追 9 次，最终游戏彻底卡死。Project Settings → Time 中的 **`Maximum Allowed Timestep`（默认 0.333s）**就是用来熔断追赶上限的——在动作或竞速手游中，建议将其调小至 `0.05s ~ 0.1s`（单渲染帧最多追 2～5 步物理），宁可瞬间变慢也不发生卡顿雪崩。

---

## 第 2 章：刚体/碰撞体触发规则与四类防穿透机制（CCD）

### 2.1 三类碰撞体与触发条件矩阵

在 PhysX 视角下，挂载了 `Collider` 的物体按 `Rigidbody` 状态分为三类：**静态碰撞体（无 Rigidbody）**、**动态刚体（Dynamic Rigidbody）**、**运动学刚体（Kinematic Rigidbody，`isKinematic = true`）**。

- **`OnCollision` 触发条件**：双方均未勾选 `IsTrigger`，且**至少一方拥有非运动学（Dynamic）刚体**。
- **`OnTrigger` 触发条件**：至少一方勾选 `IsTrigger`，且**至少一方拥有刚体（Dynamic 或 Kinematic 均可）**。
- **经典性能大坑——严禁移动静态碰撞体**：如果把一扇来回滑动的门、升降平台只挂 `BoxCollider` 而不挂 `Rigidbody`（`isKinematic = true`），每帧修改它的 `transform.position` 时，PhysX 会认为整个场景的静态空间加速树失效并触发昂贵的重建！**任何会移动的碰撞体都必须挂载 `Rigidbody`（不需要受力模拟就勾选 `isKinematic = true`）**。

---

### 2.2 隧道效应（穿透）与四种 `CollisionDetectionMode`

当物体高速运动时，离散物理步进每帧按 `newPos = oldPos + velocity * fixedDeltaTime` 直接跳变位置。若墙体厚度为 `0.2m` 而子弹单步移动 `2.0m`，子弹会直接从墙体一侧瞬移到另一侧，这就是**隧道效应（Tunneling）**：

![高速穿透与四类碰撞检测模式对比](/img/posts/phys-ch2-collider-ccd.svg)

Unity 在 `Rigidbody.collisionDetectionMode` 中提供了四种模式：

| 检测模式 | 底层机制 | 性能开销 | 适用场景 |
| :--- | :--- | :---: | :--- |
| **`Discrete`**（默认） | 仅检测当前步进瞬间的几何重叠 | 最低 | 90% 以上的普通低速物体 |
| **`Continuous`** | 仅对**静态碰撞体**执行轨迹扫掠（Sweep） | 中高 | 高速刚体撞击静态墙壁/地面 |
| **`Continuous Dynamic`** | 对静态碰撞体与动态刚体同时执行扫掠 | 最高 | 高速刚体撞击高速移动的目标 |
| **`Continuous Speculative`** | 按速度预测性扩大 AABB，提前生成接触约束 | 中（性价比高） | Unity 2018+ 推荐，同时兼顾旋转与平动防穿透 |

- **超高速子弹的最佳实践——帧间步进射线**：
  对于射速极快的子弹、激光或箭矢，完全不必挂载昂贵的 `Rigidbody` + CCD，而是直接在脚本中记录上一帧位置到当前帧位移，用 **`Physics.Raycast`** 检测整条线段是否命中目标：

```csharp
public class BulletMover : MonoBehaviour
{
    public float speed = 80f;
    public LayerMask hitLayerMask;

    private void Update()
    {
        float stepDistance = speed * Time.deltaTime;
        // 用本帧实际位移作为射线长度，彻底杜绝穿墙，且零刚体开销
        if (Physics.Raycast(transform.position, transform.forward, out RaycastHit hit,
                stepDistance, hitLayerMask, QueryTriggerInteraction.Ignore))
        {
            transform.position = hit.point;
            OnHitTarget(hit);
            return;
        }
        transform.position += transform.forward * stepDistance;
    }

    private void OnHitTarget(RaycastHit hit) { /* 扣血、生成受击特效并回收子弹 */ }
}
```

---

## 第 3 章：物理性能优化实战

当中重度手游同屏出现上百个角色、技能判定框与环境道具时，物理主线程耗时（`Physics.Processing`）很容易突破单帧预算。工程优化核心抓四点：

![Unity 物理性能优化四板斧](/img/posts/phys-ch3-optimization.svg)

1. **按几何计算代价选型碰撞体**：
   底层窄相检测代价严格递增：
   $$\text{Sphere} < \text{Capsule} < \text{Box} \ll \text{Convex MeshCollider} \ll \text{Non-Convex MeshCollider}$$
   复杂建筑、车辆或地形道具，应尽量用多个基础 `BoxCollider` / `CapsuleCollider` 拼装成复合碰撞体（Compound Collider）；`MeshCollider` 仅用于必要的低模静态地形，绝不能直接把几万面的美术渲染网格拖进 `MeshCollider`。
2. **精细化配置 Layer Collision Matrix**：
   在 `Project Settings → Physics` 底部勾选碰撞层级矩阵。把角色、敌军、子弹、拾取物、空气墙拆分到独立 Layer，取消所有无需交互的交叉项（例如 `Bullet × Bullet`、`Trigger × Env`），能直接在 Broad-Phase 源头砍掉 70% 以上的无效碰撞对。
3. **全面采用 `NonAlloc` 与 `RaycastCommand`**：
   - 将 `Physics.RaycastAll`、`Physics.OverlapSphere` 替换为零 GC 的 **`Physics.RaycastNonAlloc`** / **`Physics.OverlapSphereNonAlloc`**；
   - 每次查询都必须显式传入精确的 `layerMask`、合理的 `maxDistance`（切忌默认 `Mathf.Infinity` 穿透全图），以及在不需检测触发器时传入 **`QueryTriggerInteraction.Ignore`**；
   - 当同屏需要每帧发射数百条 AI 视线检测射线时，使用基于 C# Job System 多线程并行的 **`RaycastCommand.ScheduleBatch`**，将物理查询移出主线程。
4. **善用刚体休眠（Sleeping）并警惕 `autoSyncTransforms`**：
   - PhysX 会自动让速度低于阈值的静止刚体进入休眠状态（零求解开销）。切忌在 `FixedUpdate()` 里无脑每帧赋值 `rb.velocity = Vector3.zero` 或 `rb.MovePosition(currentPos)`，这会强行把休眠刚体重新唤醒。
   - 保持 `Physics.autoSyncTransforms = false`（Unity 新版本默认关闭）。否则一旦你在脚本里修改了某个物体的 `Transform` 后立刻执行一次 `Physics.Raycast`，引擎会被迫把全场景所有脏 Transform 同步给 PhysX；仅在确实需要“改完坐标立刻被射线打到”的极少数逻辑前，手动调用一次 `Physics.SyncTransforms()` 即可。

---

## 第 4 章：NavMesh 导航网格与动态障碍实战

### 4.1 Recast / Detour 底层原理与核心组件

Unity 内置的寻路系统（现代项目推荐使用独立的 **`com.unity.ai.navigation`** 包，提供组件化的 `NavMeshSurface` 替代早期全局单张烘焙面板）底层基于经典的开源库 **Recast & Detour**：

![NavMesh 导航网格生成原理与 NavMeshObstacle 动态挖洞](/img/posts/phys-ch4-navmesh-carve.svg)

1. **烘焙阶段（Recast 体素化）**：根据设定的 Agent 半径、身高、最大爬坡角度与台阶高度，对场景几何体进行体素化过滤，合并生成一张由**连通凸多边形**构成的导航网格（NavMesh）。
2. **寻路阶段（Detour A* + Funnel 拉直）**：先在多边形邻接图上跑 A* 算法找到一条可行走的“多边形走廊”（相比传统栅格 A*，节点数缩小几个数量级）；再用**漏斗算法（Funnel Algorithm）**把走廊拉直为贴近拐角的最短平滑路径。
3. **四大核心组件**：
   - **`NavMeshSurface`**：挂载在场景节点上，支持为不同体型（如步兵 vs 巨型 Boss）分别烘焙多套独立 NavMesh，也支持运行时动态 `BuildNavMesh()`。
   - **`NavMeshAgent`**：挂在 AI 单位上，负责路径跟随与局部避障（RVO）。常用接口为 `SetDestination()`、`remainingDistance`、`pathPending`（注意：调用 `SetDestination` 后寻路可能是异步分帧完成的，判断到达终点前必须先检查 `!agent.pathPending`）。
   - **`NavMeshLink`（旧称 `OffMeshLink`）**：连接不连续的导航网格区域，用于实现跳崖、爬梯、传送门等特殊位移。
   - **`NavMeshObstacle`**：处理运行期动态出现的障碍物。

---

### 4.2 `NavMeshObstacle` 动态挖洞（`Carve`）的工程避坑

`NavMeshObstacle` 有两种截然不同的工作模式，选错极易引发严重的主线程掉帧：

- **未勾选 `Carve`（默认）**：障碍物只作为局部避障阻挡体，附近的 `NavMeshAgent` 靠近时会尝试绕开，但底层 NavMesh 网格拓扑不变。适合**持续移动的动态物体**（如巡逻车、移动盾墙）；缺点是如果把一条窄路完全堵死，远处的 Agent 依然会规划穿过这条路的路线并在门口卡住。
- **勾选 `Carve`（实时挖洞）**：障碍物会在运行期直接把所占区域的 NavMesh 多边形切开“挖洞”，促使所有受影响的 Agent 自动重新规划绕行路线。
  - **核心避坑红线**：开启 `Carve` 后**务必同时勾选 `Carve Only Stationary`**，并设置合理的 **`Move Threshold`**（例如 `0.2m`）和 **`Time To Stationary`**（例如 `0.5s`）。只有当障碍物彻底停稳超过阈值时间后才执行一次网格切分；**绝对不要对持续移动的物体开启非静止 Carve**，否则每帧都会触发昂贵的导航网格局部重建与全图路径重算。
  - **典型适用场景**：可开关的城门、玩家建造的防御塔/路障、可被摧毁的木箱堆。
