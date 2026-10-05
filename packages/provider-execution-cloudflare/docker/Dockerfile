FROM oven/bun@sha256:5acc90a93e91ff07bf72aa90a7c9f0fa189765aec90b47bdbf2152d2196383c0
USER root
RUN find / -xdev -type f -perm /6000 -exec chmod a-s {} + \
    && mkdir -p /broker /app/src /app/.fabrika/intent /out \
    && chown -R 0:0 /broker /app \
    && chmod 0700 /broker \
    && chmod 0555 /app /app/src /app/.fabrika /app/.fabrika/intent \
    && chown 2023:2023 /out \
    && chmod 0700 /out
COPY --chown=0:0 --chmod=0400 dist/broker.js /broker/main.js
COPY --chown=0:0 --chmod=0400 dist/catalog /broker/catalog
WORKDIR /broker
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/bun", "/broker/main.js"]
