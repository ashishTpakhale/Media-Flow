# Backend operations

## Local and deployed startup

Use a maintained Node.js 24 runtime, the committed package lock, PostgreSQL 15 or a compatible supported release, Redis 7.4, an S3-compatible object store and FFmpeg/ffprobe with H.264 and AAC support. Pin and verify binaries or runtime image digests for the target architecture. The Compose file pins the locally verified database and Redis images and the existing MinIO mirror images. The mirror is for local verification. A production image requires independent provenance and vulnerability review.

From BACKEND, install with npm ci, supply environment settings using .env.example, provision three distinct buckets, then run npx prisma migrate deploy, npm start and npm run start:worker in separate supervised processes. Set DATABASE_URL connection_limit and pool_timeout according to the shared database budget and replica count. Each API or worker process uses one Prisma pool. Apply migrations from a single controlled release job.

Use explicit HTTPS client origins and set TRUST_PROXY_HOPS only when the API is reachable exclusively through the configured number of trusted proxies. The proxy must replace forwarded headers and support WebSocket upgrade and the HTTP upload deadlines. Keep the API and frontend same-site for native HLS cookies. Redis should use authentication, verified TLS for remote connections, persistence and noeviction. Keep raw and processed buckets private. Allow the service account the required bucket health, object, listing and multipart permissions. Use separate credentials for the application and infrastructure administration.

## Health, shutdown and resources

GET /live and /health report process liveness. GET /ready verifies database, Redis, bucket availability and required media tools. A 503 readiness result should remove the instance from routing while allowing recovery. Worker health serves on WORKER_PORT. Metrics on either process require METRICS_TOKEN in a bearer header and are disabled when the token is absent. Existing optional API metric pushes use GRAFANA_PUSH_URL, with HTTPS required in production.

On SIGINT or SIGTERM the API stops accepting requests and awaits reconciliation and cleanup before releasing clients. The worker stops accepting new jobs and drains active attempts. Near its shutdown deadline it aborts remaining media work, and expired database leases allow recovery after forced termination. Configure the supervisor grace period longer than SHUTDOWN_TIMEOUT_MS. Use an isolated temporary filesystem, with capacity for concurrent input files (up to 5 GiB each) and configured MAX_TRANSCODE_OUTPUT_BYTES. Set the worker CPU/memory limits, WORKER_CONCURRENCY and FFMPEG_THREADS jointly. Resource limits are per process, so account for replicas. Monitor free disk and remove abandoned local scratch directories only after confirming no worker owns them.

## Recovery and retention

PostgreSQL is the durable processing and deletion ledger. Queue reconciliation re-enqueues eligible missing jobs and handles expired leases. QUEUE_HISTORY_HOURS controls the age at which completed or failed queue entries can be removed after durable terminal state is confirmed. Never use flushall, queue obliteration or age-only pruning on a live system. Cleanup tombstones and processing metadata are retained to recheck late object writes; monitor growth and use a separately verified archival procedure before deleting them. Failed or pending cleanup records remain retryable. Redis persistence improves recovery time but database reconciliation remains necessary.

## Migration and restoration

Before release, record the deployed Git revision, migration checksums, infrastructure image digests and configuration version. Pause uploads and worker intake, drain in-flight work, run the committed prisma/preflight.sql against the target database and resolve any reported blockers before migration. Use pg_dump and pg_restore from the same major PostgreSQL version as the source and target server. Capture a PostgreSQL custom-format backup with pg_dump -Fc to encrypted protected storage, and record bucket versions or take a consistent object-storage backup. Preserve Redis persistence if available. Verify the backup by restoring to a separate disposable database using createdb and pg_restore --exit-on-error --no-owner --dbname=<disposable-db> <backup-file>. Restore raw, processed and profile objects to isolated buckets and verify references and playback against the restored environment.

Apply forward migrations with npx prisma migrate deploy. Start API and worker using the intended configuration and check readiness, protected playback, upload and queue recovery before opening ingress. On failure stop ingress and workers, retain logs and database state, and assess whether the previous application version is compatible with the migrated schema. Roll back the application only when compatible. For incompatible migrations restore the coordinated database and object snapshot to a new environment, verify it, then switch traffic. A restore can discard writes after the backup, so obtain explicit authorization before any production restoration. Keep migration files immutable and use forward corrective migrations for recoverable defects.

## Free-tier portfolio configuration

Use a free-only cloud account with no paid subscription, upgrades or metered add-ons. Free-tier mode controls application usage and does not control provider invoices. Use persistent, fixed-capacity storage on the VM, with separate filesystems or quotas for media and processing scratch space. Qualify the selected S3-compatible storage implementation against the existing upload, checksum, conditional-write, playback and cleanup tests before exposing it.

Set FREE_TIER_MODE=true in the API and worker environments to enable the small portfolio profile. Set VITE_FREE_TIER_MODE=true when building the frontend to show the matching upload limit. General API requests are limited to 600 per IP per 15 minutes and upload endpoint requests to 120 per IP per hour. Redis enforces additional 24-hour quotas shared by API processes.

| Operation | Per account or IP | Entire application |
| --- | ---: | ---: |
| Registration attempts | 3 | 20 |
| Login attempts | 60 | 1,000 |
| New upload attempts | 2 | 10 |
| Fallback transfer and completion attempts | 8 | 40 |
| Manual processing retries | 2 | 10 |
| Profile updates | 3 | 30 |
| Thumbnail replacements | 3 | 30 |
| Media requests | 1,500 per IP | 6,000 |

Media requests also have a per-IP limit of 180 per minute. Existing authentication rate limits still apply. Excess requests return 429 with Retry-After. Quotas fail closed if Redis is unavailable.

New videos are limited to 100 MiB. The database permits at most five video records per account and 30 across the application, including cancelled and failed records until deletion. The worker accepts at most five minutes of video, with one concurrent job, one FFmpeg thread, 256 MiB of generated output, a ten-minute encode deadline and a fifteen-minute overall processing deadline. Existing lower resource settings are respected. Upload verification is limited to two concurrent temporary jobs per API process.

For a 200 GB free block-volume allowance, size persistent media storage around 40 GiB and processing scratch storage around 10 GiB, with separate space for the OS, database, Redis and backups. Verify the actual provider allocation and enforce these filesystem capacities before launch. Restrict public ingress to HTTPS, limit simultaneous connections, disable request-body logging and monitor storage, traffic and resource consumption. Preserve cleanup obligations when capacity is reached. A full media filesystem should reject further writes while leaving the OS and database operational. The deployment owner must verify the provider account remains free-only.
