FROM node:20-slim

WORKDIR /app

COPY package.json ./
RUN npm install --production

COPY index.js benchCrypto.js benchCertificates.js zmqEncoders.js ./

EXPOSE 16123 16124 16125 16224 18232

CMD ["node", "index.js"]
