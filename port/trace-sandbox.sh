#!/bin/sh
# Copy only the bundled simulator. No host mounts or caller-supplied code.
set -eu
cd "$(dirname "$0")"
image=node:24.22.3-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
tar -cf - trace-lab.mjs src/trace-lab.mjs src/trace.mjs src/util.mjs src/dormant.mjs src/symbols.mjs |
  docker run -i --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
    --user 65534:65534 --memory 256m --cpus 1 --pids-limit 32 \
    --tmpfs /lab:rw,noexec,nosuid,nodev,size=2m,mode=1777 "$image" \
    sh -ec 'cd /lab && tar -xf - && exec node --permission --allow-fs-read=/lab /lab/trace-lab.mjs'
