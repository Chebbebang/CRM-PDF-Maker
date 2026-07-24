FROM node:20-alpine
RUN apk add --no-cache chromium nss freetype harfbuzz ca-certificates
RUN npm i -g pm2
ENV PUPPETEER_SKIP_DOWNLOAD=true
ENV PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium-browser
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
EXPOSE 3007
CMD ["pm2-runtime", "start", "ecosystem.config.js"]
