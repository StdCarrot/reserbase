FROM node:22.24.0-bookworm
WORKDIR /workspace
ENV NEXT_TELEMETRY_DISABLED=1
COPY . .
RUN npm install --global pnpm@11.29.1 \
    && pnpm install --frozen-lockfile \
    && pnpm --filter @reserbase/example-museum build
WORKDIR /workspace/examples/museum
ENV NODE_ENV=production
CMD ["node", "node_modules/next/dist/bin/next", "start", "-H", "0.0.0.0", "-p", "3000"]
