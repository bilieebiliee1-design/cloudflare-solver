# tools/ — 打桩的测试与取证脚本

这些不是产品代码，是排查和压测时留下的脚本。大多写死了 WSL 里的路径和端口
（`/opt/cloudflare-solver`、`/opt/chromium-bin/chrome-linux64/chrome`、`DISPLAY=:0`），
换机器要自己改。日常验证优先用 `headless/` 下的轮转矩阵。

headless 探索（headless 为什么过不了 Turnstile、修补后怎么验证）的工具单独放在
[`headless/`](headless/README.md)：可观测面差分探针、轮转交错的通过率矩阵、内存对比。

## 启动

| 脚本 | 用途 |
| --- | --- |
| `stub-start.sh` | 启动 solver，日志 `/root/ts-stub-<PORT>.log`；额外 env 通过环境透传：`TURNSTILE_AUTO_CLICK` / `IUAM_CLICK_INTERVAL_MS` / `TURNSTILE_CLICK_MAX_ATTEMPTS` / `timeOut` |
| `wsl-clean.sh` / `wsl-cookies.sh` | 清残留进程 / 检查浏览器 profile 里有没有跨请求残留的 CF cookie |

## 测通过率

```bash
# cuttty（写死的 url+sitekey）
PORT=460 N=10 bash tools/ltest.sh

# 任意目标
PORT=460 N=10 URL=https://example.com SITEKEY=0x... bash tools/ltest2.sh
```

## 取证

| 脚本 | 用途 |
| --- | --- |
| `stub-probe.js` | 独立复现桩页面（假页面 + Fetch 拦截 + fulfill api.js），直接看 `window.turnstile` / iframe / token 是否起来 |
| `ts-action-probe.js` | hook `turnstile.render`，抓真实站点的 action / cData |
| `fp-dump.js` | 指纹快照，Linux / Windows 对拍 |
| `webgl-probe.js` / `widget-size-probe.js` | 单独验 WebGL 可用性 / 挂件渲染尺寸 |
| `matrix.sh` | 桩模式矩阵：sitekey × headless/headed |
| `stub-bisect-emu.sh` / `stub-bisect2.sh` | 用 `TURNSTILE_NO_EMU` 分组二分，定位是哪一路 CDP 覆盖让 Turnstile 不签 token |
| `ab-headed.sh` / `ab-action.sh` / `recheck.sh` | 单变量对照：headless 开关、action/cData |
| `dump-page.sh` / `cuttly-page-test.sh` | 让 solver 把生成的桩页面 dump 出来（`TURNSTILE_DUMP_PAGE=1`） |

## 自建 Turnstile 靶站

`test-sites/` 下有两个可部署到 CF Worker 的测试站，Turnstile 配置全走环境变量：

- `site-a` —— 无 action / 无 cData，服务端不校验
- `site-b` —— 带 `action` + `cData` 且服务端强校验

用途：把「打桩失败是站特殊 / 环境 / 参数」这三种可能拆开，而且不用拿别人的站做实验（sitekey 是自己的；
但它们同样是真 sitekey，短时间打多了也会衰减，见下面「已知坑」的第一条）。
部署与实验矩阵见 `test-sites/README.md`；矩阵实测结果见 `test-sites/RESULTS-matrix.md`，部署后先跑 `node tools/test-sites/check.mjs <worker地址>` 自检。

## 自己的靶站地址、sitekey 和测试代理（不入库）

仓库里不写具体的靶站地址、sitekey 和代理账号 —— 那是各自的部署信息。文档里出现的
`ts-test-a.example.workers.dev`、`ts-a.example.com`、`<sitekey-A>` 这类都是占位符；脚本一律从环境变量读：

| 变量 | 含义 |
| --- | --- |
| `TS_URL_A` / `TS_KEY_A` | 靶站 A 的地址和 sitekey |
| `TS_URL_B` / `TS_KEY_B` | 靶站 B 的地址和 sitekey |
| `TS_URL_A_WAF` / `TS_URL_B_WAF` | 两个靶站挂了 WAF Managed Challenge 的自定义域（测整页挑战用） |
| `TEST_PROXY` | 测试用的上游代理串（`https://user:pass@host:port`），只有一部分脚本用到 |

地址不带末尾斜杠。把这些导出进 shell，或者复制一份 `tools/targets.env.example` 为
`tools/targets.env` 填上真实值 —— 它已被 `.gitignore` 忽略，`tools/*.sh` 和 `tools/headless/lib.sh`
会自动加载它：

```bash
cp tools/targets.env.example tools/targets.env   # 然后编辑
. tools/targets.env                              # 命令行里要用 $TS_URL_A 之类的变量时
```

## 已知坑

- **控制挑战量**：短时间内打几十上百次挑战之后会整体衰减，连 headed 也会掉（2026-12-19 那次：
  WSL 原生环境的 Chrome 掉了约两小时，期间同一出口上 Windows 的真实 Chrome 全过；出口 IP 自己
  切换后恢复，经 WARP 出口始终不过）。一次矩阵控制在 24 个任务以内，矩阵之间留间隔；真 sitekey
  连片失败时先用官方 dummy key 打一次对照，再怀疑代码（`docs/turnstile-investigation.md` §7.2、§8）。
- **点击参数别往快里调**：早期默认每 30ms 点一下、最多 240 下，7 秒 240 次会把 CDP 点到不响应；
  现在默认先静等 4s，再按 `IUAM_CLICK_INTERVAL_MS`（1500ms）点、最多 20 次。
- `pkill -f "chrome-linux64"` 会把自己这行命令也匹配掉（命令行里含该字符串），
  一律写成 `chrome-linu[x]64`。`tools/headless/lib.sh` 回收 solver 时踩过同一个坑
  （按命令行匹配，会把「命令里提到 solver 路径」的外层 shell 一起杀掉），现在只杀
  可执行文件确实是 solver 的进程。
- `wsl -- bash -c '...$var...'` 透传会吞掉变量，脚本一律写成文件再执行。
