#!/bin/bash
# 靶站地址、sitekey、测试代理是自己的部署信息，不写在仓库里：从环境变量读；有 tools/targets.env 就先加载（见 tools/README.md）
if [ -f "$(dirname "$0")/targets.env" ]; then . "$(dirname "$0")/targets.env"; fi
# TURNSTILE_FETCH_ALL=1：桩模式拦所有请求（与独立探针一致）
set -u
PROXY="${TEST_PROXY:?未设置 TEST_PROXY，见 tools/README.md}"
A_URL="${TS_URL_A:?未设置 TS_URL_A，见 tools/README.md}/"
A_KEY="${TS_KEY_A:?未设置 TS_KEY_A，见 tools/README.md}"
C_URL="https://cuttty.com/lFSRAlC"
C_KEY="0x4AAAAAAABnHbN4cNchLhd_"
PORT=481
stop() { pkill -9 -f 'release/turnstile-solve[r]' 2>/dev/null; pkill -9 -f 'chrome-linu[x]64' 2>/dev/null; sleep 3; }
stop; cd /opt/cloudflare-solver || exit 1
setsid env DISPLAY=:0 PORT=$PORT MAX_BROWSERS=1 TABS=1 HEADLESS=0 API_KEY=t DEBUG=1 \
  TURNSTILE_DEVICE_PROFILE=desktop TURNSTILE_MINIMAL_FLAGS=1 TURNSTILE_AUTO_CLICK=0 \
  TURNSTILE_FETCH_ALL=1 TURNSTILE_NO_EMU=all \
  CHROME_BIN=/opt/chromium-bin/chrome-linux64/chrome \
  ./target/release/turnstile-solver > /root/na.log 2>&1 < /dev/null &
for i in $(seq 1 30); do sleep 1; curl -s -m 2 "http://127.0.0.1:$PORT/health" | grep -q '"status":"ok"' && break; done

hit() { # label url key withProxy
  local S E R BODY
  BODY="{\"url\":\"$2\",\"sitekey\":\"$3\""
  [ "$4" = "1" ] && BODY="$BODY,\"proxy\":\"$PROXY\""
  BODY="$BODY}"
  S=$(date +%s%3N)
  R=$(curl -s -m 200 -X POST "http://127.0.0.1:$PORT/turnstile" -H 'content-type: application/json' -H 'x-api-key: t' -d "$BODY")
  E=$(date +%s%3N)
  if echo "$R" | grep -q '"token"'; then
    local L=$(echo "$R" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String((JSON.parse(s).token||"").length))}catch(e){process.stdout.write("0")}})')
    printf "%-22s PASS %7sms tokenLen=%s\n" "$1" "$((E-S))" "$L"
  else
    printf "%-22s FAIL %7sms %s\n" "$1" "$((E-S))" "$(echo "$R" | head -c 100)"
  fi
}

echo "===== FETCH_ALL=1 健全性：靶站 A（直连）====="
hit "A-direct" "$A_URL" "$A_KEY" 0
echo "===== FETCH_ALL=1：cuttly 打桩（直连）====="
hit "cuttly-direct#1" "$C_URL" "$C_KEY" 0
hit "cuttly-direct#2" "$C_URL" "$C_KEY" 0
echo "===== FETCH_ALL=1：cuttly 打桩（走代理）====="
hit "cuttly-proxy#1" "$C_URL" "$C_KEY" 1
hit "cuttly-proxy#2" "$C_URL" "$C_KEY" 1
hit "cuttly-proxy#3" "$C_URL" "$C_KEY" 1
stop
