---
title: 【C++】模板泛型与现代C++核心特性
toc: true
categories:
  - 技术笔记
  - C++
cover: /img/covers/gen/C-模板泛型与现代C-核心特性.png
date: 2026-11-27 22:30:00
updated: 2026-12-31
tags:
  - C++
  - 模板与泛型
  - 完美转发
  - SFINAE
  - Concepts
  - Lambda
description: 系统梳理 C++ 模板实例化与特化规则、万能引用与完美转发、可变参数模板与折叠表达式、SFINAE 到 C++20 Concepts 的演进，以及 Lambda 与 std::function 的底层实现。
---

## 概述

模板是 C++ 实现泛型编程和编译期计算的基础，而现代 C++（C++11 至 C++20）在此之上引入了完美转发、折叠表达式、Concepts、Lambda 等特性，让泛型代码更安全也更容易读懂。

---

## 一、模板与特化

### 两阶段查找与实例化

模板不是宏的文本替换，编译器分两个阶段处理模板代码：

1. **定义阶段**：在还没代入具体类型 `T` 之前，先检查与 `T` 无关的语法和名称。如果要在模板里使用 `T` 内部的嵌套类型（例如 `T::iterator`），编译器默认会把它当成静态成员变量，必须显式加上 **`typename`**（`typename T::iterator it;`）。
2. **实例化阶段**：遇到具体调用（如 `std::vector<int>`）时，再代入真实类型检查并生成机器码。

对于类模板，编译器采用**按需实例化**：只编译程序中真正调用到的成员函数。即使某个成员函数用到了当前类型不支持的操作，只要没调用它，就不会报错。另外，多个 `.cpp` 实例化出同一份模板函数时，链接器会自动合并重复的弱符号；大型项目里也可以用 `extern template` 减少重复编译耗时。

### 全特化与偏特化

类模板支持针对特定类型定制实现：
- **全特化**：把所有模板参数都固定为具体类型。
- **偏特化**：只固定一部分参数，或限定参数形态（如指针 `T*`、常量指针 `const T*`）。

编译期匹配优先级为：**全特化 > 更具体的偏特化 > 主模板**。标准库里的 `<type_traits>` 就是用偏特化在编译期提取或剥离类型修饰符的：

```cpp
// 主模板：保留原类型
template <typename T>
struct remove_ptr { using type = T; };

// 偏特化：匹配任意指针 T*，剥离一层指针
template <typename T>
struct remove_ptr<T*> { using type = T; };

// 全特化：针对 void* 单独定制
template <>
struct remove_ptr<void*> { using type = unsigned char; };
```

> **注意**：C++ **不支持函数模板的偏特化**。需要为特定类型定制函数逻辑时，优先写普通函数重载、类模板偏特化，或直接使用 C++17 的 `if constexpr`。

### 非类型模板参数

模板参数除了类型（`typename T`），还可以传**编译期常量**（如整型、枚举、指针，C++20 起支持浮点与字面量结构体）。标准库里的栈上定长数组 `std::array<T, N>` 就是典型用法：

```cpp
template <typename T, std::size_t N>
class StaticArray {
    T data_[N]; // 长度在编译期确定，直接在栈上分配
public:
    constexpr std::size_t size() const noexcept { return N; }
};
```

---

## 二、万能引用与转发

### 万能引用与引用折叠

在 C++11 里，`&&` 有两种含义：普通类型后面写 `int&&` 是**右值引用**（只能绑定右值）；而在**发生类型推导**且形式严格为 **`T&&`**（或 `auto&&`）时，它是**万能引用（转发引用）**，既能接收左值，也能接收右值。

> 区分示例：`std::vector<T>::push_back(T&&)` 中，`T` 在实例化类时已经确定，调用函数时不发生推导，因此它是纯右值引用；而 `emplace_back(Args&&...)` 有独立的成员模板参数，才是万能引用。

当实参传入万能引用 `wrapper(T&& arg)` 时，编译器按以下规则推导并执行**引用折叠**（只要出现一次 `&`，结果就是 `&`；只有两个都是 `&&`，结果才是 `&&`）：

| 传入的实参 | 推导出的 `T` | 折叠前形参类型 | 最终形参类型 |
| :--- | :--- | :--- | :--- |
| 左值 `int x` | `int&` | `int& &&` | `int&`（左值引用） |
| 右值 `42` | `int` | `int &&` | `int&&`（右值引用） |

### std::forward 原理

一个容易踩坑的细节：**具名的右值引用形参，在函数体内部本身是左值**（因为它有名字、可以取地址）。如果直接写 `target(arg)`，无论外面传左值还是右值，都会退化为调用拷贝重载。

`std::forward<T>(arg)` 的作用就是把实参原始的左/右值属性恢复出来：

![完美转发全链路：引用折叠与 std::forward 还原值类别](/img/posts/cpp-tpl-ch2-forwarding.svg)

它的底层其实就是一行利用引用折叠的 `static_cast`：

```cpp
template <typename T>
constexpr T&& forward(std::remove_reference_t<T>& arg) noexcept {
    return static_cast<T&&>(arg);
}
```

