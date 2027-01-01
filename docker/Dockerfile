# SAPINAXIS 67 in one container: Node serves the API, the live channel and the built web client.
#   docker build -f docker/Dockerfile -t scp . && docker run -p 3000:3000 -v scp-data:/data scp
# Note (RT-8): @firebase/* packages declare node>=24.12.0; upgrading to Node 24 LTS should be validated before bumping.
FROM node:22.23.4-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY scp/web/package.json scp/web/
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build:web

FROM node:22.23.4-bookworm-slim
ENV NODE_ENV=production PORT=3000 SCP_DATA_DIR=/data SCP_REQUIRE_SIGNIN=1 SCP_SIGNUP=invite
WORKDIR /app
COPY package.json package-lock.json ./
COPY scp/web/package.json scp/web/
RUN npm ci --omit=dev --no-audit --no-fund --workspaces=false --include-workspace-root && npm cache clean --force
COPY server.ts firebase-applet-config.json ./
COPY server ./server
# the files the server shares with the client; some import others in there
COPY scp/web/src/lib ./scp/web/src/lib
COPY scp/examples ./scp/examples
COPY --from=build /app/scp/web/dist ./scp/web/dist
RUN mkdir -p /data && chown node /data
USER node
VOLUME ["/data"]
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ARG SCP_COMMIT=""
ENV SCP_COMMIT=$SCP_COMMIT
CMD ["node", "server.ts"]
