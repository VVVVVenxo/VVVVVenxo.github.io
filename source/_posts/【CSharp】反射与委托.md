---
title: 【CSharp】反射与委托
toc: true
categories:
  - 技术笔记
  - C#
cover: /img/covers/gen/CSharp-反射与委托.png
date: 2025-06-05
updated: 2026-12-16
tags:
  - CSharp
  - 反射
  - 委托
  - 事件
  - IL2CPP
  - 性能优化
description: 深入梳理 C# 反射与委托在 Unity 客户端开发中的底层机制与性能实践：反射元数据查询与 IL2CPP 代码裁剪陷阱、MethodInfo.Invoke 到 Delegate.CreateDelegate 缓存优化、MulticastDelegate 内部结构与 event 访问器封装，以及 Unity 事件强引用内存泄漏防范。
---

本文围绕 Unity 客户端开发中高频使用的动态机制与回调体系，系统梳理 C# 反射、委托与事件的底层原理和避坑指南，共分为四个章节：**反射元数据查询机制与 Unity IL2CPP 代码裁剪陷阱**、**反射性能优化（`MethodInfo.Invoke` vs `CreateDelegate` vs 表达式树）**、**`MulticastDelegate` 底层结构与 `event` 访问器封装**、**Unity 事件内存泄漏防范与高性能回调规范**。

---

## 第 1 章：反射底层机制与 Unity IL2CPP 代码裁剪陷阱

### 1.1 反射如何工作及其性能代价

C# 程序集（`.dll`）在编译时除了生成 IL 指令外，还会完整写入一份**元数据表（Metadata Tables）**，记录所有类型（`TypeDef`）、方法（`MethodDef`）、字段（`FieldDef`）及自定义特性（`CustomAttribute`）。**反射（Reflection）**就是在运行期通过 `System.Reflection` 读取这些元数据，实现动态创建实例、读写私有成员和调用方法：