- 外面传左值时，`T` 为 `int&`，`static_cast<int& &&>` 折叠成 `static_cast<int&>`，保持左值；
- 外面传右值时，`T` 为 `int`，`static_cast<int&&>` 把函数体内的左值 `arg` 重新转回右值引用。
- 对比而言，`std::move(arg)` 不管原值类别，一律无条件强转为右值引用。

---

## 三、参数包与约束

### 可变参数与折叠表达式

可变参数模板（`typename... Args`）允许函数或类接收任意数量、任意类型的参数。在 C++11 里展开参数包通常要写递归终止函数；到了 C++17，直接用**折叠表达式**一行就能原地展开：

```cpp
// 一元左折叠：((a1 + a2) + a3) + ...
template <typename... Args>
constexpr auto sumAll(Args... args) {
    return (... + args);
}

// 逗号折叠：按顺序对每个参数调用函数 f
template <typename Func, typename... Args>
void forEachArg(Func&& f, Args&&... args) {
    (f(std::forward<Args>(args)), ...);
}
```

### if constexpr 分支

普通的 `if` 在运行时判断，编译器必须把 `if` 和 `else` 两个分支都编译通过；而 C++17 的 **`if constexpr`** 在编译期求值，不成立的分支会被直接丢弃，不会参与当前类型的编译检查：

```cpp
template <typename T>
void printInfo(const T& val) {
    if constexpr (std::is_pointer_v<T>) {
        std::cout << *val << '\n'; // 仅当 T 是指针时才编译这一行
    } else {
        std::cout << val << '\n';
    }
}
```

### SFINAE 与 Concepts

泛型代码常需要约束模板参数必须具备某种能力（比如必须是整数，或必须提供 `Serialize` 方法）。

- **C++11/14（SFINAE + `std::enable_if`）**：利用“模板参数替换失败不会报错，而是移出候选重载集”的机制来做筛选。写法较繁琐，出错时编译器报错也往往很长：

```cpp
template <typename T, typename = std::enable_if_t<std::is_arithmetic_v<T>>>
T clampZero(T val) {
    return val > T(0) ? val : T(0);
}
```

- **C++20（`Concepts` + `requires`）**：直接在语法层面清晰声明约束条件，不满足时报错直观，且编译器会自动优先选择约束更具体的重载版本：

```cpp
#include <concepts>

template <typename T, typename Buffer>
concept Serializable = requires(T obj, Buffer& buf) {
    { obj.Serialize(buf) } -> std::same_as<void>;
    { obj.GetByteSize() } noexcept -> std::integral;
};

template <typename Buffer, Serializable<Buffer> T>
void writePacket(Buffer& buf, const T& entity) {
    entity.Serialize(buf);
}
```

### constexpr 系列关键字

| 关键字 | 引入标准 | 作用与特点 |
| :--- | :--- | :--- |
| **`constexpr`** | C++11 | 既可在编译期求值（传入常量时），也可退化为普通运行时函数 |
| **`consteval`** | C++20 | 强制必须在编译期完成计算，传入运行时变量会直接报错 |
| **`constinit`** | C++20 | 要求全局/静态变量在编译期完成初始化（运行期仍可修改），避免跨文件初始化顺序问题 |

---

## 四、Lambda 与 function

### Lambda 闭包展开

Lambda 表达式在编译期会被编译器展开成一个匿名的函数对象类（重载了 `operator()`）：

```cpp
int factor = 3;
int acc = 0;
auto fn = [factor, &acc](int x) {
    acc += x * factor;
    return acc;
};
```

等价于编译器生成了一个带有 `int factor;` 和 `int& acc;` 成员变量、以及 `int operator()(int x) const` 的匿名类。由此可以推导出三个关键特性：

1. **为什么默认不能改按值捕获的变量**：生成的 `operator()` 默认带有 `const` 修饰。要修改按值捕获的副本，需显式加上 `mutable`。
2. **无捕获 Lambda 可以转为 C 函数指针**：捕获列表为空 `[]` 时没有成员状态，编译器会提供向普通函数指针的转换；一旦捕获了变量就无法转换。
3. **异步回调谨防悬空引用**：不要把按引用捕获局部变量的 Lambda 丢进异步队列；在类成员函数里写 `[=]` 实际捕获的是裸指针 `this`，对象提前销毁会野指针崩溃，异步场景应使用 `[self = shared_from_this()]` 或 C++17 的 `[*this]` 值拷贝。

### std::function 与 SOO

不同 Lambda 的类型互不相同。为了把函数指针、成员函数绑定和各种 Lambda 统一存进同一个回调变量或容器，标准库提供了 `std::function`，通过**类型擦除**屏蔽底层差异，并内置了**小对象优化（SOO）**：

![std::function 内存布局与小对象优化（SOO）双路径](/img/posts/cpp-tpl-ch4-lambda-function.svg)

- **小闭包（GCC 下 ≤ 16 字节）**：直接原地构造在 `std::function` 内部的栈缓冲区里，不触发堆分配。
- **大闭包（> 16 字节）**：退化为动态 `new` 到堆上，每次拷贝都会产生堆分配，且每次调用都要经过一次函数指针间接跳转。
- **使用原则**：需要持久化保存的回调（如事件监听、任务队列）用 `std::function` 并保持捕获列表精简；同步立即执行的高频回调形参（如容器遍历、排序比较器）直接用模板参数 `template<typename F> void forEach(F&& cb)`，零开销且可完全内联。
