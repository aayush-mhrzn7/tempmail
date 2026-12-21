# 1. Build the Next.js app
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

# 2. Run the standalone server
FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production DB_PATH=/data/mail.db PORT=3000 HOSTNAME=0.0.0.0 NODE_OPTIONS=--disable-warning=ExperimentalWarning
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
RUN mkdir /data && chown node /data
USER node
EXPOSE 3000
CMD ["node", "server.js"]
