# Phase 0 Verification Checklist

## Required files
- [x] Monorepo root (`package.json`, `.env.example`, `.gitignore`)
- [x] `docker-compose.dev.yml`
- [x] API service scaffold
- [x] Worker service scaffold
- [x] rembg service scaffold
- [x] README quickstart

## Runtime checks (manual)
- [ ] `docker compose -f docker-compose.dev.yml config` passes
- [ ] API `/health` returns 200
- [ ] API `/ready` returns 200
- [ ] rembg `/health` returns 200
- [ ] rembg `/ready` returns 200

## Risks noted
- rembg `/remove-bg` currently placeholder (501)
- Worker does not yet process pack jobs
- readiness checks are shallow in Phase 0
