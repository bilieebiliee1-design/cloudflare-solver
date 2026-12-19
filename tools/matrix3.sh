#!/bin/bash
# 靶站地址、sitekey、测试代理是自己的部署信息，不写在仓库里：从环境变量读；有 tools/targets.env 就先加载（见 tools/README.md）
if [ -f "$(dirname "$0")/targets.env" ]; then . "$(dirname "$0")/targets.env"; fi
# 只跑 headed 的打桩格，补上 /verify，回答「action/cData 影响签发还是影响校验」
set -u
SP=/mnt/d/cloudflare-solver/tools/stub-probe.js
CHROME=/opt/chromium-bin/chrome-linux64/chrome
N="${N:-3}"
export ITER="${ITER:-6}"
export CHROME_BIN="$CHROME"
A_URL="${TS_URL_A:?未设置 TS_URL_A，见 tools/README.md}/"
B_URL="${TS_URL_B:?未设置 TS_URL_B，见 tools/README.md}/"
A_KEY="${TS_KEY_A:?未设置 TS_KEY_A，见 tools/README.md}"
B_KEY="${TS_KEY_B:?未设置 TS_KEY_B，见 tools/README.md}"

[ -s /tmp/turnstile-api.js ] || curl -sL -m 30 "https://challenges.cloudflare.com/turnstile/v0/api.js" -o /tmp/turnstile-api.js
pkill -9 -f 'chrome-linu[x]64' 2>/dev/null; sleep 2

run() { # $1=label $2=url $3=key $4=action $5=cdata
  env DISPLAY=:0 HEADLESS=0 PROFILE_DIR=/tmp/m3-$1-$RANDOM \
    node "$SP" "$2" "$3" "$4" "$5" 2>&1 | grep -E '^\[RESULT\]' | sed "s/^/$1\t/"
  rm -rf /tmp/m3-$1-* 2>/dev/null; sleep 2
}

for r in $(seq 1 "$N"); do
  echo "───── round $r/$N ─────"
  run "stubA-headed"        "$A_URL" "$A_KEY" ""           ""
  run "stubB_actcd" "$B_URL" "$B_KEY" "test-login" "trace-v1"
  run "stubB_noact" "$B_URL" "$B_KEY" ""           ""
done
