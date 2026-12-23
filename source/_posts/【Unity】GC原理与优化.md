---
title: 【Unity】GC原理与优化
toc: true
categories:
  - 技术笔记
  - Unity
cover: /img/covers/gen/Unity-GC原理与优化.png
date: 2026-07-28
updated: 2026-12-16
tags:
  - Unity
  - GC
  - BoehmGC
  - 性能优化
  - 内存管理
  - CSharp
description: 系统剖析 Unity 托管堆与 Boehm-Demers-Weiser 非分代非压缩 GC 的底层机制与内存碎片成因、Incremental GC 增量时间片拆分与写屏障代价、装箱/闭包/Unity API/Lua 跨语言交互四大高频分配陷阱，以及零 GC 编码规范与 Profiler 排查闭环。
---

本文系统梳理 Unity 客户端开发中垃圾回收（GC）的底层原理与工程优化方法，共分为四个章节：**Unity 托管堆与 Boehm GC 非分代非压缩机制及碎片成因**、**增量式 GC（Incremental GC）时间片拆分与写屏障代价**、**高频托管堆分配陷阱全解析（含装箱、闭包、Unity API 与 Lua 交互）**、**零 GC 编码规范、对象池与 Profiler 排查闭环**。

---

## 第 1 章：Unity 托管堆与 Boehm GC 底层原理

### 1.1 Unity 运行时的内存边界

在排查内存与卡顿前，先厘清 Unity 进程内三块相互独立的内存领地，避免把不同来源的回收混为一谈：

1. **Native 内存（C++ 引擎层）**：纹理、网格、Shader、AudioClip、AssetBundle 底层数据全部位于 C++ Native 堆，由引擎引用计数与显式卸载接口（如 `Resources.UnloadAsset`、`AssetBundle.Unload`、`Resources.UnloadUnusedAssets`）管理，**不由 C# GC 回收**。需要注意：`Resources.UnloadUnusedAssets()` 属于异步遍历资源依赖图并卸载无引用 Native 资产的操作，它在内部会顺带触发一次托管堆 `GC.Collect()` 以释放 C# 壳对象（Wrapper）的引用。
2. **Managed 托管堆（C# 脚本层）**：无论是开发期的 **Mono** 还是发包后的 **IL2CPP**，Unity 当前默认使用的托管堆垃圾回收器都是定制版的 **Boehm-Demers-Weiser GC（简称 Boehm GC / BDWGC）**，而非标准 .NET 的分代压缩 GC。
3. **Lua 虚拟机堆（若接入 xLua / ToLua）**：Lua 拥有自己独立的增量式标记-清除 GC（通过 `collectgarbage` 控制），与 C# 托管堆互相独立，但在跨语言桥接层会产生额外的临时对象分配。

---

### 1.2 Boehm GC 的三大特征与碎片化高水位成因

Boehm GC 采用经典的**标记-清除（Mark-Sweep）**算法：从所有根引用（线程栈局部变量、静态字段、GCHandle、引擎持有引用）出发遍历对象引用图，标记所有可达对象，随后将未标记的内存块放回空闲链表。但它的三个底层特征决定了 Unity 托管堆极易出现碎片与卡顿：

![Unity Boehm 非分代非压缩 GC 内存碎片与高水位扩容](/img/posts/gc-ch1-boehm-fragmentation.svg)

1. **非压缩（Non-Compacting）导致内存碎片**：
   Boehm GC 回收后**不会移动存活对象去整理内存**。假设托管堆里交替分配了一批长生命周期配置对象和短生命周期临时对象，回收后留下的是一串离散的小空闲块。此时只要新申请一个稍微大一点的连续数组，哪怕总空闲内存远大于需求，因为找不到足够大的连续空洞，Boehm 也只能向操作系统申请新的堆内存块。
2. **托管堆高水位只涨不跌（High-Water Mark）**：
   出于性能考虑，Unity 托管堆在向操作系统扩容后，通常不会轻易把空闲堆块归还给 OS。因此战斗或加载瞬间只要出现一次 20MB 的峰值瞬时分配，就会把托管堆水位永久抬高 20MB，持续推高真机 OOM（Out Of Memory）风险。
3. **非分代（Non-Generational）与保守式（Conservative）扫描**：
   - 标准 .NET CLR / SGen GC 将对象分为 Gen0 / Gen1 / Gen2 三代，绝大多数短命对象在 Gen0 毫秒级扫完并压缩整理；而 Unity 的 Boehm GC **不分代**，每次完整回收都要遍历整个托管堆里的存活引用图。场景中常驻的托管对象越多（例如庞大的配置表对象树），单次 GC 暂停时间就越长。
   - **保守式**意味着扫描线程栈和寄存器时，Boehm 无法 100% 区分某个 64 位整数到底是普通数字还是指向托管堆的指针，只能保守地当成有效引用保留，极端情况下会造成少量假存活（False Retention）。

