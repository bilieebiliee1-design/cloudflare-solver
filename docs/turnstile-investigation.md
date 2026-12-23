# Turnstile 打桩攻坚记录

> 本文记录这一轮从「WSL 一直过不了」到「靶站全过」的全过程：
> 用过的方法、踩到的坑、每个坑的根因与解法、以及仍然没解决的东西。
>
> 相关代码提交：`e6c1c40` → `460b17a` → `e6ef02f` → `984b32d` → `643355b` → `db1ba51` → `709ada9`
>
> 文中的靶站地址（`ts-test-a.example.workers.dev`、`ts-a.example.com` 等）、`<sitekey-A>` / `<sitekey-B>` 都是占位符，
> 各类 IP（`192.0.2.x` / `198.51.100.x` / `203.0.113.x`）都是文档保留地址 —— 真实的部署信息不写在仓库里。

---

## 0. TL;DR

| 结论 | 依据 |
| --- | --- |
| **裸 headless 过不了，根因是 UA 里的 `HeadlessChrome`** | 受控矩阵：不修补的 headless **0/9**，headed **9/9**（§4.1）；把修补放到启动参数上之后 headless **72/72**、headed 46/46、不修补 0/10（§22） |
| **默认已改为无头（2026-12-19）** | `HEADLESS=1` 时在启动参数上自动修补 headless 特征，修补后与有头等价（§22 WSL 72/72；§23 Oracle 生产 headed 62/62 vs headless 62/62）；默认无头省约 100–140 MiB 内存、不需要 Xvfb |
| **容器里用 Xvfb 替代显示器** | 镜像装 `xvfb`，entrypoint 仅在 `HEADLESS=0`（有头）时起 `:99` |
| **打桩能过，默认值就是可用配置** | 靶站 A 5/5、glados 5/6、cuttly 6/6，全部 3–5 秒，`/verify` 全 true（§11） |
| **三层身份伪造叠加是元凶** | 启动旗标 / CDP 覆盖 / 移动指纹，单独关任何一层都不够，全关才过（§11） |
| **桩模式下改 UA 单独就是致命的** | 只发一条 `Network.setUserAgentOverride`，0/3（§14） |
| **CF 要求交互时必须点** | 容器里 CF 不静默签发，默认「0 点击」直接 0/6；改成先被动后点击后全过（§13） |
| **IUAM 全程不执行页面 JS** | 挑战页里 `Runtime.evaluate` 过一次就被换发新挑战（§16） |
| **token 不绑 IP、不绑 clearance，但一次性** | A 出口解、B 出口提交仍 `success:true`；复用报 `timeout-or-duplicate`（§18） |
| **clearance 强绑 IP/UA/浏览器栈** | 同出口重放 200，换出口同 cookie 仍 403（§18） |
| **桩模式对「前置 cf_clearance」免疫** | 前置 WAF 的站桩模式下 5.0s 出真 token（§18） |
| **`https://` 上游是真 TLS 代理** | `-x http://` 秒断、`-x https://` 200；桥内已用 rustls 支持（§17） |
| **真 sitekey 的通过率会衰减，过一阵会自己恢复** | cuttly 探针在同一会话内 1/2 → 0/4，换出口后 2/3（§4.4、§9）；2026-12-19 WSL 原生环境掉了约两小时，期间同一出口上 Windows 的真实 Chrome 照常、代码没动，出口 IP 自己切换后恢复（§7.2） |

---

## 1. 方法论：为什么结论可信

这一轮最大的教训不是某个 bug，而是**「怎么测」**。前期大量时间浪费在拿真站做实验上，得出了一堆互相矛盾的结论。

### 1.1 四条纪律

1. **单变量**。每次只改一个东西：旗标集、headless 开关、action/cData、视口、CDP 覆盖……
2. **受控靶站**。自建两个 Cloudflare Worker（`tools/test-sites/`），sitekey 是自己的，
   不用拿别人的站做实验，变量可控。但它们的 sitekey 同样是真 sitekey，短时间打多了一样会衰减（§7.2）。
3. **轮转交错**。多格矩阵不要「跑完 A 全部再跑 B」，而是
   「A/B/C 各跑一次 → 再来一轮」。这样时间轴上的 CF 降级对所有格均匀作用，
   不会偏袒先跑的格子。
4. **控制挑战量**。两次整体衰减（12-09、12-19）都出现在当天打了几十到近两百次挑战之后，
   连 headed 都会掉（§7.2）。一次矩阵不超过 24 个任务，矩阵之间留间隔。

### 1.2 为什么必须自建靶站

真站（cuttly）的通过率不可控：**衰减** —— 同一个客户端环境反复请求同一个 sitekey，CF 会逐步
降级直到直接不渲染挂件（按什么维度衰减见 §7.1、§7.2）。实测：这次会话里 cuttly 探针从
1/2 掉到 0/4，`bodyLen` 从 1020 退回 259。

靶站消除了这个变量，所以靶站上的数字才能归因到代码。

### 1.3 一个关键的观测指纹

排查过程中最有用的信号是 **`bodyLen`（挂件容器内 HTML 长度）**：

| `bodyLen` | 含义 |
| --- | --- |
| **259 ~ 268** | 只有空容器，Turnstile 拒绝渲染/签 token |
| **1020 ~ 1084** | 挂件真的渲染出来了，随后会签 token |

这个数字比「有没有 token」更快、更早地告诉我们 CF 的态度。
凡是 `bodyLen` 卡在 259 的，都是**环境/信誉**问题；凡是 `bodyLen` 上到 1000+ 却拿不到 token 的，
才是**代码/等待逻辑**问题。

---

## 2. 用过的工具与脚本（`tools/`）

### 2.1 自建靶站

| 文件 | 作用 |
| --- | --- |
| `test-sites/worker.js` | 一份实现，两个站差异全在环境变量 |
| `test-sites/site-a/` | non-interactive、无 action/cData、服务端不校验 |
| `test-sites/site-b/` | managed、带 `action=test-login` + `cData=trace-v1`、服务端强校验 |
| `test-sites/check.mjs` | 部署自检：用假 token 的错误码类型判断 secret 是否配对 |
| `test-sites/e2e.mjs` / `verify-clearance.mjs` | 端到端（solver 出 token → 靶站 verify）/ clearance 重放验收 |
| `test-sites/README.md` / `RESULTS-matrix.md` | 部署说明 / 实测数据 |

已部署：

- https://ts-test-a.example.workers.dev — sitekey `<sitekey-A>`
- https://ts-test-b.example.workers.dev — sitekey `<sitekey-B>`

关键设计：`POST /verify` 会把 **siteverify 的原始返回**一并回传，并单独给出
`actionMatch` / `cdataMatch`。这样能区分：

- 「token 根本没拿到」→ 卡在签发阶段
- 「token 拿到了但站点不认」→ 卡在校验阶段

### 2.2 探针

| 脚本 | 作用 |
| --- | --- |
| `stub-probe.js` | **独立**复现打桩（假页面 + Fetch 拦截 + fulfill api.js），不经过 solver |
| `ts-action-probe.js` | hook `turnstile.render`，抓真实站点的 action/cData |
| `fp-dump.js` / `webgl-probe.js` / `widget-size-probe.js` | 指纹快照 / WebGL 可用性 / 挂件尺寸 |
| `headless/fp-diff.mjs` | headed / headless 可观测面差分（顶层 + 跨域 iframe + 请求头 + 输入事件时间线，§22.2） |

### 2.3 压测与矩阵

| 脚本 | 作用 |
| --- | --- |
| `ltest.sh` / `ltest2.sh` | 打固定 url / 任意 url，只统计通过率与耗时 |
| `matrix.sh` / `matrix3.sh` / `matrix4.sh` | sitekey × headless 矩阵 / action、cData 影响签发还是校验 |
| `headless/pass-rate.sh` | 轮转交错的通过率矩阵：每个配置一个 solver（§22.4） |
| `headless/mem-compare.sh` | headed / headless 的 Chrome 进程树内存对比（§22.5） |
| `stub-bisect-emu.sh` / `stub-bisect2.sh` | 用 `TURNSTILE_NO_EMU` 分组二分 CDP 覆盖 |
| `stub-flags-test.sh` / `stub-desktop-test.sh` | 旗标 / 桌面 profile 单变量 |
| `cuttly-*.sh` | cuttly 的对照与衰减测量 |
| `final-check.sh` | 桩模式最终确认 |

### 2.4 启动脚本

| 脚本 | 作用 |
| --- | --- |
| `stub-start.sh` | 打桩模式（循环参数可覆盖） |

---

## 3. 问题清单：现象 → 根因 → 解法

> 每一条都是实测确认过的，不是推测。

### 3.1 headless 与容器

| # | 现象 | 根因 | 解法 |
| --- | --- | --- | --- |
| 1 | Linux 上通过率远低于 Windows | headless 是强自动化信号：UA 里带着 `HeadlessChrome`，CF 不签 token。受控矩阵 headless 0/9 vs headed 9/9（§4.1） | 默认改成 headed；`HEADLESS=1` 时在**启动参数**上修补 headless 特征，修补后与 headed 等价（§22） |
| 2 | 容器里没显示器，headed 起不来 | 无 X server | 镜像装 `xvfb`，`docker/entrypoint.sh` 在 `HEADLESS=0` 时起 `Xvfb :99 -screen 0 1920x1080x24` |
| 3 | `docker build` 卡在下载 Chrome（`curl exit 56`） | WSL2 容器 bridge 传大文件会断 | 用 `docker build --network host`；Dockerfile 里改成下载失败自动降级到 Debian chromium，不再中断构建 |

### 3.2 打桩模式

| # | 现象 | 根因 | 解法 |
| --- | --- | --- | --- |
| 4 | 打桩全 0，`websocket read timed out` | 默认点击参数是**每 30ms 一下、最多 240 下**，7 秒点 240 次把 CDP 点到不响应 | 收敛点击参数（现在默认 1500ms、最多 20 次，§6） |
| 5 | 靶站上打桩也 0/6，而独立探针 3/3 | 假页面 + **多层 CDP 身份覆盖叠加**成可检测的不一致（UA 覆盖 + client hints 头 + 指纹脚本 + 设备度量） | 新增 `TURNSTILE_NO_EMU` 分组开关；默认值后来一路收到 `all`（§11） |
| 6 | 移动指纹 + 假页面 + 真 sitekey 拿不到 token | 移动模拟与假页面组合更易被识别（`bodyLen` 停在 268） | 新增 `TURNSTILE_DEVICE_PROFILE=desktop`（默认） |
| 7 | 完整旗标集下 Turnstile 从「静默签 token」变成「要求交互」 | ~45 个 `--disable-*` 叠加起来是很强的自动化信号（§11.2） | 极简旗标集成为默认，`TURNSTILE_FULL_FLAGS=1` 才回到完整集（§11.3） |

**走过场的排除项**（都做过单变量，单独都不是决定性因素）：假页面结构、窗口/屏幕尺寸不一致、
等待方式（阻塞 `awaitPromise` vs 25ms 轮询）、WebGL / 字体 / GPU。

### 3.3 工具自身的 bug（排查过程中被自己坑过）

| # | 现象 | 根因 | 解法 |
| --- | --- | --- | --- |
| 8 | 第一版矩阵打桩格全部 `no-output` | 探针连 browser 端再 `attachToTarget`，但 `Fetch.*` 命令**漏传 sessionId** | 所有页面域命令都带 sessionId |
| 9 | 同上，事件被处理两遍 | 同时挂了 `ws.onmessage` 和 `ws.on('message')` | 只留一个 handler |
| 10 | 桩页面 token 读不到（`len=0`） | 探针读 `window.__tsToken`，而 solver 假页面用 `__tsTokens` | 兼容三种约定：`__tsToken` / `__tsTokens` / `input[name=ts-response]` |
| 11 | 靶站「找不到挂件」 | 靶站容器是 `<div id="widget">`，solver 靠 `.cf-turnstile` 定位 | 改成与 cuttly 同构：`id="turnstile-container" class="cf-turnstile" data-sitekey=…` |
| 12 | 脚本变量在 wsl 里被吞（`$s` 为空） | `wsl -- bash -c '...$var...'` 透传会丢变量 | 一律写成脚本文件执行 |
| 13 | 脚本里的 `cd()` 覆盖了 shell 内建 `cd` | 函数名撞名 | 改名 `cc_arg` |

---

## 4. 关键实测数据

### 4.1 headless vs headed（6 格 × 3 次 = 18 次，轮转交错）

| cell | render | token | 耗时 ms |
| --- | --- | --- | --- |
| `stub-A-headed` | 3/3 | **3/3** | 7578 / 7623 / 10095 |
| `stub-A-headless` | 3/3 | **0/3** | — |
| `stub-B-headed` | 3/3 | **3/3** | 5096 / 7606 / 7574 |
| `stub-B-headless` | 3/3 | **0/3** | — |
| `stubB2-headed`（不带 action/cData） | 3/3 | **3/3** | 5190 / 7558 / 7580 |
| `stubB2-headless`（不带 action/cData） | 3/3 | **0/3** | — |

**不修补的 headless 合计 0/9，headed 9/9。** 这是**没有修补** headless 特征时的结果；根因和修法见 §22
（修补后 headless 72/72）。

