# ============================================
# Multi-stage Dockerfile for Tales of Aneria
# Production-ready with enterprise security hardening
# ============================================

# ============================================
# Stage 1: Dependencies
# ============================================
FROM node:26-alpine AS deps

# Add metadata labels
LABEL org.opencontainers.image.source="https://github.com/xavisavvy/toa-website"
LABEL org.opencontainers.image.description="Tales of Aneria - TTRPG Website"
LABEL org.opencontainers.image.licenses="MIT"
LABEL org.opencontainers.image.vendor="Tales of Aneria"
LABEL maintainer="talesofaneria@example.com"

# Install security updates and required packages
RUN apk upgrade --no-cache && \
    apk add --no-cache libc6-compat

WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies with clean slate
RUN npm ci --omit=dev --ignore-scripts && \
    npm cache clean --force

# ============================================
# Stage 2: Builder
# ============================================
FROM node:26-alpine AS builder

# Enable BuildKit caching
ENV BUILDKIT_INLINE_CACHE=1

WORKDIR /app

# Copy dependencies from deps stage
COPY --from=deps /app/node_modules ./node_modules
COPY package*.json ./

# Install ALL dependencies (including devDependencies for build)
# Use --prefer-offline for faster installs with build cache mount
RUN --mount=type=cache,target=/root/.npm \
    npm ci --ignore-scripts --prefer-offline

# Copy only necessary source files for build
COPY client ./client
COPY server ./server
COPY shared ./shared
COPY index.ts ./
COPY vite.config.ts ./
COPY tsconfig.json ./
COPY tailwind.config.ts ./
COPY postcss.config.js ./
COPY components.json ./
COPY drizzle.config.ts ./
COPY migrations ./migrations
# build:client runs scripts/generate-sitemap.ts before vite build; it reads
# client/src/data and writes client/public/sitemap.xml.
COPY scripts ./scripts

# Frontend env vars are inlined into the client bundle by Vite at BUILD time
# (import.meta.env.VITE_*), so they must arrive as build args — setting them in
# .env.production on the VPS has no effect on the already-compiled bundle.
ARG VITE_YOUTUBE_PLAYLIST_IDS=""
ARG VITE_YOUTUBE_PLAYLIST_ID=""
ARG VITE_YOUTUBE_CHANNEL_ID=""
ARG VITE_PODCAST_FEED_URL=""
ARG VITE_PODCAST_SPOTIFY_URL=""
ARG VITE_PODCAST_APPLE_URL=""
ARG VITE_PODCAST_YOUTUBE_MUSIC_URL=""
ARG VITE_STRIPE_DONATION_URL=""
ARG VITE_GA_MEASUREMENT_ID=""
ENV VITE_YOUTUBE_PLAYLIST_IDS=$VITE_YOUTUBE_PLAYLIST_IDS
ENV VITE_YOUTUBE_PLAYLIST_ID=$VITE_YOUTUBE_PLAYLIST_ID
ENV VITE_YOUTUBE_CHANNEL_ID=$VITE_YOUTUBE_CHANNEL_ID
ENV VITE_PODCAST_FEED_URL=$VITE_PODCAST_FEED_URL
ENV VITE_PODCAST_SPOTIFY_URL=$VITE_PODCAST_SPOTIFY_URL
ENV VITE_PODCAST_APPLE_URL=$VITE_PODCAST_APPLE_URL
ENV VITE_PODCAST_YOUTUBE_MUSIC_URL=$VITE_PODCAST_YOUTUBE_MUSIC_URL
ENV VITE_STRIPE_DONATION_URL=$VITE_STRIPE_DONATION_URL
ENV VITE_GA_MEASUREMENT_ID=$VITE_GA_MEASUREMENT_ID

# Build the application with optimizations
# Frontend (Vite) and Backend (esbuild)
ENV NODE_ENV=production
ENV VITE_BUILD_CACHE=true
# Vite + esbuild peak around 768MB. Explicit cap keeps the build inside the
# runner's memory budget instead of letting V8 discover the ceiling by OOMing.
ENV NODE_OPTIONS="--max-old-space-size=768"
RUN --mount=type=cache,target=/app/.vite \
    npm run build && \
    # Remove source maps from production build
    find dist -name "*.map" -type f -delete && \
    # Remove TypeScript files
    find dist -name "*.ts" -type f -delete

# ============================================
# Stage 3: SBOM Generation (Software Bill of Materials)
# ============================================
FROM builder AS sbom

# Install CycloneDX for SBOM generation
RUN npm install -g @cyclonedx/cyclonedx-npm@6.0.1

# Generate SBOM in both JSON and XML formats
# --ignore-npm-errors: package.json pins `esbuild: ^0.25.12` as a security
# override, which npm reports as "invalid" under tsx and vite since both want
# a newer esbuild. That is the intended state of the tree, but it makes
# `npm ls` exit non-zero, which cyclonedx-npm treats as fatal. The SBOM itself
# is complete either way. (Same root cause as the failing SBOM Generation
# workflow on main.)
RUN cyclonedx-npm --ignore-npm-errors --output-file /app/sbom.json && \
    cyclonedx-npm --ignore-npm-errors --output-format XML --output-file /app/sbom.xml

