---
title: 【C++】虚函数
toc: true
categories:
  - 技术笔记
  - C++
cover: /img/covers/gen/C-虚函数.png
date: 2025-06-05
updated: 2026-12-16
tags:
  - C++
  - 面向对象
  - 多态
  - 虚函数
  - vtable
  - RTTI
description: 深入剖析 C++ 虚函数与运行时多态的底层内存模型：单继承下的 vptr / vtable 与 RTTI（type_info）布局、多继承 this 指针偏移调整（Thunk）与菱形虚继承机制、构造/析构期 vptr 动态改写与虚析构函数，以及虚函数性能开销、去虚拟化与 CRTP 替代方案。
---

本文从对象内存布局与编译器底层生成逻辑出发，系统梳理 C++ 虚函数与运行时多态的实现机制，共分为四个章节：**单继承下的 `vptr` / `vtable` 内存布局与 RTTI 位置**、**多继承 `this` 指针偏移调整（Thunk）与菱形虚继承**、**构造/析构期 `vptr` 动态改写与虚析构函数**、**虚函数性能开销、去虚拟化（Devirtualization）与 CRTP / C 语言模拟**。

---

## 第 1 章：单继承下的 `vptr` / `vtable` 内存布局与 RTTI 位置

### 1.1 静态联编与动态联编

C++ 的多态按函数地址绑定的时机分为两类：

| 类型 | 别名 | 典型实现方式 | 绑定时机 |
| :--- | :--- | :--- | :--- |
| **编译时多态** | 静态联编（Early Binding） | 函数重载、运算符重载、模板、CRTP | 编译期直接确定目标函数地址，可完全内联 |
| **运行时多态** | 动态联编（Late Binding） | 继承 + `virtual` 虚函数（通过基类指针/引用调用） | 运行期查虚函数表确定目标函数地址 |

注意一个常被忽略的前提：**只有通过指针或引用调用虚函数时才会触发动态联编**；如果直接通过值对象（`Derived d; d.speak();`）调用，编译器在编译期就能确定具体类型，通常会直接静态绑定。

---

### 1.2 单继承的 `vptr`、`vtable` 与 RTTI 真实布局

只要一个类声明了虚函数（或继承了含虚函数的基类），编译器就会在编译期为该类生成一张**虚函数表（vtable）**并存放在只读数据段（`.rodata`）中，同类的所有对象实例**共享这一张虚表**；同时在每个对象实例的内存头部（偏移 `+0` 处）隐式插入一个**虚表指针（`vptr`，64 位平台占 8 字节）**。

以 GCC / Clang 遵循的主流 **Itanium C++ ABI** 为例，虚函数表并非只有函数指针，它的**负偏移处还存放着对象偏移量与 RTTI 运行时类型信息**：

![单继承下的 vptr / vtable 内存布局与 RTTI 位置](/img/posts/vfunc-ch1-single-vtable-rtti.svg)

1. **`[-16]` 处：`offset-to-top`**：当前子对象相对完整派生类首地址的字节偏移。单继承下为 `0`；多继承中次基类虚表的该字段为负值（用于 `dynamic_cast<void*>` 找到完整对象首地址）。
2. **`[-8]` 处：`&typeinfo(Derived)`（RTTI 指针）**：指向该类的 `std::type_info` 元数据，支撑 `typeid(*p)` 与 `dynamic_cast` 的运行时类型检查（MSVC 同样把 RTTI Complete Object Locator 指针放在 `vptr` 的负偏移 `[-8]` 处）。
3. **`[+0]`、`[+8]` ...（`vptr` 直接指向 `[+0]`）**：按声明顺序排列的虚函数地址槽位。若派生类 `override` 了基类虚函数，对应槽位被替换为派生类实现地址；未重写的槽位保留基类函数地址；派生类新增的虚函数追加在表尾。

当执行 `Base* p = new Derived(); p->speak();` 时，CPU 底层执行三步间接寻址：
1. 读取 `p` 指向地址的前 8 字节，取出 `vptr`；
2. 加上 `speak` 在编译期已确定的槽位偏移（例如 `+0`），从 `.rodata` 虚表中取出 `&Derived::speak`；
3. 将 `p` 作为隐藏参数 `this` 传入寄存器（如 x86-64 System V ABI 下的 `rdi`），间接 `call` 该函数地址。

---

## 第 2 章：多继承、`this` 指针偏移调整（Thunk）与菱形虚继承

### 2.1 多继承下的双 `vptr` 与 Non-virtual Thunk

当派生类 `Derived` 同时继承两个各自包含虚函数的基类 `Base1` 和 `Base2` 时，`Derived` 对象内部不再只有一个 `vptr`，而是**按继承顺序依次嵌入 `Base1` 子对象（含 `vptr_Base1`）和 `Base2` 子对象（含 `vptr_Base2`）**。此时编译器会为 `Derived` 生成一张主虚表和一张次虚表：

