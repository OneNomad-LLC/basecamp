FROM node:24.23.0-bookworm-slim
WORKDIR /app
# The only dependencies: a Postgres and a Redis client, installed in the image. The S3 call is signed by hand in server.js.
RUN npm install --no-audit --no-fund --omit=dev pg@8.16.3 ioredis@5.8.2
COPY package.json server.js ./
ENV PORT=8080
EXPOSE 8080
CMD ["node", "server.js"]
