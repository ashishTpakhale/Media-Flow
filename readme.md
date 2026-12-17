# MediaFlow

MediaFlow is a video publishing application built with React and Node.js. Creators upload a video, follow its processing progress, preview the result privately and choose who can watch it. Viewers can search public videos and channels, browse feeds, subscribe, like videos and participate in threaded discussions.

The API and media worker run as separate processes. PostgreSQL records what should happen to each video, Redis coordinates background work, and S3-compatible storage holds the media. A worker can restart without requiring the creator to submit the upload again.

## Architecture

```mermaid
flowchart LR
    UI[React client] -->|REST and authorized HLS| API[Express API]
    UI -->|Presigned PUT| Raw[(Private upload storage)]
    API -->|Fallback upload and verification| Raw
    API <-->|Users, videos, jobs and cleanup| DB[(PostgreSQL)]
    API -->|Reconcile and enqueue| Queue[BullMQ on Redis]
    Queue --> Worker[Node.js worker]
    Raw -->|Sealed input| Worker
    Worker <-->|Lease and publication| DB
    Worker --> Tools[FFprobe and FFmpeg]
    Tools -->|Playlists, segments and thumbnails| Media[(Private media storage)]
    Media --> API
    Worker -->|Redis Pub/Sub| API
    API -->|Socket.IO| UI
```

| Area | Implementation |
| --- | --- |
| Browser | React, Vite, Tailwind CSS, React Router, hls.js and Socket.IO |
| API | Express, JWT authentication, bcrypt, Prisma and the AWS SDK for S3 |
| Data and discovery | PostgreSQL full-text search, trigram matching, channel subscriptions, watch history and ranked recommendations |
| Background processing | BullMQ, Redis, FFprobe, FFmpeg and HLS |
| Operations | Docker Compose for local services, Prometheus metrics, Winston logs and Node's test runner |

## Code guide

| Start here | What to follow |
| --- | --- |
| [Upload controllers](BACKEND/modules/video/controllers) | Session creation, direct and fallback transfers, completion and retries |
| [Dispatch and recovery](BACKEND/queues/processingDispatcher.js) | How the API repairs a missing queue entry after a Redis outage |
| [Processing leases](BACKEND/queues/processingJobs.js) | How a worker proves it still owns the current attempt before publishing |
| [Media pipeline](BACKEND/queues/workerMedia.js) | Input integrity checks, FFmpeg arguments and playlist validation |
| [Access policy](BACKEND/modules/video/videoAccess.js) | The difference between sharing a link and appearing in discovery |
| [Browser workflows](FRONTEND/src/page) | Upload, playback, channel management, feeds and search |

## From upload to playback

1. The API creates a private video and an owner-bound upload session. The browser can send a single file directly to storage using a short-lived signed URL or stream it through the fallback API. The maximum input size is 5 GiB. Supported containers include MP4, MOV, WebM, MKV and AVI. Media must also pass decoding and resource checks.
2. Completion verifies the uploaded object and seals a separate processing input. One PostgreSQL transaction records the state transition and processing instruction. The dispatcher can recover missing Redis jobs from this record.
3. A worker claims a renewable lease, downloads the input and checks its size and available checksum. FFmpeg generates 360p and 720p H.264 renditions with AAC when audio is present. Each attempt uses a separate output prefix.
4. The worker validates playlists and assets, then conditionally publishes the playback reference under the current lease. A retry or cancellation invalidates obsolete attempts. Processing preserves the creator's visibility choice.
5. The browser uses Socket.IO notifications and refreshes authoritative status from the API. Playback requests for playlists, segments and protected thumbnails pass through access checks. Storage cleanup runs asynchronously after cancellation, replacement or deletion.

| Visibility | Playback | Discovery |
| --- | --- | --- |
| Private | Owner only | Excluded |
| Unlisted | Anyone with the direct link | Excluded |
| Public | Everyone | Eligible once ready and published |

Access is checked again on subsequent media requests. Active storage reads have a 15-second deadline. Previously downloaded or buffered bytes can still play. Public profile images use a separate bucket.

## Run locally

Install Node.js 24 with npm, Docker with Compose, and FFmpeg with ffprobe, libx264 and AAC support. Run the commands below from a local checkout. The backend setup uses PowerShell.

```powershell
git clone --branch fix/production-readiness https://github.com/ashishTpakhale/Media-Flow.git
Set-Location Media-Flow/BACKEND
npm ci
Copy-Item .env.example .env
```

Edit **BACKEND/.env** before starting services. Use new local credentials and keep the file private.

