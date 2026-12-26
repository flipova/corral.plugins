#!/usr/bin/env bash
# Called by the runner: see job-sign.sh.
bash "$(dirname "$0")/job-sign.sh" started || true
exit 0
