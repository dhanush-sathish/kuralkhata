FROM node:22-alpine AS deps
WORKDIR /app
COPY api/package*.json ./
RUN if [ -f package-lock.json ]; then npm ci; else npm install --no-audit --no-fund; fi

FROM deps AS test
COPY api/tsconfig.json ./
COPY api/migrations ./migrations
COPY skills ./skills
COPY api/src ./src
COPY api/tests ./tests
RUN npm run typecheck

FROM deps AS build
COPY api/tsconfig.json ./
COPY api/src ./src
RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
COPY api/package*.json ./
RUN if [ -f package-lock.json ]; then npm ci --omit=dev; else npm install --omit=dev --no-audit --no-fund; fi
COPY --from=build /app/dist ./dist
COPY api/migrations ./migrations
COPY skills ./skills
EXPOSE 4000
CMD ["node", "dist/index.js"]
