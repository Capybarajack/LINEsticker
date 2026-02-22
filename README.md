# LINE Sticker Generator (Phase 0 Scaffold)

Monorepo scaffold for:
- Vue + Capacitor frontend (`apps/mobile-web`)
- Node API (`services/api`)
- Node worker (`services/worker`)
- Python rembg microservice (`services/rembg-service`)

## Project Structure

- `apps/mobile-web` — Vue app shell
- `services/api` — Fastify API with `/health` + `/ready`
- `services/worker` — BullMQ worker bootstrap
- `services/rembg-service` — FastAPI rembg-compatible service placeholder
- `docker-compose.dev.yml` — local infra (redis/postgres/minio/rembg)

## Quickstart

1. Copy env file:
   - `cp .env.example .env` (or duplicate manually on Windows)
2. Start infrastructure + rembg service:
   - `docker compose -f docker-compose.dev.yml up -d --build`
3. Install npm workspaces dependencies:
   - `npm install`
4. Start API:
   - `npm run dev:api`
5. Start worker:
   - `npm run dev:worker`
6. Start web app:
   - `npm run dev:web`

## Health Endpoints

- API health: `GET http://localhost:8787/health`
- API ready: `GET http://localhost:8787/ready`
- rembg health: `GET http://localhost:8008/health`
- rembg ready: `GET http://localhost:8008/ready`

## Notes

- This is Phase 0 only. Real image generation, background removal, resize/crop pipeline, and ZIP export are implemented in later phases.
- Database schema/auth hooks are intentionally deferred but architecture is prepared.