> 「到底是没点中、还是点了被拒」在 §20.1 用取证（截图 + AX + 页内回调 + 绝对时间对齐）定案：
> **点击确实送达挂件，CF 判定失败并不发 token（error 600010）**。

### 4.2 action / cData 的作用位置（site-B 服务端强校验）

| 打桩时传的 | token | `/verify` | siteverify 回传 |
| --- | --- | --- | --- |
| 不传 | **3/3 拿到** | **0/3 通过** | `action:""` `cdata:""` |
| `action=test-login` `cData=trace-v1` | **3/3 拿到** | **3/3 通过** | 回传一致 |

→ **action / cData 只影响站点侧校验，不影响 CF 是否签发。**

### 4.3 最终确认（桩模式 3/3）

| 路径 | 站 | 结果 |
| --- | --- | --- |
| 桩模式（desktop + minimal + `no=fp,ua,headers`） | ts-test-a | **PASS 3.9 / 3.1 / 3.3s**，`/verify` 全 true |

### 4.4 cuttly 打桩的衰减（同一会话内）

| 阶段 | 结果 |
| --- | --- |
| 会话早期 | 探针 PASS 5s |
| 中期 | 1/3、1/2 |
| 末期 | **0/4**（`bodyLen` 全部退回 259） |

三个对照排除了代码因素：dummy `1xAA` @ cuttly 域名 → PASS 6.9s；
**探针 + solver 自己 dump 的 cuttly 假页面 → 2/2 PASS ~10s**；同配置打靶站 → 3/3。

---

## 5. 被推翻的结论（重要：别再重复这些弯路）

| 曾经的说法 | 实际 |
| --- | --- |
| 「WebGL / 字体 / GPU 是 Linux 过不了的原因」 | **错**。26 个指纹字段全是无辜的，null WebGL 也能过 |
| 「`rch` 请求永远不返回」 | **错**。`rchStatus=200` 在全部运行里都成立，差别在返回**内容**（`bodyLen` 259 vs 1020） |
| 「打桩对真 sitekey 原理上不可行」 | **错**。靶站上 3/3，3 秒拿到 token 且 `/verify` 通过 |
| 「cuttly 这个站特殊」 | **无依据**。headless 单独就足以让任何站失败 |
| 「headless 是元凶」→ 撤回 → 再确认 | 先被 n=1 的过拟合骗了，撤回；随后受控矩阵（0/9 vs 9/9）确认它**确实**是决定性变量 |
| 「headless 是硬门槛，怎么都过不了」 | **不成立**。根因只是 UA 里的 `HeadlessChrome`；修补挪到启动参数后 72/72，与有头等价（§22） |
| 「UA、screen、pointer 都补平了还不过，判别点在 JS 面之下」 | **不成立**。那些修补只作用在顶层页面，到不了跨域的挑战 iframe；iframe 里的 UA 从来没被改过（§20.3、§22.3） |
| 「拟人指针轨迹能提高通过率」 | **不成立**。site B 上 45 + 45 个任务的 A/B，成功率无差异（p = 0.77）（§20.2） |
| 「0 点击通过率最高」 | 只在开发者本机成立。容器里 CF 要求交互，默认不点击直接 0/6；改成先被动后点击后全过（§13） |
| 「IUAM 路径可以保留 UA 伪装」 | **不成立**。IUAM 同样默认 `NO_EMU=all`：不伪装 11.2s 通过，伪装成 Windows Chrome 68s 仍停在 `Just a moment...`（§14.3） |
| 「真 sitekey 连片失败 = 出口 IP 被打脏，换出口就好」 | **不完全对**。12-09 换出口恢复过一次（§9.2）；12-19 原生环境掉线时，同一出口上 Windows 的真实 Chrome 照常过，经 WARP 出口反而不过，出口 IP 自己切换后才恢复 —— CF 侧按什么维度记没有测出来（§7.2） |
| 「真 sitekey 被限流了」 | **不成立**。同一个 sitekey、同一个出口 IP，手动点和 Windows 上的 solver 都能拿到 token，WSL 原生环境约两小时后也恢复了；期间官方 dummy key 一直能过（§7.2） |

---

## 6. 当前默认行为

| 项 | 默认 | 说明 |
| --- | --- | --- |
| `HEADLESS` | **开（无头）** | 2026-12-19 起默认无头：按 `TURNSTILE_HEADLESS_TELLS`（默认全开）在启动参数上修补 headless 特征（§22、§23）。`HEADLESS=0` = 有头，容器里由 entrypoint 起 Xvfb |
| `timeOut` | 29s | 请求里的 `timeout`（秒）可以覆盖 |
| `TURNSTILE_MINIMAL_FLAGS` / `TURNSTILE_FULL_FLAGS` | 极简旗标集 | `TURNSTILE_FULL_FLAGS=1` 才用完整集 |
| `TURNSTILE_EXTRA_FLAGS` | 不追加 | `AutomationControlled`、`--hide-scrollbars` 那组旗标默认不带（§11.5） |
| `TURNSTILE_NO_EMU` | `all` | 桩模式和 IUAM 都不做任何 CDP 身份覆盖（§11、§14.3） |
| `TURNSTILE_DEVICE_PROFILE` | `desktop` | 移动指纹 + 假页面 + 真 sitekey 拿不到 token（§3.2） |
| `TURNSTILE_FETCH_ALL` | 桩模式开、IUAM 关 | 非 CF 请求直接失败，避免挂住拖死渲染进程（§11.3） |
| `TURNSTILE_AUTO_CLICK` | 开（先被动后点击） | 先静等 4000ms，没签再按 1500ms 间隔点，最多 20 次（§13） |
| `TURNSTILE_WINDOW` | `1380x1000` | 自动转成 Chrome 的逗号格式 |
| `XVFB_SCREEN` | `1920x1080x24` | 容器里的虚拟屏幕，必须不小于 `TURNSTILE_WINDOW` |

完整的变量表（含默认值、取值范围）见 [`environment-variables.md`](environment-variables.md)。

---

## 7. 已知限制

### 7.1 真站的数字会衰减，评估前先做对照

cuttly 这类真站的通过率会随「zone × 客户端（出口 IP、浏览器环境）」的组合衰减：同一会话里探针
从 1/2 掉到 0/4，`bodyLen` 退回 259（§4.4）。那次换成一条干净的代理出口后，探针立刻 2/3（§9.2）。
所以真站上掉到 0，先换一个维度（出口 / 浏览器环境）做对照，再怀疑代码。换出口不保证恢复：12-19 在开发机上经 WARP 出口就不过（§7.2）。

### 7.2 大量挑战之后会整体衰减（两次记录）

**12-09**：在 site B 上做过四轮 45 + 45 个任务的压测（§20.2 的 A/B）：第二轮的 25 个任务
**两种配置同时掉**（19/25、18/25，失败集中在任务 8–23 之间连续出现），而第一轮（机器「新鲜」时）
是 20/20 与 19/20。失败形态是 `ERROR_CAPTCHA_UNSOLVABLE`，且失败后紧接着的任务也变慢（18–42 s 的成功）。

**12-19**：同一天打了约 190 次挑战之后（最后一次全过是 18:18），WSL 原生环境里启动的 Chrome 对真
sitekey 整体掉线，持续了约两个小时。这一轮把「是不是代码、是不是出口 IP」拆开对照了：

| 变的是什么 | 怎么对照的 | 结果 |
| --- | --- | --- |
| 代码版本 | 重构前的 master 二进制、12-08 镜像里的二进制、当前二进制，同一时刻对跑 | 三者一样：真 key 不过，dummy key 过 |
| 浏览器 | CfT 159 ↔ Debian Chromium 156（独立探针） | 都不过 |
| 屏幕尺寸 | Xvfb 1920x1080 ↔ 1680x1050（有头） | 都是真 key 0/2、dummy key 过 |
| sitekey | 同一环境打官方 dummy key | dummy key 3–5 s 出 token；真 key 的挂件能渲染、出了复选框，点 20 次都不发 token |
| **浏览器环境**（同一时段，出口 192.0.2.10） | Windows 上用真实的 Chrome 158 跑**当前二进制** | **打桩 8/8（有头 4、无头 4），IUAM 4/4（有头 2、无头 2）** |
| 出口 → WARP | 原生环境经 WARP；Docker 容器（新镜像）经 WARP | 都不过；容器里 dummy key 经 WARP 要 25 s（直连 2 s） |
| **出口 → 192.0.2.20**（自己切过去的） | 同一晚稍后：原生环境，以及 Docker 里新旧两个镜像 | **原生真 key 2/2（3.4 s）；容器里有头真 key 新旧镜像都过（2.8 / 3.4 s），新镜像无头 2.8 s，IUAM 15–16 s；token 过靶站 `/verify`，clearance 重放目标站 200** |
| IPv6 | WSL 没有全局 v6 地址，Windows 也解析不出 v6 | 两边都只有 IPv4 出口，不是「走了不同出口」 |

开发者当晚手动在浏览器里点同一个测试站也能拿到 token。

能确定的：

- **和代码无关**：三个版本表现一样；同一份当前二进制在 Windows 和容器里都能过真 sitekey。
- **不是出口 IP 单独的问题**：原生环境掉线的那段时间里，同一出口上 Windows 的真实 Chrome 照常过。
- **会自己恢复**：出口 IP 从 192.0.2.10 切到 192.0.2.20 之后原生环境就恢复了 —— 是出口变了还是
  时间到了，两件事同时发生，分不开。
- **经 WARP 出口不过**：原生环境和容器里都一样（生产机上经 WARP 是能过的，§19）。是这台机器到 WARP
  的隧道太慢（dummy key 要 25 s）还是别的原因，没有查清。

所以出现 `ERROR_CAPTCHA_UNSOLVABLE` 连片时，先按 §8 做两个对照（dummy key、换浏览器环境），
确认不是代码问题就等一会再测，不要硬重试，也不要急着改代码；平时按 §1.1 控制挑战量。

### 7.3 低内存设备

WSL 只有 1.9GB。headed Chrome + Xvfb 比 headless 多占约 130 MB（空闲时，§22.5），
矩阵压力大时出现过 `no-cdp`（chrome 启动超时）。已用「每轮之间 sleep 2s」缓解，
但低内存设备上仍需调小 `MAX_BROWSERS` / `TABS`。

---

## 8. 复现步骤

```bash
# 1) 靶站（已部署，如需重建见 tools/test-sites/README.md）
node tools/test-sites/check.mjs https://ts-test-a.example.workers.dev

# 2) 桩模式最终确认（WSL 里跑）
bash tools/final-check.sh

# 3) sitekey × headless 矩阵（独立探针）
bash tools/matrix.sh

# 4) headed / headless 通过率对比（轮转交错）。参数：<轮数> <超时秒> <url> <sitekey> <格...>
bash tools/headless/pass-rate.sh 4 25 "https://ts-test-a.example.workers.dev/" "<sitekey-A>" \
  "headed:HEADLESS=0;DISPLAY=:99" "hl:HEADLESS=1"

# 5) 排查 CDP 覆盖
bash tools/stub-bisect-emu.sh

# 6) 容器（WSL 里）
docker build --network host -t turnstile-solver .
docker run -d -p 3000:3000 -e API_KEY=t -e HEADLESS=0 turnstile-solver
```

### 一个通用排查顺序（下次遇到「拿不到 token」按这个走）

1. 先分清是「代码坏了」还是「CF 不给这个客户端环境签」（§7.2），两个对照：
   同一环境打一次官方 dummy key（`1x00000000000000000000AA`）—— 过了说明加载、渲染、点击、
   取 token 这条管线是好的；再换一个浏览器环境打同一个真 key（例如在 Windows 上用真实的 Chrome）——
   过了说明代码和出口 IP 都没问题。两个都过还拿不到，再往下查
2. 看 `bodyLen`：259~268 = 环境/信誉问题；1020+ 且无 token = 代码/等待问题
3. 确认没人把默认值改坏：`TURNSTILE_FULL_FLAGS=1`、`TURNSTILE_EXTRA_FLAGS=1`、`TURNSTILE_NO_EMU`
   不是 `all`、`TURNSTILE_DEVICE_PROFILE=mobile`、`TURNSTILE_AUTO_CLICK=0`，都是踩过的坑（§11、§13、§14）
4. headless 只在带了修补时才等价于 headed：`TURNSTILE_HEADLESS_TELLS=0` 只用于对照（§22）
5. 查 sitekey 的**域名白名单**：自定义域忘了加进 widget 的 Domains 时，表现是
   `websocket read timed out`（§18.4b）
6. 等一段时间或换出口再试：12-19 原生环境约两小时后恢复；经 WARP 出口不过，别拿它当「干净出口」（§7.2）
7. 换受控靶站对比，确认是「机制」还是「站点」

---

## 9. 代理实验（换出口 IP 后的结论）

用一条 HTTPS 代理复测。代理本身健康：直连出口
`192.0.2.20` → 经代理 `198.51.100.20`。

### 9.1 关键对照：同一代理出口

