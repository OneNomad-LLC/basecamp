FROM node:24.23.0-bookworm-slim
WORKDIR /app
# flags.tgz is the packed @onenomad/flags (`pnpm pack`), copied here by the test: the SDK is not published to npm.
COPY package.json flags.tgz ./
RUN npm install --no-audit --no-fund --omit=dev
COPY server.js ./
ENV PORT=8080
EXPOSE 8080
CMD ["node", "server.js"]
