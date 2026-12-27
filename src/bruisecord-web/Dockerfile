# Production image: build the Vite app, serve with nginx.
# Build context = repo root (the lockfile and .dockerignore live there):
#   docker build -f src/bruisecord-web/Dockerfile .
FROM node:24-alpine AS build
WORKDIR /repo
COPY pnpm-workspace.yaml pnpm-lock.yaml ./
COPY src/bruisecord-web/package.json src/bruisecord-web/
WORKDIR /repo/src/bruisecord-web
RUN corepack enable && pnpm install --frozen-lockfile
COPY src/bruisecord-web/ ./
RUN pnpm run build-only

FROM nginx:alpine AS runtime
COPY --from=build /repo/src/bruisecord-web/dist /usr/share/nginx/html
# SPA history-mode fallback
RUN printf 'server {\n  listen 80;\n  root /usr/share/nginx/html;\n  index index.html;\n  location / {\n    try_files $uri $uri/ /index.html;\n  }\n}\n' > /etc/nginx/conf.d/default.conf
EXPOSE 80
