# Build from the repository root:
#   docker build -f apps/remote-mcp/Dockerfile -t kostsen-remote-mcp-pilot .

FROM node:22-alpine AS dependencies

WORKDIR /app/apps/remote-mcp
COPY apps/remote-mcp/package.json apps/remote-mcp/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /app

COPY --from=dependencies /app/apps/remote-mcp/node_modules ./apps/remote-mcp/node_modules
# 공유 엔진(/app/src)은 이 root package의 ESM scope 안에 있어야 한다. 없으면
# Node가 imported .js를 CommonJS로 해석해 원격 앱이 기동하지 못한다.
COPY --chown=node:node package.json ./package.json
COPY --chown=node:node src ./src
COPY --chown=node:node apps/remote-mcp/package.json ./apps/remote-mcp/package.json
COPY --chown=node:node apps/remote-mcp/src ./apps/remote-mcp/src
RUN mkdir -p /app/apps/remote-mcp/data && chown -R node:node /app

USER node
WORKDIR /app/apps/remote-mcp

EXPOSE 3000
CMD ["node", "src/server.js"]
