# LINE Sticker Generator (Phase 1)

Monorepo services:
- Frontend shell: `apps/mobile-web`
- API: `services/api` (in-memory packs/uploads + queue enqueue + SSE)
- Worker: `services/worker` (rembg + resize to LINE dimensions + queue consumer)
- Background removal service: `services/rembg-service` (real `rembg.remove()`)

Phase 1 intentionally keeps **no-login** and **no-database** mode. API state is in memory and files are stored locally under `data/`.

## Run (Dev)

1. Create env file:
   - `cp .env.example .env` (or copy manually on Windows)
2. Start everything with Docker Compose:
   - `docker compose -f docker-compose.dev.yml up --build`

Compose starts:
- `redis` (used when `QUEUE_MODE=redis`)
- `rembg-service` (`http://localhost:8008`)
- `api` (`http://localhost:8787`)
- `worker` (background processor)

Queue mode:
- `QUEUE_MODE=redis` (default): API/worker use BullMQ via `REDIS_URL`.
- `QUEUE_MODE=local`: API writes jobs to `data/local-queue/<JOB_QUEUE_NAME>/pending` and worker polls local files (no Redis connection).

## No Docker (Local Dev on Windows)

Prerequisites:
- Node.js (includes `npm`)
- Python 3.10-3.13
- Redis (only needed when `QUEUE_MODE=redis`)

One-command launcher:
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\dev-local.ps1
```

Optional flags:
```powershell
# Skip web frontend
powershell -ExecutionPolicy Bypass -File .\scripts\dev-local.ps1 -NoWeb

# Skip rembg service (if you run it elsewhere)
powershell -ExecutionPolicy Bypass -File .\scripts\dev-local.ps1 -NoRemBg

# Start only API + worker with custom internal token
powershell -ExecutionPolicy Bypass -File .\scripts\dev-local.ps1 -NoWeb -NoRemBg -InternalToken my-local-token
```

Manual local run (API + worker + rembg, strict defaults + health checks):
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\run-local-manual.ps1
```

Stop command:
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\dev-local-stop.ps1
```

Notes:
- API and worker require `INTERNAL_TOKEN`.
- `dev-local.ps1` auto-sets `INTERNAL_TOKEN` (default: `local-dev-token`) and propagates local defaults for API/worker/web env vars.
- `dev-local.ps1` defaults `QUEUE_MODE=local` for no-docker runs unless `QUEUE_MODE` is already set.
- API CORS allows http://localhost:5173 and http://127.0.0.1:5173 by default when CORS_ORIGIN is unset.
- If you only need API/worker/web locally, run with `-NoRemBg` to skip the rembg service (and Python checks).
- Python launcher fallback is supported in this order: `python`, then `py`.
- rembg local runs require Python `>=3.10` and `<3.14` because the current FastAPI/Pydantic stack is incompatible with Python 3.14.
- The script warns if Redis at `localhost:6379` is not reachable when `QUEUE_MODE=redis`.


## Runtime env knobs

- CORS_ORIGIN (optional): comma-separated allowed CORS origins for API. If unset, defaults to http://localhost:5173,http://127.0.0.1:5173.
- `QUEUE_MODE` (default `redis`): queue backend (`redis` or `local`).
- `LOCAL_QUEUE_POLL_MS` (default `1000`): local queue worker poll interval in milliseconds.
- `RETRY_MAX_ATTEMPTS` (default `2`): max retry calls allowed per pack item.
- `RETRY_BACKOFF_MS` (default `3000`): minimum delay between retry calls for the same item.
- `ZIP_TTL_HOURS` (default `24`): export ZIP lifetime after export status becomes `ready`.

## Health

- API: `GET http://localhost:8787/health`
- API ready: `GET http://localhost:8787/ready`
- rembg: `GET http://localhost:8008/health`
- rembg ready: `GET http://localhost:8008/ready`

## API Examples

1. Upload a reference image:
```bash
curl -X POST "http://localhost:8787/api/v1/uploads/reference" \
  -F "file=@./example.png"
```
Response:
```json
{
  "assetId": "uuid",
  "path": "/data/uploads/uuid.png",
  "url": "http://localhost:8787/data/uploads/uuid.png"
}
```

2. Create a pack config:
```bash
curl -X POST "http://localhost:8787/api/v1/packs" \
  -H "content-type: application/json" \
  -d "{\"name\":\"demo-pack\",\"items\":[{\"seq\":1,\"assetId\":\"<assetId>\"}]}"
```

