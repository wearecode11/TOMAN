FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --ignore-scripts   && npm cache clean --force   && mkdir -p /app/.state   && chown -R node:node /app

COPY --chown=node:node src ./src
USER node
ENTRYPOINT ["node", "src/keeper.mjs"]
