#!/usr/bin/env bash
# The toolchains added to the image of the runner: corral-toolsets "<toolsets>" "<apt packages>".
set -euo pipefail
toolsets=" ${1:-} "
extra="${2:-}"
has() { [[ "$toolsets" == *" $1 "* ]]; }
apt_add=()
has java && apt_add+=(openjdk-21-jdk-headless maven gradle)
has dotnet && apt_add+=(dotnet-sdk-8.0)
has php && apt_add+=(php-cli php-xml php-mbstring php-curl composer)
has ruby && apt_add+=(ruby-full)
has cpp && apt_add+=(cmake ninja-build clang)
# shellcheck disable=SC2206
[ -n "$extra" ] && apt_add+=($extra)
if [ ${#apt_add[@]} -gt 0 ]; then apt-get update && apt-get install -y --no-install-recommends "${apt_add[@]}" && rm -rf /var/lib/apt/lists/*; fi
arch=$(dpkg --print-architecture)
if has go; then
  v=$(curl -fsSL 'https://go.dev/dl/?mode=json' | jq -r '.[0].version')
  f="$v.linux-$arch.tar.gz"
  sum=$(curl -fsSL 'https://go.dev/dl/?mode=json' | jq -r --arg f "$f" '.[0].files[] | select(.filename == $f) | .sha256')
  curl -fsSL -o /tmp/go.tgz "https://go.dev/dl/$f" && echo "$sum  /tmp/go.tgz" | sha256sum -c - && tar -C /usr/local -xzf /tmp/go.tgz && rm /tmp/go.tgz
  ln -sf /usr/local/go/bin/go /usr/local/bin/go && ln -sf /usr/local/go/bin/gofmt /usr/local/bin/gofmt
fi
if has rust; then
  export RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo
  curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --no-modify-path
  chmod -R a+w /usr/local/rustup /usr/local/cargo
  for b in /usr/local/cargo/bin/*; do ln -sf "$b" /usr/local/bin/; done
fi
if has deno; then curl -fsSL https://deno.land/install.sh | DENO_INSTALL=/usr/local sh -s -- -y; fi
if has bun; then curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash; fi
if has playwright; then npx --yes playwright install-deps chromium; fi
echo "toolsets:${toolsets} apt:${extra:-none}"
