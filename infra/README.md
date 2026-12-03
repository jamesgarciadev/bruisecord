# infra

Local dev infrastructure (docker-compose): Postgres 17, Redis 7, MinIO (S3).
Ports: 5432 / 6379 / 9000-9001.

Note: the running dev database is a SHARED postgres container on host `postgres` — role `voice` (password `voice`, plain LOGIN) owns database `voice`. Never grant SUPERUSER or create roles/extensions there without James; use trusted extensions only.
