ARG BASE_IMAGE=ghcr.io/lc-cn/onebots@sha256:114ae91f2662720e45e4ba08518c52c50a17a5a596d95662f18196aa2cd81f15
FROM ${BASE_IMAGE}

USER root
ARG ALPINE_MIRROR=https://dl-cdn.alpinelinux.org/alpine
ARG NPM_REGISTRY=https://registry.npmjs.org
RUN version="$(cut -d. -f1,2 /etc/alpine-release)" \
    && apk add --no-cache --repositories-file /dev/null \
        --repository "$ALPINE_MIRROR/v$version/main" \
        --repository "$ALPINE_MIRROR/v$version/community" chromium font-noto-cjk \
    && mkdir -p /data && chown node:node /data

WORKDIR /opt/onebots-douyin
COPY . .
RUN npm ci --omit=dev --ignore-scripts --registry="$NPM_REGISTRY" \
    && node src/install-manager-hook.mjs \
    && install -m 0755 bin/douyin-web /usr/local/bin/douyin-web

CMD ["serve", "--data-dir", "/data", "--host", "0.0.0.0", "--port", "6727"]
