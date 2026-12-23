---
title: 【Unity】URP渲染管线架构与RenderFeature实战
toc: true
categories:
  - 技术笔记
  - Unity
cover: /img/covers/gen/Unity-URP渲染管线架构与RenderFeature实战.png
date: 2026-10-22
updated: 2026-12-16
tags:
  - Unity
  - URP
  - 渲染管线
  - RenderFeature
  - RTHandle
  - 后处理
description: 系统梳理 Unity URP（通用渲染管线）核心架构与工程实战：UniversalRenderPipelineAsset 到 ScriptableRenderPass 的四层职责与 Camera Stack 调度、单相机帧流水线与 RenderPassEvent 注入代价、CommandBuffer 延迟提交与 RTHandle 显存复用，以及全屏后处理、选中角色描边实战与 Unity 6 RenderGraph 演进。
---

本文围绕 Unity 2022 LTS 生产主流版本（URP 14）梳理通用渲染管线的底层设计与扩展方法，共分为四个章节：**URP 核心架构与四大核心类职责（含 Camera Stack）**、**单帧渲染流水线与 `RenderPassEvent` 注入时机**、**`CommandBuffer` 延迟提交机制与 `RTHandle` 显存管理**、**自定义 `RenderFeature` 实战（全屏后处理 / 角色描边）与 Unity 6 `RenderGraph` 演进**。

---

## 第 1 章：URP 核心架构与四大核心类职责

### 1.1 URP 相比 Built-in 管线的底层改进

Built-in（内置渲染管线）的主循环写死在引擎 C++ 层，业务侧只能在有限回调（如 `OnRenderImage` 或挂载 `CommandBuffer`）里做局部补丁，既无法调整 Pass 排序，也难以裁剪无用阶段。URP 基于 SRP（Scriptable Render Pipeline）将整条渲染管线暴露到 C# 层，核心改进集中在四点：

