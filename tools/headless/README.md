# tools/headless/ — headless 探索工具

回答一个问题：**headless 为什么过不了 Turnstile，修补之后能不能和 headed 等价。**
结论与数据在 `docs/turnstile-investigation.md` §22；这里是当时的工具，留着方便复核和
以后 Chrome / Turnstile 行为变了时重跑。

WSL / Linux 里跑，全部零依赖（Node ≥ 18 自带 `fetch`；CDP 走 pipe，不需要 WebSocket）。

| 文件 | 做什么 |
| --- | --- |
| `fp-diff.mjs` | headed / headless **可观测面差分**：本地页面上采身份、窗口几何、BarInfo、滚动条占位、WebGL/Canvas、字体、权限、rAF 节律；用 CDP 派发一段轨迹 + 点击并记录页面**实际收到的事件时间线**；同样的东西在**跨域 iframe 里再采一份**；外加服务器收到的原始请求头。`--compare` 出差异清单 |
| `cdp.mjs` | 极简 CDP 客户端。Chrome 用 `--remote-debugging-pipe` 启动，启动参数**逐条照搬** `src/browser.rs::ensure_started`，所以测到的就是 solver 真实的运行环境（改那边时记得同步这里） |
| `pass-rate.sh` | 通过率矩阵：每个配置一个 solver，任务在各格之间**轮转交错、串行**执行，自动汇总 |
| `mem-compare.sh` | headed / headless 的 Chrome 进程树内存对比（空闲 + 4 并发峰值） |
| `lib.sh` | 公共函数：起 Xvfb、起/停 solver、提交任务、按 profile 目录归集某个 solver 的 Chrome 进程 |

产物都落在 `.tmp/headless/`（已 gitignore）：日志在 `logs/`，矩阵明细是 `matrix-*.txt`。

## 用法

```bash
# 1) 差分：headed（Xvfb） vs headless，再比出差异
DISPLAY=:99 node tools/headless/fp-diff.mjs --mode headed  --out .tmp/headless/fp-headed.json
node            tools/headless/fp-diff.mjs --mode headless --out .tmp/headless/fp-headless.json
node            tools/headless/fp-diff.mjs --compare .tmp/headless/fp-headed.json .tmp/headless/fp-headless.json

#    单变量开关：--tells / --ua-patch（旧的两段式 CDP 修补）/ --no-hide-scrollbars / --no-mute-audio / --extra=<flag>
#    用它可以直接复现 §22.3 的关键对照 —— CDP 修补后 iframe 里还是 HeadlessChrome：
node tools/headless/fp-diff.mjs --mode headless --tells --ua-patch --no-hide-scrollbars --out .tmp/headless/fp-cdp.json
#    而把同样的修补放到启动参数上，iframe 里也干净了（UA 取 headed 那份报告里的真实 UA）：
UA=$(node -p 'JSON.parse(require("fs").readFileSync(".tmp/headless/fp-headed.json","utf8")).probe.top.ua')
node tools/headless/fp-diff.mjs --mode headless --tells --no-hide-scrollbars --no-mute-audio \
     "--extra=--user-agent=$UA" '--extra=--screen-info={1920x1080}' --out .tmp/headless/fp-flags.json

# 2) 通过率矩阵（桩模式靶站 A；headed 对照 vs headless 默认 vs 原始 headless）
. tools/targets.env   # 靶站地址 / sitekey 不入库，见 tools/README.md
bash tools/headless/pass-rate.sh 6 25 "$TS_URL_A" "$TS_KEY_A" \
  "headed:HEADLESS=0;DISPLAY=:99" "hl:HEADLESS=1" "hl-raw:HEADLESS=1;TURNSTILE_HEADLESS_TELLS=0"

#    IUAM（整页挑战）：MATRIX_MODE=cf_clearance，url 换成带 WAF 规则的自定义域
MATRIX_MODE=cf_clearance GAP=5 bash tools/headless/pass-rate.sh 4 70 "$TS_URL_A_WAF" x \
  "headed-iuam:HEADLESS=0;DISPLAY=:99" "hl-iuam:HEADLESS=1"

# 3) 内存对比
bash tools/headless/mem-compare.sh
```

靶站地址和 sitekey 从环境变量读（`TS_URL_A` / `TS_KEY_A` / `TS_URL_A_WAF` …，见 [`../README.md`](../README.md)）；
`lib.sh` 会自动加载 `tools/targets.env`，并整理成不带末尾斜杠的 `URL_A` / `KEY_A` / `URL_IUAM` 供脚本内部使用。
靶站的部署见 `tools/test-sites/`。

## 注意

- **规模要克制**：短时间内打几十上百次挑战之后会整体衰减（排查文档 §7.2），表现是连 headed
  也开始失败。一次矩阵别超过 24 个任务，矩阵之间歇几分钟。真 sitekey 开始连片失败时，先用官方
  dummy key（`1x00000000000000000000AA`）打一次对照：dummy 过、真 key 不过，就不是代码问题，
  等一会再测（2026-12-19 那次原生环境掉了约两小时，期间 Windows 的真实 Chrome 照常）。
- **Xvfb 的坑**：WSLg 可能把 `/tmp/.X11-unix` 以只读方式挂进来，Xvfb 建不了 socket 文件，
  `lib.sh` 的就绪判断同时认抽象 socket（`@/tmp/.X11-unix/X99`）。
- 差分探针里的 iframe 用 `127.0.0.1` 顶层 + `localhost` 子框凑成跨域。即使启动参数里
  `--disable-features` 带了 `site-per-process`，它仍然是 OOPIF（独立进程）—— 这正是
  Turnstile 挑战 iframe 的形态，也是 CDP 仿真到不了那里的原因。
- **在 WSL 里用项目自带的 WARP 出口**：usque 不在 PATH 里，从 Dockerfile 里钉的那个 release
  （`USQUE_VERSION`）下载解出来，带 `WARP=1 USQUE_BIN=<路径>/usque WARP_CONFIG=<可写路径>` 起
  solver 即可。有的网络对 Cloudflare 的 MASQUE 端点只放行个别 UDP 端口（这台机器上实测
  UDP/443、2408 握手超时，4500 能通），要带 `WARP_CONNECT_PORT=4500`；被拦时的表现是
  本地代理端口起来了，但启动自检一直取不到出口 IP。注意：在这台开发机上经 WARP 出口打真 sitekey
  是不过的（原生环境和 Docker 容器里都一样，dummy key 经 WARP 也要 25 s 左右），WARP 出口在这里
  只能用来验证管线，不能当「干净出口」做对照。
