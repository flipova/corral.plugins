#!/usr/bin/env bash
# Starts the Docker daemon of the container, installs the GitHub runner once (checked against the SHA-256 of its
# release), registers CORRAL_COUNT runners (one per job run side by side) with the token Corral writes to
# /runner/.token (never an environment variable), then runs them all, sharing the Docker daemon and its images.
set -euo pipefail
. /usr/local/lib/corral-docker.sh
keep_docker
# a runner without its Docker would take jobs only to fail them: it stops here, and Docker starts the container again
docker_ready || exit 1
count="${CORRAL_COUNT:-1}"
cd /runner
if [ ! -f dist/run.sh ]; then
  arch=$(uname -m); case "$arch" in aarch64|arm64) arch=arm64 ;; *) arch=x64 ;; esac
  rel=$(curl -fsSL https://api.github.com/repos/actions/runner/releases/latest)
  pick='.assets[] | select(.name | test("^actions-runner-linux-" + $a + "-[0-9.]+\\.tar\\.gz$"))'
  url=$(printf '%s' "$rel" | jq -r --arg a "$arch" "$pick | .browser_download_url")
  sum=$(printf '%s' "$rel" | jq -r --arg a "$arch" "$pick | .digest" | sed 's/^sha256://')
  curl -fsSL --retry 3 -o /tmp/runner.tgz "$url"
  echo "$sum  /tmp/runner.tgz" | sha256sum -c - || { echo "the runner archive does not match its SHA-256"; exit 1; }
  mkdir -p dist && tar -xzf /tmp/runner.tgz -C dist && rm /tmp/runner.tgz
  ./dist/bin/installdependencies.sh >/dev/null 2>&1 || true
fi
# an older layout (one runner at the root of the volume) moves to slot 1, its registration kept
if [ -f .runner ] && [ ! -d 1 ]; then mkdir -p 1 && mv .runner .credentials .credentials_rsaparams 1/ 2>/dev/null || true; fi
token=""
for i in $(seq 1 "$count"); do
  mkdir -p "$i"
  # each slot is a copy of the runner (its own work folder and registration); the archive is shared
  [ -f "$i/run.sh" ] || cp -a dist/. "$i/"
  if [ ! -f "$i/.runner" ]; then
    if [ -z "$token" ]; then
      echo "waiting for the registration token written by Corral"
      for _ in $(seq 1 300); do [ -s .token ] && break; sleep 1; done
      [ -s .token ] || { echo "no registration token"; exit 1; }
      token=$(cat .token)
    fi
    name="$CORRAL_NAME"; [ "$count" -gt 1 ] && name="$CORRAL_NAME-$i"
    chown -R runner:runner "$i"
    (cd "$i" && sudo -H -u runner ./config.sh --unattended --url "$CORRAL_URL" --token "$token" --name "$name" --labels "$CORRAL_LABELS" --work _work --replace)
  fi
done
rm -f .token
chown -R runner:runner /runner
# the folder shared by the runners of the computer (installed environments, npm cache), when the container has one
shared=()
if [ -d /corral-ci ]; then
  mkdir -p /corral-ci/env /corral-ci/npm && chown runner:runner /corral-ci /corral-ci/env /corral-ci/npm
  shared=(CORRAL_ENV_STORE=/corral-ci/env NPM_CONFIG_CACHE=/corral-ci/npm)
fi
# -H: the home of the runner user (/home/runner), not the one of root: git, npm and the actions write their settings there
pids=()
for i in $(seq 1 "$count"); do
  # the sign of the job of the moment (job-sign.sh), in the same log; nothing is left of an earlier start
  rm -f "/runner/$i/.job"; : > "/runner/$i/.sign"; chown runner:runner "/runner/$i/.sign"
  tail -n 0 -F "/runner/$i/.sign" 2>/dev/null | sed -u "s/^/[$i] /" &
  sign=("CORRAL_SIGN_DIR=/runner/$i" ACTIONS_RUNNER_HOOK_JOB_STARTED=/usr/local/lib/corral-sign/job-started.sh ACTIONS_RUNNER_HOOK_JOB_COMPLETED=/usr/local/lib/corral-sign/job-completed.sh)
  (cd "/runner/$i" && exec sudo -H -u runner env HOME=/home/runner "${shared[@]}" "${sign[@]}" ./run.sh 2>&1 | sed -u "s/^/[$i] /") &
  pids+=($!)
done
# stopped: each runner closes its session with GitHub, then the Docker daemon closes its files
finish() {
  trap - TERM INT
  pkill -TERM -f bin/Runner.Listener 2>/dev/null || true
  for _ in $(seq 1 15); do pgrep -f bin/Runner.Listener >/dev/null || break; sleep 1; done
  kill -TERM "${pids[@]}" 2>/dev/null || true
  stop_docker
}
trap 'finish; exit 0' TERM INT
code=0; wait -n "${pids[@]}" || code=$?
finish
exit "$code"