| 打的是谁 | 结果 |
| --- | --- |
| **独立探针** @ cuttly 真 sitekey | **2/3 PASS**（7.5s / 10.0s，`bodyLen=1020`） |
| **solver 桩路径** @ cuttly 真 sitekey | **0/3**（30s `websocket read timed out`） |
| solver 桩路径 @ 自建靶站 A（健全性） | **2/2 PASS**（9.1-12.8s） |

### 9.2 由此确定的两件事

1. **那次不是出口 IP 单独的信誉问题**。换成全新出口，探针在 cuttly 上立刻能过（2/3）。
   之前「IP 被打脏」的判断修正为：**衰减是 (zone × 客户端) 组合级的**，换一个维度会从零开始评分。
   （2026-12-19 补充：也有换出口不恢复的情况 —— 那次经 WARP 出口不过，而出口 IP 自己切换后恢复了，见 §7.2。）
2. **cuttly 打桩在原理上是可行的** —— 探针在同一出口拿到 752 字符真 token，
   `bodyLen=1020`（挂件确实渲染了）。

### 9.3 当时还没解决的：solver 桩路径 @ cuttly（答案见 §11）

在代理出口下已排除：

| 排除项 | 做法 | 结果 |
| --- | --- | --- |
| CDP 身份覆盖 | `TURNSTILE_NO_EMU=all` | 仍 0/3 |
| 等待方式（阻塞 `awaitPromise`） | 改成外部轮询（`TURNSTILE_TOKEN_POLL_MS`，默认 400ms） | 仍 0/3 |
| 轮询频率压垮渲染进程 | `TURNSTILE_TOKEN_POLL_MS=2500`（与探针一致） | 仍 0/3 |

错误始终是 `websocket read timed out`，即 **CDP evaluate 在这条路径上挂死**
（而同一台机器、同一代理、同一 sitekey，探针的 evaluate 正常返回）。

剩余未分离的差异（按嫌疑排序）：

1. `Target.createBrowserContext` + 在该 context 内 `createTarget`
   （探针是在默认 context 上 `createTarget`）
2. **受限 Fetch patterns**（`host` / `*challenges.cloudflare.com*` / `*turnstile*`）
   vs 探针的 `*`
3. 当时固定追加的几个旗标（后来默认不再追加，见 §11.3）：
   `--disable-blink-features=AutomationControlled`、`--ignore-certificate-errors*`、
   `--disable-notifications`、`--force-webrtc-ip-handling-policy=…`（探针一个都没有）
4. 求解器对每个请求新建 context 并丢弃（探针复用同一个 browser 进程）

（这份清单后来有了答案：是第 3 项启动旗标，加上移动指纹和 CDP 覆盖三层叠加，见 §11。）

### 9.4 因此的工具结论

- 要**判断真站能不能打** → 用独立探针（`tools/stub-probe.js`），它是可信的基准。
- 桩路径在**自建靶站**上完全可用（3/3，3s），适合做回归。

---

## 10. 后续三项单变量（当时都是 opt-in 开关）

### 10.1 用户观察：打桩渲染出来的组件比真站小很多？

实测：**不是「小」，是根本没画出来**。

| 场景 | 容器尺寸 | 页面 HTML 长度 |
| --- | --- | --- |
| 靶站 A 真实页面（渲染成功后） | `620x70` | **4558** |
| cuttly 的打桩假页面（CF 拒绝时） | `300x65` | **339** |

真实站点上容器是块级 div 撑满（620x70），但 **Turnstile 挂件本身一直是 300×65**。
假页面把容器设成 `300x65` 是对的（尺寸和点击目标启发式都匹配）。
看起来「很小」的那一刻，其实是 `bodyHtmlLen≈339` 的**空盒子** —— CF 没让挂件渲染。
对照：探针成功那次 `bodyLen=1020~1049`，才是有内容的。

### 10.2 拉长超时窗口有用吗？

**没用。** `timeOut=120000`，cuttly 打桩 × 代理 **0/3**，而且每次都完整跑满 120 秒
才报 `websocket read timed out`。所以不是「CF 算得慢」，是 **CDP evaluate 完全无响应**
（120 秒内渲染进程一个字节都没回）。

### 10.3 拦截所有请求（`TURNSTILE_FETCH_ALL=1`）有用吗？

**单独用没用。** 靶站 A 仍 4.3s 通过；cuttly 直连 0/2、代理 0/3。

### 10.4 关掉所有身份痕迹（不追加旗标 + `NO_EMU=all` + `FETCH_ALL=1`）

| 目标 | 结果 |
| --- | --- |
| cuttly 直连 #1 | **PASS 9.1s，tokenLen=752**（solver 桩路径首次成功） |
| cuttly 直连 #2 | FAIL 29.6s |
| cuttly 代理 #1/#2/#3 | FAIL ×3 |
| 靶站 A 直连 | **FAIL 29.7s**（回归） |

→ **不是单一确定性因素**：能让 cuttly 过的那套配置会把靶站搞挂，反之亦然。
剩余波动更像概率性判定，不是某个开关的确定性效果。

### 10.5 当时的建议

- **判断「打桩能不能打某站」**：用独立探针 `stub-probe.js`（cuttly 经代理 2/3）
- **打桩路径**：当时只在自建靶站上稳定（3/3，3-4s）；真站上的缺口到 §11 才补上

这一轮加的开关：

| 开关 | 作用 |
| --- | --- |
| `TURNSTILE_FETCH_ALL` | 桩模式拦截**所有**请求（与独立探针一致），非 CF 请求直接失败（后来成为桩模式默认值，§11.3） |
| `TURNSTILE_TOKEN_POLL_MS` | 桩模式 token 轮询间隔（默认 400ms，clamp 100-10000） |

当时的 `TURNSTILE_NO_EXTRA_FLAGS=1`（不追加 `--disable-blink-features=AutomationControlled`、`--ignore-certificate-errors*` 等旗标）现在就是默认行为；要找回那组旗标得显式设 `TURNSTILE_EXTRA_FLAGS=1`。

---

## 11. 最终结论：三层身份伪造就是元凶（默认值已改）

### 11.1 glados.one 打桩测试（用户指定的新目标）

`https://glados.one/console/checkin` / `0x4AAAAAAFF5pkT0bg7fX7nw`

| 配置 | 结果 |
| --- | --- |
| 旧默认（`NO_EMU=fp,ua,headers`） | **0/4**（30s `websocket read timed out`） |
| `bare`（`NO_EMU=all` + `NO_EXTRA_FLAGS=1` + `FETCH_ALL=1`） | **4/4 PASS**（3.1-6.3s） |

### 11.2 为什么会这样

桩路径一直在同时伪造**三层身份**：

1. **启动旗标**（~45 个 `--disable-*` + `--disable-blink-features=AutomationControlled`）
2. **CDP 覆盖**（UA override + `sec-ch-ua` 请求头 + `device.js` 指纹脚本 + 设备度量 + locale/tz/media/touch）
3. **移动设备指纹**（412×915 + Android UA）

单独关掉任何一层都不够（实测每一层单独关都仍失败），**三层全关才过**。
这与之前「启动旗标是累加效应」的结论一致 —— 假页面上任何一层伪造都是可检测的不一致。

另外还有第四个坑：**默认自动点击（30ms × 240 次）** 会把 CDP 点到不响应。

### 11.3 新的默认值（实测 16/17 通过）

| 项 | 新默认 | 依据 |
| --- | --- | --- |
| 启动旗标集 | **默认就是极简集**（`TURNSTILE_FULL_FLAGS=1` 才用完整集） | 完整旗标集让 CF 推向「要求交互」 |
| `TURNSTILE_EXTRA_FLAGS` | **默认关**（不追加 AutomationControlled / ignore-certificate-errors / hide-scrollbars 等） | 桩模式加了就拿不到 token（§11.5） |
| `TURNSTILE_DEVICE_PROFILE` | **默认 desktop**（`=mobile` 可切回） | 移动模拟 + 假页面 + 真 sitekey 拿不到 token |
| `TURNSTILE_NO_EMU` | **默认 `all`**（桩模式和 IUAM 都是） | 关掉全部 CDP 覆盖才稳 |
| `TURNSTILE_FETCH_ALL`（桩） | **默认开** | 非 CF 请求直接失败，避免挂住拖死渲染进程 |
| `TURNSTILE_AUTO_CLICK` | 当时改成**默认关**（IUAM 仍为开） | 0 点击就能 3-5 秒拿到 token。后来发现只在开发者本机成立，又改回默认开（先被动后点击，§13） |
| 点击间隔（当时叫 `TURNSTILE_CLICK_INTERVAL_MS`，现已并入 `IUAM_CLICK_INTERVAL_MS`，默认 1500） | 800（原来 30） | 开启点击时也不至于点死 |
| `TURNSTILE_CLICK_MAX_ATTEMPTS` | 20（原来 240） | 同上 |

### 11.4 验证结果

**桩模式（全新默认值，不传任何调参）**

| 目标 | 结果 |
| --- | --- |
| 自建靶站 A | **5/5**，3.5-5.1s |
| glados.one（真站） | **5/6**，3.5-4.3s |
| cuttly（真站） | **6/6**，3.1-4.3s |

合计 **16/17 = 94%**，全部 3-5 秒（旧默认是 0/N 且 30 秒超时）。

### 11.5 一个重要的附带结论

`--disable-blink-features=AutomationControlled` 和 `--hide-scrollbars` 这两个「业界标配」的
反检测旗标，在本项目里是**净负面**的：

- 桩模式：加了就拿不到 token
- headless：`--hide-scrollbars` 会让滚动条占位变成 0px（headed 是 15px），是实打实的 headless 特征（§22.2）

所以「堆反检测旗标」本身就是特征。这与最初读到的 `Cloudflare-challenge` 仓库注释一致：
*piling on `--disable-*` / stealth flags only adds a detectable fingerprint.*

---

## 12. 默认值速查（新部署直接生效）

```bash
# 打桩（默认）：什么都不用设
# 实测 靶站A 5/5、glados 5/6、cuttly 6/6，全部 3-5 秒

# 容器里要有头（镜像 entrypoint 自动起 Xvfb）
HEADLESS=0
# 想省一百多兆内存可以无头：启动参数上自动修补 headless 特征，实测与有头等价（§22）
HEADLESS=1
```

如果哪天某站点突然 0 通过，按 §8 的排查顺序走。

---

## 13. 容器里 0 通过的真正原因：默认「0 点击」（2026-12-05 定案）

### 13.1 现象

GHCR 镜像（arm64，Oracle aarch64，4C/24G）跑桩模式：

| 目标 | 容器 | 同一份代码在 WSL 原生 |
|---|---|---|
| 靶站 A（自建） | PASS 3.8s | PASS 3.5s |
| glados.one | **0/6，29.5s `websocket read timed out`** | PASS 3.9-4.7s |
| cuttly | **0/6，29.5s** | PASS 3.1-4.3s |

### 13.2 一条条排除掉的假设

| 假设 | 实验 | 结果 |
|---|---|---|
| 资源不够 | `BROWSERS=1 TABS=2`（capacity 2，机器 24G） | 仍 0/3 |
| 网络/NAT | `--network host` | 仍 0/2 |
| DNS/IPv6 | `--dns 1.1.1.1` + 禁用 IPv6（容器内 curl CF 85ms 正常） | 仍 0/4 |
| `/dev/shm` 太小（默认 64M） | `--shm-size=1g` | 仍 0/4 |
| 缺 GL 驱动（WebGL=null） | 镜像补 `libgl1-mesa-dri`（llvmpipe） | 仍 0/4 |
| 缺窗口管理器，窗口没焦点 | 容器内热装 openbox | 仍 0/4 |
| Chrome 版本（CfT 158 vs 本地 Chromium 159） | 把镜像里的 CfT 158 抠出来在 WSL 上跑 | **PASS 5/5** |
| Xvfb 本身是元凶 | WSL 装 Xvfb，`DISPLAY=:99` 跑本地二进制 | **PASS 5/5** |
| CI 编译出的二进制有问题 | 抠出镜像里的 `/app/turnstile-solver` 在 WSL+Xvfb 跑 | **PASS 4/4** |
| 启动旗标 | `TURNSTILE_FULL_FLAGS=1` | 仍 0/4 |
| 指纹覆盖 | 只开 fp（`NO_EMU=ua,headers,metrics,...`） | 仍 0/4 |

两条交叉验证特别关键：**同一个二进制 + 同一个 Chrome + 同一个 Xvfb，在宿主机上过、在容器里不过**。
说明不是代码、不是浏览器、不是显示服务器，而是容器环境被 CF 判成了「需要交互」。

### 13.3 抓屏定位（决定性证据）

在容器里请求 glados 的同时对 Xvfb 抓屏（`import -window root`）：

- 桩页面加载正常，**挂件完整渲染成桌面尺寸 300x65**
- 显示「Verify you are human」+ Cloudflare logo，**复选框是空的**
- 也就是：CF 要求交互，而当时默认 `TURNSTILE_AUTO_CLICK=0` —— 代码从不点击，只能等 30 秒超时

对照组：同一 sitekey 在 WSL 上 CF 直接静默签发（3-5 秒出 token，从未需要点击）。

### 13.4 结论与修法

「0 点击通过率最高」这个结论**只在开发者本机成立**：CF 会根据出口信誉 / 环境信号决定
「静默签发」还是「要求交互」。所以默认值不能写死成「永不点击」。