---

## 第 2 章：增量式 GC（Incremental GC）与帧时间片调度

### 2.1 从 Stop-The-World 到多帧时间片拆分

在未开启增量式 GC 的传统模式下，一旦托管堆剩余空间不足以完成本次分配，GC 会立刻触发 **Stop-The-World（STW）**：冻结所有托管线程，一口气完成“根扫描 → 全图标记 → 清除”。对于一个托管堆 100MB 以上的中重度手游，单次 STW 往往耗时 20～50ms，在 60 FPS（单帧预算 16.6ms）下会直接造成肉眼可见的掉帧顿挫。

Unity 2019 起引入了 **Incremental GC（增量式垃圾回收）**，在 `Player Settings → Configuration → Use Incremental GC` 中开启，核心思路是**把原本集中在一帧里的标记工作，切分成若干个 2～3ms 的时间片摊到连续多帧中执行**：

![传统 STW 卡顿 vs 增量式 GC 时间片拆分](/img/posts/gc-ch2-incremental-timeslice.svg)

- **三色标记法（Tri-Color Marking）**：
  - **白色**：尚未访问的对象（本轮标记结束仍为白色则判定为垃圾并回收）；
  - **灰色**：自身已确认存活，但其字段指向的子对象尚未全部扫描；
  - **黑色**：自身和全部直接子引用都已扫描完成。
  每帧执行到时间片上限（由 `GarbageCollector.incrementalTimeSliceNanoseconds` 控制，默认约 3ms）时，GC 暂停消费灰色队列，把控制权还给游戏主循环，下一帧接着从剩下的灰色节点继续标。

---

### 2.2 写屏障（Write Barrier）代价与工程调度策略

增量式 GC 并非没有代价，在工程落地时必须清楚它的两个边界：

1. **写屏障（Write Barrier）的运行时开销**：
   在多帧分片标记期间，游戏业务逻辑仍在不停修改对象之间的引用关系。如果一个已经标黑的对象新指向了一个白色对象，而原本指向该白色对象的灰色路径被断开，这个存活对象就会被误回收。为保证正确性，编译器会在每次托管引用赋值处插入一小段 **Write Barrier** 代码，记录发生变更的引用并在后续重新检查。因此**开启 Incremental GC 后，完成一整轮回收的累计 CPU 总耗时略高于 STW，且每帧普通引用赋值有轻微开销**——它是典型的“用少量平均 CPU 换取帧率平滑、消灭单帧长毛刺”。
2. **退化回 STW 的风险**：
   如果业务代码每帧产生大量 `GC.Alloc`（例如每秒几 MB），导致增量标记还没跑完，可用托管堆就已经被新分配吃光，Boehm GC 会被迫立刻中断增量模式、**退化为完整的同步 STW 回收**。因此增量式 GC 只是“减震器”，不能替代零 GC 编码治理。

- **项目级 GC 时机编排**：
  - **日常常态**：开启 Incremental GC，并根据项目单帧预算微调 `incrementalTimeSliceNanoseconds`（如 60 帧动作游戏设为 2～3ms）。
  - **核心战斗 / 演出期**：可在极端敏感的场景短暂将 `GarbageCollector.GCMode` 切为 `Manual` 或 `Disabled` 避免意外卡顿，但必须严格监控堆增长并在安全节点恢复。
  - **切场景 Loading 窗口**：在遮罩完全盖住画面、玩家对 50ms 停顿无感知的瞬间，主动执行一次 `Resources.UnloadUnusedAssets()` + `GC.Collect()`，把碎片和垃圾集中清空。

---

## 第 3 章：高频托管堆分配陷阱全解析

定位 GC 问题的第一原则是**消灭热路径（`Update` / `FixedUpdate` / 战斗 Tick / UI 滚动）上的无意义托管堆分配**。实际项目中最常见的 `GC.Alloc` 来源集中在四大类：

![Unity 高频托管堆分配四大典型陷阱与规避](/img/posts/gc-ch3-alloc-traps.svg)

### 3.1 隐式装箱（Boxing）陷阱

当一个值类型（`int`、`float`、`struct`、`enum`）被赋值给 `object` 或其实现的接口类型时，CLR 必须在托管堆上新分配一个包装对象并拷贝数值，产生垃圾：

1. **`enum` 作为 `Dictionary<TEnum, TValue>` 的 Key**：
   如果未向构造函数传入实现了 `IEqualityComparer<TEnum>` 的自定义比较器，默认的 `EqualityComparer<T>.Default` 在部分 IL2CPP/旧运行时路径下会调用 `object.Equals` / `GetHashCode` 触发装箱。
