#!/bin/bash
# 靶站地址、sitekey、测试代理是自己的部署信息，不写在仓库里：从环境变量读；有 tools/targets.env 就先加载（见 tools/README.md）
if [ -f "$(dirname "$0")/targets.env" ]; then . "$(dirname "$0")/targets.env"; fi
# 测试用户给的 HTTP 代理
PROXY="${TEST_PROXY:?未设置 TEST_PROXY，见 tools/README.md}"; PROXY="${PROXY##*://}"   # 只要 host:port
echo "=== 直连出口 ==="; curl -s -m 10 https://ifconfig.me; echo
echo "=== 经 http:// 代理 ==="; curl -s -m 25 -x "http://$PROXY" https://ifconfig.me; echo
echo "=== 经 https:// 代理 (TLS to proxy) ==="; curl -s -m 25 -x "https://$PROXY" https://ifconfig.me; echo
echo "=== -v 细节（http） ==="
curl -s -m 25 -v -x "http://$PROXY" https://ifconfig.me 2>&1 | grep -E '^(\*|<|>)' | head -20