![多继承双 vptr + Thunk 偏移调整 与 菱形虚继承布局](/img/posts/vfunc-ch2-multi-diamond-thunk.svg)

这里藏着一个经典问题：假设 `Base1` 占 16 字节，那么 `Base2` 子对象位于 `Derived` 对象的 `+16` 字节处。当我们写下：

```cpp
Derived d;
Base2* p2 = &d; // 编译器自动把地址加上 +16（若 &d 为 nullptr 则保持 0）
p2->f2();       // 假设 Derived 重写了 Base2::f2()
```

此时传入的 `this` 指针其实是 `Base2*`（指向 `+16`），而 `Derived::f2()` 内部访问成员时默认假设 `this` 指向的是完整 `Derived` 对象的首地址（`+0`）。如果直接跳转，所有成员读写都会错位 16 字节！

**编译器的解法——Non-virtual Thunk（跳板函数）**：
次虚表（`vptr_Base2` 所指）中 `f2()` 的槽位并不会直接存放 `&Derived::f2`，而是指向编译器自动生成的一小段只有两条汇编指令的 **Thunk 跳板代码**：
1. 把 `this` 指针减去偏移量（`sub rdi, 16`），将 `Base2*` 还原为 `Derived*`；
2. 无条件跳转（`jmp Derived::f2`）到真正的函数体执行。

---

### 2.2 菱形虚继承（`virtual public`）的内存布局

在菱形继承（`B` 和 `C` 都继承 `A`，`D` 同时继承 `B` 和 `C`）中：
- **普通继承**会导致 `D` 对象内部包含**两份独立的 `A` 子对象**，不仅浪费内存，而且访问 `d.a` 时会因二义性编译报错。
- **虚继承（`class B : virtual public A`、`class C : virtual public A`）**保证无论继承链多深，最终派生类 `D` 内只保留**唯一一份共享的虚基类 `A` 子对象**，并且通常将 `A` 沉底摆放在对象内存末尾。

由于 `B` 子对象到共享基类 `A` 的距离会随着最终派生类的不同而动态变化（单独的 `B` 对象与嵌在 `D` 里的 `B` 子对象偏移量不同），编译器无法在编译期写死偏移常数：
- **Itanium ABI（GCC / Clang）**：在虚表的负偏移区域额外存入 **`vbase_offset`**，运行期通过 `vptr` 查出到虚基类 `A` 的偏移量再寻址。
- **MSVC ABI**：在对象内额外插入一个虚基类表指针 **`vbptr`**，指向存储偏移量的 **`vbtable`**。

因此，虚继承虽然解决了菱形二义性，但**每次访问虚基类成员都要多一次内存间接寻址**，且对象体积进一步增大。工程中应尽量用“组合”或“纯虚接口类（无成员变量）”替代复杂的菱形虚继承。

---

## 第 3 章：构造/析构期 `vptr` 动态改写与虚析构函数

### 3.1 为什么构造和析构期间调用虚函数不触发多态？

从语法上讲，在基类构造函数或析构函数里调用虚函数是合法的，但它**永远只会绑定到当前正在构造或析构的这一层类的实现，而不会多态调用派生类的重写版本**。

背后的底层机制非常直接：**编译器会在每一层构造函数体的开头（以及析构函数体的开头）自动插入一条指令，逐层改写对象头部的 `this->vptr`**：

![构造与析构全生命周期中 vptr 指向的逐层动态改写](/img/posts/vfunc-ch3-ctor-dtor-vptr.svg)

1. **构造顺序（`Base()` → `Derived()`）**：
   - 执行 `Base()` 时，编译器先写 `this->vptr = &Base::vtable`，再执行 `Base()` 函数体。此时 `Derived` 的成员变量尚未初始化，如果允许调用 `Derived::init()`，就会读取到未初始化的随机脏内存甚至空指针崩溃。
   - 离开 `Base()` 进入 `Derived()` 时，编译器立刻把 `this->vptr` 改写为 `&Derived::vtable`，再初始化 `Derived` 成员。至此对象才真正成为 `Derived`。
2. **析构顺序（`~Derived()` → `~Base()`）**：
   - 先执行 `~Derived()` 释放派生类成员和资源；
   - 进入 `~Base()` 函数体前，编译器将 `this->vptr` 回退为 `&Base::vtable`。此时派生类部分已被销毁，回退 `vptr` 能防止 `~Base()` 里的虚调用访问已销毁的子类成员。

如果业务确实需要在对象创建后执行多态初始化，标准做法是采用**工厂函数（Factory）**或**两阶段初始化（构造完成再显式调用 `obj->Init()`）**。

---

### 3.2 虚析构函数与纯虚析构函数

