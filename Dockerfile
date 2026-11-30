# Production image: run `npm start` (web) and `npm run worker` (jobs) as two services from this image.
FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 INPROCESS_WORKER=false
RUN useradd --create-home app
COPY --from=build --chown=app /app ./
USER app
EXPOSE 3000
CMD ["sh", "-c", "npm run db:migrate && npm start -- -p 3000"]
