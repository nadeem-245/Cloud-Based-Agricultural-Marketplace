# HarvestLink — AWS Deployment & BIS505 Faculty Demonstration Guide

## 1. Architecture Overview (What You Used on AWS)

```text
Browser (HTTPS / HTTP)
   │
   ▼
AWS VPC + Security Group (Inbound: 80/443 public, 22 your IP only; 3000 private)
   │
   ▼
Amazon EC2 (Ubuntu 24.04 LTS, t2.micro / t3.micro — IaaS Compute)
   ├── Nginx / Caddy Reverse Proxy (Gzip, HTTPS TLS, X-Real-IP, SSE streaming)
   ├── systemd Service (harvestlink.service — isolated non-root OS user, auto-restart)
   ├── Node.js 24 Server (server.js + s3.js — zero npm dependencies)
   │     ├── Amazon EBS (gp3 volume) → SQLite 3 (WAL mode) for transactional data
   │     └── Amazon S3 (via EC2 IAM Role + IMDSv2 SigV4) → Product images + daily DB backups
   └── Cron Job (deploy/backup-to-s3.sh) → Daily online SQLite .backup to S3
```

---

## 2. Step-by-Step AWS Deployment (Windows + VS Code + Git)

### Step 1: Create an Amazon S3 Bucket (Object Storage)
1. Open the **AWS Management Console** and switch region to **Asia Pacific (Mumbai) `ap-south-1`** (closest to Karnataka/India for lowest latency).
2. Go to **S3 → Create bucket**.
3. Name it globally uniquely (e.g., `harvestlink-media-<yourname>`), keep **Block all public access** enabled (your Node server fetches/uploads securely via signed SigV4 requests), and click **Create bucket**.

### Step 2: Create an IAM Role for EC2 (Zero Hardcoded Keys)
1. Go to **IAM → Roles → Create role**.
2. Trusted entity: **AWS service → EC2**.
3. Attach a custom inline policy granting `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject`, and `s3:ListBucket` on `arn:aws:s3:::harvestlink-media-<yourname>` and `arn:aws:s3:::harvestlink-media-<yourname>/*`.
4. Name the role `HarvestLinkEC2S3Role` and save.

### Step 3: Launch an Amazon EC2 Instance
1. Go to **EC2 → Launch instance**.
2. Name: `harvestlink-prod`.
3. AMI: **Ubuntu Server 24.04 LTS (HVM)**.
4. Instance type: **`t3.micro`** or **`t2.micro`** (Free Tier eligible).
5. Key pair: Create/download `.pem` key (save to `C:\Users\<You>\.ssh\harvestlink.pem`).
6. Network / Security Group:
   * Allow **SSH (22)** from **My IP** only.
   * Allow **HTTP (80)** and **HTTPS (443)** from **Anywhere (0.0.0.0/0)**.
   * Do **NOT** open port `3000` publicly.
7. Advanced details → **IAM instance profile**: select `HarvestLinkEC2S3Role`.
8. Click **Launch instance**.

### Step 4: Connect from Windows PowerShell & Install Node.js 24 + Nginx
In Windows PowerShell:
```powershell
ssh -i "$env:USERPROFILE\.ssh\harvestlink.pem" ubuntu@<YOUR_EC2_PUBLIC_IP>
```

On the EC2 Ubuntu shell:
```bash
sudo apt update && sudo apt install -y curl git nginx sqlite3 awscli
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs
node -v   # Confirm v24.x
```

### Step 5: Deploy HarvestLink & Configure systemd + S3
```bash
sudo useradd --system --home /var/lib/harvestlink --shell /usr/sbin/nologin harvestlink
sudo mkdir -p /opt/harvestlink /var/lib/harvestlink
sudo git clone https://github.com/nadeem-245/cloud-based-agricultural-marketplace.git /opt/harvestlink
sudo chown -R harvestlink:harvestlink /opt/harvestlink /var/lib/harvestlink

# Configure S3 + AWS environment variables
sudo tee /etc/harvestlink.env >/dev/null <<'EOF'
AWS_REGION=ap-south-1
S3_BUCKET=harvestlink-media-<yourname>
APP_ORIGIN=http://<YOUR_EC2_PUBLIC_IP>
EOF
# (Replace APP_ORIGIN with https://your-domain.com once HTTPS is configured)

sudo cp /opt/harvestlink/deploy/harvestlink.service /etc/systemd/system/harvestlink.service
sudo systemctl daemon-reload
sudo systemctl enable --now harvestlink
curl http://127.0.0.1:3000/api/health
```

