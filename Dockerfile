FROM oven/bun:1-alpine AS builder

WORKDIR /app

COPY package.json bun.lock* ./

# Install all dependencies (including dev for building)
RUN bun install

COPY . .

RUN bun run build

FROM oven/bun:1-alpine AS runner

WORKDIR /app

COPY --from=builder /app/package.json ./
COPY --from=builder /app/bun.lock ./
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules

ENV NODE_ENV=production

EXPOSE 3004

CMD ["bun", "run", "dist/src/main.js"]
