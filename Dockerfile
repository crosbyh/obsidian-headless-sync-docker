FROM node:lts-alpine

# Pull in Alpine security updates published since the base image was cut
# (e.g. libssl3/libcrypto3), then add su-exec: minimal privilege-dropping
# tool (replaces gosu on Alpine).
RUN apk upgrade --no-cache \
 && apk add --no-cache su-exec

# Install obsidian-headless CLI (requires Node 22+)
# Pinned via build arg so version-triggered CI builds bust the layer cache
# and the image actually contains the version its tag claims.
#
# npm/npx/corepack/yarn are then removed in the same layer: nothing uses them at
# runtime (ob is a plain symlink to cli.js run by node), and npm's bundled
# node_modules are the source of every Trivy finding in the image.
ARG OBSIDIAN_HEADLESS_VERSION=latest
RUN npm install -g "obsidian-headless@${OBSIDIAN_HEADLESS_VERSION}" \
 && node -e "console.log(require('/usr/local/lib/node_modules/obsidian-headless/package.json').version)" \
      > /etc/obsidian-headless-version \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn* \
           /root/.npm /tmp/*

# Copy helper scripts. docker-entrypoint and healthcheck source the .sh files
# from the directory they are in. Modes are set in full, so a restrictive umask
# in the build context cannot leave them unreadable to a non-root user.
COPY entrypoint.sh  /usr/local/bin/docker-entrypoint
COPY get-token.sh   /usr/local/bin/get-token
COPY healthcheck.sh /usr/local/bin/healthcheck
COPY vaults.sh      /usr/local/bin/vaults.sh
COPY supervisor.sh  /usr/local/bin/supervisor.sh
RUN chmod 755 /usr/local/bin/docker-entrypoint /usr/local/bin/get-token /usr/local/bin/healthcheck \
 && chmod 644 /usr/local/bin/vaults.sh /usr/local/bin/supervisor.sh

# CLI state (auth/device/sync db) lives under XDG_CONFIG_HOME. Set it via ENV
# rather than the entrypoint: su-exec overwrites HOME with the target UID's
# passwd home on every privilege drop, but leaves XDG_CONFIG_HOME alone, and
# the healthcheck inherits it too. /data is a volume so the registered sync
# device identity survives container recreates.
ENV XDG_CONFIG_HOME=/data/config

# /vault: bind-mount your local vault here. /data: persistent sync state.
VOLUME ["/vault", "/data"]

HEALTHCHECK --interval=60s --timeout=15s --start-period=120s --retries=3 \
  CMD ["healthcheck"]

ENTRYPOINT ["docker-entrypoint"]