### Step 6: Configure Nginx Reverse Proxy (and Optional HTTPS)
```bash
sudo cp /opt/harvestlink/deploy/nginx-harvestlink.conf /etc/nginx/sites-available/harvestlink
sudo sed -i 's/your-domain.example/_/g' /etc/nginx/sites-available/harvestlink
sudo ln -sf /etc/nginx/sites-available/harvestlink /etc/nginx/sites-enabled/harvestlink
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx
```
*(If you connect a custom domain later, run `sudo apt install -y certbot python3-certbot-nginx && sudo certbot --nginx -d your-domain.com` and update `APP_ORIGIN=https://your-domain.com` in `/etc/harvestlink.env`.)*

### Step 7: Create Your First Admin & Enable Daily S3 Backups
1. Open `http://<YOUR_EC2_PUBLIC_IP>` in your browser, register your account, and complete the profile.
2. Promote your account on EC2:
```bash
sudo -u harvestlink DATA_DIR=/var/lib/harvestlink node /opt/harvestlink/server.js --make-admin your-email@example.com
```
3. Add a daily cron backup to S3 (`sudo crontab -e`):
```cron
0 2 * * * BACKUP_BUCKET=s3://harvestlink-media-<yourname>/backups /opt/harvestlink/deploy/backup-to-s3.sh >> /var/log/harvestlink-backup.log 2>&1
```

---

## 3. Live Faculty Demonstration Script (5–7 Minutes)

1. **Architecture & Live Health Check (1 min):** Open `/api/health` in the browser to show live JSON status (`status: "ok"`, `storageMode: "s3"`, `db: "sqlite-wal"`).
2. **Marketplace & Fair-Price Governance (1.5 min):** Sign in as **Admin**, open **Cloud status** to show live EC2 compute, memory, SQLite WAL size, S3 bucket, SSE streams, and security controls. Then open **Price guidelines** and set a cap (e.g., Tomato ₹50/kg).
3. **Farmer Workflow + S3 Image Upload (1.5 min):** Sign in as **Farmer**, create a listing with a photo (uploaded directly to **Amazon S3**), test trying to save a price above ₹50/kg (blocked by server & UI), then save a valid price.
4. **Buyer Checkout, Pickup Slot & Real-Time SSE (1.5 min):** Sign in as **Buyer**, add produce to basket, pick a date + time slot (`Evening (4–7 PM)`), and place order. Show the **Notifications** unread badge updating instantly via **SSE** without page reload.
5. **Cancellation/Rejection & Transactional Stock Restoration (1 min):** Demonstrate rejecting/cancelling an order with a reason and show stock restoring automatically in a SQLite transaction.

---

## 4. BIS505 Cloud Computing Syllabus Mapping (For Viva Questions)

| BIS505 Module | Syllabus Concept | How HarvestLink Demonstrates It |
| --- | --- | --- |
| **Module 1: Cloud Infrastructure** | IaaS, AWS services, cloud storage diversity, SLA & UX | Deployed on AWS **EC2 (IaaS)** + **EBS** block storage (SQLite) + **S3** object storage (images/backups) in `ap-south-1` for low-latency UX. |
| **Module 2: Application Paradigms** | Cloud architectural styles, workflows, state machines | Client-server web architecture with a strict **order state machine** (`Pending → Accepted → Ready for pickup → Completed`, or `Cancelled`/`Rejected` with idempotent stock rollback). |
| **Module 3: Resource Virtualization** | Virtual machines, OS/security isolation | Runs inside an isolated **AWS EC2 Nitro/KVM VM** with `systemd` OS-level sandboxing (`ProtectSystem=strict`, `NoNewPrivileges=true`, non-root user). |
| **Module 4: Resource Management** | Dynamic thresholds, efficient resource utilization | Replaced 4-second full polling with push-based **Server-Sent Events (SSE)**, Nginx gzip compression, and low-stock dynamic thresholds. |
| **Module 5: Cloud Security & AWS EC2** | Cloud security risks, IAM, OS/VM security, EC2 | **VPC Security Groups** (least-privilege ports), **EC2 IAM Role via IMDSv2** (no hardcoded AWS keys), `scrypt` password hashing, `HttpOnly` cookies, CSRF/Origin checks, proxy-aware rate limiting, and CSP headers. |