2. **通过接口遍历集合**：
   *纠偏说明*：早期 Unity 5.5 之前，对 `List<T>` / `Dictionary<K,V>` 直接 `foreach` 会因旧编译器 Bug 产生 32B 装箱；**现代 Unity 中直接对具体集合类型 `foreach` 调用的是值类型 `Enumerator`，已经零 GC**。但如果你把集合作为 `IEnumerable<T>` 或 `IList<T>` 接口参数传入再 `foreach`，`GetEnumerator()` 返回的是接口引用，依然会立刻触发装箱。
3. **格式化与协程隐式装箱**：
   `string.Format("HP:{0}", hp)`（`int` 装箱为 `object`）、`Debug.Log` 字符串拼接、以及协程中写 `yield return 0;`（整型 `0` 装箱）都会产生分配。协程等一帧必须写 `yield return null;`。

---

### 3.2 闭包捕获、委托与 LINQ

- **Lambda 闭包（Closure）**：只要 Lambda 表达式捕获了外层函数的局部变量，编译器就会自动生成一个隐藏类（`DisplayClass`）并在托管堆上 `new` 出来保存这些变量；如果仅捕获了类成员字段，也会隐式 `new` 一个指向 `this` 的委托对象。
- **方法组转委托**：每帧把实例方法直接当回调传入（如 `DoSomething(this.OnFinished)`），在未开启或未命中编译器缓存时每次调用都会 `new Action(...)`。
- **LINQ 查询**：`Where`、`Select`、`OrderBy` 等链式调用底层会创建多层迭代器类对象和临时数组，**在游戏热路径（战斗/渲染循环）中一律禁用 LINQ**。

---

### 3.3 Unity 引擎 API 的隐式数组与字符串拷贝

Unity 许多 C# API 底层是 C++ 实现，为了把数据安全地跨边界传回 C#，每次访问属性都会在托管堆重新 `new` 一份拷贝：

- **物理查询**：`Physics.RaycastAll`、`Physics.OverlapSphere` 每次调用都返回新数组；必须替换为 `Physics.RaycastNonAlloc`、`Physics.OverlapSphereNonAlloc` 并传入预分配缓存数组。
- **组件与网格属性**：`GetComponents<T>()`、`mesh.vertices`、`mesh.normals`、`Input.touches` 每次读取都会分配新数组；组件查询应改用带 `List<T>` 参数的重载 `GetComponents(m_CacheList)`。
- **字符串属性与协程等待**：`gameObject.tag == "Player"` 和 `gameObject.name` 每次读取都会跨 C++ 构造新 `string`，对比标签一律改用零分配的 `gameObject.CompareTag("Player")`；协程循环里不要反复 `yield return new WaitForSeconds(0.5f)`，应把常用的 `WaitForSeconds` 实例提取为只读缓存字段复用。

---

### 3.4 Lua 与 C# 跨语言交互分配（xLua / ToLua）

在采用 Lua 热更新的 Unity 项目中，跨语言调用是极易被忽视的 `GC.Alloc` 重灾区：

1. **字符串跨边界往返**：C# 的 `string` 是 UTF-16，Lua 的 `string` 是 UTF-8。每次把字符串从 C# 传给 Lua 或反之，都要做编码转换并在目标堆上新分配对象；高频协议或标识应改用整型 ID / 枚举值。
2. **值类型未开启优化导致装箱**：像 `Vector3`、`Quaternion` 这类结构体在 xLua 中若未打 `[GCOptimize]` 标签，跨语言传递时会退化为 `object` 装箱进入托管堆。高频位置同步接口建议直接拆成 `SetPos(float x, float y, float z)` 三个基础值参数，既省装箱又省 Lua table 构造。
3. **跨堆引用泄漏**：Lua 闭包直接注册到 C# 事件委托上，如果界面关闭时忘记解绑（`-=`），C# 委托会一直强引用 LuaFunction，导致两侧对象都无法被各自 GC 回收。

---

## 第 4 章：零 GC 编码规范、对象池与 Profiler 排查闭环

### 4.1 生产级零 GC 编码工具箱

把零分配落到日常开发，核心依赖四类工具：

![零 GC 编码工具箱与 Profiler 内存排查闭环](/img/posts/gc-ch4-zerogc-workflow.svg)

1. **容器预分配与就地复用**：
   集合类构造时给足预估容量避免多次扩容拷贝，复用时用 `Clear()` 替代 `new`。字符串拼接复用类级 `StringBuilder`（注意：如果用于 UGUI `Text`，频繁 `ToString()` 依然会产生最终字符串分配，高频数字跳字可改用预生成数字字符串表或 TMP 的 `SetText("{0}", intVal)` 零 GC 重载）。