- **多态基类必须声明 `virtual ~Base() = default;`**（或将析构函数设为 `protected` 禁止通过基类指针 `delete`）：
  如果基类析构函数不是虚函数，当外部执行 `Base* p = new Derived(); delete p;` 时，编译器会静态绑定到 `~Base()`，彻底跳过 `~Derived()`，不仅导致派生类持有的堆内存/文件句柄泄漏，在 C++ 标准中更直接属于**未定义行为（UB）**。
- **纯虚析构函数必须提供函数体**：
  如果想把一个没有其他合适纯虚函数的类做成抽象基类，可以写 `virtual ~Base() = 0;`。但因为派生类析构完毕后**必定会自动调用基类析构函数**，所以必须在类外补上空实现 `Base::~Base() {}`，否则链接阶段会报 `undefined reference`。

---

## 第 4 章：虚函数性能开销、去虚拟化与工程替代方案

### 4.1 虚函数的三座性能大山

在游戏客户端引擎（如每帧更新数万个粒子、骨骼节点或物理刚体）的热点循环中，滥用虚函数会带来远超“多一次指针跳转”的真实代价：

![虚函数性能开销来源 vs 去虚拟化 / CRTP 静态多态](/img/posts/vfunc-ch4-overhead-crtp-c.svg)

1. **阻断编译器内联（Inline）——最大的隐性开销**：
   普通短小函数（如 `GetPosition()`）会被编译器直接内联展开，进而触发常量传播、死代码消除和循环 SIMD 向量化；而虚函数在编译期无法确定实际目标，内联优化被彻底阻断，哪怕函数体只有一行代码也必须走完整的函数调用栈帧开销。
2. **间接寻址的 Cache Miss 与分支预测失败**：
   每次虚调用都要先读对象头部的 `vptr`，再根据 `vptr` 去 `.rodata` 读虚表，最后执行间接跳转（Indirect Call）。如果一个容器 `std::vector<Entity*>` 里随机混杂了十几种不同子类，CPU 的间接分支预测器（BTB）命中率会骤降，频繁触发流水线冲刷。
3. **对象体积膨胀**：
   每个含虚函数的对象多出 8 字节 `vptr`。对于 `Vector3`、`Color`、粒子结构体这类高频小对象，绝不应添加任何虚函数，否则会直接挤占 CPU L1/L2 Cache 容量。

---

### 4.2 去虚拟化（Devirtualization）与 CRTP 静态多态

针对上述开销，现代 C++ 工程中主要有三种优化手段：

1. **用 `final` 辅助编译器去虚拟化**：
   如果确定某个派生类不再被继承（`class Bullet final : public Entity`）或某个重写函数不再被覆写（`void Update() override final`），显式加上 `final`。当编译器通过 `Bullet*` 调用 `Update()` 时，就能把间接虚调用直接退化为静态直接调用甚至内联展开。
2. **CRTP（奇异递归模板模式）实现零开销静态多态**：
   把派生类类型作为模板参数传给基类，在编译期通过 `static_cast<Derived*>(this)` 完成派发，完全消除 `vptr` 与虚表寻址：

```cpp
template <typename Derived>
class Shape {
public:
    float Area() const {
        // 编译期静态派发，零 vptr 开销，可完全内联
        return static_cast<const Derived*>(this)->AreaImpl();
    }
};

class Circle : public Shape<Circle> {
public:
    explicit Circle(float r) : m_Radius(r) {}
    float AreaImpl() const { return 3.1415926f * m_Radius * m_Radius; }
private:
    float m_Radius;
};
```

3. **数据导向（DOD）按类型分桶**：
   在 ECS 或高性能游戏模块中，与其把所有对象塞进同一个基类指针数组里逐个虚调用，不如按具体类型拆成多个连续内存数组批量更新，从根源上同时解决虚调用和 Cache Miss。

---

### 4.3 附：在 C 语言中手动模拟虚函数表

理解 C++ 虚函数最彻底的方式，是看它在纯 C 语言中的等价实现——这也是 Linux 内核 `struct file_operations` 和微软 COM 组件底层的真实写法：

```c
#include <stdio.h>

// 1. 显式定义虚函数表（函数指针结构体）
typedef struct {
    void (*speak)(void* self);
} AnimalVTable;

// 2. "基类"结构体头部放置 vptr 指针
typedef struct {
    const AnimalVTable* vptr;
    const char* name;
} Animal;

static void dog_speak(void* self) {
    Animal* a = (Animal*)self;
    printf("%s: Woof!\n", a->name);
}

// 3. 全局静态虚表（对应 C++ 编译期生成在 .rodata 中的 vtable）
static const AnimalVTable g_DogVTable = { dog_speak };

void init_dog(Animal* a, const char* name) {
    a->vptr = &g_DogVTable; // 对应构造函数中编译器自动写入 vptr
    a->name = name;
}

int main(void) {
    Animal dog;
    init_dog(&dog, "Buddy");
    dog.vptr->speak(&dog);  // 对应 p->speak() 的三步间接寻址
    return 0;
}
```
