# pi sandbox image
# Node 24 is used because NODE_USE_ENV_PROXY (fetch through HTTPS_PROXY) is
# supported from Node 22.21 / 24.5 on. pi itself requires Node >= 22.19.
FROM docker.io/library/golang:1.27.4-bookworm AS go-toolchain
FROM docker.io/library/node:24-bookworm-slim AS sandbox-base

ARG INSTALL_JDK=true
ARG JDK_VERSIONS="17 21 25"
ARG DEFAULT_JDK=25
ARG MAVEN_VERSION=3.9.11
ARG INSTALL_CHROMIUM=true
ARG INSTALL_GO=false

# Base tools. ripgrep and fd are preinstalled so pi does not try to download them.
# Document parsers are preinstalled for offline inspection, including in plan mode.
# Bookworm packages PyPDF2 (import PyPDF2), the predecessor of pypdf.
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    apt-get update \
 && apt-get install -y --no-install-recommends -o APT::Keep-Downloaded-Packages=true \
      ca-certificates git gh ripgrep fd-find curl less jq unzip procps postgresql-client make \
      python3 python3-pip python3-venv python3-pypdf2 python3-docx python3-openpyxl poppler-utils \
 && ln -s /usr/bin/fdfind /usr/local/bin/fd \
 && rm -rf /var/lib/apt/lists/*

# Optional custom CA certificates staged by setup.sh from local/certs/*.crt.
# Installed before any build-time curl/npm calls so corporate TLS inspection works.
COPY .pis-certs/ /usr/local/share/ca-certificates/
RUN update-ca-certificates
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt

# JDKs (Eclipse Temurin) side by side in /opt/jdk/<major>, plus Maven. Projects differ
# (Java 17, 21 and 25 in the wild), so the project's java.version picks one: see
# `eval "$(use-jdk 25)"` in the backend-verification skill. JAVA_HOME defaults to DEFAULT_JDK.
# Gradle's JDK auto-download and Maven wrappers need hosts the proxy allows only in part, so the
# JDKs are baked in. Gradle finds them through GRADLE_OPTS below.
RUN if [ "$INSTALL_JDK" = "true" ]; then \
      arch="$(dpkg --print-architecture)"; case "$arch" in arm64) a=aarch64 ;; amd64) a=x64 ;; *) echo "unsupported arch $arch" >&2; exit 1 ;; esac; \
      mkdir -p /opt/jdk; \
      for v in $JDK_VERSIONS; do \
        mkdir -p "/opt/jdk/$v" \
        && curl -fsSL "https://api.adoptium.net/v3/binary/latest/$v/ga/linux/$a/jdk/hotspot/normal/eclipse" \
           | tar -xz -C "/opt/jdk/$v" --strip-components=1; \
      done; \
      if [ -d "/opt/jdk/$DEFAULT_JDK" ]; then \
        ln -s "/opt/jdk/$DEFAULT_JDK" /opt/jdk/default; \
      else \
        first_jdk="$(printf '%s\n' $JDK_VERSIONS | tail -n1)"; \
        ln -s "/opt/jdk/$first_jdk" /opt/jdk/default; \
      fi; \
      curl -fsSL "https://repo.maven.apache.org/maven2/org/apache/maven/apache-maven/${MAVEN_VERSION}/apache-maven-${MAVEN_VERSION}-bin.tar.gz" \
        | tar -xz -C /opt && ln -s "/opt/apache-maven-${MAVEN_VERSION}" /opt/maven; \
    fi
COPY bin/use-jdk /usr/local/bin/use-jdk
COPY bin/maven-settings.xml /usr/local/etc/maven-settings.xml
RUN chmod 755 /usr/local/bin/use-jdk
ENV JAVA_HOME=/opt/jdk/default \
    MAVEN_HOME=/opt/maven \
    MAVEN_ARGS="--settings /usr/local/etc/maven-settings.xml" \
    GRADLE_OPTS="-Dorg.gradle.java.installations.paths=/opt/jdk/17,/opt/jdk/21,/opt/jdk/25" \
    PATH=/opt/jdk/default/bin:/opt/maven/bin:$PATH

# Headless browser for frontend tests (Karma, Playwright, Puppeteer, Cypress-less e2e).
# Chromium's own sandbox needs user namespaces, which the container drops (--cap-drop=all);
# the container is the sandbox, so the wrapper turns Chromium's off. It also avoids the
# small /dev/shm. Browser downloads by Playwright/Puppeteer are skipped: they would need
# CDN hosts the proxy blocks, so they use this binary instead.
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    if [ "$INSTALL_CHROMIUM" = "true" ]; then \
      apt-get update \
      && apt-get install -y --no-install-recommends -o APT::Keep-Downloaded-Packages=true chromium fonts-liberation \
      && rm -rf /var/lib/apt/lists/* \
      && printf '#!/bin/sh\nexec /usr/bin/chromium --no-sandbox --disable-dev-shm-usage --disable-gpu "$@"\n' > /usr/local/bin/chromium \
      && chmod 755 /usr/local/bin/chromium \
      && ln -s chromium /usr/local/bin/chromium-browser; \
    fi
# playwright-core is the Playwright library without browsers; global modules resolve
# through NODE_PATH. Projects with their own @playwright/test use that one instead.
ARG PLAYWRIGHT_CORE_VERSION=1.65.2
RUN --mount=type=cache,target=/root/.npm \
    if [ "$INSTALL_CHROMIUM" = "true" ]; then \
      npm install -g --ignore-scripts "playwright-core@${PLAYWRIGHT_CORE_VERSION}"; \
    fi
ENV NODE_PATH=/usr/local/lib/node_modules
ENV CHROME_BIN=/usr/local/bin/chromium \
    PUPPETEER_EXECUTABLE_PATH=/usr/local/bin/chromium \
    PUPPETEER_SKIP_DOWNLOAD=1 \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

# osv-scanner prebuilt binary (verified against release SHA256SUMS).
ARG OSV_SCANNER_VERSION=2.7.1
RUN arch="$(dpkg --print-architecture)"; case "$arch" in arm64|amd64) ;; *) echo "unsupported arch $arch" >&2; exit 1 ;; esac; \
    bin="osv-scanner_linux_${arch}"; \
    base="https://github.com/google/osv-scanner/releases/download/v${OSV_SCANNER_VERSION}"; \
    tmp="$(mktemp -d)"; \
    curl -fsSL "$base/$bin" -o "$tmp/$bin"; \
    curl -fsSL "$base/osv-scanner_SHA256SUMS" -o "$tmp/SHA256SUMS"; \
    (cd "$tmp" && grep "  $bin\$" SHA256SUMS | sha256sum -c -); \
    mv "$tmp/$bin" /usr/local/bin/osv-scanner; \
    chmod 755 /usr/local/bin/osv-scanner; \
    rm -rf "$tmp"

# PATH resolves gh to this root-owned command guard, including in shell mode.
# The underlying binary is still accessible: this is an accident guard, not an
# authorization boundary. Use least-privilege GitHub tokens as well.
COPY bin/gh /usr/local/bin/gh
RUN chmod 755 /usr/local/bin/gh && mkdir -p /etc/pis-gh

# Pin the pi version for reproducibility: build with --build-arg PI_VERSION=x.y.z
ARG PI_VERSION=1.10.0
RUN --mount=type=cache,target=/root/.npm \
    npm install -g --ignore-scripts "@earendil-works/pi-coding-agent@${PI_VERSION}"

# The node image ships user "node" with uid/gid 1000. The wrapper maps your host
# user onto it with --userns=keep-id:uid=1000,gid=1000, so files you create in
# the project keep your ownership.
ENV HOME=/home/node \
    NODE_USE_ENV_PROXY=1 \
    PI_OFFLINE=1 \
    PI_TELEMETRY=0 \
    PI_SKIP_VERSION_CHECK=1

ARG PIS_BUILD_HASH=""
ARG PIS_BUILD_OPTS=""
ARG PIS_BUILD_DATE=""
LABEL pis.build_hash="${PIS_BUILD_HASH}" \
      pis.build_opts="${PIS_BUILD_OPTS}" \
      pis.build_date="${PIS_BUILD_DATE}" \
      pis.pi_version="${PI_VERSION}"

RUN mkdir -p /home/node/.pi/agent /home/node/.gradle /home/node/.m2 /home/node/.npm \
 && chown -R node:node /home/node

USER node
WORKDIR /home/node
ENTRYPOINT ["pi"]

# Optional Go toolchain stage (selected via --target sandbox-go when INSTALL_GO=true).
# Placed after sandbox-base so INSTALL_GO=false skips pulling golang entirely.
FROM sandbox-base AS sandbox-go
USER root
COPY --from=go-toolchain /usr/local/go /usr/local/go
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    apt-get update \
 && apt-get install -y --no-install-recommends -o APT::Keep-Downloaded-Packages=true gcc libc6-dev \
 && rm -rf /var/lib/apt/lists/*
ENV PATH=/usr/local/go/bin:$PATH
USER node
