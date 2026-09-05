FROM node:22-alpine
WORKDIR /app
COPY bd-server.js /app/bd-server.js
RUN chown -R node:node /app
USER node
ENV NODE_ENV=production
EXPOSE 8080
CMD ["node", "/app/bd-server.js"]
