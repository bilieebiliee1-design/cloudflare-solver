#!/bin/bash
# 靶站地址、sitekey、测试代理是自己的部署信息，不写在仓库里：从环境变量读；有 tools/targets.env 就先加载（见 tools/README.md）
if [ -f "$(dirname "$0")/targets.env" ]; then . "$(dirname "$0")/targets.env"; fi
set -u
IMG="${IMG:-ghcr.io/kyuphoenix/cloudflare-solver:sha-11ec1b0}"
PORT=489
docker rm -f ghcr2 >/dev/null 2>&1
docker run -d --name ghcr2 -p $PORT:3000 -e API_KEY=t -e HEADLESS=0 -e MAX_BROWSERS=1 -e TABS=2 "$IMG" >/dev/null
sleep 12
echo "health: $(curl -s -m 5 http://127.0.0.1:$PORT/health)"
run() { local S E R
  S=$(date +%s%3N)
  R=$(curl -s -m 120 -X POST "http://127.0.0.1:$PORT/turnstile" -H 'content-type: application/json' \
      -H 'x-api-key: t' -d "{\"url\":\"$2\",\"sitekey\":\"$3\"}")
  E=$(date +%s%3N)
  if echo "$R" | grep -q '"token"'; then printf "  %-10s PASS %7sms\n" "$1" "$((E-S))"
  else printf "  %-10s FAIL %7sms\n" "$1" "$((E-S))"; fi }
for i in 1 2 3; do run "A#$i" "${TS_URL_A:?未设置 TS_URL_A，见 tools/README.md}/" "${TS_KEY_A:?未设置 TS_KEY_A，见 tools/README.md}"; done
for i in 1 2 3; do run "glados#$i" "https://glados.one/console/checkin" "0x4AAAAAAFF5pkT0bg7fX7nw"; done
for i in 1 2 3; do run "cuttly#$i" "https://cuttty.com/lFSRAlC" "0x4AAAAAAABnHbN4cNchLhd_"; done
docker rm -f ghcr2 >/dev/null 2>&1
