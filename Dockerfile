FROM node:18-slim

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev

COPY server.js ./

ENV PORT=8787
EXPOSE 8787

CMD ["node", "server.js"]