# ============================================
# Stage 4: Production Dependencies Pruning
# ============================================
FROM node:26-alpine AS prod-deps

WORKDIR /app

# Copy package files
COPY package*.json ./

# Install ONLY production dependencies with optimizations
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --ignore-scripts --prefer-offline && \
    npm cache clean --force && \
    # Remove unnecessary files from node_modules
    find node_modules -name "*.md" -delete && \
    find node_modules -name "*.ts" -not -name "*.d.ts" -delete && \
    find node_modules -name "LICENSE*" -delete && \
    find node_modules -name "CHANGELOG*" -delete && \
    find node_modules -name "*.map" -delete && \
    find node_modules -name "test" -type d -exec rm -rf {} + 2>/dev/null || true && \
    find node_modules -name "tests" -type d -exec rm -rf {} + 2>/dev/null || true && \
    find node_modules -name "*.test.js" -delete && \
    find node_modules -name "*.spec.js" -delete

# ============================================
# Stage 5: Runner (Production) - Distroless-inspired minimal image
# ============================================
FROM node:26-alpine AS runner

# Add metadata
LABEL org.opencontainers.image.source="https://github.com/xavisavvy/toa-website"
LABEL org.opencontainers.image.description="Tales of Aneria - Production Runtime"
LABEL org.opencontainers.image.licenses="MIT"
LABEL org.opencontainers.image.vendor="Tales of Aneria"

# Security: Run as non-root user
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 expressjs

# Install ONLY critical runtime dependencies
# Minimize attack surface by installing minimal packages
RUN apk upgrade --no-cache && \
    apk add --no-cache \
    dumb-init \
    curl \
    ca-certificates && \
    # Remove package manager to prevent runtime modifications
    apk del apk-tools && \
    rm -rf /var/cache/apk/* /tmp/* /var/tmp/* /root/.npm

WORKDIR /app

# Set to production with optimized Node.js flags. The heap cap is a share of
# the container's memory limit, which leaves room for the ~90MB Node uses
# outside the heap, so the two can't drift apart.
ENV NODE_ENV=production \
    NODE_OPTIONS="--max-old-space-size-percentage=60 --max-http-header-size=16384 --no-warnings" \
    PORT=5000 \
    # Security hardening
    NODE_DISABLE_COLORS=1 \
    NPM_CONFIG_LOGLEVEL=error \
    # Disable DNS caching issues
    UV_USE_IO_URING=0

# POST /api/podcast/feed only fetches the feed URL the server is configured
# with (server/routes.ts). Carry the same build arg the client bundle was
# built with into the runtime env so the two can't drift. A PODCAST_FEED_URL
# in the container's env_file still overrides this.
ARG VITE_PODCAST_FEED_URL=""
ENV PODCAST_FEED_URL=$VITE_PODCAST_FEED_URL

# Copy pruned production dependencies
COPY --from=prod-deps --chown=expressjs:nodejs /app/node_modules ./node_modules

# Copy built application
COPY --from=builder --chown=expressjs:nodejs /app/dist ./dist
COPY --from=builder --chown=expressjs:nodejs /app/package*.json ./

# Copy SBOM files
COPY --from=sbom --chown=expressjs:nodejs /app/sbom.json ./sbom.json
COPY --from=sbom --chown=expressjs:nodejs /app/sbom.xml ./sbom.xml

# Copy necessary config files
COPY --from=builder --chown=expressjs:nodejs /app/drizzle.config.ts ./

# Migration inputs. `npx drizzle-kit migrate` runs as a one-shot container
# during deploy (see .github/workflows/deploy.yml), so the journal in
# migrations/ and the schema it references must exist inside the image.
COPY --from=builder --chown=expressjs:nodejs /app/migrations ./migrations
COPY --from=builder --chown=expressjs:nodejs /app/shared ./shared

# Create cache directory with proper permissions
RUN mkdir -p /app/server/cache /tmp/app && \
    chown -R expressjs:nodejs /app/server/cache /tmp/app && \
    chmod 755 /app/server/cache && \
    chmod 1777 /tmp/app

# Security: Set file permissions to read-only where possible
RUN chmod -R 555 /app/node_modules /app/dist /app/migrations /app/shared && \
    chmod 444 /app/package*.json /app/drizzle.config.ts /app/sbom.* && \
    chmod 755 /app

# Switch to non-root user
USER expressjs

# Expose port
EXPOSE 5000

# Health check with comprehensive monitoring
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
  CMD curl -f "http://localhost:${PORT}/api/health" || exit 1

# Use dumb-init to handle signals properly
ENTRYPOINT ["/usr/bin/dumb-init", "--"]

# Start the application with production optimizations
CMD ["node", "--enable-source-maps", "dist/index.js"]