修法——**先被动、后点击**：

```
先静等 TURNSTILE_CLICK_DELAY_MS（默认 4000ms）只轮询 token
  → CF 自己签了：直接返回，一个点击都没发（靶站 A、WSL 上的站点）
  → 没签：按 IUAM_CLICK_INTERVAL_MS（默认 1500ms）点击，
          最多 TURNSTILE_CLICK_MAX_ATTEMPTS（默认 20）次
```

实测（Oracle 容器，默认值、不带任何 env）：

| 目标 | 结果 |
|---|---|
| glados.one | PASS 5.3s / 3.9s |
| cuttly | PASS 5.1s / 3.6s |
| 靶站 A | PASS 3.6s |

### 13.5 顺带发现的另一个坑（已修）

`applied_for_mode(request.mode == "turnstile", ...)` 的第一个参数叫 `randomize`，桩模式恒为
`true`，于是每次请求都随机挑一个 **Android 移动端 profile**（日志里的 `Honor 90`、
`Infinix Hot 30`）。`TURNSTILE_DEVICE_PROFILE=desktop` 这条分支在桩模式下是死代码。

当时因为桩模式 `NO_EMU=all` 关掉了设备覆盖，实际不生效、不影响通过率，但日志严重误导 ——
排查容器问题时会误以为「桌面默认值已经生效了」。

**已修复**：

| 改动 | 之前 | 之后 |
|---|---|---|
| 档位来源 | `randomize` 入参（桩模式恒 true） | 只看 `TURNSTILE_DEVICE_PROFILE` |
| `TURNSTILE_DEVICE_PROFILE` 取值 | `desktop` / `mobile`（桩模式下无效） | `desktop`（默认）/ `mobile` |
| 无法识别的值 | 落到 desktop | 仍落到 desktop，但不再静默退回随机 |
| 日志 | 硬写 `(Chrome X, Android Y)`，桌面档位也打 "Android 10" | `ActiveProfile::describe()` 如实描述 |
| `mobile` 档位的 UA | `Android 16; K)`（占位符漏了） | `Android 16; Pixel 9 Pro)` |
| `ActiveProfile.ua_model` | 只写不读，编译告警 | 删掉（UA 仍由 `apply_profile` 拼） |

实测几种取值的日志：

```
[默认/desktop] Windows Desktop (desktop, Windows NT 10.0, Chrome 159)
[mobile]       Pixel 9 Pro (mobile, Android 16, Chrome 159)
[bogus]        Windows Desktop (desktop, Windows NT 10.0, Chrome 159)
```

（当时还加过一个从设备库里随机挑手机的 `random` 档，后来连同设备库一起删掉了。）

并补了单元测试 `fingerprint::tests::device_profile_follows_env` 锁住这些行为。

---

## 14. 桩模式下「改 UA」单独就是致命的（2026-12-05 实测）

### 14.1 实验

WSL 原生 + 有头 + 默认启动旗标，桩模式，只动 `TURNSTILE_NO_EMU`，
让「UA 覆盖」成为唯一变量（每次 3 个目标各打一次）：

| 配置 | UA 覆盖 | 其它覆盖 | 靶站 A | glados | cuttly | 合计 |
|---|---|---|---|---|---|---|
| 默认（`NO_EMU=all`） | ❌ | ❌ | PASS 7.4s | PASS 2.9s | PASS 3.5s | **3/3** |
| 全开（`NO_EMU=`） | ✅ | ✅ | FAIL 29.8s | FAIL 29.3s | FAIL 29.3s | **0/3** |
| 只关 fp（`NO_EMU=fp`） | ✅ | 除 fp 外全开 | FAIL 29.4s | FAIL 29.4s | FAIL 29.3s | **0/3** |
| 关 fp+headers | ✅ | metrics+locale+tz+media+touch | FAIL 29.8s | FAIL 29.4s | FAIL 29.3s | **0/3** |
| **只开 UA** | ✅ | **无** | FAIL 30.2s | FAIL 29.3s | FAIL 29.3s | **0/3** |

结论：**UA 覆盖开 / 关，与通过率完全相关**（UA on → 0/12，UA off → 3/3）。
而且「只开 UA」这一行是最干净的隔离实验 —— 只发一条
`Network.setUserAgentOverride`，连 client hints 头和指纹脚本都没有，照样 0/3。

所以「改 UA 打桩成功过吗」的答案是：**没有，一次都没有**。
历史记录里 UA 开着的那几组（`NO_EMU=fp,ua,headers` 之前的各种组合）也全是 0/N。

### 14.2 为什么 UA 覆盖比别的覆盖更致命

`Network.setUserAgentOverride` 会同时改三处：

1. 请求头 `User-Agent`
2. JS 的 `navigator.userAgent`
3. 若带 `userAgentMetadata`，还会改 `navigator.userAgentData` 和 `sec-ch-ua*`

它改的都是**跨域可读、且被 CF 的挑战脚本大量采样**的表面。而桩页面本身是个
没有真实站点上下文的文档 —— 真实站点上有大量「环境自洽」的旁证（同源 cookie、
真实渲染的布局、站点自己的 JS 行为），假页面上一个都没有，于是任何一处
身份不一致都更容易被单独揪出来。

这也解释了为什么「三层身份伪造」是累加效应：单独关 UA 不够、单独关 fp 不够，
必须全关。

### 14.3 IUAM 路径同样不伪装

同一份 `TURNSTILE_NO_EMU` 也管 IUAM（`cf_clearance`）路径，默认同样是 `all`。
实测（同一台机器、同一个 CfT 浏览器、同一个代理出口，只差「UA / 平台伪装」这一项）：
不伪装 11.2s 通过、拿到真 clearance；伪装成 Windows Chrome 则 68s 仍停在
`Just a moment...`，连交互挂件都不渲染（iframes=0）。

### 14.4 日志改为如实汇报

`Applied device profile: ...` 这行以前是**无条件**打印的，但 `NO_EMU=all` 时
一条覆盖都不会发出去 —— profile 算了、记了，却没用上，排查时会误以为桌面指纹已生效。

现在改成在 `setup_calls` 组装完成之后打印，如实区分：

```
默认(未设)   Windows Desktop (desktop, Windows NT 10.0, Chrome 159) — 未应用（NO_EMU=all），浏览器使用自身的真实指纹
只开UA       Windows Desktop (desktop, Windows NT 10.0, Chrome 159) — 已应用: ua
关fp+headers Windows Desktop (desktop, Windows NT 10.0, Chrome 159) — 已应用: ua,metrics,locale,tz,media,touch
全开         Windows Desktop (desktop, Windows NT 10.0, Chrome 159) — 已应用: ua,headers,fp,metrics,locale,tz,media,touch
```

---

## 15. 接口改造：兼容「异步任务 + errorId」文档（2026-12-05）

### 15.1 背景

原接口是**同步**的：`POST /turnstile` 直接阻塞到出 token 再返回。目标文档描述的是
**异步任务平台**：提交立即返回 `taskId`，再 `GET /result?id=` 轮询。两者不兼容。

按需求只做 **cf 打码部分**的接口兼容，**不做 reCAPTCHA、不做计费系统**。

### 15.2 改动

| 维度 | 之前 | 之后 |
|---|---|---|
| 协议 | 只有 POST | GET + POST |
| 认证 | X-API-Key / Bearer | 再加 `?api_key=` 查询参数 |
| 模式 | 同步阻塞返回 token | 异步：立即返回 `{"errorId":0,"taskId":"..."}` |
| 端点 | /health /cloudflare /turnstile /iuam | /health /turnstile /cf_clearance /result |
| 响应 | `{"success":true,"token":...}` | `{"errorId":0,"status":"ready","solution":{...},"elapsed_time":...}` |
| 错误 | `{"success":false,"message":...}` | `{"errorId":1,"errorCode":"ERROR_XXX","errorDescription":...}` |
| timeout | `timeOut`（毫秒） | `timeout`（秒，10-180；不传则用服务端 `timeOut`） |

映射关系：
- `/turnstile` → turnstile 模式
- `/cf_clearance` → iuam 模式（返回 cf_clearance Cookie 对象 + user_agent + ip）

> 早期版本曾提供一个占位 `/balance` 端点（全部返回 0）。按「不做任何计费系统」的
> 要求，该端点与所有计费/余额/限额字段已**整体删除**，接口里不再有任何计费相关内容。

### 15.3 实现

- 新增 `src/tasks.rs`：`TaskStore`，taskId → {Processing/Ready/Failed}，10 分钟 TTL，
  按 API key 隔离（不同 key 看不到彼此任务）。提交时起后台线程跑同步的 `SolverPool::solve`，
  主线程立即返回 taskId。
- `HttpHead` 保留 query string，新增 `query_param()`（含 percent-decode）。
- `route()` 重写：GET/POST 都走同一套参数解析（`param()`：GET 读 query，POST 读 body 再退回 query）。
- 响应层 `solution_json()` 把 `SolveOutcome` 转成文档的 solution 结构。
- 删掉旧的同步响应链（`SolveOutcome::to_json/to_token_json/to_clearance_json`、
  `SolveJob::from_json_with_mode`、`proxy::parse_from_request_body` 等），零编译警告。

### 15.4 实测（WSL 原生 + 有头）

| 测试 | 结果 |
|---|---|
| 错 key | ERROR_KEY_DOES_NOT_EXIST |
| ?api_key= 认证 | 通过 |
| GET /turnstile 立即返回 taskId | 通过 |
| /result 轮询 → ready + token | 3.5s |
| 不存在 taskId | ERROR_WRONG_CAPTCHA_ID |
| 缺 url | ERROR_WRONG_PAGEURL |
| POST JSON /turnstile | 通过 |
| /cf_clearance 提交 | 返回 taskId（靶站非整页 CF，轮询到 UNSOLVABLE，属站点性质） |
| timeout 越界 | 不报错（clamp） |
| 未知路径 | 404 ERROR_WRONG_PAGEURL |

### 15.5 未做（明确排除）

- reCAPTCHA v3 / Enterprise：无此端点
- cf_clearance 的 domain 字段：cookies 只存 name/value，拿不到 domain，返回空串

---

## 16. IUAM 一直过不去的真正原因：挑战页里的 `Runtime.evaluate`（2026-12-07 定案）

### 16.1 现象

IUAM（整页 Cloudflare 挑战 / `cf_clearance`）在容器里**永远过不去**：

- 点完勾选框后 CF **立刻换发一个新的挑战**（`__cf_chl_rt_tk` 变了），死循环；
- 日志里能看到 `cf_clearance` 拿到了，但页面标题一直是 `Just a moment...`；
- 换出口 IP 没用；换代理类型（浏览器级 / 系统级 / 透明）没用。

之前一直怀疑是「出口 IP 信誉差」（第 13 节的思路），**那是误判**。

### 16.2 决定性对照实验

同一台机、同一份 Chrome for Testing 158、同一法国出口（Scaleway 198.51.100.30）：

| # | 场景 | 调试端口 | CDP 客户端 | 页面内执行 JS | 结果 |
|---|------|:---:|:---:|:---:|------|
| 1 | 裸 Chrome + **人工**点击 | 无 | 无 | 无 | ✅ 过（标题变 `CF Target`） |
| 2 | 裸 Chrome + **人工**点击 | 有 | **无** | 无 | ✅ 过 |
| 3 | 裸 Chrome + **人工**点击 | 有 | 有 | **有（evaluate）** | ❌ 换发新挑战 |
| 4 | CDP 客户端 + **只截图 / 只读 cookie** + 人工点击 | 有 | 有 | 无 | ✅ 过 |
| 5 | CDP 客户端 + 只截图 / 只读 cookie + **合成点击** | 有 | 有 | 无 | ✅ 过（15~25s） |

结论（3）×（4）的唯一差异就是「页面里有没有跑过 `Runtime.evaluate`」：
**只要 evaluate 过一次，哪怕只是读 `document.title`，CF 就会把这次挑战判成机器人并换发新挑战**，
人在同一个浏览器里手动点也一样过不去。调试端口、代理方式、点击方式全都不是原因。

> 这也是为什么之前那些「按坐标点中勾选框、CF 也下发了 cf_clearance」的观察会误导方向：
> 那个 clearance 是**中间态**，CF 紧接着就重新挑战了。

### 16.3 新实现：全程不执行页面 JS

IUAM 现在只允许四个 CDP 域：

| CDP 域 | 用途 | 为什么不用别的 |
| --- | --- | --- |
| `Accessibility.getFullAXTree` | 页面标题（RootWebArea 的 name）+ 挂件 iframe 节点 | 挂件 iframe 在**闭源 shadow DOM** 里，`DOM.getDocument` / `DOM.querySelector` 根本看不到，只有 AX 树有 |
| `DOM.getBoxModel(backendNodeId)` | 挂件 iframe 在视口里的坐标 | 不用 `DOM.getDocument`（避免老 Chrome 的 `cdc_` 属性泄漏） |
| `Input.dispatchMouseEvent` | 带移动轨迹的点击 | 凭空出现的一次点击本身就是自动化特征 |
| `Network.getCookies` | 读 `cf_clearance` | 不需要读页面 JS |

