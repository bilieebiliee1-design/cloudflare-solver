# 矩阵实验结果（2026-12-05）

打桩 × 靶站 A/B × headless/headed。

**方法**：每格 3 次、**轮转交错**执行（第 1 轮跑完 6 个格再跑第 2 轮），
让时间轴上的 CF 降级对所有格均匀作用，不偏袒先跑的格。`ITER=6`（每格最多 15s 判定）。
打桩探针用极简旗标（仅 `--no-sandbox --window-size`，headed 时去掉 `--headless=new`）。

> 这里的 headless 格是**没有修补 headless 特征**的原始 headless。它过不了的直接原因是 UA 里的
> `HeadlessChrome`；把修补放到启动参数上之后，headless 与 headed 等价（同机同靶站，桩模式靶站 A
> 6/6）。见 `docs/turnstile-investigation.md` §22。下文是当时的原始记录。

## 主矩阵（6 格 × 3 次，共 18 次运行）

| cell | render | token | verify | 耗时 ms |
| --- | --- | --- | --- | --- |
| `stub-A-headed` | 3/3 | **3/3** | — | 7578 / 7623 / 10095 |
| `stub-A-headless` | 3/3 | **0/3** | — | — |
| `stub-B-headed`（带 action+cData） | 3/3 | **3/3** | — | 5096 / 7606 / 7574 |
| `stub-B-headless` | 3/3 | **0/3** | — | — |
| `stubB2-headed`（不带 action/cData） | 3/3 | **3/3** | — | 5190 / 7558 / 7580 |
| `stubB2-headless`（不带 action/cData） | 3/3 | **0/3** | — | — |

**不修补的 headless 合计 0/9，headed 合计 9/9。**

## 补测：action / cData 影响哪一步（site-B，服务端强校验）

| 打桩时传的 | token | `/verify` | siteverify 回传 |
| --- | --- | --- | --- |
| 不传 action/cData | **3/3 拿到** | **0/3 通过** | `action:""` `cdata:""` |
| `action=test-login` `cdata=trace-v1` | **3/3 拿到** | **3/3 通过** | `action:"test-login"` `cdata:"trace-v1"` |

## 结论

### 1. 站点不特殊，headless 才是决定因素

同一套探针、同一批 sitekey、同一个出口 IP、轮转交错：

- **headless → 9 次全部拿不到 token**
- **headed → 9 次全部拿到 token**

所以之前「cuttty 这个站特殊」的判断**没有依据**。cuttty headed 打桩只有 2/6，
更可能是它自己的站点信誉/广告页干扰，不是「打桩原理不通」。

### 2. 打桩完全可行，包括真 sitekey

headed 下打桩在 A 站、B 站都是 3/3，token 773–816 字符，**5–10 秒，零点击**。
此前「打桩对真 key 不行」的判断撤回。

### 3. action / cData 只影响站点校验，不影响 token 签发

B 站不传 action/cData 时，token **照样签得出来**（3/3），但 `/verify` 全拒。
所以「桩必须知道正确 action/cData」这件事，取决于目标站点是否校验，
与 CF 是否签发无关。

### 4. 更正：`rch` 请求一直返回 200

18 次运行里 `rchStatus=200` 都成立 —— **不是「不返回」**。
差别在返回内容：headless 下 `bodyLen` 只有 268（仅容器），headed 下涨到 1041–1084。
此前「rch 卡住不返回」的结论是错的（当时只在等 `[req]` 出现，没读状态码）。

## 由此得到的两条约束

1. **不修补的 headless 拿不到 token。** 现在的 solver 默认有头；`HEADLESS=1` 会在启动参数上
   自动修补 headless 特征，修补后与有头等价（`docs/turnstile-investigation.md` §22）。
2. **打桩要配极简旗标。** 当时极简旗标（`clean_profile`）还没有成为默认，桩路径默认用的是
   完整旗标集 —— 这是下一步要解的耦（后来解了：极简旗标成为默认，见下面「桩路径排查」和
   排查文档 §11）。

---

# Docker（容器内 headed via Xvfb）验证

镜像：`debian:bookworm-slim` + Chrome for Testing 158 + `xvfb`，由 `docker/entrypoint.sh`
在 `HEADLESS=0` 时自动起虚拟屏幕（默认 `XVFB_SCREEN=1920x1080x24`，`DISPLAY=:99`）。

WSL2 Debian 13，Docker 26.1.5，`docker build --network host`（bridge 下载大文件会断）。

结论：**容器里 headed + Xvfb 与 WSL 原生 headed 行为一致** —— 「headless 收不到 token」不是 WSLg
的特性，而是 headless 本身的问题，Xvfb 能替代真实显示器。

---

# 桩路径排查（定位到根因）

补测发现：**solver 的打桩路径在自建靶站上也是 0/6**（29s 超时），
而同一站、同一机器用独立探针 `stub-probe.js` 是 3/3（5-10s）。
所以缺口在 solver 自己的桩路径配置，不在 CF、不在靶站。

## 逐层排除（每一步都是单变量）

