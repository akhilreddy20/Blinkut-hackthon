# Caddy with the demo UI inside: it serves the pages and passes /api to the gateway.
FROM node:22-alpine AS build
WORKDIR /web
COPY apps/web/package.json apps/web/package-lock.json ./
RUN npm ci
COPY apps/web ./
RUN npm run build

FROM caddy:2-alpine
COPY --from=build /web/dist /srv
