#!/bin/sh
# Build and boot the final targets with their default CMD, outside the source-tree
# node_modules. The loopback probe requires neither an agent nor Voice credentials.
set -eu
suffix=${1:-$$}
case "$suffix" in *[!0-9a-z-]*|'') exit 2 ;; esac
prefix=hayate-webui-runtime-smoke-$suffix
cleanup() {
  for target in combined gateway frontend; do
    docker rm -f "$prefix-$target" >/dev/null 2>&1 || true
    docker image rm "$prefix:$target" >/dev/null 2>&1 || true
  done
}
trap cleanup EXIT
trap 'exit 1' INT TERM

for target in combined gateway frontend; do
  case "$target" in
    gateway) route=/healthz; status=204 ;;
    *) route=/; status=200 ;;
  esac
  # Stream the context: the Docker daemon may be outside the CI job container.
  docker build --target "$target" -t "$prefix:$target" .
  container=$prefix-$target
  docker run -d --name "$container" --network none --read-only --cap-drop ALL \
    --security-opt no-new-privileges -e HAYATE_AGENT_URL=http://127.0.0.1:3211 \
    -e HAYATE_WORK_ITEMS=0 "$prefix:$target" >/dev/null
  if ! docker exec -e SMOKE_ROUTE="$route" -e SMOKE_STATUS="$status" "$container" node --input-type=module -e '
    import { setTimeout as sleep } from "node:timers/promises";
    for (let i = 0; i < 30; i++) {
      const response = await fetch("http://127.0.0.1:3210" + process.env.SMOKE_ROUTE,
        { signal: AbortSignal.timeout(500) }).catch(() => undefined);
      if (response?.status === Number(process.env.SMOKE_STATUS)) {
        await response.body?.cancel();
        process.exit(0);
      }
      await response?.body?.cancel();
      await sleep(100);
    }
    process.exitCode = 1;
  '; then
    docker logs "$container" >&2
    exit 1
  fi
  echo "$target runtime boot served HTTP $status on $route"
done