| 假设 | 做法 | 结果 |
| --- | --- | --- |
| 假页面本身有问题 | 把 solver 生成的假页面 dump 出来喂给能过的探针 | **token=1，5.06s** → 假页面没问题 |
| 只换成极简旗标 | `TURNSTILE_MINIMAL_FLAGS=1` | 仍 0/5 |
| 窗口与屏幕不一致 | `TURNSTILE_WINDOW=1920x1080` 对齐（当时的变量名是 `TURNSTILE_REAL_WINDOW`） | 仍 0/5 |
| CDP 覆盖叠加 | `TURNSTILE_NO_EMU=<组>` 分组关 | 见下 |

## CDP 覆盖分组的二分结果

| `TURNSTILE_NO_EMU` | 结果 |
| --- | --- |
| （不关） | FAIL 30s |
| `all` | **PASS 4.4s** |
| `metrics` / `ua` / `headers` / `locale,tz` / `media,touch` 单独关 | 全部 FAIL |
| `ua,headers` | FAIL |
| `ua,headers,metrics` | **PASS 5.6s** |
| `fp,ua,headers` | **PASS 5.3s** |

→ 又是**累加效应**：假页面 + 一层层 CDP 身份覆盖（UA 覆盖、client hints 请求头、
指纹脚本、设备度量…）会累积成可检测的不一致。关掉 UA+headers 是必要的，
但还要再关掉 fp 或 metrics 之一才能过。

## 落地的默认值

当时落地：桩模式默认 `TURNSTILE_NO_EMU=fp,ua,headers`，并新增 `TURNSTILE_DEVICE_PROFILE=desktop`
（移动指纹 + 假页面 + 真 sitekey 同样拿不到 token，`bodyLen` 停在 268，桌面指纹可以）。
后来默认值进一步收到 `TURNSTILE_NO_EMU=all`，IUAM 也一样（排查文档 §11、§14.3）。

## 最终确认（桩模式 3/3）

| 路径 | 站 | 结果 |
| --- | --- | --- |
| 桩模式（desktop + minimal flags + no=fp,ua,headers） | ts-test-a | **PASS 3.9 / 3.1 / 3.3s**，`/verify` 全 true |

## 当时还没通的：桩模式 × managed 挂件（site-b）

一次点击都没发生：点击目标是按「div 宽 290-310px」找的（`find_turnstile_click_targets`），
即使把假页面挂件固定成真实的 300x65，Turnstile 渲染后仍覆盖了容器尺寸，找不到目标。
（后来解决：点击目标改成按挂件元素定位 —— `#cf-chl-widget-*`、`challenges.cloudflare.com` 的
iframe、`.cf-turnstile`，连 shadow root 一起扫 —— 再加上「先被动后点击」的循环；靶站 B 桩模式 6/6，
见排查文档 §13、§22。）

---

# cuttly 打桩实测（同一会话内的衰减）

用「桩模式 + desktop profile + 极简旗标 + no=fp,ua,headers」打 cuttly：

| 配置 | 结果 |
| --- | --- |
| solver 桩路径（默认 no=fp,ua,headers） | 0/3，全是 30s `websocket read timed out`，0 点击 |
| solver 桩路径（`TURNSTILE_NO_EMU=all`，等同探针环境） | 0/3 |
| solver 桩路径（`NO_EMU=all` + 轮询式点击 2000ms×6） | 0/3，2 次点击 |
| 独立探针（桌面、无指纹注入） | 1/2（run2 12.5s，token 752 字符，bodyLen=1020） |
| 独立探针，几分钟后同一配置 | **0/4**（bodyLen 全部 259，挂件不再渲染） |

对照（这些是稳定的）：

| 对照 | 结果 |
| --- | --- |
| solver 桩 + dummy `1x…AA` @ cuttly 域名 | **PASS 6.9s** → 假页面在 cuttly 域名下加载正常 |
| 探针 + solver 自己 dump 的 cuttly 假页面 | **2/2 PASS，约 10s** → 假页面本身无辜 |
| solver 桩 @ ts-test-a（同配置） | **3/3 PASS，3.1-3.9s** |

## 结论

1. **cuttly 的打桩通过率在本次会话内从「能过」衰减到 0**（探针 1/2 → 0/4）：
   同一个客户端环境反复打同一个 sitekey 之后被 CF 衰减。当时的 cuttly 数字不可用于判断代码好坏。
   （当时记成「出口 IP 被打脏」，后来修正为「zone × 客户端」组合级的衰减，
   见排查文档 §7.1、§9.2、§7.2。）
2. 不是假页面（dump 出来喂探针 2/2）。当时以为也排除了旗标和指纹脚本，其实只单独测了
   「极简旗标」一项 —— 后来定案是**启动旗标 + 移动指纹 + CDP 覆盖三层叠加**，全关才过
   （排查文档 §11）。
3. **可信结论只在受控靶站上**：桩路径 3/3（3s）。

## 建议

cuttly 现阶段不要再打。要判断打桩对真站的真实能力，换一条干净出口 IP（代理）或换一个浏览器环境
再试 —— 换出口不保证恢复（开发机上经 WARP 出口就不过，排查文档 §7.2）；或者干脆用靶站 + 官方 dummy key 做结论 ——
靶站已经能稳定区分「机制不通」和「站点敏感」。
