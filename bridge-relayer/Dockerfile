FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --ignore-scripts   && npm cache clean --force   && mkdir -p /app/.state   && chown -R node:node /app

COPY --chown=node:node src ./src
USER node
EXPOSE 8790
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3   CMD node -e "fetch('http://127.0.0.1:' + (process.env.RELAYER_PORT || 8790) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
ENTRYPOINT ["node", "src/relayer.mjs"]
