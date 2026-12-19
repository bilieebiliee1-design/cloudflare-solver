#!/bin/bash
# 靶站地址、sitekey、测试代理是自己的部署信息，不写在仓库里：从环境变量读；有 tools/targets.env 就先加载（见 tools/README.md）
if [ -f "$(dirname "$0")/targets.env" ]; then . "$(dirname "$0")/targets.env"; fi
# 把镜像里的 Chrome for Testing 158 抠出来，用本机 solver + WSLg 跑，分离「Chrome 版本」变量
set -u
G_URL="https://glados.one/console/checkin"; G_KEY="0x4AAAAAAFF5pkT0bg7fX7nw"
C_URL="https://cuttty.com/lFSRAlC";         C_KEY="0x4AAAAAAABnHbN4cNchLhd_"
PORT=491
st() { pkill -9 -f 'release/turnstile-solve[r]' 2>/dev/null; pkill -9 -f 'chrome-linu[x]64' 2>/dev/null; sleep 3; }

if [ ! -x /opt/cft158/chrome ]; then
  echo "从镜像提取 Chrome..."
  docker rm -f cftx >/dev/null 2>&1
  docker create --name cftx ghcr.io/kyuphoenix/cloudflare-solver:sha-11ec1b0 >/dev/null
  rm -rf /opt/cft158; mkdir -p /opt/cft158
  docker cp cftx:/opt/chrome/. /opt/cft158/ >/dev/null
  docker rm -f cftx >/dev/null 2>&1
  chmod +x /opt/cft158/chrome 2>/dev/null || true
fi
echo "版本: $(/opt/cft158/chrome --version 2>&1 | head -1)"

st; cd /opt/cloudflare-solver || exit 1
setsid env DISPLAY=:0 PORT=$PORT MAX_BROWSERS=1 TABS=2 HEADLESS=0 API_KEY=t \
  CHROME_BIN=/opt/cft158/chrome \
  ./target/release/turnstile-solver > /root/cft.log 2>&1 < /dev/null &
for i in $(seq 1 30); do sleep 1; curl -s -m 2 "http://127.0.0.1:$PORT/health" | grep -q '"status":"ok"' && break; done
if ! curl -s -m 3 "http://127.0.0.1:$PORT/health" | grep -q ok; then echo "启动失败"; tail -8 /root/cft.log; exit 1; fi

run() { local S E R
  S=$(date +%s%3N)
  R=$(curl -s -m 120 -X POST "http://127.0.0.1:$PORT/turnstile" -H 'content-type: application/json' \
      -H 'x-api-key: t' -d "{\"url\":\"$2\",\"sitekey\":\"$3\"}")
  E=$(date +%s%3N)
  if echo "$R" | grep -q '"token"'; then printf "  %-10s PASS %7sms\n" "$1" "$((E-S))"
  else printf "  %-10s FAIL %7sms\n" "$1" "$((E-S))"; fi }
run "A#1"      "${TS_URL_A:?未设置 TS_URL_A，见 tools/README.md}/" "${TS_KEY_A:?未设置 TS_KEY_A，见 tools/README.md}"
run "glados#1" "$G_URL" "$G_KEY"
run "glados#2" "$G_URL" "$G_KEY"
run "cuttly#1" "$C_URL" "$C_KEY"
run "cuttly#2" "$C_URL" "$C_KEY"
st
