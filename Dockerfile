# LoopCall app image — plain Node server + static client (no bundler:
# public/ is served as-is; the LiveKit browser bundle is generated into
# public/vendor/ from the livekit-client dependency, never committed).
FROM node:22-alpine

ENV NODE_ENV=production

WORKDIR /app

COPY package.json package-lock.json ./
COPY scripts/prepare-vendor.mjs ./scripts/prepare-vendor.mjs
RUN npm ci --omit=dev

COPY server.js ./
COPY public ./public
# Explicit (idempotent) generation step: image builds must not depend on
# whether `npm ci` ran the `prepare` lifecycle script.
RUN node scripts/prepare-vendor.mjs

USER node
EXPOSE 3000
CMD ["node", "server.js"]
