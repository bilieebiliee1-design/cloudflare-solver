#!/bin/bash
# 靶站地址、sitekey、测试代理是自己的部署信息，不写在仓库里：从环境变量读；有 tools/targets.env 就先加载（见 tools/README.md）
if [ -f "$(dirname "$0")/targets.env" ]; then . "$(dirname "$0")/targets.env"; fi
# bare 配置（NO_EMU=all + 不追加旗标 + FETCH_ALL=1，现在都是默认值）在三个目标上的稳定性
set -u
PROXY="${TEST_PROXY:?未设置 TEST_PROXY，见 tools/README.md}"
A_URL="${TS_URL_A:?未设置 TS_URL_A，见 tools/README.md}/"; A_KEY="${TS_KEY_A:?未设置 TS_KEY_A，见 tools/README.md}"
G_URL="https://glados.one/console/checkin";        G_KEY="0x4AAAAAAFF5pkT0bg7fX7nw"
C_URL="https://cuttty.com/lFSRAlC";                C_KEY="0x4AAAAAAABnHbN4cNchLhd_"
PORT=483
stop() { pkill -9 -f 'release/turnstile-solve[r]' 2>/dev/null; pkill -9 -f 'chrome-linu[x]64' 2>/dev/null; sleep 3; }
stop; cd /opt/cloudflare-solver || exit 1
setsid env DISPLAY=:0 PORT=$PORT MAX_BROWSERS=1 TABS=1 HEADLESS=0 API_KEY=t \
  TURNSTILE_DEVICE_PROFILE=desktop TURNSTILE_MINIMAL_FLAGS=1 TURNSTILE_AUTO_CLICK=0 \
  TURNSTILE_NO_EMU=all TURNSTILE_FETCH_ALL=1 \
  CHROME_BIN=/opt/chromium-bin/chrome-linux64/chrome \
  ./target/release/turnstile-solver > /root/bare.log 2>&1 < /dev/null &
for i in $(seq 1 30); do sleep 1; curl -s -m 2 "http://127.0.0.1:$PORT/health" | grep -q '"status":"ok"' && break; done

hit() { local S E R; S=$(date +%s%3N)
  R=$(curl -s -m 120 -X POST "http://127.0.0.1:$PORT/turnstile" -H 'content-type: application/json' -H 'x-api-key: t' \
      -d "{\"url\":\"$2\",\"sitekey\":\"$3\"$4}"); E=$(date +%s%3N)
  if echo "$R" | grep -q '"token"'; then printf "  %-16s PASS %7sms\n" "$1" "$((E-S))"
  else printf "  %-16s FAIL %7sms\n" "$1" "$((E-S))"; fi }

echo "===== 靶站 A（回归检查，bare）====="
for i in 1 2 3; do hit "A#$i" "$A_URL" "$A_KEY" ""; done
echo "===== glados（bare，直连）====="
for i in 1 2 3; do hit "glados#$i" "$G_URL" "$G_KEY" ""; done
echo "===== cuttly（bare，直连）====="
for i in 1 2 3; do hit "cuttly#$i" "$C_URL" "$C_KEY" ""; done
stop
