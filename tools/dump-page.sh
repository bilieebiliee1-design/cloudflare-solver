#!/bin/bash
# 靶站地址、sitekey、测试代理是自己的部署信息，不写在仓库里：从环境变量读；有 tools/targets.env 就先加载（见 tools/README.md）
if [ -f "$(dirname "$0")/targets.env" ]; then . "$(dirname "$0")/targets.env"; fi
# 让 solver 把假页面 dump 出来
set -u
pkill -9 -f 'release/turnstile-solve[r]' 2>/dev/null; pkill -9 -f 'chrome-linu[x]64' 2>/dev/null; sleep 3
cd /opt/cloudflare-solver || exit 1
setsid env DISPLAY=:0 PORT=470 MAX_BROWSERS=1 TABS=1 HEADLESS=0 DEBUG=1 API_KEY=t \
  TURNSTILE_DUMP_PAGE=1 CHROME_BIN=/opt/chromium-bin/chrome-linux64/chrome \
  ./target/release/turnstile-solver > /root/dump.log 2>&1 < /dev/null &
for i in $(seq 1 30); do sleep 1; curl -s -m 2 http://127.0.0.1:470/health | grep -q '"status":"ok"' && break; done
curl -s -m 30 -X POST http://127.0.0.1:470/turnstile -H 'content-type: application/json' -H 'x-api-key: t' \
  -d "{\"url\":\"${TS_URL_A:?未设置 TS_URL_A，见 tools/README.md}/\",\"sitekey\":\"${TS_KEY_A:?未设置 TS_KEY_A，见 tools/README.md}\"}" >/dev/null
grep -E "StubPage" /root/dump.log | head -2
ls -la /tmp/stub-page.html 2>/dev/null && head -c 600 /tmp/stub-page.html
pkill -9 -f 'release/turnstile-solve[r]' 2>/dev/null; pkill -9 -f 'chrome-linu[x]64' 2>/dev/null
