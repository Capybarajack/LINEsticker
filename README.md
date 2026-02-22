# LINE Sticker Generator (Phase 1)

Monorepo services:
- Frontend shell: `apps/mobile-web`
- API: `services/api` (in-memory packs/uploads + BullMQ enqueue + SSE)
- Worker: `services/worker` (rembg + resize to LINE dimensions)
- Background removal service: `services/rembg-service` (real `rembg.remove()`)

Phase 1 intentionally keeps **no-login** and **no-database** mode. API state is in memory and files are stored locally under `data/`.

## Run (Dev)

1. Create env file:
   - `cp .env.example .env` (or copy manually on Windows)
2. Start everything with Docker Compose:
   - `docker compose -f docker-compose.dev.yml up --build`

Compose starts:
- `redis` (BullMQ broker)
- `rembg-service` (`http://localhost:8008`)
- `api` (`http://localhost:8787`)
- `worker` (background processor)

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

Generated sticker outputs are written to:
- `data/outputs/<packId>/<seq>.png`

## Notes

- API stores pack/upload/job metadata in memory (lost on API restart).
- Worker reports per-item status via internal callback endpoint using `INTERNAL_TOKEN`.
- Output assets are exposed by API static route under `/data/*`.
