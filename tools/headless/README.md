# tools/headless/ — headless 探索工具

回答一个问题：**headless 为什么过不了 Turnstile，修补之后能不能和 headed 等价。**
结论与数据在 `docs/turnstile-investigation.md` §26；这里是当时的工具，留着方便复核和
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
#    用它可以直接复现 §26 的关键对照 —— CDP 修补后 iframe 里还是 HeadlessChrome：
node tools/headless/fp-diff.mjs --mode headless --tells --ua-patch --no-hide-scrollbars --out .tmp/headless/fp-cdp.json
#    而把同样的修补放到启动参数上，iframe 里也干净了（UA 取 headed 那份报告里的真实 UA）：
UA=$(node -p 'JSON.parse(require("fs").readFileSync(".tmp/headless/fp-headed.json","utf8")).probe.top.ua')
node tools/headless/fp-diff.mjs --mode headless --tells --no-hide-scrollbars --no-mute-audio \
     "--extra=--user-agent=$UA" '--extra=--screen-info={1920x1080}' --out .tmp/headless/fp-flags.json

# 2) 通过率矩阵（桩模式靶站 A；headed 对照 vs headless 默认 vs 原始 headless）
bash tools/headless/pass-rate.sh 6 25 "$URL_A" "$KEY_A" \
  "headed:HEADLESS=0;DISPLAY=:99" "hl:HEADLESS=1" "hl-raw:HEADLESS=1;TURNSTILE_HEADLESS_TELLS=0"

#    IUAM（整页挑战）：MATRIX_MODE=cf_clearance，url 换成带 WAF 规则的自定义域
MATRIX_MODE=cf_clearance GAP=5 bash tools/headless/pass-rate.sh 4 70 https://ts-a.kyuhou.org/ x \
  "headed-iuam:HEADLESS=0;DISPLAY=:99" "hl-iuam:HEADLESS=1"

# 3) 内存对比
bash tools/headless/mem-compare.sh
```

`URL_A` / `KEY_A` 等常量在 `lib.sh` 里（靶站见 `tools/test-sites/`）。

## 注意

- **规模要克制**：同一出口 IP 短时间内做 40+ 次挑战，CF 会整体降级（排查文档 §24.2），
  表现是连 headed 也开始失败。一次矩阵别超过 ~30 个任务，矩阵之间歇几分钟。
- **Xvfb 的坑**：WSLg 可能把 `/tmp/.X11-unix` 以只读方式挂进来，Xvfb 建不了 socket 文件，
  `lib.sh` 的就绪判断同时认抽象 socket（`@/tmp/.X11-unix/X99`）。
- 差分探针里的 iframe 用 `127.0.0.1` 顶层 + `localhost` 子框凑成跨域。即使启动参数里
  `--disable-features` 带了 `site-per-process`，它仍然是 OOPIF（独立进程）—— 这正是
  Turnstile 挑战 iframe 的形态，也是 CDP 仿真到不了那里的原因。
