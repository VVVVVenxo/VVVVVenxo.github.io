---
title: 【C++】虚函数
toc: true
categories:
  - 技术笔记
  - C++
cover: /img/covers/gen/C-虚函数.png
date: 2025-06-05
updated: 2026-12-31
tags:
  - C++
  - 面向对象
  - 多态
  - 虚函数
  - vtable
  - RTTI
description: 梳理 C++ 虚函数与运行时多态的底层原理：单继承虚函数表布局、多继承 this 指针调整与菱形虚继承、构造和析构期间的 vptr 变化、虚析构函数以及性能开销与静态多态替代方案。
---

## 概述

虚函数是 C++ 实现**运行时多态**的核心机制：通过基类指针或引用调用成员函数时，程序会根据指针实际指向的派生类类型，在运行期决定调用哪一份实现。

---

## 一、静态与动态联编

C++ 的多态按函数地址确定的时机分为两类：

| 类型 | 绑定时机 | 常见实现方式 | 特点 |
| :--- | :--- | :--- | :--- |
| **编译时多态（静态联编）** | 编译期确定调用地址 | 函数重载、模板、CRTP | 无额外运行期开销，可直接内联 |
| **运行时多态（动态联编）** | 运行期查虚函数表 | 继承 + `virtual` 虚函数 | 灵活，但需要通过指针或引用调用 |

需要注意的是：**只有通过基类指针或引用调用虚函数时才会触发动态联编**；如果直接通过普通值对象（`Derived d; d.speak();`）调用，编译器在编译期就能确定具体类型，会直接静态绑定。

---

## 二、单继承与虚函数表

只要一个类包含虚函数，编译器就会做两件事：
1. 在编译期为该类生成一张**虚函数表（vtable）**，存放在程序的只读数据段，同类的所有对象共享这一张表。
2. 在每个对象实例的内存开头（偏移 `+0` 处）隐式插入一个**虚表指针（`vptr`，64 位下占 8 字节）**，指向该类的虚函数表。

![单继承下的对象内存布局与虚函数表](/img/posts/vfunc-ch1-single-vtable-rtti.svg)

虚函数表里按声明顺序存放虚函数地址：
- 派生类重写（`override`）的虚函数，会覆盖虚表中对应槽位的地址；
- 未重写的虚函数，继续保留基类的函数地址；
- 派生类新增的虚函数，追加在表尾；
- 虚表起始位置的负偏移处还存有 `type_info` 指针，用于支撑 `typeid` 和 `dynamic_cast` 的运行时类型检查（RTTI）。

执行 `Base* p = new Derived(); p->speak();` 时，底层经过三步：读出对象头部的 `vptr` → 按槽位偏移从虚表取出 `&Derived::speak` → 传入 `this` 指针跳转执行。

---

## 三、多继承与虚继承

### 多继承与 this 调整

当派生类 `Derived` 同时继承两个各自带有虚函数的基类 `Base1` 和 `Base2` 时，`Derived` 对象内部会按继承顺序依次包含两个基类子对象，因此会拥有**两个虚表指针**（`vptr_Base1` 和 `vptr_Base2`）。

![多继承双 vptr 布局与菱形虚继承对比](/img/posts/vfunc-ch2-multi-diamond-thunk.svg)

假设 `Base1` 占 16 字节，`Base2` 子对象就位于 `Derived` 的 `+16` 字节处。如果用 `Base2*` 指针指向 `Derived` 对象并调用重写的虚函数 `f2()`：

```cpp
Derived d;
Base2* p2 = &d; // 编译器自动把指针向后偏移 +16 字节
p2->f2();       // Derived 重写了 Base2::f2()
```

此时传入的 `this` 指向的是 `+16`，而 `Derived::f2()` 内部访问成员时默认 `this` 指向对象开头 `+0`。为了避免读写错位，编译器会在次虚表中放一段极短的**跳板代码（Thunk）**：先把 `this` 指针减去 16 还原为 `Derived*`，再跳转到 `Derived::f2()` 执行。

### 菱形虚继承

在菱形继承中（`B` 和 `C` 都继承 `A`，`D` 同时继承 `B` 和 `C`）：
- **普通继承**：`D` 对象内会包含两份独立的 `A` 子对象，不仅浪费空间，直接访问 `d.a` 还会因为二义性报错。
- **虚继承（`virtual public A`）**：无论继承链多长，`D` 对象里只保留一份共享的基类 `A`（通常放在对象末尾），`B` 和 `C` 通过额外的偏移表来定位这份共享的 `A`。