配套细节：

- 页面状态判定（还在挑战页 / 已进站）从「evaluate 探针」改成读 **AX 根节点标题**；
  空标题（加载中）不算「已通过」。
- 导航后先静默 `IUAM_QUIET_MS`（默认 12s）：一条 CDP 命令都不发，给 CF 把托管挑战初始化完；
  之后的检查循环每轮约 900ms。
- UA 改用 `Browser.getVersion` 读浏览器真实 UA（IUAM 不做 UA 伪装），  不再 evaluate `navigator.userAgent`。
- Chrome 启动旗标去掉 `--disable-renderer-accessibility` —— 否则 AX 树是空的。
- 挂件坐标 = iframe 原点 + `(21, 33)`（CF 的挂件 iframe 固定 300×65，
  复选框在左侧内缩 ~13px、垂直居中），可用 `IUAM_CLICK_OFFSET` 覆盖。
- 挂件长时间不出现才 reload（reload 会把跑了一半的挑战整个重置）。
- `solution` 里额外返回**整个 cookie jar**（`cookies` 数组），下游重放要用。

### 16.4 实测

| 环境 | 结果 |
| --- | --- |
| WSL 法国透明代理 | 7/7 拿到 clearance；同出口同 UA 用 curl 重放 **200**（`CF Target`） |
| WSL 直连出口 | ✅（那次 CF 直接自动签发，不用点） |
| Oracle aarch64 容器（新镜像） | 3/3，19s 内完成，日志 `clicked widget at (263,337)` → `PASSED` → 正式 clearance |
| Oracle 容器 + 代理出口 | ✅ 同出口同 UA 用 curl_cffi 重放 **200 / `CF Target`** |

### 16.5 重放端的两条硬规矩（不是 solver 的锅）

1. **重放必须和出题同一个出口 IP**。Oracle 直连那个机房 IP（129.146.x）连**不带 cookie** 的
   curl 都会被 CF 挑战；出题浏览器过了、拿到的 clearance 也是真的，但换成本机直连去重放
   仍会被重新挑战（403 + `Just a moment...`）。走同一个代理（解题 + 重放同出口）就正常。
2. **重放端要像浏览器**。用 curl_cffi `impersonate="chrome"` 能过；裸 curl 在有些 IP 上也能过，
   但不保证（CF 会把 clearance 和 UA / TLS 指纹 / 出口 IP 关联）。

### 16.6 客户端视角的完整链路（按请求传 proxy + 客户端同代理重放）

产品主链路是**调用方自己指定出口代理**，实测（客户端 WSL → 公网入口
`https://solver.example.com`（caddy → 容器 3000）→ 客户端本地重放）：

```
POST https://solver.example.com/cf_clearance
{"url":"https://t.example.com/","proxy":"socks5://user:pass@host:port","timeout":120}
→ ready，solution.ip = 198.51.100.30   ← 出题确实走了请求里指定的代理
→ 客户端用**同一个代理**重放 → 200 "CF Target"   ✅
→ 客户端直连（换一个出口）重放 → 403 "Just a moment..."  ❌
```

3/3 轮都是 18~24s 通过。结论：

1. **请求里的 `proxy` 参数生效**：返回的 `solution.ip` 是代理的出口 IP，不是服务器自身 IP。
2. **重放必须和出题同一个出口**：同一个 clearance，换出口立刻 403。
3. 顺带发现：公网入口在 Cloudflare 后面，**用 python `urllib` 调 API 会被 CF 403**
   （curl 同一个请求 200 正常）—— 客户端用 curl / curl_cffi / fetch（带正常浏览器头）更稳。

---

## 17. HTTPS（TLS）代理在桥里的支持（2026-12-08）

### 17.1 现象

一条干净的「脏代理」（高风险 IP，TLS 端口）在**宿主机** `curl -x` 能通，程序里却稳定报
`代理不可用`；日志：

```
[Solve] 代理探活失败(proxy connection closed before headers)
[13:37] | FAIL | 代理不可用: proxy connection closed before headers
```

### 17.2 根因（两层，必须分开看）

1. **那条代理本身是 HTTPS(TLS) 代理**，不是明文 HTTP 代理。同一台机器、同一容器内实测：

   | 用法 | 结果 |
   | --- | --- |
   | `curl -x http://host:7155` | `code=000`，0.04s 被断（`Proxy CONNECT aborted`） |
   | `curl -x https://host:7155` | **`code=200`**，3.0s |

   它要求**先与代理本身做 TLS 握手**，再在 TLS 通道里发 `CONNECT`。

2. **程序把 `https://` 当 `http://` 用**。`connect_to_target` 里
   `"http" | "https" => connect_via_http_proxy(...)`，而 `connect_via_http_proxy` 是
   裸 `TcpStream` + 明文 `CONNECT`，没有任何 TLS 实现。所以探活必然秒断 → 请求还没进浏览器就被拒。

### 17.3 修法

- 引入 `rustls`（ring 后端，避开 aws-lc 的 cmake/nasm）+ `webpki-roots`（内置 Mozilla 根证书）；
- 新增 `Conn { Plain(TcpStream), Tls(StreamOwned<ClientConnection, TcpStream>) }`，
  桥的收发、`CONNECT` 握手、探活统一按 `Read + Write` 处理；
- `connect_plain_upstream()`：`https` 上游先 TLS 握手（超时先设在裸 socket 上），再发 `CONNECT`；
- `tunnel()` 分派：
  - 明文上游 → 原实现（两线程对拷，零改动）；
  - TLS 上游 → **单线程非阻塞轮询**（rustls 连接对象不能拆成读写两半；每轮推进
    socket→TLS、客户端→TLS、TLS→socket、TLS→客户端四件事，空闲 1ms 睡眠，避免半双工死锁）；
- `PROXY_TLS_INSECURE=1` 可关闭代理证书校验（脏代理常自签）。

### 17.4 实测

| 场景 | 结果 |
| --- | --- |
| WSL amd64，`MAX_BROWSERS=2`（代理浏览器） | `代理探活通过 exit_ip=198.51.100.40` → `status=ready` + 真 clearance |
| 甲骨文 arm64，`MAX_BROWSERS=2` | ready **19.0s**，`cf_clearance` ✓，出口 = 该脏代理 IP |
| 甲骨文 arm64，`MAX_BROWSERS=1`（串行，同一个桥） | ready **20.0s**，同一 IP ✓ |
| 回归：明文 `http://` 代理 / 无代理直连 / WARP | 全部 ready（27.1s / 15.0s / 15.0s） |

### 17.5 教训：探活必须真的取到出口 IP

同一批实验里还暴露了一个更隐蔽的坑：`probe_proxy` 的兜底分支只验证「`CONNECT` 隧道建立」，
而**死隧道**（WireGuard 握手没人应答）同样能秒回 `200 Connection established` —— 于是把一个
坏出口判成好的。修法是新增 `probe_proxy_strict`：过隧道发一条明文 HTTP，**必须拿回出口 IP**
才算通（`api.ipify.org` / `icanhazip.com` / `ifconfig.me` 任一成功）。这条现在用于 WARP 启动自检。

---

## 18. 前置 cf_clearance 校验 与 Turnstile token 的绑定关系（2026-12-08 决定性实验）

这一节的结论直接决定「打桩拿到的 token 到底能不能用」。

### 18.1 WAF 整页挑战的 HTTP 特征（可稳定探测）

直连被挑战的站点，抓包：

```
HTTP/2 403
cf-mitigated: challenge            ← 最硬的判据（值 = challenge 才可解；block 是硬拦）
server: cloudflare
```

body（约 4.9 KB）稳定含：`<title>Just a moment...</title>`、`challenge-platform`、
`Enable JavaScript and cookies`。

### 18.2 桩模式对「前置挑战」是免疫的（所以不会有错误特征）

默认桩模式下，`Fetch` 拦截把**顶层 document 换成我们自己的桩页**
（`solver.rs` 的 `RouteState`：document → `fulfillRequest` 桩页；`api.js` → 缓存；
`challenges.cloudflare.com` 其它 → 放行；其余全部 `failRequest`），目标站的 HTML 一次都不会下载。

实测（当时的线上靶站 `t.example.com`，前置 WAF 挑战 + `managed` 真 sitekey；
该靶站 2026-12-08 已退休，等价能力现在由 `tools/test-sites/` 的 `ts-a` / `ts-b` 自定义域 + WAF 规则提供）：

| 模式 | 结果 |
| --- | --- |
| 桩模式（默认） | **ready 5.0s**，拿到**真 token**（`1.sC2EmSfs…`），`/verify` → `success: true` |

结论：**桩模式下不会出现任何「需要代理 / 需要 clearance」的错误特征** —— 目标站的 HTML
根本不会被下载。想知道目标站有没有前置挑战，只能**主动探测**目标 URL（特征见 §18.1）。

### 18.3 clearance 是强绑定的（同出口才重放得通）

| 步骤 | 出口 | 结果 |
| --- | --- | --- |
| 解 clearance（WARP） | `104.28.205.117` | ready 14.0s，`cf_clearance` 418 字符 |
| 同出口 + 同 UA 重放首页 | `104.28.205.117` | **200**，2151 B，含 `data-sitekey=…` + `CF Target` |
| 不带 cookie 重放 | 同上 | 403 `Just a moment...` |
| 换出口（甲骨文本机 `203.0.113.10`）+ cookie 重放 | 不同 | **403**（同 UA、同 cookie 也不放行） |

→ clearance 绑定**出口 IP + UA + 浏览器 TLS 栈**，裸 curl 换出口重放一律失败。

### 18.4 token 不绑 IP、也不绑 clearance（决定性对照）

设计：**token 在 A 出口解、提交发生在 B 出口**。

- A（不带 WARP，直连）= `203.0.113.10` → `/turnstile` ready **5.0s**，730 字符真 token
- B（`WARP=1`）= `104.28.205.117` → `/cf_clearance` ready 14.0s，拿 cookie
- 在 B 里用 B 的 cookie 重放首页 → **200**（真网页，`CF Target`）
- **在同一个重放会话里提交 A 解出的 token** → **`200 {"success": true}`**

补充对照：

| 提交方式 | 结果 |
| --- | --- |
| token 直接向靶站的 `/verify` 提交（无 clearance、跨 IP） | `200 success: true` |
| 同一 token 再提交一次 | `403 {"success": false, "error-codes": ["timeout-or-duplicate"]}` |
| 不带 cookie 向**自定义域** `/api/verify` 提交 | `403` + HTML 挑战页（**WAF 挡在门外，请求没到 Worker**） |

### 18.4b 靶站迁移时踩到的坑：sitekey 的域名白名单

把靶站从 `worker/`（`t.example.com`）换成 `tools/test-sites/` 的自定义域
（`ts-a.example.com` / `ts-b.example.com`）后，桩模式打码**一直等到超时**
（`ERROR_CAPTCHA_UNSOLVABLE: websocket read timed out`，150s），看起来像 CF 风控。

真因：Turnstile 的 sitekey 是**按域名白名单**签发的，widget 的 `domains` 里只有
`*.workers.dev`，从自定义域发起的挂件请求被拒 → 挂件永远不 callback。
修法是给 widget 的 `domains` 追加自定义域（`PUT /accounts/<acct>/challenges/widgets/<sitekey>`），
之后立刻恢复：A 站 **4.0s**、B 站 **5.0s** 出 token。

**判读要点**：`websocket read timed out` 是 solver 侧「CDP 命令等不到应答」的通用超时，
既可能是浏览器挂了，也可能是挂件被域名策略静默拒绝 —— 先查 sitekey 的域名白名单，别急着怀疑 IP。

### 18.5 判读规矩：两种 403 必须分开

| 现象 | 含义 |
| --- | --- |
| `403` + `text/html` + `Just a moment...` | **WAF 整页挑战**：请求没进业务代码，要 clearance / 换出口 |
| `403` + JSON `{"success": false, "error-codes": [...]}` | **token 被 siteverify 拒**：`timeout-or-duplicate` = 已用过/过期；`invalid-input-response` = 假 token |

### 18.6 结论

| 断言 | 是否成立 | 依据 |
| --- | --- | --- |
| token 绑定 clearance | **不成立** | 无 clearance、跨 IP 提交仍 `success: true` |
| token 绑定出口 IP | **不成立** | A 出口解、B 出口提交仍 `success: true` |
| token 一次性 | **成立** | 复用 → `timeout-or-duplicate` |
| clearance 绑定 IP/UA | **成立** | 换出口重放 403，同出口 200 |

对产品的影响：

1. 「先解 clearance 再打桩」的**必要性不是为了 token 有效性**，而是为了让调用方能**进站提交**
   （WAF 在前，没有 clearance 连 `/api/verify` 都到不了）。
2. 因此串行两阶段应输出 `token + cf_clearance(cookie 对象) + user_agent` 三件套，三者取自同一
   context / 同一出口 / 同一 UA —— 保证 clearance 可用，而不是保证 token 可用。
3. 前置挑战的检测**只能靠主动探测**（`cf-mitigated: challenge` / `Just a moment` /
   `challenge-platform`），不能依赖打桩过程中的报错。

---

## 19. 同批运维侧变更（2026-12-08）

