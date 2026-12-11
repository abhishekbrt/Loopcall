# LoopCall app image — plain Node server + static client (no build step:
# public/ is served as-is, livekit-client is vendored under public/vendor/).
FROM node:22-alpine

ENV NODE_ENV=production

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server.js ./
COPY public ./public

USER node
EXPOSE 3000
CMD ["node", "server.js"]
