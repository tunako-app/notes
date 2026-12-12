# Tunako Notes: the Nest server (pages, rights, live editing on /collab) and the built SPA in one image
# (`docker build -t ghcr.io/tunako-app/notes .`).
# Behind a TLS-intercepting proxy, trust its CA from outside this file (a throwaway build context with the CA
# copied in): never bake a proxy or a CA into the committed image.
#
# The @tunako/* packages are on npm at the version package.json names. During development package.json points at
# ../platform with file: links, which a build context cannot reach: build from a package.json that names the
# published versions (the release workflow does).
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.base.json tsconfig.json tsconfig.build.json ./
COPY src src
COPY web web
RUN npm run build
RUN npm prune --omit=dev

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY --from=build /app/web/dist web/dist
COPY migrations migrations
COPY package.json .
USER node
EXPOSE 5109
# HOST defaults to 127.0.0.1 in the kit: a container must listen on all interfaces.
ENV HOST=0.0.0.0 PORT=5109
CMD ["node", "dist/main.js"]