3. Enqueue generation:
```bash
curl -X POST "http://localhost:8787/api/v1/packs/<packId>/generate"
```
Response returns `jobId` for SSE subscription.

4. Stream job events (SSE):
```bash
curl -N "http://localhost:8787/api/v1/jobs/<jobId>/events"
```

5. Poll pack progress / stickers (fallback to SSE):
```bash
curl "http://localhost:8787/api/v1/packs/<packId>"
curl "http://localhost:8787/api/v1/packs/<packId>/stickers"
```

6. Retry a single item (only when item status is `done` or `failed`):
```bash
curl -X POST "http://localhost:8787/api/v1/packs/<packId>/items/<seq>/retry"
```
Behavior:
- Retry is rejected with `409` when per-item retry count has reached `RETRY_MAX_ATTEMPTS`.
- Retry is rejected with `429` when called before backoff window, with JSON including `retryAfterMs`.
- Accepted retry clears item output/error, sets the item back to `pending`, and keeps existing queue behavior.

7. Create a ZIP export (requires at least one `done` item):
```bash
curl -X POST "http://localhost:8787/api/v1/packs/<packId>/export"
```
Response returns `exportId`.

8. Poll export status and download when ready:
```bash
curl "http://localhost:8787/api/v1/exports/<exportId>"
curl -L "http://localhost:8787/api/v1/exports/<exportId>/download" -o stickers.zip
```
Behavior:
- API sets `expiresAt` when export status becomes `ready`.
- After expiry (`ZIP_TTL_HOURS`), both status/download endpoints return `410` (`export expired` preferred flow).
- API periodically cleans expired ZIPs under `data/exports/*` and removes in-memory export records.

ZIP contents:
- `stickers/<seq>.png` for done items
- `manifest.json` with `packId`, `exportId`, `createdAt`, and totals (`done/failed/total`)

Generated sticker outputs are written to:
- `data/outputs/<packId>/<seq>.png`

## Notes

- API stores pack/upload/job metadata in memory (lost on API restart).
- Worker reports per-item status via internal callback endpoint using `INTERNAL_TOKEN`.
- Worker export callback contract remains `status` (`ready`/`failed`) + optional `outputPath`.
- Output assets are exposed by API static route under `/data/*`.

## Frontend Phase 3

`apps/mobile-web` now includes a mobile-friendly Vue 3 wizard for:
- Step 1 upload reference image
- Step 2 configure count (`8/16/24/32/40`) and generate seq rows
- Step 3 start generation and track live progress (SSE with 3s polling fallback)
- Step 4 retry single item, create export ZIP, poll export every 2s, download when ready

### Run frontend

```bash
# Optional: override API URL (default is http://localhost:8787)
set VITE_API_BASE_URL=http://localhost:8787

# Start dev server
npm --workspace apps/mobile-web run dev
```

### Build check

```bash
npm.cmd --workspace apps/mobile-web run build
```

### Quick test flow

1. Upload any PNG/JPG on Step 1.
2. Select sticker count and click `Generate seq rows` on Step 2.
3. Click `Start generation` on Step 3 and watch progress/status updates.
4. In Step 4, retry a `done` or `failed` item; if you click retry too quickly, expect `429` with `retryAfterMs`.
5. Click `Create export zip`, wait for `ready`, then click `Download ZIP` before TTL.
6. After TTL passes, status/download should return `410`.

### Smoke helper (curl)

```bash
# 1) Upload
curl -X POST "http://localhost:8787/api/v1/uploads/reference" -F "file=@./example.png"

# 2) Create pack + generate
curl -X POST "http://localhost:8787/api/v1/packs" -H "content-type: application/json" -d "{\"items\":[{\"seq\":1,\"assetId\":\"<assetId>\"}]}"
curl -X POST "http://localhost:8787/api/v1/packs/<packId>/generate"

# 3) Retry item (may return 429 if backoff window is active)
curl -X POST "http://localhost:8787/api/v1/packs/<packId>/items/1/retry"

# 4) Export + poll + download before TTL
curl -X POST "http://localhost:8787/api/v1/packs/<packId>/export"
curl "http://localhost:8787/api/v1/exports/<exportId>"
curl -L "http://localhost:8787/api/v1/exports/<exportId>/download" -o stickers.zip
```