虚继承会增加对象体积，并且每次访问虚基类成员都要多一次查表寻址。工程中应优先使用组合或不含成员变量的纯虚接口类，尽量避免复杂的菱形虚继承。

---

## 四、构造与析构

### 为什么不触发多态

在基类的构造函数或析构函数中调用虚函数，**永远只会调用当前这一层类的实现，不会多态调用派生类的重写版本**。

原因在于编译器会在每一层构造和析构函数开头自动修改对象的 `vptr`：

![对象完整生命周期中 vptr 的动态切换过程](/img/posts/vfunc-ch3-ctor-dtor-vptr.svg)

- **构造时（先基类后派生类）**：执行 `Base()` 时，`vptr` 指向 `Base` 的虚表，此时派生类成员还没初始化，如果调用派生类重写函数就会读到未初始化的内存。进入 `Derived()` 后，`vptr` 才切换为 `Derived` 的虚表。
- **析构时（先派生类后基类）**：`~Derived()` 执行完毕后，派生类成员已经销毁；进入 `~Base()` 时，`vptr` 会退回 `Base` 的虚表，防止访问已销毁的子类数据。

如果确实需要在创建后执行多态初始化，应改用工厂函数，或在构造完成后再显式调用 `Init()`。

### 虚析构函数

- **多态基类的析构函数必须是虚函数**（`virtual ~Base() = default;`）。如果基类析构函数不是虚函数，执行 `Base* p = new Derived(); delete p;` 时只会调用 `~Base()`，跳过 `~Derived()`，导致资源泄漏且属于未定义行为。
- **纯虚析构函数必须提供函数体**：声明 `virtual ~Base() = 0;` 可以让类成为抽象基类，但派生类析构后一定会调用基类析构函数，因此必须在类外补上空实现 `Base::~Base() {}`，否则链接会报错。

---

## 五、性能与替代方案

### 虚函数的开销

在每帧执行数万次的热点循环中（例如粒子更新、物理组件遍历），虚函数的代价不只是“多查一次表”：

1. **阻碍内联优化（最大开销）**：普通短函数编译期可直接内联展开；虚函数在编译期无法确定实际目标，编译器通常无法内联，函数调用本身的开销无法省去。
2. **缓存与分支预测损耗**：每次调用都要经过 `对象 → vptr → 虚表 → 函数地址` 的间接寻址；如果容器里混放了多种不同子类，CPU 的分支预测命中率会下降。
3. **对象体积变大**：每个对象额外多出 8 字节的 `vptr`。像 `Vector3`、`Color` 这类高频小结构体不应使用虚函数。

### final 与 CRTP

对性能敏感的代码，可以用以下方式减少或消除虚函数开销：

- **使用 `final` 辅助去虚拟化**：确定类不再被继承（`class Bullet final : public Entity`）或方法不再被重写时，加上 `final`。编译器通过 `Bullet*` 调用该方法时，可以直接改为静态调用并内联。
- **CRTP 静态多态**：把派生类作为模板参数传给基类，在编译期完成派发，零 `vptr` 开销且支持完全内联：

```cpp
template <typename Derived>
class Shape {
public:
    float Area() const {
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

### 用 C 模拟虚表

虚函数并没有什么魔法，在纯 C 语言中用“函数指针结构体”就能写出等价结构（Linux 内核的 `file_operations` 用的就是这种写法）：

```c
#include <stdio.h>

// 1. 虚函数表：存放函数指针的结构体
typedef struct {
    void (*speak)(void* self);
} AnimalVTable;

// 2. 对象结构体：头部放一个指向虚表的指针
typedef struct {
    const AnimalVTable* vptr;
    const char* name;
} Animal;

static void dog_speak(void* self) {
    Animal* a = (Animal*)self;
    printf("%s: Woof!\n", a->name);
}

// 3. 全局共享虚表
static const AnimalVTable g_DogVTable = { dog_speak };

void init_dog(Animal* a, const char* name) {
    a->vptr = &g_DogVTable; // 相当于构造函数写入 vptr
    a->name = name;
}

int main(void) {
    Animal dog;
    init_dog(&dog, "Buddy");
    dog.vptr->speak(&dog);  // 相当于 C++ 中的 p->speak()
    return 0;
}
```
