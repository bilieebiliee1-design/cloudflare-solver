#!/bin/bash
# 靶站地址、sitekey、测试代理是自己的部署信息，不写在仓库里：从环境变量读；有 tools/targets.env 就先加载（见 tools/README.md）
if [ -f "$(dirname "$0")/targets.env" ]; then . "$(dirname "$0")/targets.env"; fi
P=/mnt/d/cloudflare-solver/tools/ts-action-probe.js
C=/opt/chromium-bin/chrome-linux64/chrome
A="${TS_URL_A:?未设置 TS_URL_A，见 tools/README.md}/"
B="${TS_URL_B:?未设置 TS_URL_B，见 tools/README.md}/"
show() {
  echo "########## $1 ##########"
  env DISPLAY=:0 node "$P" "$C" "$2" 2>&1 \
    | grep -E "^\[hook\]|^\[submit\]|\"hooked\"" | head -3
  env DISPLAY=:0 node "$P" "$C" "$2" 2>&1 \
    | grep -E "\"sitekey\"|\"action\"|\"cData\"|iframes|data-captcha" | head -10
}
show "site-a (non-interactive)" "$A"
show "site-b (managed + action/cdata)" "$B"
