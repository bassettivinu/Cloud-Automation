# Cloud Automation

Cloud Automation is a full-stack deployment platform with:

- A React + Vite frontend in `cloud-deploy-frontend`
- A Node.js + Express backend in `cloud-deploy-backend`
- A MySQL database for users, projects, deployments, logs, and OTP/account flows
- AWS integrations for EC2, S3, and SSM driven deployments

## Project Structure

```text
cloud-deploy-backend/
cloud-deploy-frontend/
```

## Fresh Machine Setup

This guide is written for a user starting on a new laptop or desktop with nothing installed yet.

Install these first:

- Git
- Node.js 18 or later
- npm
- MySQL 8 or later
- A code editor such as VS Code

Optional, depending on features you want to use:

- AWS credentials with access to EC2, S3, and SSM
- GitHub OAuth app credentials for GitHub repository import
- SMTP credentials for email OTP and password reset flows

## Install Required Tools

### Install Git

Check whether Git is already installed:

```bash
git --version
```

If Git is missing, install it:

- Windows: install Git from [git-scm.com](https://git-scm.com/download/win)
- macOS: install Xcode Command Line Tools or Git from [git-scm.com](https://git-scm.com/download/mac)
- Ubuntu/Debian:

```bash
sudo apt update
sudo apt install -y git
```

### Install Node.js and npm

Check whether Node.js and npm are already installed:

```bash
node -v
npm -v
```

If they are missing, install the current Node.js LTS release from [nodejs.org](https://nodejs.org/).

For Ubuntu/Debian:

```bash
sudo apt update
sudo apt install -y nodejs npm
```

After installing, verify:

```bash
node -v
npm -v
```

### Install MySQL

Check whether MySQL is already installed:

```bash
mysql --version
```

If it is missing:

- Windows: install MySQL Community Server from [mysql.com](https://dev.mysql.com/downloads/mysql/)
- macOS: install MySQL Community Server or use Homebrew
- Ubuntu/Debian:

```bash
sudo apt update
sudo apt install -y mysql-server
sudo systemctl enable mysql
sudo systemctl start mysql
```

After installing, verify:

```bash
mysql --version
```

If needed, secure the installation:

```bash
sudo mysql_secure_installation
```

## Quick Start

### 1. Clone the repository

```bash
git clone https://github.com/VedhaChava/Cloud-Automation.git
cd Cloud-Automation
```

### 2. Install frontend dependencies

```bash
cd cloud-deploy-frontend
npm install
cd ..
```

### 3. Install backend dependencies

```bash
cd cloud-deploy-backend
npm install
cd ..
```

### 4. Create the database

Start MySQL first, then create the database:

For Ubuntu/Debian:

```bash
sudo systemctl start mysql
```

Then open MySQL:

```bash
mysql -u root -p
```

Create the database:

```sql
CREATE DATABASE IF NOT EXISTS deploy_app
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_0900_ai_ci;
```

Then exit MySQL:

```sql
EXIT;
```

Important:

- The backend is designed to create and update the required tables automatically on startup.
- That means the easiest setup is: create the empty database, configure `.env`, then start the backend once.

The live app currently uses these tables:

- `users`
- `projects`
- `deployments`
- `deployment_logs`
- `user_actions`
- `pending_registrations`
- `account_delete_verifications`
- `github_connections`

Do not share dumps of `github_connections` publicly because it may contain GitHub access tokens.

### 5. Create the backend `.env`

Create `cloud-deploy-backend/.env` with values like these:

```env
PORT=5000
SESSION_SECRET=replace_with_a_long_random_secret

DB_HOST=localhost
DB_USER=root
DB_PASSWORD=your_mysql_password
DB_NAME=deploy_app

AWS_REGION=us-east-2
ARTIFACT_BUCKET=your-s3-bucket-name
LAUNCH_TEMPLATE_ID=lt-xxxxxxxxxxxxxxxxx
DEPLOY_INSTANCE_PORT=80

SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=your-email@example.com
SMTP_PASS=your-smtp-password
SMTP_FROM=your-email@example.com

OTP_EXPIRES_MINUTES=10
PASSWORD_RESET_DAILY_LIMIT=3
OTP_VERIFY_ATTEMPT_LIMIT=5

ADMIN_USERNAME=admin
ADMIN_EMAIL=admin@example.com
ADMIN_PASSWORD=Admin@12345
ADMIN_FIRST_NAME=Platform
ADMIN_LAST_NAME=Admin

GITHUB_CLIENT_ID=your_github_oauth_client_id
GITHUB_CLIENT_SECRET=your_github_oauth_client_secret
GITHUB_REDIRECT_URI=http://localhost:5000/api/github/callback
```

Notes:

- `SESSION_SECRET` must be set to a strong value or the backend will not start.
- `GITHUB_*` values are only needed if you want GitHub import/login flows.
- `SMTP_*` values are only needed for email OTP and password reset delivery.
- `ARTIFACT_BUCKET` and `LAUNCH_TEMPLATE_ID` are required for AWS deployment workflows.

### 6. Start the backend

```bash
cd cloud-deploy-backend
node server.js
```

The backend runs on:

```text
http://localhost:5000
```

On first startup, it will connect to MySQL and create or update the schema automatically.

### 7. Start the frontend

Open a second terminal:

```bash
cd cloud-deploy-frontend
npm run dev
```

The Vite frontend is configured to run on port `80`.

Important:

- On many laptops and desktops, port `80` may require administrator privileges or may already be occupied.
- For simpler local development, change `cloud-deploy-frontend/vite.config.js` to use port `5173`.

Example:

```js
import { defineConfig } from 'vite'

export default defineConfig({
  server: {
    port: 5173,
    host: true,
  },
})
```

Then open the frontend in your browser at:

```text
http://localhost:5173
```

## How Database Setup Works

This project does not require you to write the tables manually if you use the normal startup flow.

The easiest path is:

1. Create the empty `deploy_app` database.
2. Put the correct DB settings in `cloud-deploy-backend/.env`.
3. Start the backend with `node server.js`.
4. Let the backend create the schema automatically.

## Optional: Schema-Only Backup Command

If you already have a working MySQL instance and want a schema export:

```bash
mysqldump -h localhost -u root -p --no-data deploy_app > deploy_app_schema.sql
```

To restore that schema on another machine:

```bash
mysql -h localhost -u root -p -e "CREATE DATABASE IF NOT EXISTS deploy_app CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;"
mysql -h localhost -u root -p deploy_app < deploy_app_schema.sql
```

## Common Setup Notes

- Backend default port: `5000`
- Frontend default port: `80`
- Frontend API base URL uses `/api`
- MySQL database name used in production: `deploy_app`
- For easier local development, you can change the frontend port to `5173`

## Recommended Production Checklist

- Change all default admin credentials
- Use a strong `SESSION_SECRET`
- Do not commit `.env` files
- Do not commit database dumps with real user data
- Do not commit SMTP passwords, GitHub tokens, or AWS secrets

## Troubleshooting

### Backend fails with `SESSION_SECRET must be set`

Set a real `SESSION_SECRET` in `cloud-deploy-backend/.env`.

### Backend cannot connect to MySQL

Check:

- MySQL is running
- `DB_HOST`, `DB_USER`, `DB_PASSWORD`, and `DB_NAME` are correct
- The `deploy_app` database exists
- Your MySQL user has permission to access `deploy_app`

### Frontend loads but API calls fail

Check:

- The backend is running on port `5000`
- Your local frontend setup is routing `/api` requests to the backend
- Any reverse proxy or deployment layer forwards `/api` correctly
- If port `80` fails locally, switch Vite to port `5173`

## Security Note

This project handles user accounts, email OTPs, deployment history, and GitHub integrations. Keep secrets out of the repository and rotate any credential that was ever shared in screenshots, chat, or committed files.
