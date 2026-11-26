FROM node:24-alpine

WORKDIR /app

# Pasang dependensi terlebih dahulu agar layer cache Docker optimal
COPY package*.json ./
RUN npm ci --omit=dev || npm install --omit=dev

# Salin kode aplikasi
COPY . .

# Pastikan folder penyimpanan database SQLite tersedia
RUN mkdir -p /app/data

EXPOSE 8080

CMD ["node", "server.js"]
