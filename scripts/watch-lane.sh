#!/usr/bin/env bash
# Timestamp a model lane's availability, so an outage test does not depend on anyone
# remembering when it went dark and when it came back: every change of state is logged
# in full, plus one alive line per five minutes.
#
#   bash scripts/watch-lane.sh [url] [seconds] [logfile]
#
# On this rig the lane is the one `basalt.service` serves on infy over Tailscale:
#   bash scripts/watch-lane.sh http://infy:8080/v1/models 10800 /tmp/failover-watch.log
# A pulled cable answers as `down` through timeouts, not refusals: the WireGuard path
# goes quiet, so a request sits until its own deadline.
set -euo pipefail

url="${1:-http://infy:8080/v1/models}"
seconds="${2:-3600}"
log="${3:-/tmp/failover-watch.log}"

end=$((SECONDS + seconds))
state=''
last=''
probe=''
beat=''
samples=0
down=0

while [ $SECONDS -lt $end ]; do
  samples=$((samples + 1))
  if probe=$(curl -s -o /dev/null -w 'http=%{http_code} connect=%{time_connect}s total=%{time_total}s' --max-time 2 "$url" 2>&1); then
    case "$probe" in
      'http=200'*) state='up' ;;
      *) state='down' ;;
    esac
  else
    probe="curl-failed: $probe"
    state='down'
  fi
  if [ "$state" = 'down' ]; then
    down=$((down + 1))
  fi
  if [ "$state" != "$last" ]; then
    printf '%s %s %s\n' "$(date +%H:%M:%S)" "$state" "$probe" >>"$log"
    last="$state"
  fi
  current=$((SECONDS / 300))
  if [ "$current" != "$beat" ]; then
    printf '%s alive: %d samples, %d down\n' "$(date +%H:%M:%S)" "$samples" "$down" >>"$log"
    beat="$current"
  fi
  sleep 1
done

printf '%s window done: %d samples, %d down\n' "$(date +%H:%M:%S)" "$samples" "$down" >>"$log"
