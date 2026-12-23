import type { PostItem } from './posts';

// Each post has one place in the reading order. Other topics can still list it as related reading.
export const knowledgeTracks = [
  {
    slug: 'unity',
    title: 'Unity 引擎核心与优化',
    description: '从生命周期、协程/多线程、UGUI 源码到 URP 渲染管线、DrawCall 合批、Boehm GC 与 xLua 热更新机制。',
    categories: ['Unity'],
    cta: '浏览 Unity 专题',
    paths: [
      {
        id: 'performance',
        title: 'Unity 性能优化',
        steps: [
          ['【Unity】生命周期函数', '一帧里，脚本更新、物理步进和相机跟随分别发生在什么时候？'],
          ['【Unity】协程与多线程', '哪些任务适合跨帧执行，哪些值得交给工作线程？'],
          ['【Unity】GC原理与优化', '怎样从 Profiler 里的卡顿帧追到分配内存的那行代码？'],
          ['【Unity】资源加载与热更新', '界面关闭后加载才完成，谁来释放资源句柄？'],
          ['【Unity】UGUI源码解读', '修改一张 Image 后，谁负责重新生成网格？'],
          ['【Unity】UI与渲染优化', '画布和图集怎么拆，才能减少界面刷新时的开销？'],
          ['【Unity】DrawCall与合批优化', '为什么相同材质的对象仍会分成多次绘制？'],
          ['【Unity】URP渲染管线架构与RenderFeature实战', '如何选择渲染时机，为选中的角色加上描边？'],
        ],
        further: '【图形学】现代渲染管线与Shader编程精要',
      },
      {
        id: 'simulation',
        title: '角色动画、物理与批量更新',
        steps: [
          ['【Unity】动画系统', '如何用混合树和动画层组合角色动作？'],
          ['【Unity】物理系统', '刚体为什么会穿过墙面，如何选择碰撞检测方式？'],
          ['【Unity】ECS数据导向架构与JobSystem实战', '同一帧要更新大量实体，数据如何排列和并行处理？'],
        ],
        further: '【算法】图与搜索算法',
      },
      {
        id: 'hot-update',
        title: '资源管理与脚本热更新',
        steps: [
          ['【Unity】内存与资源管理', '频繁复用的对象和整包加载的资源各该如何管理？'],
          ['【Unity】Lua编程与xLua热更新机制', '如何从资源包加载脚本，让 Lua 和 C# 互相调用？'],
        ],
        further: '【项目实战】LEngine框架',
      },
    ],
  },
  {
    slug: 'languages',
    title: 'C++ 与 C# 语言底层',
    description: '剖析 C++ 对象内存布局、虚函数表（vtable）、右值移动语义、STL 容器底层实现与 .NET CLR 运行时。',
    categories: ['C++', 'C#'],
    cta: '浏览语言底层',
    paths: [
      {
        id: 'cpp',
        title: 'C++ 对象模型与现代语言特性',
        steps: [
          ['【C++】整体框架', '语言基础、标准库和类设计之间有什么联系？'],
          ['【C++】关键字', 'const、static 和 extern 分别约束了什么？'],
          ['【C++】类型转换', '向下转型时，哪些错误能在运行时发现？'],
          ['【C++】虚函数', '通过基类指针调用函数时，程序如何找到具体实现？'],
          ['【C++】内存管理', 'RAII 和智能指针怎样表达资源的所有权？'],
          ['【C++】值语义与移动', '什么时候需要深拷贝，什么时候可以转移资源？'],
          ['【C++】模板泛型与现代C++核心特性', '如何在模板中保留实参的值类别？'],
          ['【C++】STL与容器底层', '容器扩容后，哪些迭代器和引用会失效？'],
          ['【C++】多线程并发与C++11内存模型', '一个线程写入的数据，另一个线程何时能看到？'],
        ],
        further: '【Unity】ECS数据导向架构与JobSystem实战',
      },
      {
        id: 'csharp',
        title: 'C# 运行时与异步编程',
        steps: [
          ['【CSharp】.NET平台', '一段 C# 代码经过哪些步骤才变成机器指令？'],
          ['【CSharp】类型与参数传递', '传参时究竟复制了什么，装箱又发生在哪里？'],
          ['【CSharp】反射与委托', '事件订阅为什么会让已经关闭的界面留在内存中？'],
          ['【CSharp】迭代器', 'yield return 怎样记住上一次暂停的位置？'],
          ['【CSharp】异步编程与高性能内存', 'await 之后的代码由谁调度，如何减少临时分配？'],
        ],
        further: '【Unity】协程与多线程',
      },
    ],
  },
  {
    slug: 'graphics-and-projects',
    title: '实时渲染与客户端框架',
    description: '现代渲染管线与 Shader 编程（MVP / PBR / GPU 架构）、OpenGL 场景漫游系统与商业级客户端框架设计。',
    categories: ['图形学', '项目实战'],
    cta: '浏览实战与图形',
    paths: [
      {
        id: 'rendering',
        title: '从坐标变换到场景渲染',
        steps: [
          ['【计算机基础】线性代数与 3D 数学', '怎样把模型顶点变换到相机的视野中？'],
          ['【图形学】现代渲染管线与Shader编程精要', '顶点经过光栅化后，怎样得到屏幕上的像素？'],
          ['【图形学】PBR 基于物理的渲染与阴影技术', '材质、环境光和阴影如何共同决定表面颜色？'],
          ['【项目实战】OpenGL漫游系统', '地形、水面和天空盒如何组成可以漫游的场景？'],
        ],
        further: '【Unity】URP渲染管线架构与RenderFeature实战',
      },
      {
        id: 'frameworks',
        title: 'Unity 客户端框架设计',
        steps: [
          ['【项目实战】GameplayFrameWork框架', '事件、对象池和资源管理模块如何配合？'],
          ['【项目实战】LEngine框架', '框架引入异步加载和热更新后，模块边界如何变化？'],
        ],
        further: '【Unity】资源加载与热更新',
      },
    ],
  },
  {
    slug: 'foundations-and-ai',
    title: '计算机基础与 AI 探索',
    description: '数据结构、操作系统、计算机网络、离散数学体系化笔记，以及图论搜索算法与 AI Coding 工程实践。',
    categories: ['计算机基础', 'AI探索', '数据结构', '算法', '网络'],
    cta: '浏览基础与 AI',
    paths: [
      {
        id: 'systems',
        title: '从硬件到程序运行',
        steps: [
          ['【计算机基础】计算机组成原理', 'CPU 如何取指令，缓存命中率为什么会影响执行速度？'],
          ['【计算机基础】操作系统', '操作系统怎样在多个进程之间分配 CPU 和内存？'],
          ['【计算机基础】编译原理与链接', '源文件怎样合并成可执行程序，符号地址如何确定？'],
          ['【计算机基础】为什么开发云服务器首选Linux', '搭建远程构建机时，哪些系统特性最有用？'],
        ],
        further: '【C++】多线程并发与C++11内存模型',
      },
      {
        id: 'algorithms',
        title: '数据结构与算法实践',
        steps: [
          ['【计算机基础】离散数学', '如何用集合、关系和图描述离散问题？'],
          ['【计算机基础】数据结构', '怎样根据访问和修改方式选择数据结构？'],
          ['【数据结构】哈希表', '两个键落入同一位置后，怎样继续查找？'],
          ['【算法】排序算法大全', '如何权衡排序的时间、空间和稳定性？'],
          ['【项目实战】哈夫曼编码压缩系统', '如何通过字符频率构建一棵编码树？'],
          ['【算法】图与搜索算法', '角色从起点走到终点，如何减少无效的路径搜索？'],
        ],
        further: '【Unity】物理系统',
      },
      {
        id: 'networking',
        title: '从网络协议到多人游戏同步',
        steps: [
          ['【计算机基础】计算机网络', '一个数据包从应用程序出发后经过哪些层？'],
          ['【网络】游戏客户端网络基础', '客户端如何拆包、处理丢包和恢复断开的连接？'],
          ['【网络】帧同步与状态同步', '面对延迟和抖动，如何让玩家看到连贯的动作？'],
        ],
        further: '【Unity】物理系统',
      },
      {
        id: 'ai-tools',
        title: '用 AI 维护技术博客',
        steps: [
          ['【AI探索】用ClaudeCode维护技术博客', '重启旧博客时，哪些操作适合交给 AI？'],
          ['【AI探索】自动化封面生成系统', '怎样根据文章主题自动绘制封面？'],
          ['【AI探索】AI Agent 与 MCP 工具链工程实践', '当工具越来越多，Agent 如何发现并调用合适的工具？'],
        ],
        further: '【随笔】学习方法论',
      },
      {
        id: 'notes',
        title: '学习与工程随笔',
        steps: [
          ['【随笔】学习方法论', '零散的知识点怎样整理成体系？'],
          ['【随笔】最近的所思所想', '刚接手大型项目时，怎样逐步摸清陌生系统？'],
        ],
        further: '【AI探索】用ClaudeCode维护技术博客',
      },
    ],
  },
];

export function getReadingPaths(posts: PostItem[]) {
  const bySlug = new Map(posts.map(post => [post.slug, post]));
  const assigned = new Set<string>();

  function findPost(slug: string) {
    const post = bySlug.get(slug);
    if (!post) throw new Error(`阅读路线引用了不存在或未发布的文章「${slug}」`);
    return post;
  }

  return knowledgeTracks.flatMap(track => track.paths.map(path => {
    const steps = path.steps.map(([slug, question]) => {
      if (assigned.has(slug)) throw new Error(`文章「${slug}」重复出现在阅读路线中`);
      assigned.add(slug);
      return { post: findPost(slug), question };
    });
    return {
      track,
      id: path.id,
      title: path.title,
      url: `/topics/${track.slug}/#${path.id}`,
      minutes: steps.reduce((sum, step) => sum + step.post.readingMinutes, 0),
      steps,
      further: findPost(path.further),
    };
  }));
}
