#!/usr/bin/env bash
# Called by the runner: see job-sign.sh.
bash "$(dirname "$0")/job-sign.sh" completed || true
exit 0
