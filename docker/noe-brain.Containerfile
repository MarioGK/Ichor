# Runtime only. scripts/image.sh verifies and stages the binaries.
FROM debian:trixie-slim
WORKDIR /app
COPY caddy age/age age/age-keygen /usr/local/bin/
COPY docker/Caddyfile docker/brain-entrypoint.sh THIRD_PARTY_NOTICES.md ./
COPY ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
RUN chmod 755 brain-entrypoint.sh /usr/local/bin/* && chmod 644 Caddyfile THIRD_PARTY_NOTICES.md /etc/ssl/certs/ca-certificates.crt
RUN mkdir /data && chown 1654:1654 /data
COPY web/ web/
COPY noe-brain ./
RUN chmod 755 noe-brain && chmod -R a+rX web
ARG VERSION
ENV HOME=/data NOE_DATA=/data NOE_WEB=/app/web NOE_VERSION=${VERSION} \
    NOE_TERRASCALE_URL=http://127.0.0.1:8790 NOE_DATABASE=main \
    NOE_TERRASCALE_KEY_FILE=/secrets/noe/terrascale \
    NOE_OAUTH_FILE=/secrets/noe/oauth NOE_AGE_KEY_FILE=/secrets/noe/age
USER 1654:1654
VOLUME /data
EXPOSE 8080
ENTRYPOINT ["/app/brain-entrypoint.sh"]
