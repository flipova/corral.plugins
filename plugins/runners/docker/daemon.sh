#!/usr/bin/env bash
# The Docker daemon of the runner container, kept running (sourced by entrypoint.sh).
#
# A container stopped without notice (the computer shut down, Docker restarted) keeps its files: docker.pid stays, and
# after the restart its number belongs to another process. dockerd then refuses to start ("process with PID N is still
# running") although nothing runs. Nothing of an earlier start is alive when the container starts, so what it left goes.
DOCKERD=${DOCKERD:-dockerd}
DOCKER_RUN=${DOCKER_RUN:-/var/run}
DOCKER_LOG=${DOCKER_LOG:-/var/log/dockerd.log}
DOCKER_WAIT=${DOCKER_WAIT:-60}
docker_keeper=""

# starts the daemon, again whenever it stops
keep_docker() {
  : > "$DOCKER_LOG"
  (
    child=""
    trap '[ -n "$child" ] && kill -TERM "$child" 2>/dev/null; wait; exit 0' TERM
    while :; do
      rm -f "$DOCKER_RUN/docker.pid" "$DOCKER_RUN/docker/containerd/containerd.pid" "$DOCKER_RUN/docker.sock"
      "$DOCKERD" >> "$DOCKER_LOG" 2>&1 &
      child=$!
      wait "$child" || true
      echo "Docker stopped: started again in 3 s ($(tail -n 1 "$DOCKER_LOG"))"
      sleep 3 & wait $!
    done
  ) &
  docker_keeper=$!
}

# waits until it answers; 1 with the end of its log when it does not
docker_ready() {
  for _ in $(seq 1 "$DOCKER_WAIT"); do docker info >/dev/null 2>&1 && return 0; sleep 1; done
  echo "Docker did not start in this container in $DOCKER_WAIT s. The end of its log:"
  tail -n 15 "$DOCKER_LOG"
  return 1
}

# stopped properly, so that it closes its files
stop_docker() { [ -z "$docker_keeper" ] || { kill -TERM "$docker_keeper" 2>/dev/null || true; wait "$docker_keeper" 2>/dev/null || true; }; }
