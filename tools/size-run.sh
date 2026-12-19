#!/bin/bash
# 靶站地址、sitekey、测试代理是自己的部署信息，不写在仓库里：从环境变量读；有 tools/targets.env 就先加载（见 tools/README.md）
if [ -f "$(dirname "$0")/targets.env" ]; then . "$(dirname "$0")/targets.env"; fi
C=/opt/chromium-bin/chrome-linux64/chrome
P=/mnt/d/cloudflare-solver/tools/widget-size-probe.js
[ -s /tmp/turnstile-api.js ] || curl -sL -m 30 "https://challenges.cloudflare.com/turnstile/v0/api.js" -o /tmp/turnstile-api.js
echo "===== ① 自建靶站 A（真实页面）====="
export PROFILE_DIR=/tmp/sz1-$$-$RANDOM
env DISPLAY=:0 HEADLESS=0 node "$P" "$C" "${TS_URL_A:?未设置 TS_URL_A，见 tools/README.md}/" 2>&1 | grep SIZE
rm -rf "$PROFILE_DIR"
echo "===== ② cuttly（真实页面）====="
export PROFILE_DIR=/tmp/sz2-$$-$RANDOM
env DISPLAY=:0 HEADLESS=0 node "$P" "$C" "https://cuttty.com/lFSRAlC" 2>&1 | grep SIZE
rm -rf "$PROFILE_DIR"
echo "===== ③ cuttly 的打桩假页面（solver 生成）====="
[ -s /tmp/stub-page.html ] || { echo "(缺 /tmp/stub-page.html，跳过)"; exit 0; }
export PROFILE_DIR=/tmp/sz3-$$-$RANDOM
env DISPLAY=:0 HEADLESS=0 node "$P" "$C" "https://cuttty.com/lFSRAlC" /tmp/stub-page.html 2>&1 | grep SIZE
rm -rf "$PROFILE_DIR"
