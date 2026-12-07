FROM oven/bun:1.4.5
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY src ./src
ENV HOST=0.0.0.0
USER bun
EXPOSE 17602
CMD ["bun", "run", "src/index.ts"]
