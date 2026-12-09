FROM node:20-alpine

WORKDIR /app

# SDK (built here so /tracenest.min.js can be served to the Bug Lab page)
COPY sdk ./sdk
RUN cd sdk && npm ci && npm run build

COPY demo-app/package*.json ./demo-app/
WORKDIR /app/demo-app
RUN npm install --omit=dev

COPY demo-app/ ./

EXPOSE 4000

CMD ["node", "server.js"]
