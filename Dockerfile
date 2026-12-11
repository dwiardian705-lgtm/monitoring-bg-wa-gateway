FROM node:20-alpine

# git is needed by npm for Baileys libsignal dependency
RUN apk add --no-cache git

WORKDIR /app

COPY package.json package-lock.json* .npmrc ./
RUN npm install --omit=dev

COPY index.js mysqlAuthState.js ./

RUN mkdir -p /app/auth_session && chown -R node:node /app
USER node

ENV HOST=0.0.0.0
ENV PORT=3001
EXPOSE 3001

CMD ["node", "index.js"]
