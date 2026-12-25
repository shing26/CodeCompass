# syntax=docker/dockerfile:1
# CodeCompass — single-process full-stack image.
# Multi-stage: builds the SPA + the control-plane bundle, then keeps only the
# runtime pieces (prod node_modules pruned, dist, web dist).
# Node major must match the root package.json engines floor (V27-25 gate check).

FROM node:24-bookworm-slim AS build
WORKDIR /app
# better-sqlite3 is a native module; give npm the toolchain in case a prebuilt
# binary is not available for this platform.
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

# Workspace contracts/bridge-adapters are consumed FROM SOURCE by both the
# web tsc pass (V27-29 single-source re-exports in types.ts) and the
# control-plane esbuild bundle (harness-manager relative imports, V27-24) —
# they must exist in the build context before either build. Their src only
# uses `import type` + node: builtins, so sources alone suffice — no deps.
COPY packages/ packages/

# Frontend
COPY apps/repoqa-web/package.json apps/repoqa-web/package-lock.json apps/repoqa-web/
RUN cd apps/repoqa-web && npm ci
COPY apps/repoqa-web/ apps/repoqa-web/
RUN cd apps/repoqa-web && npm run build

# Backend
COPY services/control-plane/package.json services/control-plane/package-lock.json services/control-plane/
RUN cd services/control-plane && npm ci
COPY services/control-plane/ services/control-plane/
RUN cd services/control-plane && npm run build \
  && npm prune --omit=dev

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY --from=build /app/services/control-plane/dist ./services/control-plane/dist
COPY --from=build /app/services/control-plane/node_modules ./services/control-plane/node_modules
COPY --from=build /app/apps/repoqa-web/dist ./apps/repoqa-web/dist

ENV MHW_STATIC_DIR=/app/apps/repoqa-web/dist
ENV MHW_DATA_DIR=/data
# v0.27-B R4: the host default binding is loopback-only (V27-1). Inside a
# container the port mapping (-p) targets the container's eth0 — a 127.0.0.1
# listener there is unreachable from the host — so the image opts into the
# documented escape. Exposure control stays with whoever publishes the port.
# CAUTION: do NOT run the image with `--network host` (or Docker host
# networking). The image has no auth and MHW_CP_HOST=0.0.0.0 binds all
# interfaces, so host networking would expose the workbench on all host
# interfaces without the -p gatekeeper. Publish it on loopback only, e.g.
# `-p 127.0.0.1:43110:43110`.
ENV MHW_CP_HOST=0.0.0.0
EXPOSE 43110
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:43110/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "services/control-plane/dist/cli.js"]
