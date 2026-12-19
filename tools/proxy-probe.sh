#!/bin/bash
# 靶站地址、sitekey、测试代理是自己的部署信息，不写在仓库里：从环境变量读；有 tools/targets.env 就先加载（见 tools/README.md）
if [ -f "$(dirname "$0")/targets.env" ]; then . "$(dirname "$0")/targets.env"; fi
# 探针 + HTTPS 代理 打 cuttly（判断是 cuttly 本身还是 solver 流程）
PROXY="${TEST_PROXY:?未设置 TEST_PROXY，见 tools/README.md}"
P=/mnt/d/cloudflare-solver/tools/stub-probe.js
[ -s /tmp/turnstile-api.js ] || curl -sL -m 30 "https://challenges.cloudflare.com/turnstile/v0/api.js" -o /tmp/turnstile-api.js
echo "=== 探针 + 代理 @ cuttly 真 key ==="
for i in 1 2 3; do
  export PROFILE_DIR=/tmp/ppr-$i-$$-$RANDOM
  env DISPLAY=:0 HEADLESS=0 ITER=6 MOBILE=0 PROXY="$PROXY" \
    node "$P" "https://cuttty.com/lFSRAlC" "0x4AAAAAAABnHbN4cNchLhd_" "" "" 2>&1 | grep -E "^\[RESULT\]|^\[probe\] proxy"
  rm -rf "$PROFILE_DIR"; sleep 2
done
echo "=== 对照：探针 + 代理 @ 靶站 A（应当能过）==="
export PROFILE_DIR=/tmp/ppr-ok-$$-$RANDOM
env DISPLAY=:0 HEADLESS=0 ITER=6 MOBILE=0 PROXY="$PROXY" \
  node "$P" "${TS_URL_A:?未设置 TS_URL_A，见 tools/README.md}/" "${TS_KEY_A:?未设置 TS_KEY_A，见 tools/README.md}" "" "" 2>&1 | grep -E "^\[RESULT\]"
rm -rf "$PROFILE_DIR"
