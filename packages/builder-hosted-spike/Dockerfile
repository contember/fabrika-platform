FROM oven/bun:1.3.14-alpine
USER root
RUN apk add --no-cache docker-cli
WORKDIR /workspace
CMD ["bun", "packages/builder-hosted-spike/src/server.ts"]
