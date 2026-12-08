FROM node:22-alpine
WORKDIR /app
COPY server.mjs panel-state.mjs lan-upload.mjs lan-tools.mjs ssh-tools.mjs mesh-tools.mjs ./
COPY public/ ./public/
RUN apk add --no-cache openssh-client && mkdir -p /app/data && chown node:node /app/data
ENV PANEL_DATA_DIR=/app/data
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
