#!/bin/bash
# 靶站地址、sitekey、测试代理是自己的部署信息，不写在仓库里：从环境变量读；有 tools/targets.env 就先加载（见 tools/README.md）
if [ -f "$(dirname "$0")/targets.env" ]; then . "$(dirname "$0")/targets.env"; fi
# 只跑关键格：site-B（服务端强校验 action/cData），打桩「不传」vs「传对」
set -u
SP=/mnt/d/cloudflare-solver/tools/stub-probe.js
export ITER="${ITER:-6}"
export CHROME_BIN=/opt/chromium-bin/chrome-linux64/chrome
B_URL="${TS_URL_B:?未设置 TS_URL_B，见 tools/README.md}/"
B_KEY="${TS_KEY_B:?未设置 TS_KEY_B，见 tools/README.md}"
N="${N:-3}"
[ -s /tmp/turnstile-api.js ] || curl -sL -m 30 "https://challenges.cloudflare.com/turnstile/v0/api.js" -o /tmp/turnstile-api.js
pkill -9 -f 'chrome-linu[x]64' 2>/dev/null; sleep 2
run() { # $1=label $2=action $3=cdata
  env DISPLAY=:0 HEADLESS=0 PROFILE_DIR=/tmp/m4-$1-$RANDOM \
    node "$SP" "$B_URL" "$B_KEY" "$2" "$3" 2>&1 | grep -E '^\[RESULT\]' | sed "s/^/$1\t/"
  rm -rf /tmp/m4-$1-* 2>/dev/null; sleep 2
}
for r in $(seq 1 "$N"); do
  echo "───── round $r/$N ─────"
  run "B_noact"   ""           ""
  run "B_actcd"   "test-login" "trace-v1"
done
