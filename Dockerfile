# Stage 1: Build Vite + React frontend
FROM node:22-slim AS frontend-builder
WORKDIR /app/frontend
COPY frontend/package*.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

# Stage 2: Production runtime serving Express API + compiled frontend/dist
FROM node:22-slim AS production
WORKDIR /app

# Build tools only if native fallback compilation of better-sqlite3 is needed
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ curl \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app/backend
COPY backend/package*.json ./
RUN npm ci --omit=dev
COPY backend/ ./

# Copy demo CSV and compiled frontend bundle
COPY lista_distribuidora_rosario_demo.csv /app/lista_distribuidora_rosario_demo.csv
COPY --from=frontend-builder /app/frontend/dist /app/frontend/dist

ENV NODE_ENV=production
ENV SERVE_FRONTEND=true
ENV PORT=3001

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://localhost:3001/api/health || exit 1

CMD ["node", "server.js"]
