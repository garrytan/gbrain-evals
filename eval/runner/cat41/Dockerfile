# Cat 41 harness image: pinned agent CLIs, pinned Bun, no gbrain.
# The gbrain build under test and the in-container driver are mounted read-only
# at run time (/opt/gbrain, /opt/cat41), so one image serves every build.
FROM node:24.18.0-bookworm-slim

ARG BUN_VERSION=1.4.2
ARG CLAUDE_CODE_VERSION=2.1.285
ARG CODEX_VERSION=0.160.0
# ripgrep comes from its GitHub release, never apt, pinned to the version and sha256 that CI and the eval VMs install
# (eval/systems/install-ripgrep.sh). A failed download or a hash mismatch fails the build.
ARG RG_VERSION=14.1.1
ARG RG_SHA256=4cf9f2741e6c465ffdb7c26f38056a59e2a2544b51f7cc128ef28337eeae4d8e

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git unzip procps jq python3 less util-linux \
 && rm -rf /var/lib/apt/lists/*

RUN test "$(uname -m)" = x86_64 \
 && curl -fsSL --retry 3 -o /tmp/rg.tar.gz "https://github.com/BurntSushi/ripgrep/releases/download/${RG_VERSION}/ripgrep-${RG_VERSION}-x86_64-unknown-linux-musl.tar.gz" \
 && echo "${RG_SHA256}  /tmp/rg.tar.gz" > /tmp/rg.sha256 \
 && sha256sum --check --strict /tmp/rg.sha256 \
 && tar -xzf /tmp/rg.tar.gz -C /tmp \
 && install -m 0755 "/tmp/ripgrep-${RG_VERSION}-x86_64-unknown-linux-musl/rg" /usr/local/bin/rg \
 && rm -rf /tmp/rg.tar.gz /tmp/rg.sha256 "/tmp/ripgrep-${RG_VERSION}-x86_64-unknown-linux-musl" \
 && test "$(rg --version | head -1 | cut -d' ' -f2)" = "${RG_VERSION}"

RUN curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash -s "bun-v${BUN_VERSION}" \
 && ln -sf /usr/local/bin/bun /usr/local/bin/bunx && bun --version

RUN npm install -g --no-fund --no-audit "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" \
 && claude --version && codex --version

RUN useradd -m -s /bin/bash -u 2000 agent

LABEL org.gbrain-evals.cat41.bun="${BUN_VERSION}" \
      org.gbrain-evals.cat41.claude-code="${CLAUDE_CODE_VERSION}" \
      org.gbrain-evals.cat41.codex="${CODEX_VERSION}" \
      org.gbrain-evals.cat41.ripgrep="${RG_VERSION}"
