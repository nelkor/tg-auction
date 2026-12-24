FROM node:24-slim

WORKDIR /app
ENV NODE_ENV=production PORT=3000 DATABASE_PATH=/app/data/auction.sqlite
ENV APP_URL=https://nelkor.github.io/tg-auction/

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && mkdir /app/data && chown node:node /app/data
COPY src ./src
COPY public ./public

USER node
VOLUME /app/data
EXPOSE 3000
CMD ["node", "src/index.js"]
