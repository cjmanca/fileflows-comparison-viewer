FROM node:22-alpine
WORKDIR /app
COPY server.mjs comparison-index.mjs media.mjs index.html ./
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
