# syntax=docker/dockerfile:1
# Build: docker build -t webscrcpy .
# Run (host adb daemon, preferred):  see docker-compose.yml
# Run (USB passthrough):             docker run --device /dev/bus/usb -p 127.0.0.1:8000:8000 -v wsdata:/data webscrcpy

# The build stage always runs on the builder's own architecture and cross-compiles for the
# image's: Bun compiles for any target from any host, and running the compiler under emulation
# is slow where it works at all. BUILDPLATFORM/TARGETARCH are set by BuildKit.
FROM --platform=$BUILDPLATFORM oven/bun:1.4.2 AS build
ARG TARGETARCH
WORKDIR /src
COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY . .
RUN case "$TARGETARCH" in \
      amd64) target=bun-linux-x64 ;; \
      arm64) target=bun-linux-arm64 ;; \
      *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac \
 && bun run build --target="$target"

FROM debian:trixie-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends adb ca-certificates tini \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd -g 1000 app && useradd -r -u 1000 -g 1000 -m -d /data -s /usr/sbin/nologin app
COPY --from=build /src/dist/webscrcpy /usr/local/bin/webscrcpy
COPY LICENSE THIRD_PARTY_LICENSES /usr/share/doc/webscrcpy/
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
ENV PORT=8000 \
    DATA_ROOT=/data \
    HOME=/data \
    APP_DOCKER=1 \
    ADB_PATH=/usr/bin/adb
VOLUME ["/data"]
EXPOSE 8000
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD ["/usr/local/bin/webscrcpy", "--healthcheck"]
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/usr/local/bin/docker-entrypoint.sh"]
CMD ["/usr/local/bin/webscrcpy"]
