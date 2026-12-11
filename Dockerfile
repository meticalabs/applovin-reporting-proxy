FROM node:24-alpine
WORKDIR /app
COPY --chown=node:node package.json server.js ./
COPY --chown=node:node lib ./lib
USER node
ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "server.js"]
