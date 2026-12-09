#!/bin/sh
# A client of the cluster through ENDPOINTS: one write a second, each outcome
# appended to /data/probe.log as "<epoch seconds the write began> ok|fail <n>",
# and each failure's error to /data/errors.log as "<epoch seconds> <n> <error>".
# A container's mesh interface is attached after it starts, so the first write
# waits for the mesh route.
until /bin/busybox ip route show dev flux-mesh0 2>/dev/null | /bin/busybox grep -q .; do
  /bin/busybox sleep 0.2
done
n=0
while true; do
  n=$((n + 1))
  at=$(/bin/busybox date +%s)
  if /usr/local/bin/etcdctl --endpoints="$ENDPOINTS" --dial-timeout=2s --command-timeout=5s \
    put "probe/$n" "$n" >/dev/null 2>/data/last-error; then
    echo "$at ok $n" >> /data/probe.log
  else
    echo "$at fail $n" >> /data/probe.log
    echo "$at $n $(/bin/busybox tr '\n' ' ' < /data/last-error)" >> /data/errors.log
  fi
  /bin/busybox sleep 1
done