- **默认端口 407 → 3000**（`main.rs`、`Dockerfile` EXPOSE/healthcheck、compose、文档全同步）；
- **启动横幅去掉** `Cf Turnstile Solver v3.2 | By @B00H0 | t.me/HK407` 那行（ASCII 大字与
  `Server:` 行保留）；
- **镜像精简**：删的是「跑完一次 Turnstile + IUAM 双求解后从未被任何进程映射」的系统库，
  rootfs **834 MB → 553 MB**（amd64 实测；Chrome 资源另删 ~72 MB）。删除动作必须与
  `apt-get install` 同一个 `RUN`，否则被删文件仍留在上一层；
  会直接坏的三项：`/usr/share/X11/xkb`（Xvfb 编译键位失败）、`chrome_crashpad_handler`（Chrome 起不来）、
  `libnss3`/`libgl1`/`libdrm`/`gbm`；
- **WARP 出口启动自检**：端口就绪 ≠ 隧道能用（复用账号时偶发 CF 侧旧会话未释放，现象是代理秒回
  `CONNECT 200` 但所有连接 establishment 超时）。现在启动必须**探到真实流量**（取到出口 IP），
  失败重启 usque，第 4 次换新账号重注册，5 次都不通 `exit(1)`；
- **compose 示例改名** `docker-compose.example.yml`（拉取后先 `cp` 再启动，本地副本已入 `.gitignore`）；
- **并发压测**（甲骨文 4 OCPU，单 WARP 出口，Turnstile）：串行 1 并发 **15.8/min**（3.7s/任务）；
  单浏览器 4 并发 **28.5/min**（8.3s）；8 并发 25.3/min（18.2s）；16 并发 23.8/min（36.7s）。
  即 **4 并发是这台机器的甜点**，再高只增延迟不增吞吐（CPU 打满，`cpu≈398%`、`mem≈2.2 GiB`）。

---

## 20. headless 排查的三条弯路：点击、轨迹、顶层指纹都不是判据（2026-12-09）

§4.1 只记了「headless 0/9、headed 9/9」，没回答一个更关键的问题：headless 下是
**点击根本没送到挂件**，还是**点击送到了、CF 判机器不给 token**？这两件事的修法完全不同。
这一节的三组实验都在靶站 B（managed 挂件，要点击）上做。它们没有修好 headless，
但排除了几个方向；真正的根因见 §22。

### 20.1 点击确实送达了挂件，是 CF 判机器（600010）

取证方式：每一步截图 + Accessibility 树 + 页面自己的挂件回调（带绝对毫秒时间戳），
和「我们点下去的时刻」逐毫秒对齐。环境：WSL2 / 2 vCPU / 1.9 GB，`--headless=new`；
对照组 headed 用 `Xvfb :99`（1366x900x24）。两边同一套点击代码、同一个出口 IP。

**headed（对照组）：过**

```
+2.7s  widget found
+3.18s click1 (406,267)  dispatchMouseEvent ok
+4.99s token issued, len=816        → status ready
```

**headless：不过，而且能看清发生在哪一步**

```
+2.2s  widget found（页面回调此刻只有 render）
+3.10s click1 (407,267)  dispatchMouseEvent ok      ← 点击已经派发
+6.51s click2 (407,269)
  页面回调（绝对时刻）：
    render            t=428877
    before-interactive t=432021   ← click1（431016）之后 1.0s
    after-interactive  t=434822   ← click2（434418）之后 0.40s
    error 600010       t=435181   ← after-interactive 之后 0.36s
  再往后：click3..click8 只让挂件重复 before-interactive → after-interactive，
          error 600010 反复出现，token 一直不出现
```

**headless 零点击对照（38s）：**

```
页面回调只有：render t=…374625 → before-interactive t=…377393
38s 内没有 after-interactive、没有 error、也没有 token（一直停在「Verify you are human」）
```

截图对照（同一坐标）：点击前是 `Verify you are human` + 空复选框；点击后 250ms~1s 变成
`⚠ Verification failed / Troubleshoot`。

判读：

1. **点击确实送达挂件**，不是「没点中」：move / press / release 三条 `Input.dispatchMouseEvent`
   全部成功；点击点下方就是挂件容器（headed 用同一坐标、同一样命中结果，而 headed 能过）；
   **CF 自己的 `after-interactive` 回调在点击后 0.36~0.40s 触发** —— 挂件收到了这次交互。
2. **不给 token 的原因是 CF 判定失败**：`error 600010` 属于官方文档里的 `600*` 家族
   （"generic challenge failure"：挑战看到了它认为是机器人的信号，直接不发 token）。
3. **失败不是点击「打断」了自动验算**：零点击对照 38s 内既不报错也不给 token（停在
   `before-interactive`）；错误只在**交互之后**出现。
4. **同机同页同坐标，headed 5s 过** —— 差异只能来自 headless 本身可被观测的特征，
   与 IP、出口、坐标、输入通道都无关。这个特征后来定案为挑战 iframe 里的 UA（§22.3）。

### 20.2 拟人指针轨迹不是瓶颈

把「一次直线跳变 + 固定起点」的点击换成 minimum-jerk 轨迹（起点继承上一次落点、~60Hz 采样、
弓形、亚像素抖动、overshoot、按下前 hover），headless 仍然在**交互后 ~0.4s** 被判 `600010`；
同一份代码在 headed 上 3/3 过。

在 site B 上还做了一组 45 + 45 个任务的 A/B（两组交替执行，摊平时间漂移）：

| 组 | 任务 | 成功 | 成功率 | 干净任务（<10s）中位 | 慢成功（≥10s） |
|---|---|---|---|---|---|
| 原版（直线跳变） | 45 | 39 | **86.7%** | **4.97 s**（21 个） | **18 / 39（46%）** |
| 拟人轨迹 | 45 | 37 | **82.2%** | 5.56 s（29 个） | **8 / 37（22%）** |

- 成功率：Fisher 精确检验 **p = 0.77 → 无差异**。
- 干净任务慢 **+0.59 s**，就是轨迹 + hover 的硬开销。
- 慢成功的拖尾显著更少（**p = 0.03**）：拟人的点击「第一次就生效」的概率更高，少掉了 8 秒
  settle 窗口的反复重试。

结论：把「点击」这件事做得再像人，也补不上 headless 的环境特征缺口。这段轨迹代码后来没有保留。
这组压测还暴露了 §7.2 的整体衰减。

### 20.3 顶层差分与 CDP 修补为什么没用

只在**顶层页面**做 headed / headless 差分，38 项里只有三处不同：

| 项 | headless | headed |
|---|---|---|
| `navigator.userAgent` / `appVersion` | `... HeadlessChrome/159.0.0.0 ...` | `... Chrome/159.0.0.0 ...` |
| `screen` | `800x600` | `1366x900` |
| `matchMedia` | `hover=false`、`pointerFine=false` | 全 `true` |

其余全同：WebGL 的 VENDOR/RENDERER 串、`canvas2d` 哈希、`fonts`、`plugins/mimeTypes`、UA-CH
（低熵和高熵）、`windowSize/outerSize`、`dpr`、`tz`、`webdriver`、`hardwareConcurrency`、
`deviceMemory`、`maxTouchPoints`。

然后用 CDP 在顶层把这三处补平：`Network.setUserAgentOverride`（必须两段式 —— 先备份真实 UA-CH
再覆盖，否则 `brands` 会被清空）、`Emulation.setDeviceMetricsOverride`，以及 pointer/hover。
补平后顶层复核 **0 处实质差异**，但 headless 仍然 3/3 `ERROR_CAPTCHA_UNSOLVABLE`，页面回调还是
`before-interactive → after-interactive → 0.4s 后 error 600010`。

当时的判读是「DOM/JS 可观测面已经逐项一致，剩下的判别维度只能是 JS 读不到的东西」
（输入事件的时间/合并特征、合成器帧调度、iframe 的遥测请求）。**这个判读不成立**：
差分和修补都只发生在顶层页面，而 Turnstile 的检测代码跑在跨域 iframe（OOPIF）里，那里的
`navigator.userAgent` 和它发出的请求头一直是 `HeadlessChrome` —— CDP 的
`Network.setUserAgentOverride` 到不了那里（§22.3 的对照表）。三处「补平」里只有 `screen`
那一处是真的（`setDeviceMetricsOverride` 本来就能传到 iframe）。

---

## 21. 调度重构：同代理分组并行 + context 级代理（2026-12-10）

### 21.1 改了什么

| 项 | 旧 | 新 |
|---|---|---|
| `TABS` | 「默认浏览器的上下文数」，和代理浏览器名额无关 | **每个浏览器进程**的最大同时求解任务数；总并发上限 = `MAX_BROWSERS × TABS`，也就是 `/health` 的 `capacity` |
| 名额 | 两个 `FairGate`：`default_gate(TABS)` + `proxy_gate(MAX_BROWSERS-1)` | 每个浏览器各一个 `FairGate(TABS)` |
| 代理并发 | 每个代理浏览器串行 1 个任务（`busy` 标志独占） | 同一条代理的多个任务进**同一个浏览器**并行（组内并行，上限仍是 TABS） |
| 代理落地 | 浏览器级 `--proxy-server` + 桥内热替换上游（`set_upstream`） | **context 级** `proxyServer`（每个任务一套上下文/代理，桥按 tab 起） |
| `MAX_BROWSERS=1` | 单浏览器 + 单桥 + 单队列，总并发固定 1 | 没有默认浏览器，所有请求走代理车道，同样能跑满 TABS |
| 默认值 | `MAX_BROWSERS=3`、`TABS=10` → capacity 12 | `MAX_BROWSERS=2`、`TABS=4` → capacity 8 |

### 21.2 为什么要重开「context 级代理」这个旧案

§8/§13 早期结论是「给 `Target.createBrowserContext` 传 `proxyServer` 会让 `createTarget` 挂死」。
复核后确认那是**当时桥的上游是 `Unset`（空闲态拒接）**造成的等待，不是 context 级代理本身的问题。
把桥改成「启动即固定上游」后重测（headed + Xvfb，靶站 `ts-test-b.workers.dev`，全部 DEBUG 日志在
`/tmp/solver-t*.log`，代理侧隧道日志在 `/tmp/proxy-*.log`）：

| # | 场景 | 配置 | 结果 |
|---|---|---|---|
| t1 | 2 个直连任务并行 | `MAX_BROWSERS=2 TABS=4` | 2/2，wall 8.3 s（并行） |
| t2 | 3 个任务同一条 http 代理 | 同上 | 3/3，wall 16 s，代理侧同时 13 条隧道 |
| t3 | 2 直连 + 1 带代理（**单浏览器**） | `MAX_BROWSERS=1 TABS=3` | 3/3，wall 9.5 s（真并行） |
| t4 | 2 个**不同**代理（单浏览器） | `MAX_BROWSERS=1 TABS=2` | 2/2，各自隧道计数分开，互不串味 |
| t5 | 2 直连 + 2 代理，`TABS=2` | `MAX_BROWSERS=2 TABS=2` | 4/4，wall 14.1 s（两波 → 名额上限生效） |
| t6 | 浏览器级出口 A + 任务代理 B | `DEFAULT_PROXY=18081`，任务 `proxy=18080` | 2/2，A 收到 11 条隧道、B 收到 6 条（**override 生效**）|
| t7 | 分组亲和性 | `MAX_BROWSERS=3 TABS=4`，5 个任务（3×18080 / 2×18081） | 5/5；日志 `浏览器#0` 全给 18080、`浏览器#1` 全给 18081 |
| t8 | 带凭据 http 代理（走本地桥） | `http://u:p@127.0.0.1:18082`（服务端 407 校验） | 2/2，无 AUTH-FAIL |
| t9 | socks5 / socks5+认证（走本地桥） | `socks5://[su:sp@]127.0.0.1:1108x` + 1 直连 | 3/3 |

### 21.3 4 OCPU 上的推荐配法

CPU 才是瓶颈（详见 §19：这台 4 OCPU 的机器上 4 并发吞吐最高，28.5 次/分 ≈ 8.4 核·秒/任务）：

```bash
MAX_BROWSERS=2 TABS=4     # 默认值：2 个 Chrome，总并发 2 × 4 = 8
# 内存吃紧的小机器：MAX_BROWSERS=1 TABS=3（单浏览器，代理照样并行）
```

总并发（`MAX_BROWSERS × TABS`）超过 `核数/8.4 ≈ 4` 之后不会再涨吞吐，只会让延迟线性上升
（§19 的 8/16 并发实测）；默认的 8 并发在这台 4 核机器上 CPU 已经基本打满（README 压测：90%–99%）。

### 21.4 口径修正（2026-12-10 晚）

这次重构的第一版把 `TABS` 做成了「所有浏览器共用的全局上限」——**这个理解是错的**。按需求，`TABS`
应当是「**每个浏览器进程**的最大同时求解任务数」，当晚改成（上表「新」一列已经是修正后的口径）：

- 每个浏览器（默认浏览器 + 每一个代理浏览器）**各自一个 `FairGate(TABS)`**；
- 总并发上限 = `MAX_BROWSERS × TABS`（默认 `2 × 4 = 8`），也就是 `/health` 的 `capacity`；
- 同一条代理的任务仍进同一个浏览器，超过 `TABS` 就在**这台浏览器**上排队（不会被摊到别的浏览器）；
- `MAX_BROWSERS=1` 时那唯一一台浏览器就是 `TABS` 并发。

