#!/bin/bash
# 轮转交错的通过率矩阵（docs §1.1 的「单变量 + 轮转交错」纪律）。
#
# 用法：
#   pass-rate.sh <轮数> <超时秒> <url> <sitekey> <cell[:ENV=V;ENV=V ...]> ...
#   每个 cell 一个 solver 实例（端口 4710 起）。任务在各 cell 之间轮转、**串行**执行，
#   每轮换一个起点 —— 用来摊平「大量挑战之后整体衰减」的时间漂移（docs §7.2）。
#   所以规模要克制：一次矩阵别超过 24 个任务，矩阵之间歇一会。
#
#   cell 写法：名字 或 名字:ENV=V;ENV=V（分号分隔，值里可以带逗号）。headed 的 cell 要
#   自己带上 DISPLAY=:99，headless 的不用管。
#   例（桩模式靶站 A，headed 对照 vs headless 默认 vs 原始 headless）：
#     . tools/targets.env   # 靶站地址 / sitekey 不入库，见 tools/README.md
#     bash tools/headless/pass-rate.sh 6 25 "$TS_URL_A" "$TS_KEY_A" \
#       "headed:HEADLESS=0;DISPLAY=:99" "hl:HEADLESS=1" "hl-raw:HEADLESS=1;TURNSTILE_HEADLESS_TELLS=0"
#
# 环境变量：MATRIX_MODE=turnstile|cf_clearance（默认 turnstile；cf_clearance 时 sitekey 随便填）、
#           GAP=<两个任务之间的秒数，默认 4>
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"
ROUNDS=$1; TO=$2; URL=$3; KEY=$4; shift 4
MODE=${MATRIX_MODE:-turnstile}
GAP=${GAP:-4}
[ -n "$ROUNDS" ] && [ -n "$URL" ] || { sed -n '2,18p' "$0"; exit 2; }

xvfb_up || exit 1
NAMES=(); PORTS=()
i=0
for cell in "$@"; do
  name=${cell%%:*}; envs=${cell#*:}
  IFS=';' read -ra KV <<< "$envs"
  [ "$envs" = "$name" ] && KV=()
  port=$((4710 + i))
  if start "$name" "$port" "${KV[@]}"; then
    NAMES+=("$name"); PORTS+=("$port")
    echo "[$name] up on $port  env: ${KV[*]}"
  else
    echo "[$name] 启动失败，跳过"
  fi
  i=$((i + 1))
done
trap 'for n in "${NAMES[@]}"; do stop "$n"; done' EXIT
[ ${#NAMES[@]} -gt 0 ] || exit 1
sleep 3   # 让 prewarm 把浏览器拉起来

RESULT=$OUT/matrix-$(date +%m%d-%H%M%S).txt
n=${#NAMES[@]}
for r in $(seq 1 "$ROUNDS"); do
  for k in $(seq 0 $((n - 1))); do
    idx=$(( (r + k) % n ))
    if [ "$MODE" = cf_clearance ]; then
      solve "${PORTS[$idx]}" "$URL" "$KEY" "${NAMES[$idx]}#$r" "$TO" cf_clearance
    else
      solve "${PORTS[$idx]}" "$URL" "$KEY" "${NAMES[$idx]}#$r" "$TO"
    fi | tee -a "$RESULT"
    sleep "$GAP"
  done
done

echo "----- 汇总（$ROUNDS 轮 × ${n} 格，$URL）-----"
for name in "${NAMES[@]}"; do
  total=$(grep -c "^$name#[0-9]*: " "$RESULT")
  pass=$(grep -c "^$name#[0-9]*: PASS" "$RESULT")
  med=$(grep "^$name#[0-9]*: PASS" "$RESULT" | sed -n 's/.*PASS \([0-9]*\)ms/\1/p' | sort -n | awk '{a[NR]=$1} END {if (NR) {if (NR%2) print a[(NR+1)/2]; else print int((a[NR/2]+a[NR/2+1])/2)}}')
  codes=$(grep "^$name#[0-9]*: FAIL" "$RESULT" | sed -n 's/.*FAIL [0-9]*ms *//p' | sort | uniq -c | awk '{printf "%s×%s ", $2, $1}')
  printf '%-18s %2s/%-2s  通过率 %3s%%  通过中位 %sms  %s\n' "$name" "$pass" "$total" "$((pass * 100 / total))" "${med:--}" "$codes"
done
echo "明细：$RESULT"