1. **渲染流程全链路 C# 可控**：视锥剔除、物体排序、渲染目标（RenderTarget）绑定以及每个渲染 Pass 的插入顺序全部由 C# 源码编排，项目组可直接阅读甚至按需魔改管线。
2. **单 Pass 多光源渲染（Single-Pass Forward）**：Built-in 前向渲染中，场景里每多一盏逐像素附加光（Point / Spot Light），受照物体就要额外跑一次 `ForwardAdd` Pass，导致 DrawCall 与顶点变换开销成倍增长；URP 在 CPU 侧将可见光源数据打包进常量缓冲区（或在 Forward+ 中按屏幕分块构建光源列表），在**一次前向 Pass 内算完主光源与全部附加光源**。
3. **原生支持 [SRP Batcher](/2026/11/27/【Unity】DrawCall与合批优化/#41-srp-batcher-的底层工作机制)**：将材质属性持久化存放在显存的 `UnityPerMaterial` 常量缓冲区中。只要物体共用同一个 Shader 变体，哪怕网格与材质球不同，也能大幅削减 CPU 切换材质状态（`SetPass Call`）的开销。
4. **模块化扩展替代 `OnRenderImage`**：不再在相机组件上叠挂多个脚本、每挂一个就多一次全屏 Blit，而是统一由 `ScriptableRendererFeature` 挂载到 Renderer 资产上，按 `RenderPassEvent` 精确插入管线指定位置。

---

### 1.2 四层核心类职责与 Camera Stack 调度

URP 的运行时对象组织呈现清晰的四层包含关系，每一层各司其职：

![URP 四层核心架构与 Camera Stack 渲染调度](/img/posts/urp-ch1-architecture.svg)

1. **`UniversalRenderPipelineAsset`（配置资产层）**：
   保存在磁盘上的 `.asset` 文件，负责配置阴影距离与级联数、MSAA 抗锯齿倍率、HDR、Render Scale（渲染分辨率缩放）以及绑定的 `UniversalRendererData` 列表。引擎在初始化或切换画质档位时调用它的 `CreatePipeline()` 创建运行时管线实例。
2. **`UniversalRenderPipeline`（全局管线层）**：
   管线运行时单例。每帧引擎回调其 `Render(ScriptableRenderContext context, List<Camera> cameras)`，负责对当前帧所有激活相机按 `Depth` 排序，设置全局着色器参数（时间、环境光等），并逐个派发给相机对应的 Renderer 执行。
3. **`UniversalRenderer`（单相机渲染器）**：
   负责管理单个相机的颜色缓冲（`cameraColorTargetHandle`）与深度缓冲（`cameraDepthTargetHandle`），初始化所有内置 Pass（阴影、深度预通道、不透明、透明、后处理等），并在每帧收集挂载在其上的所有自定义 `RendererFeature` 所提交的 Pass。
4. **`ScriptableRendererFeature` 与 `ScriptableRenderPass`（扩展执行层）**：
   - `ScriptableRenderPass` 是最小渲染单元，无论是内置的阴影绘制还是自定义的全屏模糊，本质上都是一个 `ScriptableRenderPass`。
   - `ScriptableRendererFeature` 是挂载在 Renderer 面板上的容器，负责在 `Create()` 中实例化 Pass，并在每帧 `AddRenderPasses()` 里决定是否将 Pass 注入渲染队列。

- **Camera Stack（相机栈）的协作与常见陷阱**：
  URP 用 **Base Camera + Overlay Camera** 替代了 Built-in 时代的多相机 Clear Depth 叠加。Base 相机负责清空并绘制 3D 主场景；其栈内挂载的 Overlay 相机（如 UGUI 相机、第一人称武器相机、3D 角色展示相机）**不会清空颜色缓冲**，而是直接复用 Base 相机的 `Color RT` 叠加绘制，省去了多相机之间的全屏 RT 拷贝。
  - **实战避坑**：每帧渲染栈内的每一个 Base / Overlay 相机，都会各自触发一次 `AddRenderPasses()`。如果自定义后处理 Feature 不在 `AddRenderPasses()` 中过滤相机类型（例如只对 `Base` 相机或特定 `CameraType.Game` 生效），就会在 UI 相机和 Scene 视图相机上重复执行，既浪费性能又可能把 UI 一起模糊掉。

---

## 第 2 章：单帧渲染流水线与 `RenderPassEvent` 注入时机

### 2.1 单相机一帧的完整执行链路

当 `UniversalRenderPipeline` 开始渲染单个相机时，整个流程严格分为四个阶段，所有自定义 Pass 都穿插在其中运行：

![URP 单相机帧流水线与 RenderPassEvent 注入锚点](/img/posts/urp-ch2-renderpass-timeline.svg)

1. **视锥剔除（Cull）**：
   调用 `camera.TryGetCullingParameters` 与 `context.Cull()`，在底层 C++ 多线程完成视锥体裁剪与遮挡剔除，产出 `CullingResults`（包含当前相机可见的渲染器列表、可见光源列表与反射探针）。
2. **注入并排序 Pass（Setup & Enqueue）**：
   `UniversalRenderer.Setup()` 先把内置 Pass 加入队列，再遍历所有启用的 `ScriptableRendererFeature`，依次调用 `AddRenderPasses()` 将自定义 Pass 入队。随后管线按照每个 Pass 的 `renderPassEvent` 枚举整数值从小到大排序。
3. **逐 Pass 录制指令（Execute）**：
   依次执行排序后的 Pass 队列，主路径为：
   `阴影贴图 (Shadows) → 深度/法线预通道 (DepthPrepass) → 不透明物体 (Opaques) → 天空盒 (Skybox) → 透明物体 (Transparents) → 内置后处理 (PostProcessing) → 最终输出 (FinalBlit)`。
4. **统一提交执行（Submit）**：
   在各个 Pass 的 `Execute()` 中写入 `CommandBuffer` 的绘制指令并不会立刻发给 GPU，而是暂存在 `ScriptableRenderContext` 的命令队列里；直到该相机的所有 Pass 录制完毕，管线在末尾调用一次 `context.Submit()`，才将整批指令冲刷到渲染线程并交给 GPU 执行。

---

### 2.2 常用 `RenderPassEvent` 锚点与 `ConfigureInput` 隐性代价

编写自定义 Pass 时，通过设置 `renderPassEvent` 锚定执行时机：

| `RenderPassEvent` 锚点 | 典型值 | 适用场景 | 注意事项 |
| :--- | :---: | :--- | :--- |
| `BeforeRenderingOpaques` | 250 | 自定义深度预处理、特定遮罩写入 | 此时场景颜色尚未绘制 |
| `AfterRenderingOpaques` | 300 | **角色描边、贴花、水体折射/抓屏扭曲** | 此时不透明物体与深度图已就绪，半透明物体未画 |
| `BeforeRenderingPostProcessing` | 550 | **自定义全屏后处理**（受击红屏、径向模糊、景深） | 位于 HDR 线性空间、ACES 色调映射之前，色彩过渡最自然 |
| `AfterRenderingPostProcessing` | 600 | 最终画面叠加（故障风、黑边、截屏取图） | 此时画面已经过 ToneMapping 进入 LDR 空间 |

- **按需声明输入：`ConfigureInput(...)` 的移动端带宽代价**：
  当自定义 Shader 需要采样深度图（`_CameraDepthTexture`）、法线图（`_CameraNormalsTexture`）或不透明抓屏图（`_CameraOpaqueTexture`）时，应在 Pass 构造或 `OnCameraSetup` 中按需调用：
  - `ConfigureInput(ScriptableRenderPassInput.Depth)`：触发 `DepthOnly` 预通道或 `CopyDepthPass`。
  - `ConfigureInput(ScriptableRenderPassInput.Normal)`：触发 `DepthNormals` 预通道，场景中所有支持该 Pass 的不透明物体会被额外绘制一遍。
  - `ConfigureInput(ScriptableRenderPassInput.Color)`：触发 `CopyColorPass`，将当前颜色缓冲复制一份。

  **移动端避坑要点**：不要在 `UniversalRenderPipelineAsset` 面板里把 `Depth Texture` 和 `Opaque Texture` 全局常开。在手机端 TBDR（Tile-Based Deferred Rendering）架构上，原本留在片上高速内存（On-Chip Tile Memory）里的颜色和深度缓冲，一旦触发 `CopyColor` / `CopyDepth`，就会被迫把整张高分辨率缓冲写回主存（Store/Resolve）再读回来，带宽暴涨，极易引发手机发热和帧率抖动。正确做法是**管线资产默认关闭，仅在某个特效真正激活的那几帧，由对应 Feature 通过 `ConfigureInput` 动态请求**。

---

## 第 3 章：`CommandBuffer` 录制机制与 `RTHandle` 显存管理

### 3.1 `CommandBuffer` 对象池与延迟提交

在 `ScriptableRenderPass.Execute()` 中，所有绘制操作都通过 `CommandBuffer` 录制。工程上必须遵守固定的三步闭环：

![CommandBuffer 延迟提交机制与 RTHandle 显存管理](/img/posts/urp-ch3-cmd-rthandle.svg)

1. **从池借出**：调用 `CommandBufferPool.Get("MyCustomPass")` 从对象池复用实例，切忌每帧 `new CommandBuffer()` 制造托管堆 GC 分配；传入的名称会直接显示在 Unity Profiler 和 Frame Debugger 中，方便排查耗时。
2. **录制与入队**：向 `cmd` 写入绘制指令后，必须调用 `context.ExecuteCommandBuffer(cmd)` 将指令拷贝到当前 SRP 上下文的队列中，随后调用 `cmd.Clear()`（或直接归还对象池）。
3. **归还对象池**：调用 `CommandBufferPool.Release(cmd)`。如果只 `Get` 不 `Release`，会持续泄漏底层 C++ 命令缓冲区内存。

---

### 3.2 为什么 URP 14 全面转向 `RTHandle` 与 `Blitter`

在早期 URP（7～12）中，开发者习惯用 `RenderTargetHandle` 配合 `cmd.GetTemporaryRT()` 和 `cmd.Blit()` 写后处理。这套旧写法在工程中有三个痛点：
- 每帧频繁申请和释放临时 RT，在动态分辨率（Dynamic Resolution）或切换窗口尺寸时容易产生显存碎片；
- `cmd.Blit()` 底层绘制的是一个包含两个三角形的屏幕 Quad，且与 SRP 的 UV 缩放约定存在兼容坑，容易出现画面上下翻转或采样越界；
- `cmd.Blit()` 默认绑定 `_MainTex`，在部分平台与 URP 标准 Shader 库不统一。

从 **URP 14（Unity 2022 LTS）** 起，官方全面推行 **`RTHandle` + `RenderingUtils.ReallocateIfNeeded` + `Blitter.BlitCameraTexture`**：

1. **`RTHandle` 持久化复用**：
   在 `OnCameraSetup()` 中根据当前相机的 `cameraTargetDescriptor` 调整临时 RT 参数，并调用 `RenderingUtils.ReallocateIfNeeded(ref m_TempRT, desc, ...)`。只要分辨率、颜色格式等描述符没有变化，该函数**什么都不做、零显存重建开销**；只有屏幕旋转或分辨率变更时才自动释放旧纹理并分配新纹理。
2. **`Blitter` 全屏三角形绘制**：
   `Blitter.BlitCameraTexture(cmd, src, dst, material, passIndex)` 底层改用**单个超大三角形（Fullscreen Triangle）**覆盖屏幕，避免了对角线接缝处的像素 Helper Lane 重复计算，并自动处理平台 Y 轴翻转与动态分辨率缩放（`RTHandle` Scale）。配套 Shader 中直接引入 `Packages/com.unity.render-pipelines.core/Runtime/Utilities/Blit.hlsl`，顶点着色器复用内置 `Vert`，片元着色器采样 `_BlitTexture` 即可。
3. **双缓冲乒乓（Ping-Pong）与四条显存铁律**：
   现代图形 API 禁止同一张纹理同时作为 Shader 采样输入和渲染输出目标，因此后处理需要 `CameraColor → TempRT → CameraColor` 两次 Blit；多轮模糊（如 Dual Kawase Blur）则使用 `TempA` 与 `TempB` 交替读写。管理 `RTHandle` 必须守住四条铁律：
   - **`desc.depthBufferBits = 0`**：`cameraTargetDescriptor` 默认带着 24/32 位深度缓冲，颜色后处理 RT 必须手动归零，否则白白多占一倍显存与带宽；
   - **`desc.msaaSamples = 1`**：临时后处理 RT 不需要抗锯齿采样，避免触发多余的 MSAA Resolve；
   - **优先降采样（`downsample`）**：全屏模糊、泛光、暗角等低频效果先把宽高除以 2 或 4，像素填充率（Fillrate）直接降为原来的 $1/4$ 或 $1/16$；
   - **成对释放**：在 `ScriptableRendererFeature.Dispose(bool disposing)` 中调用 `m_TempRT?.Release()`，防止在编辑器里修改参数重新创建 Feature 时显存只涨不跌。

---

## 第 4 章：自定义 `RenderFeature` 实战与 Unity 6 `RenderGraph` 演进

### 4.1 实战一：URP 14 全屏后处理完整模板

下面是一份可直接用于 Unity 2022 LTS（URP 14）的生产级后处理模板，涵盖相机类型过滤、降采样、`RTHandle` 复用、`Blitter` 提交以及安全的显存释放：

```csharp
using System;
using UnityEngine;
using UnityEngine.Rendering;
using UnityEngine.Rendering.Universal;

public class CustomPostProcessFeature : ScriptableRendererFeature
{
    [Serializable]
    public class Settings
    {
        public RenderPassEvent passEvent = RenderPassEvent.BeforeRenderingPostProcessing;
        public Material material;
        [Range(1, 4)] public int downsample = 2; // 降采样倍率，降低全屏填充率开销
    }

    public Settings settings = new Settings();
    private CustomPostProcessPass m_Pass;

    public override void Create()
    {
        m_Pass = new CustomPostProcessPass(settings);
    }

    public override void AddRenderPasses(ScriptableRenderer renderer, ref RenderingData renderingData)
    {
        if (settings.material == null) return;

        // 过滤：仅对主游戏 Base 相机生效，避免在 UI Overlay 相机或 Scene 视图重复执行
        ref var cameraData = ref renderingData.cameraData;
        if (cameraData.cameraType != CameraType.Game || cameraData.renderType != CameraRenderType.Base)
            return;

        renderer.EnqueuePass(m_Pass);
    }

    protected override void Dispose(bool disposing)
    {
        m_Pass?.Dispose();
    }

    private class CustomPostProcessPass : ScriptableRenderPass
    {
        private readonly Settings m_Settings;
        private RTHandle m_TempRT;

        public CustomPostProcessPass(Settings settings)
        {
            m_Settings = settings;
            renderPassEvent = settings.passEvent;
        }

        public override void OnCameraSetup(CommandBuffer cmd, ref RenderingData renderingData)
        {
            var desc = renderingData.cameraData.cameraTargetDescriptor;
            desc.depthBufferBits = 0; // 颜色后处理必须关闭深度缓冲
            desc.msaaSamples = 1;     // 关闭临时 RT 的 MSAA
            desc.width  = Mathf.Max(1, desc.width  / m_Settings.downsample);
            desc.height = Mathf.Max(1, desc.height / m_Settings.downsample);

            RenderingUtils.ReallocateIfNeeded(
                ref m_TempRT, desc, FilterMode.Bilinear, TextureWrapMode.Clamp, name: "_CustomPostTempRT");
        }

        public override void Execute(ScriptableRenderContext context, ref RenderingData renderingData)
        {
            RTHandle cameraColor = renderingData.cameraData.renderer.cameraColorTargetHandle;
            if (cameraColor == null || cameraColor.rt == null) return;

            CommandBuffer cmd = CommandBufferPool.Get("Custom PostProcess");
            // 1. 相机颜色 -> 经自定义材质处理写入降采样临时 RT
            Blitter.BlitCameraTexture(cmd, cameraColor, m_TempRT, m_Settings.material, 0);
            // 2. 将处理结果写回相机颜色缓冲
            Blitter.BlitCameraTexture(cmd, m_TempRT, cameraColor);

            context.ExecuteCommandBuffer(cmd);
            CommandBufferPool.Release(cmd);
        }

        public void Dispose()
        {
            m_TempRT?.Release();
        }
    }
}
```

> **挂载方式**：在项目使用的 `URP-Renderer.asset`（`UniversalRendererData`）面板底部点击 **Add Renderer Feature**，选择 `CustomPostProcessFeature` 并拖入采用 `Blit.hlsl` 编写的后处理材质即可。若效果需要读取深度图，可在 `CustomPostProcessPass` 构造函数中追加 `ConfigureInput(ScriptableRenderPassInput.Depth)`。

---

### 4.2 实战二：选中角色描边（双 Pass 协作思路）

相比法线外扩（容易在硬边模型处断缝、且需要改动角色材质多加一个 Pass），在 URP 中用 `RenderFeature` 做屏幕空间选中描边更干净，核心是拆成**两个阶段**并在 `AfterRenderingOpaques` 执行：

![选中角色描边双 Pass 数据流与 Unity 6 RenderGraph 演进](/img/posts/urp-ch4-feature-outline-rg.svg)

1. **阶段一：只把目标角色绘制到单通道 Mask RT**：
   - 分配一张 `GraphicsFormat.R8_UNorm`（仅占 1 字节/像素，且降采样 1/2）、无深度缓冲的 `m_MaskRT`；
   - 使用 `FilteringSettings(RenderQueueRange.opaque, outlineLayerMask)` 只筛选处于“选中描边层”的角色渲染器；
   - 构造 `DrawingSettings` 并设置 `overrideMaterial = solidWhiteMaterial`，调用 `context.DrawRenderers(...)` 将选中角色快速画成纯白剪影写入 `m_MaskRT`。
2. **阶段二：边缘膨胀差分并叠加回主画面**：
   - 将 `m_MaskRT` 作为输入纹理，对当前像素周围 4 或 8 个方向采样取最大值得到膨胀后的轮廓 `dilated`，再减去中心原值 `originMask`，用 `saturate(dilated - originMask)` 精确抠出角色外边缘；
   - 使用 `Blend SrcAlpha OneMinusSrcAlpha` 将带颜色的描边直接叠加回 `cameraColorTargetHandle`。

这套方案的优势在于：**完全不侵入角色原有的 PBR/卡通主材质，不会破坏主场景的 SRP Batcher 合批**，且描边宽度在屏幕空间下保持均匀，模型拓扑有硬边也不会开裂。

---

### 4.3 工程避坑与 Unity 6 `RenderGraph` 演进

在实际项目中维护大量自定义 `RenderFeature` 时，除了上文提到的显存与相机过滤问题，还需注意两点：
- **避免打断 SRP Batcher**：自定义渲染对象如果用 `MaterialPropertyBlock` 动态改颜色，会直接退化为非 SRP Batcher 路径；仅对少量选中物体做描边时，优先通过 `LayerMask` 或 `RenderingLayerMask` 筛选，而不是给全场景物体挂载 `MaterialPropertyBlock`。
- **Shader 变体与材质实例化**：在 `Settings` 里引用的材质必须确保其 Shader 被打包进构建（放入 `Always Included Shaders` 或被序列化引用在 `RendererData` 上），否则真机包里会出现粉红或后处理静默失效。

- **向 Unity 6（URP 17）`RenderGraph` 的演进对比**：
  从 Unity 6 起，URP 默认启用了声明式的 **`RenderGraph`** 架构，上文使用的 `OnCameraSetup` + `Execute` 路径被归入 *Compatibility Mode*（兼容模式）。两者的核心差异在于资源管理权从“开发者手动管”交给了“管线全局统筹”：
  1. **API 入口变化**：自定义 Pass 不再覆写 `Execute()`，而是覆写 `RecordRenderGraph(RenderGraph renderGraph, ContextContainer frameData)`，在其中声明本 Pass 要读哪些纹理（`UseTexture`）、写哪个目标（`SetRenderAttachment`），以及真正的绘制回调 `SetRenderFunc`。
  2. **自动显存别名复用（Memory Aliasing）**：在 URP 14 中，如果项目挂载了 5 个不同程序员写的后处理 Feature，它们各自持有的 `RTHandle` 会同时常驻显存；而在 `RenderGraph` 下，引擎能看到整帧所有 Pass 的读写图谱，生命周期不重叠的临时 RT 会自动复用同一块显存。
  3. **自动 Pass 剔除与移动端 Native RenderPass 合并**：如果某个 Pass 的输出纹理没有任何下游 Pass 消费，`RenderGraph` 会自动跳过它；同时在手机端能自动把连续操作同一分辨率目标的 Pass 合并为硬件级 Native RenderPass（SubPass），进一步把颜色/深度缓冲锁在片上 Tile 内存中，显著降低带宽与功耗。
