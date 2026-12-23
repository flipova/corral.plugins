# The Linux runner of Corral, for a computer that is not Linux (Windows, macOS): the pipelines are written for Linux
# (bash, apt, Linux containers), so on those computers the runner lives in this container, with its own Docker
# daemon (the jobs that run in an image or start a local Supabase); its images stay in a volume between runs.
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git jq tar unzip zstd xz-utils sudo gnupg lsb-release \
      docker.io iptables build-essential python3 libicu74 libkrb5-3 zlib1g liblttng-ust1t64 \
 && rm -rf /var/lib/apt/lists/* \
 && useradd -m -s /bin/bash runner \
 && usermod -aG docker runner \
 && echo 'runner ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/runner
COPY entrypoint.sh /usr/local/bin/corral-runner
RUN chmod +x /usr/local/bin/corral-runner && mkdir -p /runner && chown runner:runner /runner
VOLUME ["/runner", "/var/lib/docker"]
ENTRYPOINT ["/usr/local/bin/corral-runner"]
