#!/bin/bash
# 靶站地址、sitekey、测试代理是自己的部署信息，不写在仓库里：从环境变量读；有 tools/targets.env 就先加载（见 tools/README.md）
if [ -f "$(dirname "$0")/targets.env" ]; then . "$(dirname "$0")/targets.env"; fi
set -u
P=/mnt/d/cloudflare-solver/tools/stub-probe.js
URL_="https://glados.one/console/checkin"
KEY="0x4AAAAAAFF5pkT0bg7fX7nw"
PROXY="${TEST_PROXY:?未设置 TEST_PROXY，见 tools/README.md}"
[ -s /tmp/turnstile-api.js ] || curl -sL -m 30 "https://challenges.cloudflare.com/turnstile/v0/api.js" -o /tmp/turnstile-api.js
pkill -9 -f 'chrome-linu[x]64' 2>/dev/null; sleep 2
echo "===== 探针：直连 ×2 ====="
for i in 1 2; do
  export PROFILE_DIR=/tmp/gl-$i-$$-$RANDOM
  env DISPLAY=:0 HEADLESS=0 ITER=6 MOBILE=0 node "$P" "$URL_" "$KEY" "" "" 2>&1 | grep -E "^\[RESULT\]"
  rm -rf "$PROFILE_DIR"; sleep 2
done
echo "===== 探针：走代理 ×2 ====="
for i in 1 2; do
  export PROFILE_DIR=/tmp/glp-$i-$$-$RANDOM
  env DISPLAY=:0 HEADLESS=0 ITER=6 MOBILE=0 PROXY="$PROXY" node "$P" "$URL_" "$KEY" "" "" 2>&1 | grep -E "^\[RESULT\]"
  rm -rf "$PROFILE_DIR"; sleep 2
done