t1–t9 的结论不变（分组/context 级代理/带凭据/socks 全部照旧有效），只是并发口径从
「全局 TABS」换成「每浏览器 TABS」。

---

## 22. headless 过关：真正的根因是 CDP 仿真到不了挑战 iframe（2026-12-19 定案）

§20 的结论是「headless 点了被拒（600010），JS 面补平后仍不过，判别点在 JS 面之下」。
本节把它推翻：**headless 过不了的直接原因就是 UA 里的 `HeadlessChrome`**。之前一直修不掉，
不是因为它不可修，而是修补用错了层 —— CDP 的 `Network.setUserAgentOverride` 只改得到顶层
页面，而 Turnstile 的检测代码跑在跨域 iframe（OOPIF）里，那里从头到尾看到的都是
`HeadlessChrome`。

把修补挪到**启动参数**（`--user-agent`）上之后，headless 与 headed 等价：

| 场景（同机、同出口、轮转交错） | headed | headless 原样 | headless + 修补 |
|---|---|---|---|
| 桩模式 · 靶站 A（non-interactive） | 6/6 | 0/6 | **6/6** |
| 桩模式 · 靶站 B（managed） | 6/6 | — | **6/6** |
| IUAM · cf_clearance（整页挑战） | 4/4 | 0/4 | **4/4** |
| 桩模式 · 靶站 A，默认配置复测（`HEADLESS=1` 不带别的参数） | 8/8 | — | **8/8** |
| 桩模式，4 并发（单浏览器）× 2 轮 | 8/8、8/8 | — | **8/8、8/8** |
| 桩模式 · 靶站 B，8 并发（`MAX_BROWSERS=2 TABS=4`） | — | — | **8/8** |

合计：修补后的 headless **72/72**，headed 对照 **46/46**，没修补的 headless **0/10**。

通过时的耗时也和 headed 持平（桩模式 3.3–3.9s）。

### 22.1 环境与方法

- WSL2 / Debian 13 / 2 vCPU / 1.9 GB，Chrome for Testing `159.0.8154.6`。
- headed 对照组用 `Xvfb :99`（1920x1080x24），与生产镜像一致；两组用同一个二进制、同一份启动参数。
- 靶站用 workers.dev 子域（`ts-test-a/b`）—— 挂了 WAF 规则的自定义域会先出整页挑战（§18.1）。
- 通过率矩阵用 `tools/headless/pass-rate.sh`：每个配置一个 solver 实例，任务在各格之间
  **轮转交错、串行**执行，每轮换一个起点；一次矩阵 ≤ 24 个任务，矩阵之间留间隔（§7.2）。
- 差分探针 `tools/headless/fp-diff.mjs`：零依赖，CDP 走 pipe；启动参数逐条照搬
  `browser.rs::ensure_started`。用法见 [`tools/headless/README.md`](../tools/headless/README.md)。

### 22.2 差分做全之后，headless 与 headed 只差 5 项

§20.3 的 38 项探针之上，这次补了四类东西：

1. **页面可滚动时**的滚动条占位（`innerWidth − documentElement.clientWidth`）；
2. BarInfo、权限查询、编解码能力（`mediaCapabilities`）、WebGPU、Wake Lock、
   IntersectionObserver v2、rAF 节律、定时器精度等；
3. **跨域 iframe 内部**的同一份探针，以及服务器收到的**原始请求头**（顺序保留）；
4. CDP 派发一段 20 步轨迹 + 点击后，页面**实际收到的输入事件时间线**（§20.3 列出的第 1 个下一步）。

结果（顶层与 iframe 各 60 余项）：实质差异只有 5 项，其余不同的键都是时间戳、端口这类噪声。

| 项 | headed | headless | §20 知道吗 |
|---|---|---|---|
| `navigator.userAgent` / `appVersion` / 请求头 `User-Agent` | `Chrome/159` | `HeadlessChrome/159` | 知道（根因①），但**没修对**，见 §22.3 |
| `screen` | 1920x1080 | 800x600 | 知道（根因②） |
| `(hover)` / `(pointer)` | `hover` / `fine` | `none` / `none` | 知道 |
| 滚动条占位 | 15px | **0px** | **不知道**：`--hide-scrollbars` 一直无条件带着，而 §20 的探针页面不滚动 |
| rAF 帧间隔的标准差 | 0.8–1.1ms | **0.14–0.20ms**（近乎完美的 16.67ms） | **不知道**：合成器没有真实帧源（§20.3 当时猜到了这一项） |

UA-CH（`brands` / `fullVersionList` / `sec-ch-ua`）两种模式**本来就一致**：`--headless` 只替换
UA 字符串里的产品名，不碰 brand 列表。WebGL（两边都是 SwiftShader）、Canvas、字体、权限、
`BarInfo`、`document.hasFocus()`、Wake Lock 全部相同。

**输入事件时间线两种模式结构一致**：事件种类与数量、`getCoalescedEvents()` 的合并模式（成对
出现）、`screenX − clientX` 的偏移（都是 +20,+107）、派发延迟（0.2–0.8ms）都相同。所以
§20.3 当时猜的「输入事件的时间/合并特征」**不是判据**。

rAF 节律的差异是真的，但同样**不是判据**：只修 UA、其余全保持原样的 headless
（`TURNSTILE_HEADLESS_TELLS=ua`）照样 6/6。

### 22.3 关键对照：CDP 修补 vs 启动参数修补

同一个差分探针，把 UA 的修补分别放在两层上：

| | 顶层 `navigator.userAgent` | **iframe 内 `navigator.userAgent`** | iframe 内发出的请求头 | `screen` |
|---|---|---|---|---|
| headed | Chrome | Chrome | Chrome | 1920x1080 |
| headless + CDP（§20.3 的两段式 `Network.setUserAgentOverride`） | Chrome | **HeadlessChrome** | **HeadlessChrome** | 1366x900（仿真值） |
| headless + 启动参数（`--user-agent` + `--screen-info`） | Chrome | Chrome | Chrome | 1920x1080 |

原因：Turnstile 的挑战 iframe 是跨域的 **OOPIF**（独立进程的 target；探针里启动参数的
`--disable-features` 明明带着 `site-per-process`，它照样是独立进程）。`Network.setUserAgentOverride`
挂在**页面会话**上：管得到顶层文档和 iframe 的文档请求，管不到新 target 里的 `navigator` 以及
它后续发出的子资源请求。顶层页面自己发出的子资源请求头也不可靠 —— 两次探针一次干净、一次仍是
`HeadlessChrome`。`--user-agent` 则是进程级的：所有 frame、所有请求一并生效，而且不留
「被仿真过」的痕迹。`screen` 相反，`setDeviceMetricsOverride` 本来就能传到 iframe —— 这也解释了
为什么 §20.3 两处「补平」里只有 screen 那处是真的。

所以 §20.3 的「三处补平后仍 600010」并不能推出「JS 面之下还有判别点」—— 挑战 iframe 里的
UA 从来没有被补平过。

### 22.4 通过率矩阵

每行一次独立矩阵，格内数字是「通过 / 任务数」，括号里是通过任务的中位耗时。

| # | 场景 | 格 | 结果 |
|---|---|---|---|
| 1 | 桩模式 · 靶站 A，超时 25s | headed | 6/6（3.3s） |
| | | headless 原样 | 0/6，全部 25s 超时 |
| | | headless + 全部修补 | **6/6**（3.4s） |
| 2 | 桩模式 · 靶站 A，超时 15s（单变量） | headed | 6/6（3.6s） |
| | | headless + 只修 `ua` | **6/6**（3.6s） |
| | | headless + `ua,screen` | **6/6**（3.4s） |
| | | headless + `ua,pointer` | **6/6**（3.3s） |
| 3 | 桩模式 · 靶站 B（managed），超时 35s | headed | 6/6（3.4s） |
| | | headless + 全部修补 | **6/6**（3.4s） |
| | | headless + 只修 `ua` | **6/6**（2.8s） |
| 4 | IUAM · `https://ts-a.example.com/`（WAF 整页挑战），超时 70s | headed | 4/4（13.9s） |
| | | headless + 全部修补 | **4/4**（13.8s） |
| | | headless 原样 | 0/4，全部 71s 超时 |
| 5 | 桩模式 · 靶站 A，超时 25s；headless 格只设 `HEADLESS=1` | headed | 8/8（3.4s） |
| | | headless（默认修补） | **8/8**（3.3s） |
| 6 | 桩模式 · 靶站 B，`MAX_BROWSERS=2 TABS=4`，一次性 8 并发 | headless（默认修补） | **8/8**，单任务 7.8–17.2s |
| 7 | 桩模式 · 靶站 A，单浏览器 `TABS=4`，4 并发 × 2 批，两种模式顺序对调跑两轮 | headed | 8/8、8/8 |
| | | headless（默认修补） | **8/8、8/8** |

矩阵 4 是 IUAM：挑战页里全程不执行 JS（§16），靠 AX 树 + CDP 点击过整页挑战，headless 一样能过。
IUAM 返回给客户端的 `userAgent` 取自 `Browser.getVersion`，启动参数改过之后它就是干净的
`Chrome/159`，下游重放时 UA 与出题时一致。

**并发下的耗时**：串行时两种模式的分布相同（2.8–3.9s）。4 并发时 headed 是 6.1–9.4s，headless 在
顺序对调的第二轮是 6.1–8.9s；但第一轮 headless 出现过一次 4.9–27.1s 的分散（同一轮 headed 是
7.2–8.2s），反向重跑没有复现，按偶发抖动处理。这台机器只有 2 vCPU，并发下两种模式都出现过
`Input.dispatchMouseEvent` 的 CDP 超时（点击动作预算 `TURNSTILE_CLICK_ACTION_TIMEOUT_MS=250`），
也都没影响最终通过。要下「并发延迟是否相同」的结论得多核机器，这里的数据只够说明
**并发下 headless 也能全过**。

### 22.5 内存：headless 到底省多少

`tools/headless/mem-compare.sh`，两轮。指标是 Chrome 进程树的 **PSS 合计**（按比例分摊共享页）。
不能用 RSS 直接相加：Chrome 有几十个进程，每个都映射着二进制和共享堆，加起来能超过物理内存好几倍
（同一棵进程树 RSS 合计报出过 3895 MB，而机器总共 1.9 GB）。

| | Chrome 进程数 | 预热后空闲 | 4 并发时峰值 |
|---|---|---|---|
| headed（Xvfb 1920x1080x24） | 9 | 500 / 499 MB | 1193 / 1195 MB |
| headless | 8 | 390 / 391 MB | 1051 / 1122 MB |

Xvfb 自己占 19 MB，只有 headed 需要。所以 headless 省的是**空闲时约 130 MB（110 + 19，约 25%）、
并发峰值约 70–140 MB（6–12%）** —— 「每台浏览器省一百多兆」的量级，不是数量级的差别。

### 22.6 单变量结论：`ua` 是唯一必需项

矩阵 2 / 3 里「只修 `ua`」的格（`screen` 仍是 800x600、`pointer: none`、滚动条隐藏、音频静音
全都原样）和「全部修补」的格通过率相同。也就是说在靶站 A / B 上，决定成败的只有 UA。

其余四项仍然默认打开，理由不是「不打开就过不了」，而是：

- 它们是实打实的 headless 特征（§22.2），CF 今天不用，不代表明天不用；出口 IP 信誉更差、
  风控更严的站点上它们可能变成判据；
- 代价是零：全是启动参数，不占运行时，也不引入新的不一致；
- 默认形态应该是「和 headed 一致」，实验时再用 `TURNSTILE_HEADLESS_TELLS=ua` 这类分量列表做减法。

### 22.7 落地的实现（`browser.rs::ensure_started`）

headless 时按 `TURNSTILE_HEADLESS_TELLS`（默认全开）追加启动参数：

| 分量 | 启动参数 |
|---|---|
| `ua` | `--user-agent=<Chrome 自己的 UA，把 HeadlessChrome 换成 Chrome>` |
| `screen` | `--screen-info={1920x1080}`（`HEADLESS_SCREEN` 可改） |
| `pointer` | `--blink-settings=primaryPointerType=4,primaryHoverType=2,…` |
| `scrollbars` | **不加** `--hide-scrollbars` |
| `audio` | **不加** `--mute-audio` |

`ua` 那一项拿不到「Chrome 自己的 UA」就没法拼：平台段（`X11; Linux x86_64` / `Windows NT 10.0;
Win64; x64` …）和主版本号都因机器而异，写死迟早对不上。所以分两步启动：先不带 UA 起一次，
从 `/json/version` 读出它自己的 UA，替换后**带 `--user-agent` 重启一次**（新端口、新 profile）。
浏览器是常驻的，这点开销只在每台浏览器启动时付一次。

§20.3 的「两段式 UA 修补」没有保留：它到不了挑战 iframe，留着只会让人以为 UA 已经修好。

### 22.8 §20 的几步错在哪（方法论教训）

