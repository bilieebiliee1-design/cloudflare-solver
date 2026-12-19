#!/bin/bash
# headed / headless 的内存占用对比（同一个 solver、同一批任务）。
#
# 每种模式：MAX_BROWSERS=1 TABS=4，预热后采一次「空闲」，再并发打 4 个任务并持续采样
# 取「峰值」。两种模式各自 headless 的默认修补生效（即 HEADLESS=1 = 修补过的 headless）。
#
#   bash tools/headless/mem-compare.sh [批数，默认 2]
#   MODES="headless headed" 可以调换两种模式的先后顺序（用来排除时间顺序的影响）。
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"
BATCHES=${1:-2}
xvfb_up || exit 1
trap 'for m in headed headless; do stop "mem-$m"; done' EXIT

batch() {  # <port>：并发打 4 个任务，全部等完，输出 4 条结果
  local port=$1 pids=() i
  for i in 1 2 3 4; do
    solve "$port" "$URL_A" "$KEY_A" "task$i" 40 > "$OUT/mem-task-$i.txt" &
    pids+=($!)
  done
  wait "${pids[@]}"
  cat "$OUT"/mem-task-{1,2,3,4}.txt | sed 's/^ *//' | tr '\n' ';'; echo
}

for mode in ${MODES:-headed headless}; do
  if [ "$mode" = headed ]; then
    export DISPLAY=:99; HL=0
  else
    unset DISPLAY; HL=1
  fi
  start "mem-$mode" 4760 "HEADLESS=$HL" MAX_BROWSERS=1 TABS=4 || continue
  pid=$(cat "$OUT/mem-$mode.pid")
  sleep 9   # 等 prewarm
  idle=$(tree_mem "$pid")
  procs=$(pgrep -f -c -- "--user-data-dir=/tmp/tsolver-$pid-")
  : > "$OUT/mem-peak-$mode.txt"
  ( while kill -0 "$pid" 2>/dev/null; do tree_mem "$pid" >> "$OUT/mem-peak-$mode.txt"; sleep 0.5; done ) &
  sampler=$!
  for r in $(seq 1 "$BATCHES"); do echo "  [$mode 第 $r 批，4 并发] $(batch 4760)"; done
  peak=$(sort -n "$OUT/mem-peak-$mode.txt" | tail -1)
  kill "$sampler" 2>/dev/null; wait "$sampler" 2>/dev/null
  printf '%-9s Chrome 进程 %2s 个   空闲 %4s MB   4 并发时峰值 %4s MB（PSS）\n' "$mode" "$procs" "$idle" "$peak"
  stop "mem-$mode"
  sleep 3
done
xv=$(pgrep -f "Xvfb :99" | head -1)
[ -n "$xv" ] && echo "Xvfb :99 (1920x1080x24) 自己占 $(( $(awk '/^Pss:/ {print $2}' "/proc/$xv/smaps_rollup") / 1024 )) MB（只有 headed 需要）"