2. **分层对象池（`UnityEngine.Pool` / `ArrayPool<T>`）**：
   - 对于弹道、受击特效、UI 列表项等高频对象，使用 Unity 内置 `UnityEngine.Pool.ObjectPool<T>` 或自研对象池复用；
   - 对于网络解包、文件读取等临时字节数组，使用 `System.Buffers.ArrayPool<byte>.Shared.Rent / Return` 复用，避免大数组直接砸穿托管堆。
   - **对象池的正确认知**：对象池并不会凭空消除创建开销，而是把战斗中的峰值卡顿提前到预热期（Warm-up）均摊掉；同时**必须设定容量上限并在归还（Return）时清空内部对象引用**，否则对象池本身就会变成最大的内存泄漏源。
3. **栈上内存与零分配切片（`stackalloc` + `Span<T>`）**：
   在解析小型二进制协议、格式化固定长度文本或切分子串时，用 `stackalloc` 在线程栈上分配缓冲并配合 `Span<T>` / `ReadOnlySpan<char>` 操作，函数退出即自动随栈帧释放，彻底绕开托管堆。
4. **扁平化数据结构（缩减 Boehm 扫描图）**：
   既然 Boehm GC 每次回收的耗时与存活对象数量和引用边数强相关，对于大量同构数据（如几千个技能节点、寻路格子、AI 实体），尽量用连续的 `struct[]` 数组配合 `int index` 索引来表达关联，而不是用大量 `class` 对象指针互相引用——当一个结构体内部不含任何引用类型字段时，Boehm GC 会将其标记为 **Pointer-Free（无指针块）**，扫描阶段直接跳过其内部内容，GC 耗时能成倍下降。

```csharp
// 零 GC 综合示例：NonAlloc 物理检测 + 预缓存 Comparer + 结构体数组无引用扫描
public enum DamageType { Physical, Magic, True }

public sealed class DamageTypeComparer : IEqualityComparer<DamageType>
{
    public static readonly DamageTypeComparer Instance = new DamageTypeComparer();
    public bool Equals(DamageType x, DamageType y) => x == y;
    public int GetHashCode(DamageType obj) => (int)obj;
}

public class CombatSensor : MonoBehaviour
{
    private readonly Collider[] m_HitBuffer = new Collider[32];
    private readonly Dictionary<DamageType, float> m_BonusMap =
        new Dictionary<DamageType, float>(4, DamageTypeComparer.Instance);

    public int ScanTargets(Vector3 center, float radius, int layerMask)
    {
        // 全程复用预分配数组，零托管堆分配
        int hitCount = Physics.OverlapSphereNonAlloc(center, radius, m_HitBuffer, layerMask);
        for (int i = 0; i < hitCount; i++)
        {
            if (m_HitBuffer[i].CompareTag("Enemy"))
            {
                // 处理命中逻辑...
            }
        }
        return hitCount;
    }
}
```

---

### 4.2 GC 卡顿定位与治理闭环

优化切忌盲猜，上线前务必在真机（Development Build + Autoconnect Profiler）上走完四步闭环：

1. **Timeline 锁定毛刺帧**：在 Unity Profiler 的 CPU Usage → Timeline 视图中，观察黄色/橙色的 `GC.Collect` 或 `GC.Incremental` 块耗时，同时查看帧级 `GC.Alloc` 曲线是否呈周期性锯齿上涨。
2. **定位精确分配行号**：切到 Hierarchy 视图，按 **`GC Alloc`** 列降序排列。无需开启会严重拖慢帧率的 `Deep Profile`，直接在 Profiler 顶部勾选 **`Call Stacks`**（仅针对 `GC.Alloc` 采样调用栈），就能以极低开销直接定位到触发分配的精确文件名和代码行。
3. **Memory Profiler 查碎片与泄漏**：用官方 `com.unity.memoryprofiler` 包在进入战斗前、战斗中、退出战斗返回主城后各抓一份内存快照做 Diff：
   - 若返回主城后托管堆总占用居高不下，优先检查[未解绑的静态事件](/2025/06/05/【CSharp】反射与委托/#41-强引用泄漏链路与-destroy-假释放现象)、单例缓存字典、以及 Lua/C# 跨堆闭包引用；
   - 若已用对象体积很小但托管堆预留总体积巨大，说明存在严重的 Boehm 内存碎片，需回查瞬时大数组分配点并引入 `ArrayPool<T>` 或预分配缓冲。
4. **建立项目性能红线**：在自动化跑测中设定红线指标——常态战斗每帧 `GC.Alloc` 控制在 **1KB 以内**（理想状态 0B），仅在 UI 首次打开、切场加载等低频节点允许可控分配，并在 Loading 窗口统一回收。