- **在挑战代码所在的执行上下文里复核**。§20 的差分和「补平后的复核」都只在顶层页面做，
  而判生死的代码在跨域 iframe 里。顶层干净 ≠ 挑战看到的世界干净。
- **CDP 仿真 ≠ 浏览器状态**。能用启动参数解决的，不要用运行时仿真：仿真有作用域（页面会话 /
  target），而且本身会留下痕迹。
- **探针要覆盖到会变的东西**：滚动条只在页面可滚动时才可测，§20 的探针页面不滚动，于是
  `--hide-scrollbars` 这个代码注释里自己都写着「经典可检测信号」的旗标一直没被单变量测过。

### 22.9 默认值为什么当时仍然是有头，以及没验证的东西

`HEADLESS=0` 当时没有改。有头是这条产品线上被反复压测过的形态（§19 的并发压测、§7.2 的 45 任务级矩阵、
README 里的 85 个任务压测），而 headless + 修补当时只有本节这几十个任务、一台机器、一个出口 IP
的证据；它能省的内存也只有 §22.5 那个量级。等 headless 积累到同量级的压测数据再考虑换默认。

（2026-12-19 后续：§23 在 Oracle 生产容器上 headed / headless 各跑 62 个挑战均为 62/62 后，
默认值已改为 headless —— 程序默认 `HEADLESS=1`，`docker/entrypoint.sh` 也只在 `HEADLESS=0` 时起 Xvfb。）

本节**没有**验证的：

- **平台**：只在 WSL2 / Linux + Chrome for Testing 159 上测过。Windows、macOS、生产镜像里的
  amd64 / arm64 CfT 都没跑；`--user-agent` / `--screen-info` / blink-settings 本身是跨平台开关，
  但「没测过」就是没测过。
- **代理**：没测带 `proxy` 的请求。`--user-agent` 是进程级的，context 级代理不影响它，但同样没实测。
- **出口信誉**：本机这个 IP 信誉不错（headed 在这里是静默签发）。IP 信誉差、风控更严的站点上，
  §22.2 里那四项「非必需」的 headless 特征可能变成判据 —— 它们默认全开就是为了这种情况。
- **长期稳定性**：CF 的检测会变。哪天 headless 又开始 600010，先用 `tools/headless/fp-diff.mjs`
  重跑差分，看是不是出现了第 6 项差异。
- **两段式启动的开销**：每台浏览器启动时多起一次 Chrome（读 UA 用）。实测 headless 从 spawn 到
  首个 CDP 应答 116–144ms（4 次），所以多付的是每台浏览器约 0.15s，且浏览器常驻、只在启动时付。

## 23. 甲骨文生产容器 headed vs headless 压测（2026-12-19）

同一台机器、同一个镜像、同一套 5 个场景（与 README 的 62 任务口径一致）各跑一遍，只改
`HEADLESS`：压测当时默认还是有头（compose 不设 `HEADLESS`，entrypoint 起 Xvfb）；无头是在
compose `environment` 加 `HEADLESS: "1"` 后 `docker compose up -d --force-recreate`。
本次测试后默认已切换为 headless。

### 环境

| 项 | 值 |
|---|---|
| 机器 | 甲骨文云 Ampere A1，4 OCPU（aarch64），24 GB，Ubuntu 24.04 |
| 镜像 | `ghcr.io/kyuphoenix/cloudflare-solver:latest`，revision `f5c0e9a`（digest `75151bac…`；`docker pull` 返回 up to date） |
| 并发配置 | `MAX_BROWSERS=2`、`TABS=4` → capacity 8；`WARP=1`；`timeOut=90000` |
| 场景 | site A（非交互式 Turnstile）c1×4 / c6×20 / c8×8；site B（managed）c6×20；clearance（WAF 整页）c4×10 |
| 实测开关校验 | 有头：entrypoint 日志 `headed 模式，已启动 Xvfb`，chrome 命令行无 `--headless`；无头：entrypoint 日志 `headless 模式（HEADLESS=1）`，无 Xvfb，chrome 带 `--headless=new` / `--user-agent=…` / `--screen-info={1920x1080}` |
| 采样 | `/health` 每 0.5 s（active/capacity）；`docker stats` 每 2 s（容器 CPU% / MemUsage）；`/proc/loadavg` 每 0.5 s |
| 注意事项 | 每次 `--force-recreate` 容器会重新匿名注册 WARP 账号，两轮出口 IP 不同（均为单出口、整轮不变），吞吐略有差异不能全归因于 headless |

### 结果（两轮都是 62/62，100%，0 失败）

| 场景 | 客户端并发 | 任务 | headed 成功 | headed 吞吐 | headed p50 / p95 | headless 成功 | headless 吞吐 | headless p50 / p95 |
|---|---|---|---|---|---|---|---|---|
| site A · 非交互式 | 1 | 4 | 4/4 | 15.0 次/分 | 4.01 s / 4.38 s | 4/4 | 15.6 次/分 | 3.92 s / 4.02 s |
| site A · 非交互式 | 6 | 20 | 20/20 | 28.8 次/分 | 9.46 s / 16.70 s | 20/20 | 31.2 次/分 | 9.01 s / 14.73 s |
| site A · 非交互式 | 8（= capacity） | 8 | 8/8 | 29.9 次/分 | 11.93 s / 16.04 s | 8/8 | 30.9 次/分 | 11.51 s / 15.54 s |
| site B · managed | 6 | 20 | 20/20 | 23.8 次/分 | 11.58 s / 19.83 s | 20/20 | 26.6 次/分 | 10.61 s / 17.38 s |
| clearance · 整页 IUAM | 4 | 10 | 10/10 | 12.1 次/分 | 17.00 s / 17.47 s | 10/10 | 12.2 次/分 | 16.79 s / 17.27 s |

### 资源占用（容器 CPU / 内存，p50 / 峰值）

| 场景 | headed CPU | headed 内存 | headless CPU | headless 内存 |
|---|---|---|---|---|
| site A · c1 | 177.2% / 192.0% | 690.4 / 764.4 MiB | 175.1% / 190.3% | 580.4 / 634.9 MiB |
| site A · c6 | 390.2% / 397.1% | 1181.7 / 1379.3 MiB | 388.2% / 395.9% | 1049.6 / 1287.2 MiB |
| site A · c8 | 390.6% / 393.8% | 1232.9 / 1326.1 MiB | 391.1% / 393.9% | 1138.7 / 1337.3 MiB |
| site B · c6 | 384.4% / 395.4% | 1288.2 / 1590.3 MiB | 386.5% / 392.9% | 1143.8 / 1384.4 MiB |
| clearance · c4 | 296.5% / 393.3% | 1371.1 / 1928.2 MiB | 322.0% / 395.6% | 1367.6 / 1739.8 MiB |

每个场景 `/health` 观测到的最大 `active` 都等于客户端并发（1 / 6 / 8 / 6 / 4，均 ≤ capacity 8），
clearance 的 `solution.ip` 在各自那一轮里恒定。

### 判读

- **通过率没有差别**：两边 62/62。headless 在启动参数上补完 UA/screen/pointer 后，生产容器里
  的 5 个场景全部通过（此前 §22 只有 WSL 结果，这次补上了 Oracle + 生产镜像的 124 个任务）。
- **headless 略微更快是噪声级别**：c6 的 site A / B 上 p50 低约 0.5–1.0 s，但两边的 CPU 在
  c6 / c8 都已经打满（≈390% / 4 核），而且两轮出口 IP 不同，不能当作 headless 的性能优势。
- **内存省约 100–140 MiB**：空闲/低并发（c1）约 −110 MiB，c6 约 −110～−140 MiB；整页 clearance
  并发峰值两边接近（1.74 vs 1.93 GiB）。与 §22.5 的 WSL 测量（约 −130 MiB）一致。
- **瓶颈仍然只有 CPU**：吞吐上限约 30 次/分（c6 与 c8 几乎一样），与 §19 / README 的结论一致；
  换 headless 不改变这台机器的吞吐上限。

## 24. 2026-12-22 起整页挑战失效：新 managed challenge 要 WebGL，而镜像删了 Mesa（2026-12-23）

### 24.1 现象与复现

GitHub issue #1：默认 WARP 出口下 `/cf_clearance` 连续报
`IUAM clearance obtained but challenge never cleared`。用仓库的 WAF 靶站（`ts-a` / `ts-b`
自定义域）在 `latest` 镜像（revision `f5c0e9a`）上复现：

- 生产容器（当时 headless，WARP）：ts-a / ts-b 均 45s 超时，报同一错误；
- 同镜像临时容器（headed，WARP）：ts-a timeout=90s 跑满 91.4s 同错误，ts-b 46.3s 同错误；
- 换非 WARP 代理（`TEST_PROXY`）也一样；debug 日志里每次都有
  `[IUAM] clicked widget at (263,337)`，截图可见复选框打勾、页面变成
  `Verifying you are human...`，随后带 `__cf_chl_rt_tk` 重载、`cf_chl_rc_ni` 重新出现，
  标题一直是 `Just a moment...`，直到超时。

CF 此时已把整页 managed challenge 换成了新版页面（`Performing security verification` +
`Verify you are human`）：Turnstile 挂件 iframe 放在 **closed shadow root** 里
（`element.attachShadow({mode:'closed'})`），`document.querySelectorAll('iframe')` 看不到，
但 `Accessibility.getFullAXTree` 仍能看到，solver 的坐标与点击都没错。目标站内容也变了，
所以旧版 `Just a moment...` 的标题判断仍成立，只是挑战永远清不掉。

### 24.2 定位：同一出口，Windows 过、Linux 不过

同一台机器的 Windows 系统 Chrome 159（同公网 IP）手点同一页面：2s 内通过。WSL 里的
CfT / Debian Chromium / 官方 Google Chrome Linux 全部失败。逐项对照：

| 配置（Linux Chrome，同一出口） | 主 canvas WebGL | 结果 |
|---|---|---|
| 默认（镜像现状：Mesa DRI/libLLVM 已删） | null | ❌ retry loop |
| `--enable-unsafe-swiftshader --use-gl=angle --use-angle=swiftshader` | ANGLE (Google, SwiftShader) | ❌ retry loop |
| `--ignore-gpu-blocklist`（WSL 里有完整 Mesa） | ANGLE (Mesa, llvmpipe …) | ✅ 通过 |
| `--ignore-gpu-blocklist --disable-webgl` | null（但 OffscreenCanvas WebGL 仍是 llvmpipe） | ✅ 通过 |
| `--ignore-gpu-blocklist --disable-accelerated-2d-canvas` | llvmpipe | ✅ 通过 |
| `--ignore-gpu-blocklist --disable-gpu` | null | ❌ retry loop |

结论：

- 镜像在精简时删掉了 Mesa DRI（25 MB）+ libLLVM（112 MB），连带删了它们的运行时依赖
  ICU（~35 MB）、libz3（23 MB）、libxml2（1.7 MB）。没有这些文件时，Chrome 在无 GPU 的容器里
  默认屏蔽 llvmpipe → WebGL=null；headless 还会退回自带 SwiftShader。新挑战会看 WebGL
  渲染器：null 和 SwiftShader 都被视为高风险（点击后下发的 `cf_clearance` 是带
  `cf_chl_rc_ni` 的中间态，挑战页面不放行），于是出现「clearance 到手但挑战没清」。
- 只装回 Mesa 还不够：Chrome 默认把 llvmpipe 放在 GPU 黑名单里，headed 要加
  `--ignore-gpu-blocklist`；headless 没有 X display，还要显式指定 ANGLE 的 EGL 后端
  （`--use-gl=angle --use-angle=gl-egl`），EGL surfaceless 才能在无显示器下初始化 llvmpipe。
- 排查时注意：`--remote-debugging-pipe` 会让 `navigator.webdriver=true`；solver 用的是
  `--remote-debugging-port`（webdriver=false），用 pipe 做的对照实验会得到错误结论。

### 24.3 修复与验证

- `Dockerfile`：不再删除 Mesa DRI / libLLVM / libGLX_mesa / ICU / libz3 / libxml2（文件约
  +195 MB）；`libapt-pkg` 等仍然删。
- `src/browser.rs`：Linux 下统一追加
  `--ignore-gpu-blocklist --use-gl=angle --use-angle=gl-egl`（Windows/macOS 不受影响）。
- 验证（Oracle arm64，WARP，`latest` 镜像文件 + 手工补回同一批 bookworm 包 + 上述旗标）：
  - 默认 headless（`HEADLESS=1`）：ts-a OK 15.2s、ts-b OK 16.2s，均拿到 `cf_clearance`
    （`ip=104.28.205.111`）；
  - headed（`HEADLESS=0` + Xvfb）：ts-a OK 15.2s。
- CI 重新构建的 `latest` 镜像（digest `sha256:b1da1f20da69…`，revision `2f5fa76`）在同一台
  Oracle arm64 + WARP 上复测：默认 headless，ts-a / ts-b 均 OK 15.2s（`cf_clearance`，
  `ip=104.28.237.111`）。
- 12-19 压测时 ts-a / ts-b 的整页挑战还能 10/10（约 17s）；那时 CF 还没切新挑战页。
  新版页面上线后该问题才暴露，与 §23 的 headless 化无关（headed/headless 都中）。
