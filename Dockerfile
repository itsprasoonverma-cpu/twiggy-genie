# Twiggy Genie / Twiggy Commerce / Twiggy MCP — single image, single public port.
# Build:  docker build -t twiggy-genie .
# Run:    docker run -p 8080:8080 -v twiggy-data:/app/data -e WEB_ORIGIN=http://localhost:8080 twiggy-genie
# The web app is served on PORT (default 8080); /mcp is on the same port; /api/* is proxied internally.

FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --no-audit --no-fund
COPY . .
RUN npm run build

FROM node:24-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/services ./services
COPY --from=build /app/scripts ./scripts
COPY --from=build /app/data ./data
COPY --from=build /app/apps/web/dist ./apps/web/dist
# Remove any local database copied from the build context.
RUN rm -f data/twiggy.db data/twiggy.db-wal data/twiggy.db-shm data/test-*.db
ENV PORT=8080 SIM_SPEED=12
EXPOSE 8080
VOLUME ["/app/data"]
CMD ["node", "scripts/prod.mjs"]
