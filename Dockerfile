# Stage 1: Build parent-web static assets
FROM node:24-slim AS web-builder
WORKDIR /app/parent-web
COPY parent-web/package*.json ./
RUN npm ci || npm install
COPY parent-web/ ./
RUN npm run build

# Stage 2: Run self-hosted Express + SQLite (node:sqlite) + WebSocket server
FROM node:24-slim AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000

COPY server/package*.json ./server/
RUN cd server && (npm ci --omit=dev || npm install --omit=dev)

COPY server/ ./server/
COPY --from=web-builder /app/parent-web/dist ./parent-web/dist

RUN mkdir -p /app/server/data

EXPOSE 3000
WORKDIR /app/server
CMD ["node", "index.js"]
