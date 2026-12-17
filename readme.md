# MediaFlow

## Project overview

MediaFlow is a video publishing application built with React and Node.js. Creators upload a video, follow its processing progress, preview the result privately and choose who can watch it. Viewers can search public videos and channels, browse feeds, subscribe, like videos and participate in threaded discussions.

The API and media worker run as separate processes. PostgreSQL records what should happen to each video, Redis coordinates background work, and S3-compatible storage holds the media. A worker can restart without requiring the creator to submit the upload again.

## Key features

- Direct-to-storage video uploads with an API fallback and input verification.
- Background transcoding with adaptive HLS playback and real-time processing updates.
- Private, unlisted and public videos with access-controlled playback.
- Video management, thumbnails, cancellation, retries and durable asset cleanup.
- Search, discovery feeds, watch history, subscriptions, likes and comments.

## Technology stack

| Layer | Technologies |
| --- | --- |
| Frontend | React, Vite, Tailwind CSS, React Router and hls.js |
| API | Node.js, Express, JWT, bcrypt and Socket.IO |
| Data | PostgreSQL, Prisma and Redis |
| Media | BullMQ, FFmpeg, FFprobe and S3-compatible storage |
| Operations | Docker Compose, Prometheus and Winston |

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

## Video upload, processing and playback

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

## Project structure

| Path | Responsibility |
| --- | --- |
| [FRONTEND/src](FRONTEND/src) | Browser interface and video player |
| [BACKEND/modules](BACKEND/modules) | API routes and application logic |
| [BACKEND/queues](BACKEND/queues) | Processing, recovery and cleanup |
| [BACKEND/prisma](BACKEND/prisma) | Database schema and migrations |
| [BACKEND/test](BACKEND/test) | Automated backend verification |

## Prerequisites and installation

Install Node.js 24 with npm, Docker with Compose, and FFmpeg with ffprobe, libx264 and AAC support. Run the commands below from a local checkout. The backend setup uses PowerShell.

```powershell
git clone https://github.com/ashishTpakhale/Media-Flow.git
Set-Location Media-Flow/BACKEND
npm ci
Copy-Item .env.example .env
```

### Environment configuration

Edit **BACKEND/.env** before starting services. Use new local credentials and keep the file private.

- Set POSTGRES_PASSWORD and replace the password in DATABASE_URL with its URL-encoded value. Match the configured database, user and port.
- Set REDIS_PASSWORD, S3_ACCESS_KEY and S3_SECRET_KEY. Use a distinct random JWT_SECRET of at least 32 bytes. Generate a secret with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`.
- Use CLIENT_URL=http://localhost:5173 and BACKEND_URL=http://localhost:8000. Keep S3_ENDPOINT reachable from the browser and both backend processes. Keep all three bucket names distinct.
- Set FFMPEG_PATH and FFPROBE_PATH to the corresponding executables if they are outside PATH. Start with one worker and the default resource limits.

## Running locally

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

## Testing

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

## Deployment prerequisites and documentation

Before deployment, configure HTTPS, trusted proxies, WebSocket forwarding, strong secrets, authenticated Redis with persistence, private media buckets and storage CORS. Size worker CPU, memory and temporary disk for the configured concurrency. Native Safari playback, production storage settings and host-level shutdown require environment-specific qualification. Self-service password recovery is currently unavailable.

See [Backend operations](BACKEND/Operations.md) for migration, recovery, retention and rollback procedures.

## Author

[Ashish Pakhale](https://github.com/ashishTpakhale)