- Set POSTGRES_PASSWORD and replace the password in DATABASE_URL with its URL-encoded value. Match the configured database, user and port.
- Set REDIS_PASSWORD, S3_ACCESS_KEY and S3_SECRET_KEY. Use a distinct random JWT_SECRET of at least 32 bytes. Generate a secret with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`.
- Use CLIENT_URL=http://localhost:5173 and BACKEND_URL=http://localhost:8000. Keep S3_ENDPOINT reachable from the browser and both backend processes. Keep all three bucket names distinct.
- Set FFMPEG_PATH and FFPROBE_PATH to the corresponding executables if they are outside PATH. Start with one worker and the default resource limits.

Start the local services, initialize bucket permissions and apply the migrations from **BACKEND**.

```powershell
docker compose up -d --wait postgres redis minio
docker compose run --rm minio-setup
npx prisma generate
npx prisma migrate deploy
npm start
```

In a second terminal, run `npm run start:worker` from **BACKEND**. In a third terminal, run the following from **FRONTEND**.

```powershell
npm ci
Copy-Item .env.example .env
npm run dev -- --host localhost --port 5173 --strictPort
```

Set VITE_BASE_URL to the API origin without an /api suffix. Open [MediaFlow](http://localhost:5173), create an account and upload a short video. Wait for [API readiness](http://localhost:8000/ready) and [worker readiness](http://localhost:3001/ready) before sending traffic. A successful /live response only confirms the process is running. Stop the application processes before running `docker compose down` from BACKEND to preserve local volumes.

## Verification

| Directory | Command | Coverage |
| --- | --- | --- |
| BACKEND | `npm test` | Unit checks with outbound sockets disabled |
| BACKEND | `node --test --test-concurrency=1 test/integration/*.test.js` | Configured database, storage, API, worker and browser scenarios |
| FRONTEND | `npm test` | Session handling and processing status |
| FRONTEND | `npm run lint` | ESLint |
| FRONTEND | `npm run build` | Optimized Vite build |

Use dedicated disposable loopback services for integration tests. The suite creates and drops databases, manipulates queue state and exercises deletion. Apply migrations to the fixture database first. Install PostgreSQL client tools including psql and grant the fixture role permission to create databases.

- Supply MEDIAFLOW_TEST_POSTGRES_URL, MEDIAFLOW_TEST_REDIS_URL and MEDIAFLOW_TEST_S3_ENDPOINT with explicit loopback addresses and ports. Set MEDIAFLOW_TEST_S3_ACCESS_KEY and MEDIAFLOW_TEST_S3_SECRET_KEY, plus the three S3 bucket variables used by the application.
- Provide absolute paths in MEDIAFLOW_TEST_FFMPEG_PATH, MEDIAFLOW_TEST_FFPROBE_PATH and MEDIAFLOW_TEST_VIDEO_FILE for a small valid MP4.
- For browser checks, set MEDIAFLOW_TEST_BROWSER_ORIGIN to http://127.0.0.1:5173 and allow that origin in the fixture storage CORS settings. Keep the port free. Point MEDIAFLOW_TEST_PLAYWRIGHT_MODULE at a local Playwright Core installation and MEDIAFLOW_TEST_CHROME_PATH at a compatible Chromium executable.
- Inspect the test runner's skip count. Infrastructure-dependent checks can skip when their configuration is absent.

## Security, reliability and deployment

Authentication limits use Redis across API replicas. Uploads validate ownership, content and size. Remote thumbnail imports and unfinished chunked uploads are disabled. Processing uses at-least-once delivery, deterministic job identities and conditional database writes. Manual retries create new generations. Durable cleanup instructions retain the information needed to retry partial storage failures.

Before exposing the application, configure TLS, explicit browser origins, trusted proxy hops, WebSocket forwarding, managed secrets, database pool budgets and authenticated Redis with persistence and no eviction. Verify anonymous access is denied for raw and processed media. Configure upload CORS, multipart cleanup and version retention with the chosen storage provider. Set METRICS_TOKEN to enable authenticated /metrics endpoints. Supervise the API and worker separately and use /live for liveness and /ready for traffic admission.

Budget temporary storage for both source and output files per concurrent attempt. The default worker accepts up to four hours of media and allows 8 GiB of generated output per attempt. Verify runtime image provenance, CPU and memory limits, shutdown deadlines, backups and restoration in the target environment. Native Safari HLS and cross-origin cookie behavior require browser-specific qualification. Passwords are limited to 72 UTF-8 bytes. Older accounts with longer passwords may need support-assisted recovery. The application has no self-service password recovery flow. Cleanup records remain available for late-write reconciliation and require capacity monitoring.

See [Backend operations](BACKEND/Operations.md) for migration, recovery, retention and rollback procedures.

## Author

[Ashish Pakhale](https://github.com/ashishTpakhale)
