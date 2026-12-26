# The Linux runner of Corral, for a computer that is not Linux (Windows, macOS): the pipelines are written for Linux
# (bash, apt, Linux containers), so on those computers the runner lives in this container, with its own Docker
# daemon (the jobs that run in an image or start a local Supabase); its images stay in a volume between runs.
#
# The base carries what the hosted runners of GitHub have and the pipelines use: git, curl, jq, Node.js (LTS, with
# npm, npx and corepack), the GitHub CLI, Python 3, Docker, zstd and the usual build tools. TOOLSETS adds whole
# toolchains (java go rust dotnet deno bun), EXTRA_APT more apt packages; the runners plugin writes both.
FROM ubuntu:24.04
ARG NODE_MAJOR=22
ARG TOOLSETS=""
ARG EXTRA_APT=""
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl wget git git-lfs jq tar unzip zip zstd xz-utils bzip2 \
      sudo gnupg lsb-release openssh-client rsync file less procps time parallel \
      docker.io docker-buildx docker-compose-v2 iptables build-essential pkg-config \
      python3 python3-pip python3-venv pipx libicu74 libkrb5-3 zlib1g liblttng-ust1t64 \
 && rm -rf /var/lib/apt/lists/*
# Node.js: the official archive, checked against the SHASUMS256 of its release
RUN set -eu; arch=$(dpkg --print-architecture); case "$arch" in amd64) a=x64 ;; arm64) a=arm64 ;; *) echo "no Node.js for $arch"; exit 1 ;; esac; \
    base="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"; \
    file=$(curl -fsSL "$base/SHASUMS256.txt" | awk -v a="$a" '$2 ~ "node-v.*-linux-" a "\\.tar\\.xz$" {print $2}'); \
    curl -fsSL -o /tmp/node.tar.xz "$base/$file"; \
    curl -fsSL "$base/SHASUMS256.txt" | grep " $file\$" | sed "s# $file# /tmp/node.tar.xz#" | sha256sum -c -; \
    tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1; rm /tmp/node.tar.xz; corepack enable; node --version
# GitHub CLI: its official apt repository
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y --no-install-recommends gh && rm -rf /var/lib/apt/lists/*
COPY toolsets.sh /usr/local/bin/corral-toolsets
RUN chmod +x /usr/local/bin/corral-toolsets && corral-toolsets "$TOOLSETS" "$EXTRA_APT"
RUN useradd -m -s /bin/bash runner \
 && usermod -aG docker runner \
 && echo 'runner ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/runner
COPY daemon.sh /usr/local/lib/corral-docker.sh
COPY entrypoint.sh /usr/local/bin/corral-runner
COPY job-sign.sh job-started.sh job-completed.sh /usr/local/lib/corral-sign/
RUN chmod +x /usr/local/bin/corral-runner /usr/local/lib/corral-sign/*.sh && mkdir -p /runner && chown runner:runner /runner
VOLUME ["/runner", "/var/lib/docker"]
ENTRYPOINT ["/usr/local/bin/corral-runner"]
