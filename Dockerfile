FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json ./
COPY src ./src
COPY public ./public
RUN mkdir data && chown node:node data
USER node
EXPOSE 3000
CMD ["node", "src/server.js"]