![C# 反射元数据查询机制与 Unity IL2CPP 代码裁剪陷阱](/img/posts/refdel-ch1-reflection-il2cpp.svg)

虽然反射在编辑器工具、依赖注入、配置表反序列化、协议自动注册等场景极为灵活，但裸用反射在运行期存在三项显著代价：
1. **字符串匹配与元数据遍历**：`GetType`、`GetMethod` 需要在元数据表中按名称与 `BindingFlags` 查找并构造 `MethodInfo` 包装对象；
2. **`object[]` 参数数组与装箱 GC**：`MethodInfo.Invoke(obj, new object[] { 42 })` 每次调用不仅要分配参数数组，还会把所有值类型参数装箱为 `object`；
3. **运行期安全与签名校验**：每次 `Invoke` 都要重新校验访问权限与参数类型匹配，且彻底阻断编译器内联，单次调用耗时通常是直接方法调用的 **20～50 倍**。

---

### 1.2 Unity IL2CPP 打包裁剪（Managed Stripping）与 AOT 避坑

在 Unity 客户端开发中，反射最容易踩的雷是**“编辑器里跑得好好的，打成 Android/iOS IL2CPP 真机包就崩溃”**，背后有两个核心原因：

1. **Managed Stripping（托管代码裁剪）**：
   打包构建时，Unity Linker 会静态分析代码引用关系以缩减包体。如果某个类或无参构造函数**仅通过字符串反射创建**（例如 `Activator.CreateInstance(Type.GetType(className))`），静态分析认为它从未被调用，就会直接把它从最终产物中删掉，真机运行时立刻报错。
2. **AOT 泛型实例化限制**：
   IL2CPP 在打包时把 C# 提前编译为 C++ 机器码（AOT），运行期无法像 JIT 那样动态为新的值类型生成泛型方法体。如果运行期用 `MethodInfo.MakeGenericMethod(typeof(MyStruct))` 拼出一个编译期从未出现过的值类型泛型组合，真机就会直接抛出 `ExecutionEngineException`。

- **生产级防护手段**：
  - 在需要反射访问的类、构造函数或方法上显式标注 **`[UnityEngine.Scripting.Preserve]`**；
  - 在 `Assets/` 目录下编写 **`link.xml`**，按程序集或命名空间批量豁免裁剪；
  - 对于必须反射调用的值类型泛型，在专门的 `AotPreserve` 静态类中写一段不可达但会被编译的占位引用，强制 IL2CPP 提前生成对应机器码。

---

## 第 2 章：反射性能优化路线

只要遵循**“初始化期反射一次，运行期零反射调用”**的原则，就能兼得架构解耦与接近原生的性能：

![反射调用性能优化路线](/img/posts/refdel-ch2-reflection-opt.svg)

### 2.1 四种方案横向对比

| 方案 | 运行期速度 | GC 分配 | Unity IL2CPP (AOT) 兼容性 | 适用场景 |
| :--- | :---: | :---: | :---: | :--- |
| **`MethodInfo.Invoke`** | 极慢（~30x-50x） | 有（`object[]` + 装箱） | 兼容（需防裁剪） | 仅限编辑器工具或启动期一次性调用 |
| **`Expression.Compile` / `IL Emit`** | 接近原生 | 无 | **受限**（iOS 禁止动态生成机器码，会退化或报错） | .NET 服务端 / 纯 JIT 桌面端 |
| **`Delegate.CreateDelegate` 缓存** | **接近原生** | **零 GC** | **全平台完美兼容** | **Unity 客户端生产首选**（网络协议派发、UI 路由） |
| **C# Source Generator** | 与手写代码一致 | 零 GC | 全平台完美兼容 | 彻底消灭运行时反射的现代最优解 |

---

### 2.2 生产级实践：启动期反射转 `Delegate.CreateDelegate` 缓存

以游戏网络协议分发为例：启动时扫描一次带特性的处理函数，用 `Delegate.CreateDelegate` 转为强类型 `Action<byte[]>` 缓存到字典中，运行期收到协议直接 $O(1)$ 查表调用，全程零装箱、零反射：

```csharp
using System;
using System.Collections.Generic;
using System.Reflection;
using UnityEngine.Scripting;

[AttributeUsage(AttributeTargets.Method)]
public sealed class NetMsgAttribute : PreserveAttribute
{
    public int MsgId { get; }
    public NetMsgAttribute(int msgId) => MsgId = msgId;
}

public static class NetMsgRouter
{
    private static readonly Dictionary<int, Action<byte[]>> s_Handlers = new();

    // 仅在游戏启动初始化阶段调用一次
    public static void RegisterAssembly(Assembly assembly)
    {
        foreach (Type type in assembly.GetTypes())
        {
            foreach (MethodInfo method in type.GetMethods(BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic))
            {
                var attr = method.GetCustomAttribute<NetMsgAttribute>();
                if (attr == null) continue;

                // 将 MethodInfo 绑定为强类型静态委托，运行期零装箱、零反射
                var handler = (Action<byte[]>)Delegate.CreateDelegate(typeof(Action<byte[]>), method);
                s_Handlers[attr.MsgId] = handler;
            }
        }
    }

    // 热路径：O(1) 查表 + 强类型直接调用
    public static void Dispatch(int msgId, byte[] payload)
    {
        if (s_Handlers.TryGetValue(msgId, out var handler))
        {
            handler(payload);
        }
    }
}
```

---

## 第 3 章：`MulticastDelegate` 底层结构与 `event` 封装机制

### 3.1 委托的底层三字段与不可变性

在 C# 中声明一个 `delegate`（或使用系统内置泛型委托 `Action<...>` / `Func<...>`），编译器会自动生成一个继承自 **`System.MulticastDelegate`** 的密封类。每个委托实例内部核心维护三个字段：

![MulticastDelegate 内部结构与 event 访问器封装原理](/img/posts/refdel-ch3-delegate-event.svg)

1. **`_target`**：当委托绑定的是实例方法时，保存该对象实例的强引用（**这也是引发内存泄漏的根源**）；绑定静态方法时为 `null`。
2. **`_methodPtr`**：指向目标方法机器码的底层函数指针。
3. **`_invocationList`**：当通过 `+=` 挂载了多个监听者形成多播委托时，保存一个 `Delegate[]` 数组，调用时按注册顺序依次执行；如果委托带返回值（如 `Func<int>`），直接 `Invoke()` 只会返回**最后一个**订阅者的返回值。

- **委托不可变（Immutable）带来的两个工程细节**：
  - **`+=` 与 `-=` 会触发数组重建与 GC**：委托对象创建后不可修改，每次 `+=` / `-=` 底层都会调用 `Delegate.Combine` / `Delegate.Remove` 分配新数组并拷贝已有元素。因此在 `Update` 或战斗高频循环中，切忌反复增删委托监听。
  - **多播异常会阻断后续订阅者**：如果第 1 个监听回调抛出未捕获异常，排在后面的监听者将全部得不到执行。核心全局事件总线建议遍历 `GetInvocationList()` 或按列表循环加异常隔离。

---

### 3.2 `event` 关键字的编译器底层展开

`event` 不是一种独立于委托的新类型，而是**对委托字段的访问权限封装**（类似于属性 `get`/`set` 对私有字段的封装）。当你写下：

```csharp
public event Action OnDamage;
```

编译器在底层会自动展开为三部分：
1. 一个 **`private Action OnDamage;`** 私有委托字段；
2. 两个带线程安全原子操作（`Interlocked.CompareExchange`）的访问器方法 **`public add_OnDamage`**（对应 `+=`）和 **`public remove_OnDamage`**（对应 `-=`）。

因为底层字段是私有的，外部调用方**只能通过 `+=` / `-=` 订阅或退订**，彻底杜绝了外部代码误写 `player.OnDamage = null;` 清空他人监听，或绕过发布者直接调用 `player.OnDamage.Invoke()` 伪造事件的隐患。

---

## 第 4 章：Unity 事件内存泄漏防范与工程规范

### 4.1 强引用泄漏链路与 `Destroy` 假释放现象

在 Unity 中，最常见的内存泄漏往往不是“忘了 `Destroy`”，而是**“已经 `Destroy(view.gameObject)` 了，但长生命周期对象里的事件依然死死拽着 `View`”**：

![Unity 事件强引用泄漏链路与工程防泄漏规范](/img/posts/refdel-ch4-event-leak-unity.svg)

当全局单例 `Model` 或 `EventBus`（GC Root）的事件订阅了某个短生命周期 UI `View` 的实例方法 `UpdateUI` 时，委托内部的 `_target` 字段就建立了一条从 GC Root 指向 `View` 的强引用链。即使随后调用 `Destroy(view.gameObject)`：
- C++ 层的 `GameObject` 确实被销毁了；
- 但 **C# 层的 `View` 托管对象及其引用的大数组/集合依然无法被 Boehm GC 回收**；
- 更危险的是，下次 `Model` 触发事件时还会回调到已销毁的 `View.UpdateUI`，如果里面访问了 `transform` 或 UI 组件，会直接抛出 `MissingReferenceException`。

---

### 4.2 两大高频踩坑与四条工程防泄漏铁律

1. **匿名 Lambda 订阅无法直接 `-=` 反注册**：
   写 `model.OnChanged += () => Refresh();` 后再写 `model.OnChanged -= () => Refresh();` 是**完全无效的**——编译器为两处 Lambda 生成了两个不同的委托实例，移除时匹配不到，导致永久泄漏。若必须用 Lambda，必须先保存到类成员字段再对称 `-=`，或优先绑定具名成员方法。
2. **`UnityEvent` vs C# `event` 选型**：
   `UnityEvent` 的价值在于支持在 Inspector 面板上拖拽配置回调（适合策划/美术在预制体上配按钮点击或动画节点）；但它的序列化与调用开销明显高于原生 C# `event`。**纯代码层面的高频通信（战斗伤害、属性变化、红点刷新）一律使用 C# `event` 或轻量事件总线**。

- **生产防泄漏四条铁律**：
  1. **严格对称注册与反注册**：普通生命周期组件用 `Awake/Start (+=)` 配 `OnDestroy (-=)`；**进出对象池复用的 UI 或特效组件必须用 `OnEnable (+=)` 配 `OnDisable (-=)`**。
  2. **UI 基类统一托管句柄**：在 `BasePanel` 中封装 `Subscribe` 辅助方法统一记录已注册的事件解绑委托，在 `OnDestroy()` 中自动批量清理，避免业务同学漏写 `-=`。
  3. **单例 Model 提供切场清理口**：在切换大场景（如退出战斗返回主城）时，由框架层统一清理战斗域内的事件订阅者作为兜底。
  4. **跨 Lua 绑定成对置空**：若用 xLua/ToLua 把 Lua 函数绑定到了 C# 的 `Action` / `event` 上，界面关闭时务必在 C# 侧移除该回调或置空，避免两侧虚拟机互相锁死引用。

```csharp
public class PlayerHudView : MonoBehaviour
{
    private PlayerModel m_Model;

    public void Bind(PlayerModel model)
    {
        Unbind(); // 防止重复绑定导致回调触发两次
        m_Model = model;
        if (m_Model != null)
            m_Model.OnHpChanged += HandleHpChanged;
    }

    private void OnDestroy()
    {
        Unbind();
    }

    private void Unbind()
    {
        if (m_Model != null)
        {
            m_Model.OnHpChanged -= HandleHpChanged;
            m_Model = null;
        }
    }

    private void HandleHpChanged(int currentHp, int maxHp)
    {
        // 更新血条 UI...
    }
}
```
