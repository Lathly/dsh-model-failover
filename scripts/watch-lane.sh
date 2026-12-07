#!/usr/bin/env bash
# Timestamp a model lane's availability, so an outage test does not depend on anyone
# remembering when it went dark and when it came back: every change of state is logged
# in full, plus one alive line per five minutes.
#
#   bash scripts/watch-lane.sh [url] [seconds] [logfile]
#
# Run it detached — `setsid nohup bash scripts/watch-lane.sh … >/dev/null 2>&1 &` — so it outlives
# the host and the session under test. As a harness background job it dies with the lane it is
# measuring, which is how the 2026-12-07 20:34 pull got recorded one sample late.
#
# On this rig the lane is the one `basalt.service` serves on infy over Tailscale:
#   bash scripts/watch-lane.sh http://infy:8080/v1/models 10800 /tmp/failover-watch.log
# A pulled cable answers as `down` through timeouts, not refusals: the WireGuard path
# goes quiet, so a request sits until its own deadline.
#
# A hostname is pinned to its Tailscale address before the first probe and sent afterwards as a
# Host header. That is not a micro-optimisation: curl's --max-time does not bound the name lookup,
# so on a box whose resolver is systemd-resolved (no `infy` entry in /etc/hosts, stub resolv.conf)
# a pulled cable leaves every probe waiting on a dead forwarder. Measured on the 2026-12-07 20:34
# pull — one curl call held the loop for 144 s, so the recorder printed its `down` line 31 s after
# the hop had already fired. If Tailscale has no answer the script falls back to the plain URL and
# says so in the log.
set -euo pipefail

url="${1:-http://infy:8080/v1/models}"
seconds="${2:-3600}"
log="${3:-/tmp/failover-watch.log}"

# --- pin the hostname to its tailscale address, so a dead path fails the probe instead of the resolver
hostport=''
target="$url"
host=$(printf '%s' "$url" | sed -n 's|^https\?://\([^/:]*\)\(:[0-9]*\)\?/.*$|\1|p')
port=$(printf '%s' "$url" | sed -n 's|^https\?://[^/:]*:\([0-9]*\)/.*$|\1|p')
if [ -n "$host" ] && ! printf '%s' "$host" | grep -Eq '^[0-9.]+$'; then
  ip=$(tailscale ip "$host" 2>/dev/null | head -1 || true)
  if printf '%s' "$ip" | grep -Eq '^[0-9.]+$'; then
    port="${port:-80}"
    scheme=$(printf '%s' "$url" | cut -d: -f1)
    path="/$(printf '%s' "$url" | cut -d/ -f4-)"
    hostport="$host:$port"
    target="$scheme://$ip:$port$path"
    printf '%s pinned %s -> %s (name lookups sit outside curl --max-time)\n' \
      "$(date +%H:%M:%S)" "$hostport" "$ip" >>"$log"
  else
    printf '%s warning: no tailscale address for %s, probing the name and eating the resolver latency\n' \
      "$(date +%H:%M:%S)" "$host" >>"$log"
  fi
fi

end=$((SECONDS + seconds))
state=''
last=''
probe=''
beat=''
samples=0
down=0

while [ $SECONDS -lt $end ]; do
  samples=$((samples + 1))
  if [ -n "$hostport" ]; then
    probe=$(curl -s -o /dev/null -w 'http=%{http_code} dns=%{time_namelookup}s connect=%{time_connect}s total=%{time_total}s' \
      --connect-timeout 1 --max-time 2 -H "Host: $hostport" "$target" 2>&1) || probe="curl-failed: $probe"
  else
    probe=$(curl -s -o /dev/null -w 'http=%{http_code} connect=%{time_connect}s total=%{time_total}s' --max-time 2 "$target" 2>&1)
  fi
  case "$probe" in
    'http=200'*) state='up' ;;
    *) state='down' ;;
  esac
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
