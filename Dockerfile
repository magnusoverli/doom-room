FROM tailscale/tailscale:v1.106.4@sha256:f35eb2bb8142b452a8f3bd04b163406200c3a28cb11437b539efdec9bad23a9c AS tailscale
FROM node:26.15.0-alpine3.25@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig*.json vite.config.ts ./
COPY src ./src
COPY web ./web
COPY scripts/build-sendspin.mjs ./scripts/build-sendspin.mjs
RUN npm run build && npm prune --omit=dev

FROM node:26.15.0-alpine3.25@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e
ARG BUILD_VERSION=2.1.12
ARG BUILD_ARCH=amd64
LABEL io.hass.version="$BUILD_VERSION" io.hass.type="app" io.hass.arch="$BUILD_ARCH" \
      org.opencontainers.image.source="https://github.com/magnusoverli/doom-room" \
      org.opencontainers.image.title="Doom Room" \
      org.opencontainers.image.description="Turn-based music sharing for Home Assistant, powered by Music Assistant." \
      org.opencontainers.image.version="$BUILD_VERSION" \
      org.opencontainers.image.licenses="MIT"
RUN apk add --no-cache su-exec ffmpeg ca-certificates
COPY --from=tailscale /usr/local/bin/tailscale /usr/local/bin/tailscaled /usr/local/bin/
WORKDIR /app
ENV NODE_ENV=production PORT=3000 LISTEN_HOST=0.0.0.0 DATA_DIR=/data TAILSCALE_BUNDLED=1
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY LICENSE ./LICENSE
COPY licenses ./licenses
COPY docker-entrypoint.sh ./
RUN chmod +x docker-entrypoint.sh
EXPOSE 3000 8099
ENTRYPOINT ["/app/docker-entrypoint.sh"]
