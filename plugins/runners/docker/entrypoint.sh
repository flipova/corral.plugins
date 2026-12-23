#!/usr/bin/env bash
# Starts the Docker daemon of the container, installs the GitHub runner once (checked against the SHA-256 of its
# release), registers it once with the token Corral writes to /runner/.token (never an environment variable), then runs it.
set -euo pipefail
dockerd >/var/log/dockerd.log 2>&1 &
for _ in $(seq 1 30); do docker info >/dev/null 2>&1 && break; sleep 1; done
cd /runner
if [ ! -x ./run.sh ]; then
  arch=$(uname -m); case "$arch" in aarch64|arm64) arch=arm64 ;; *) arch=x64 ;; esac
  rel=$(curl -fsSL https://api.github.com/repos/actions/runner/releases/latest)
  url=$(printf '%s' "$rel" | jq -r --arg a "$arch" '.assets[] | select(.name | test("^actions-runner-linux-" + $a + "-[0-9.]+\\.tar\\.gz$")) | .browser_download_url')
  sum=$(printf '%s' "$rel" | jq -r --arg a "$arch" '.assets[] | select(.name | test("^actions-runner-linux-" + $a + "-[0-9.]+\\.tar\\.gz$")) | .digest' | sed 's/^sha256://')
  curl -fsSL --retry 3 -o /tmp/runner.tgz "$url"
  echo "$sum  /tmp/runner.tgz" | sha256sum -c - || { echo "the runner archive does not match its SHA-256"; exit 1; }
  tar -xzf /tmp/runner.tgz -C /runner && rm /tmp/runner.tgz
  ./bin/installdependencies.sh >/dev/null 2>&1 || true
  chown -R runner:runner /runner
fi
if [ ! -f .runner ]; then
  echo "waiting for the registration token written by Corral"
  for _ in $(seq 1 300); do [ -s .token ] && break; sleep 1; done
  [ -s .token ] || { echo "no registration token"; exit 1; }
  token=$(cat .token); rm -f .token
  sudo -H -u runner ./config.sh --unattended --url "$CORRAL_URL" --token "$token" --name "$CORRAL_NAME" --labels "$CORRAL_LABELS" --work _work --replace
fi
rm -f .token
# -H: the home of the runner user (/home/runner), not the one of root: git, npm and the actions write their settings there
exec sudo -H -u runner env HOME=/home/runner ./run.sh
