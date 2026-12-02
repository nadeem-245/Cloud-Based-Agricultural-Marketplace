# HarvestLink — Cloud-Based Agricultural Marketplace

HarvestLink is a zero-dependency Node.js 24 agricultural marketplace built for direct farmer-to-buyer commerce and designed for deployment on **Amazon Web Services (AWS EC2 + Amazon S3 + IAM + EBS + VPC Security Groups)**.

## Run Locally

Requires **Node.js 24+**.

```bash
npm run demo
```

Open `http://127.0.0.1:3000`. Local demo accounts (created only on an empty database, never in production):

| Role | Email | Password |
| --- | --- | --- |
| Buyer | `buyer@harvestlink.test` | `HarvestDemo123!` |
| Farmer | `farmer@harvestlink.test` | `HarvestDemo123!` |
| Admin | `admin@harvestlink.test` | `HarvestDemo123!` |

Run the automated test suite:

```bash
npm test
```

## Key Features & Cloud Optimizations

* **Zero-dependency Amazon S3 Object Storage (`s3.js`):** Uses AWS Signature Version 4 and EC2 IMDSv2 IAM Role credentials to store product images in Amazon S3 when `S3_BUCKET` is configured, with seamless fallback to EC2 EBS local storage.
* **Real-Time Updates via Server-Sent Events (`/api/events`):** Replaces 4-second polling with push-based SSE updates and visibility-aware fallback.
* **Admin Cloud Telemetry (`/api/cloud-status` & Cloud status tab):** Displays live EC2 compute, Node runtime, memory, SQLite WAL database size, S3/EBS storage backend, active SSE streams, and security posture.
* **Production Hardening:** Proxy-aware rate limiting (`TRUST_PROXY=1`), `GET /api/health`, graceful `SIGTERM`/`SIGINT` SQLite WAL shutdown, CSP/HSTS headers, `scrypt` password hashing, HTTP-only cookies, and orphaned image cleanup.
* **Marketplace Workflow:** Catalogue-backed listings, admin fair-price limits, low-stock alerts, unread notification badges, pickup time slots, buyer cancellation reasons, farmer rejection reasons, and in-profile password change.

## AWS Deployment & Faculty Demo Guide

See [`FACULTY_DEMO_AND_AWS_GUIDE.md`](./FACULTY_DEMO_AND_AWS_GUIDE.md) for the complete click-by-click AWS deployment walkthrough (Windows/Git/EC2/S3/IAM/Nginx), live demo script, and **BIS505 Cloud Computing** syllabus mapping.
