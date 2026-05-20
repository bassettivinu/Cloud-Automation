require("dotenv").config();

const express = require("express");
const session = require("express-session");
const mysql = require("mysql2/promise");
const bcrypt = require("bcrypt");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const axios = require("axios");
const nodemailer = require("nodemailer");
const { deriveDeploymentProgress } = require("./deploymentProgress");

const { S3Client, PutObjectCommand } = require("@aws-sdk/client-s3");
const {
  EC2Client,
  RunInstancesCommand,
  DescribeInstancesCommand,
  TerminateInstancesCommand,
  StartInstancesCommand,
  StopInstancesCommand,
} = require("@aws-sdk/client-ec2");
const {
  SSMClient,
  DescribeInstanceInformationCommand,
  SendCommandCommand,
  ListCommandInvocationsCommand,
} = require("@aws-sdk/client-ssm");

const app = express();
const PORT = process.env.PORT || 5000;
const SESSION_SECRET = process.env.SESSION_SECRET;

if (!SESSION_SECRET || SESSION_SECRET === "change_me") {
  throw new Error("SESSION_SECRET must be set to a strong non-default value.");
}

const AWS_REGION = process.env.AWS_REGION || "us-east-2";
const ARTIFACT_BUCKET = process.env.ARTIFACT_BUCKET || "";
const LAUNCH_TEMPLATE_ID = process.env.LAUNCH_TEMPLATE_ID || "";
const DEPLOY_INSTANCE_PORT = Number(process.env.DEPLOY_INSTANCE_PORT || 80);
const AWS_POLL_INTERVAL_MS = Number(process.env.AWS_POLL_INTERVAL_MS || 10000);
const AWS_SSM_ONLINE_ATTEMPTS = Number(process.env.AWS_SSM_ONLINE_ATTEMPTS || 30);
const AWS_SSM_COMMAND_ATTEMPTS = Number(process.env.AWS_SSM_COMMAND_ATTEMPTS || 60);
const AWS_PUBLIC_IP_ATTEMPTS = Number(process.env.AWS_PUBLIC_IP_ATTEMPTS || 30);

const s3Client = new S3Client({ region: AWS_REGION });
const ec2Client = new EC2Client({ region: AWS_REGION });
const ssmClient = new SSMClient({ region: AWS_REGION });

app.set("trust proxy", 1);
app.use(express.json());

app.use(
  session({
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: "lax",
      secure: "auto",
      maxAge: 1000 * 60 * 60 * 12,
    },
  })
);

const pool = mysql.createPool({
  host: process.env.DB_HOST || "localhost",
  user: process.env.DB_USER || "root",
  password: process.env.DB_PASSWORD || "",
  database: process.env.DB_NAME || "cloud_deploy",
  waitForConnections: true,
  connectionLimit: 10,
});

let schema = {
  table: "users",
  cols: new Set(),
  passwordCol: "password_hash",
  hasLegacyPassword: false,
  hasFirst: false,
  hasLast: false,
  hasEmail: false,
  hasRole: false,
  hasLockedAt: false,
  hasPasswordResetAt: false,
  hasResetOtpHash: false,
  hasResetOtpExpiresAt: false,
  hasResetOtpAttemptCount: false,
  hasResetRequestCount: false,
  hasResetRequestWindowStart: false,
  projectHasZipSha256: false,
};

const SMTP_HOST = process.env.SMTP_HOST || "";
const SMTP_PORT = Number(process.env.SMTP_PORT || 587);
const SMTP_SECURE = String(process.env.SMTP_SECURE || "false").toLowerCase() === "true";
const SMTP_USER = process.env.SMTP_USER || "";
const SMTP_PASS = process.env.SMTP_PASS || "";
const SMTP_FROM = process.env.SMTP_FROM || SMTP_USER;
const OTP_EXPIRES_MINUTES = Number(process.env.OTP_EXPIRES_MINUTES || 10);
const PASSWORD_RESET_DAILY_LIMIT = Number(process.env.PASSWORD_RESET_DAILY_LIMIT || 3);
const OTP_VERIFY_ATTEMPT_LIMIT = Number(process.env.OTP_VERIFY_ATTEMPT_LIMIT || 5);
const ADMIN_BOOTSTRAP_USERNAME = process.env.ADMIN_USERNAME || "admin";
const ADMIN_BOOTSTRAP_EMAIL = process.env.ADMIN_EMAIL || "admin@clouddeploy.local";
const ADMIN_BOOTSTRAP_PASSWORD = process.env.ADMIN_PASSWORD || "Admin@12345";
const ADMIN_BOOTSTRAP_FIRST_NAME = process.env.ADMIN_FIRST_NAME || "Platform";
const ADMIN_BOOTSTRAP_LAST_NAME = process.env.ADMIN_LAST_NAME || "Admin";

const mailTransport =
  SMTP_HOST && SMTP_USER && SMTP_PASS
    ? nodemailer.createTransport({
        host: SMTP_HOST,
        port: SMTP_PORT,
        secure: SMTP_SECURE,
        auth: {
          user: SMTP_USER,
          pass: SMTP_PASS,
        },
      })
    : null;

async function ensureSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id INT AUTO_INCREMENT PRIMARY KEY,
      username VARCHAR(100) UNIQUE NOT NULL,
      first_name VARCHAR(100) NULL,
      last_name VARCHAR(100) NULL,
      email VARCHAR(255) NULL,
      role ENUM('user','admin') NOT NULL DEFAULT 'user',
      locked_at DATETIME NULL,
      password_hash VARCHAR(255) NOT NULL,
      password_reset_at DATETIME NULL,
      reset_otp_hash VARCHAR(255) NULL,
      reset_otp_expires_at DATETIME NULL,
      reset_otp_attempt_count INT NOT NULL DEFAULT 0,
      reset_request_count INT NOT NULL DEFAULT 0,
      reset_request_window_start DATETIME NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  const [cols] = await pool.query("SHOW COLUMNS FROM users");
  schema.cols = new Set(cols.map((c) => c.Field));
  schema.hasLegacyPassword = schema.cols.has("password");

  if (schema.cols.has("password_hash")) schema.passwordCol = "password_hash";
  else if (schema.hasLegacyPassword) {
    await pool.query("ALTER TABLE users ADD COLUMN password_hash VARCHAR(255) NULL");
    schema.passwordCol = "password_hash";
    schema.cols.add("password_hash");
  } else {
    await pool.query("ALTER TABLE users ADD COLUMN password_hash VARCHAR(255) NOT NULL");
    schema.passwordCol = "password_hash";
    schema.cols.add("password_hash");
  }

  if (!schema.cols.has("first_name")) {
    await pool.query("ALTER TABLE users ADD COLUMN first_name VARCHAR(100) NULL");
    schema.cols.add("first_name");
  }

  if (!schema.cols.has("last_name")) {
    await pool.query("ALTER TABLE users ADD COLUMN last_name VARCHAR(100) NULL");
    schema.cols.add("last_name");
  }

  if (!schema.cols.has("email")) {
    await pool.query("ALTER TABLE users ADD COLUMN email VARCHAR(255) NULL");
    schema.cols.add("email");
  }

  if (!schema.cols.has("role")) {
    await pool.query("ALTER TABLE users ADD COLUMN role ENUM('user','admin') NOT NULL DEFAULT 'user'");
    schema.cols.add("role");
  }

  if (!schema.cols.has("locked_at")) {
    await pool.query("ALTER TABLE users ADD COLUMN locked_at DATETIME NULL");
    schema.cols.add("locked_at");
  }

  if (!schema.cols.has("password_reset_at")) {
    await pool.query("ALTER TABLE users ADD COLUMN password_reset_at DATETIME NULL");
    schema.cols.add("password_reset_at");
  }

  if (!schema.cols.has("created_at")) {
    await pool.query("ALTER TABLE users ADD COLUMN created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP");
    schema.cols.add("created_at");
  }

  if (!schema.cols.has("reset_otp_hash")) {
    await pool.query("ALTER TABLE users ADD COLUMN reset_otp_hash VARCHAR(255) NULL");
    schema.cols.add("reset_otp_hash");
  }

  if (!schema.cols.has("reset_otp_expires_at")) {
    await pool.query("ALTER TABLE users ADD COLUMN reset_otp_expires_at DATETIME NULL");
    schema.cols.add("reset_otp_expires_at");
  }

  if (!schema.cols.has("reset_otp_attempt_count")) {
    await pool.query("ALTER TABLE users ADD COLUMN reset_otp_attempt_count INT NOT NULL DEFAULT 0");
    schema.cols.add("reset_otp_attempt_count");
  }

  if (!schema.cols.has("reset_request_count")) {
    await pool.query("ALTER TABLE users ADD COLUMN reset_request_count INT NOT NULL DEFAULT 0");
    schema.cols.add("reset_request_count");
  }

  if (!schema.cols.has("reset_request_window_start")) {
    await pool.query("ALTER TABLE users ADD COLUMN reset_request_window_start DATETIME NULL");
    schema.cols.add("reset_request_window_start");
  }

  const [emailIndexes] = await pool.query("SHOW INDEX FROM users WHERE Column_name = 'email'");
  const hasUniqueEmailIndex = emailIndexes.some((idx) => idx.Non_unique === 0);
  if (!hasUniqueEmailIndex) {
    await pool.query("ALTER TABLE users ADD UNIQUE INDEX users_email_unique_idx (email)");
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS projects (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      project_name VARCHAR(150) NOT NULL,
      source_type ENUM('zip','github') NOT NULL,
      repo_full_name VARCHAR(255) NULL,
      default_branch VARCHAR(100) NULL,
      zip_file_name VARCHAR(255) NULL,
      stored_file_name VARCHAR(255) NULL,
      file_size_bytes BIGINT NULL,
      zip_sha256 CHAR(64) NULL,
      upload_path VARCHAR(500) NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_projects_user_id (user_id),
      CONSTRAINT fk_projects_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  const [projectCols] = await pool.query("SHOW COLUMNS FROM projects");
  const projectColSet = new Set(projectCols.map((c) => c.Field));

  if (!projectColSet.has("zip_sha256")) {
    await pool.query("ALTER TABLE projects ADD COLUMN zip_sha256 CHAR(64) NULL AFTER zip_file_name");
    projectColSet.add("zip_sha256");
  }

  if (!projectColSet.has("stored_file_name")) {
    await pool.query("ALTER TABLE projects ADD COLUMN stored_file_name VARCHAR(255) NULL AFTER zip_file_name");
    projectColSet.add("stored_file_name");
  }

  if (!projectColSet.has("file_size_bytes")) {
    await pool.query("ALTER TABLE projects ADD COLUMN file_size_bytes BIGINT NULL AFTER stored_file_name");
    projectColSet.add("file_size_bytes");
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS deployments (
      id INT AUTO_INCREMENT PRIMARY KEY,
      project_id INT NOT NULL,
      status VARCHAR(50) NOT NULL DEFAULT 'queued',
      source_version VARCHAR(255) NULL,
      build_provider VARCHAR(100) NULL,
      build_job_id VARCHAR(255) NULL,
      instance_id VARCHAR(100) NULL,
      public_ip VARCHAR(100) NULL,
      app_url VARCHAR(500) NULL,
      error_message TEXT NULL,
      started_at DATETIME NULL,
      finished_at DATETIME NULL,
      instance_started_at DATETIME NULL,
      instance_stopped_at DATETIME NULL,
      instance_terminated_at DATETIME NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_deployments_project_id (project_id),
      CONSTRAINT fk_deployments_project FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    )
  `);

  const [deploymentCols] = await pool.query("SHOW COLUMNS FROM deployments");
  const deploymentColSet = new Set(deploymentCols.map((c) => c.Field));
  const statusColumn = deploymentCols.find((c) => c.Field === "status");
  const deploymentColumnDefinitions = [
    ["source_version", "ALTER TABLE deployments ADD COLUMN source_version VARCHAR(255) NULL AFTER status"],
    ["build_provider", "ALTER TABLE deployments ADD COLUMN build_provider VARCHAR(100) NULL AFTER source_version"],
    ["build_job_id", "ALTER TABLE deployments ADD COLUMN build_job_id VARCHAR(255) NULL AFTER build_provider"],
    ["instance_id", "ALTER TABLE deployments ADD COLUMN instance_id VARCHAR(100) NULL AFTER build_job_id"],
    ["public_ip", "ALTER TABLE deployments ADD COLUMN public_ip VARCHAR(100) NULL AFTER instance_id"],
    ["app_url", "ALTER TABLE deployments ADD COLUMN app_url VARCHAR(500) NULL AFTER public_ip"],
    ["error_message", "ALTER TABLE deployments ADD COLUMN error_message TEXT NULL AFTER app_url"],
    ["started_at", "ALTER TABLE deployments ADD COLUMN started_at DATETIME NULL AFTER error_message"],
    ["finished_at", "ALTER TABLE deployments ADD COLUMN finished_at DATETIME NULL AFTER started_at"],
    ["instance_started_at", "ALTER TABLE deployments ADD COLUMN instance_started_at DATETIME NULL AFTER finished_at"],
    ["instance_stopped_at", "ALTER TABLE deployments ADD COLUMN instance_stopped_at DATETIME NULL AFTER instance_started_at"],
    ["instance_terminated_at", "ALTER TABLE deployments ADD COLUMN instance_terminated_at DATETIME NULL AFTER instance_stopped_at"],
  ];

  for (const [columnName, alterSql] of deploymentColumnDefinitions) {
    if (!deploymentColSet.has(columnName)) {
      await pool.query(alterSql);
      deploymentColSet.add(columnName);
    }
  }

  // Older databases used an ENUM that does not include "terminated".
  // Normalize to VARCHAR so lifecycle updates remain forward-compatible.
  if (statusColumn && /^enum\(/i.test(String(statusColumn.Type || ""))) {
    const normalizedType = String(statusColumn.Type || "").toLowerCase();
    if (!normalizedType.includes("'terminated'")) {
      await pool.query(
        "ALTER TABLE deployments MODIFY COLUMN status VARCHAR(50) NOT NULL DEFAULT 'queued'"
      );
    }
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS deployment_logs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      deployment_id INT NOT NULL,
      stage VARCHAR(100) NOT NULL,
      level VARCHAR(50) NOT NULL DEFAULT 'info',
      message TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      KEY idx_deployment_logs_deployment_id (deployment_id),
      CONSTRAINT fk_deployment_logs_deployment FOREIGN KEY (deployment_id) REFERENCES deployments(id) ON DELETE CASCADE
    )
  `);


  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_actions (
      id INT AUTO_INCREMENT PRIMARY KEY,
      actor_user_id INT NULL,
      target_user_id INT NULL,
      action_type VARCHAR(100) NOT NULL,
      source_type VARCHAR(50) NULL,
      ip_address VARCHAR(100) NULL,
      user_agent VARCHAR(500) NULL,
      details_json LONGTEXT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      KEY idx_user_actions_target_user_id (target_user_id),
      KEY idx_user_actions_actor_user_id (actor_user_id),
      KEY idx_user_actions_action_type (action_type)
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS pending_registrations (
      id INT AUTO_INCREMENT PRIMARY KEY,
      username VARCHAR(100) NOT NULL,
      first_name VARCHAR(100) NULL,
      last_name VARCHAR(100) NULL,
      email VARCHAR(255) NOT NULL,
      password_hash VARCHAR(255) NOT NULL,
      otp_hash VARCHAR(255) NOT NULL,
      otp_expires_at DATETIME NOT NULL,
      otp_attempt_count INT NOT NULL DEFAULT 0,
      request_count INT NOT NULL DEFAULT 0,
      request_window_start DATETIME NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_pending_registrations_email (email),
      KEY idx_pending_registrations_username (username)
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS account_delete_verifications (
      user_id INT NOT NULL PRIMARY KEY,
      otp_hash VARCHAR(255) NOT NULL,
      otp_expires_at DATETIME NOT NULL,
      otp_attempt_count INT NOT NULL DEFAULT 0,
      request_count INT NOT NULL DEFAULT 0,
      request_window_start DATETIME NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      CONSTRAINT fk_account_delete_verifications_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  const [projectUniqueIndexes] = await pool.query(
    "SHOW INDEX FROM projects WHERE Key_name = 'uniq_projects_user_zip_sha'"
  );
  const [projectLookupIndexes] = await pool.query(
    "SHOW INDEX FROM projects WHERE Key_name = 'idx_projects_user_zip_sha'"
  );
  const [duplicateZipRows] = await pool.query(
    `SELECT user_id, source_type, zip_sha256
     FROM projects
     WHERE zip_sha256 IS NOT NULL
     GROUP BY user_id, source_type, zip_sha256
     HAVING COUNT(*) > 1
     LIMIT 1`
  );

  if (!projectUniqueIndexes.length && !duplicateZipRows.length) {
    await pool.query(
      "ALTER TABLE projects ADD UNIQUE INDEX uniq_projects_user_zip_sha (user_id, source_type, zip_sha256)"
    );
  } else if (!projectLookupIndexes.length && duplicateZipRows.length) {
    await pool.query(
      "ALTER TABLE projects ADD INDEX idx_projects_user_zip_sha (user_id, source_type, zip_sha256)"
    );
  }

  schema.hasFirst = schema.cols.has("first_name");
  schema.hasLast = schema.cols.has("last_name");
  schema.hasEmail = schema.cols.has("email");
  schema.hasRole = schema.cols.has("role");
  schema.hasLockedAt = schema.cols.has("locked_at");
  schema.hasPasswordResetAt = schema.cols.has("password_reset_at");
  schema.hasResetOtpHash = schema.cols.has("reset_otp_hash");
  schema.hasResetOtpExpiresAt = schema.cols.has("reset_otp_expires_at");
  schema.hasResetOtpAttemptCount = schema.cols.has("reset_otp_attempt_count");
  schema.hasResetRequestCount = schema.cols.has("reset_request_count");
  schema.hasResetRequestWindowStart = schema.cols.has("reset_request_window_start");
  schema.projectHasZipSha256 = projectColSet.has("zip_sha256");
}

function requireAuth(req, res, next) {
  if (!req.session.user) return res.status(401).json({ message: "Not logged in" });
  next();
}

function requireAdmin(req, res, next) {
  if (!req.session.user) {
    return res.status(401).json({ message: "Not logged in" });
  }

  if (req.session.user.role !== "admin") {
    return res.status(403).json({ message: "Admin access is required." });
  }

  next();
}

const uploadDir = path.join(__dirname, "uploads");
const githubDownloadDir = path.join(uploadDir, "github");
fs.mkdirSync(uploadDir, { recursive: true });
fs.mkdirSync(githubDownloadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (_, __, cb) => cb(null, uploadDir),
  filename: (_, file, cb) => {
    const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_");
    cb(null, `${Date.now()}_${safe}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (_, file, cb) => {
    const ok = file.originalname.toLowerCase().endsWith(".zip");
    cb(ok ? null : new Error("Only .zip files are allowed"), ok);
  },
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeFileName(name) {
  return String(name || "app.zip").replace(/[^a-zA-Z0-9._-]/g, "_");
}

function getProjectNameFromZip(filename) {
  return path.basename(filename, path.extname(filename)).slice(0, 150) || "uploaded-project";
}

function getRepoNameFromFullName(repoFullName) {
  return String(repoFullName || "").split("/").pop() || "github-project";
}

function makeS3SourceKey({ userId, deploymentId, originalName }) {
  const safe = safeFileName(originalName);
  return `uploads/user-${userId}/deployment-${deploymentId}/${Date.now()}_${safe}`;
}

function makeAppUrl(publicIp) {
  return DEPLOY_INSTANCE_PORT === 80
    ? `http://${publicIp}`
    : `http://${publicIp}:${DEPLOY_INSTANCE_PORT}`;
}

function hashOtp(otp) {
  return crypto.createHash("sha256").update(String(otp)).digest("hex");
}

function generateOtp() {
  return String(Math.floor(100000 + Math.random() * 900000));
}


function formatMysqlDateTime(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 19).replace("T", " ");
}


function getRequestIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (forwarded) {
    return String(forwarded).split(",")[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || null;
}

function getRequestUserAgent(req) {
  return String(req.headers["user-agent"] || "").slice(0, 500) || null;
}

async function logUserAction({ req, actorUserId = null, targetUserId = null, actionType, sourceType = null, details = null }) {
  try {
    await pool.query(
      `INSERT INTO user_actions
        (actor_user_id, target_user_id, action_type, source_type, ip_address, user_agent, details_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        actorUserId,
        targetUserId,
        actionType,
        sourceType,
        getRequestIp(req),
        getRequestUserAgent(req),
        details ? JSON.stringify(details) : null,
      ]
    );
  } catch (err) {
    console.error("Failed to log user action:", err);
  }
}

function serializeUser(row) {
  return {
    id: row.id,
    username: row.username,
    firstName: row.first_name || "",
    lastName: row.last_name || "",
    email: row.email || "",
    role: row.role || "user",
    lockedAt: row.locked_at || null,
    isLocked: !!row.locked_at,
    createdAt: row.created_at || null,
    passwordResetAt: row.password_reset_at || null,
  };
}

function computeInstanceUptimeSeconds(deployment) {
  const startedAt = deployment?.instance_started_at ? new Date(deployment.instance_started_at) : null;
  if (!startedAt || Number.isNaN(startedAt.getTime())) return null;

  let end = new Date();

  if (deployment?.instance_terminated_at) {
    const terminatedAt = new Date(deployment.instance_terminated_at);
    if (!Number.isNaN(terminatedAt.getTime())) end = terminatedAt;
  } else if (deployment?.instance_stopped_at && deployment?.status === "stopped") {
    const stoppedAt = new Date(deployment.instance_stopped_at);
    if (!Number.isNaN(stoppedAt.getTime())) end = stoppedAt;
  }

  const diff = Math.floor((end.getTime() - startedAt.getTime()) / 1000);
  return diff >= 0 ? diff : null;
}

async function ensureAdminBootstrapAccount() {
  if (!schema.hasRole || !schema.hasEmail) return;

  const [rows] = await pool.query(
    `SELECT id FROM users WHERE role = 'admin' OR username = ? OR email = ? LIMIT 1`,
    [ADMIN_BOOTSTRAP_USERNAME, ADMIN_BOOTSTRAP_EMAIL.toLowerCase()]
  );

  if (rows.length) {
    await pool.query(
      `UPDATE users
       SET role = 'admin'
       WHERE id = ? AND role <> 'admin'`,
      [rows[0].id]
    );
    return;
  }

  const hash = await bcrypt.hash(ADMIN_BOOTSTRAP_PASSWORD, 10);
  const passwordColumns = schema.hasLegacyPassword ? `, password` : "";
  const passwordPlaceholders = schema.hasLegacyPassword ? ", ?" : "";
  const passwordValues = schema.hasLegacyPassword ? [ADMIN_BOOTSTRAP_PASSWORD] : [];
  await pool.query(
    `INSERT INTO users (username, first_name, last_name, email, role, ${schema.passwordCol}${passwordColumns})
     VALUES (?, ?, ?, ?, 'admin', ?${passwordPlaceholders})`,
    [
      ADMIN_BOOTSTRAP_USERNAME,
      ADMIN_BOOTSTRAP_FIRST_NAME,
      ADMIN_BOOTSTRAP_LAST_NAME,
      ADMIN_BOOTSTRAP_EMAIL.toLowerCase(),
      hash,
      ...passwordValues,
    ]
  );

  console.log(`Bootstrap admin account ensured for username: ${ADMIN_BOOTSTRAP_USERNAME}`);
}

async function migrateLegacyPasswords() {
  if (!schema.hasLegacyPassword) return;

  const [rows] = await pool.query(
    `SELECT id, password
     FROM users
     WHERE (password_hash IS NULL OR password_hash = '')
       AND password IS NOT NULL
       AND password <> ''`
  );

  for (const row of rows) {
    const hash = await bcrypt.hash(String(row.password), 10);
    await pool.query(
      `UPDATE users
       SET password_hash = ?
       WHERE id = ?`,
      [hash, row.id]
    );
  }
}

function isSameUtcDay(a, b) {
  return (
    a.getUTCFullYear() === b.getUTCFullYear() &&
    a.getUTCMonth() === b.getUTCMonth() &&
    a.getUTCDate() === b.getUTCDate()
  );
}

const rateLimitStore = new Map();
let rateLimitCleanupCounter = 0;

function createRateLimiter({ windowMs, max, keyFn, message }) {
  return (req, res, next) => {
    const now = Date.now();
    const key = keyFn(req);
    const current = rateLimitStore.get(key);

    if (!current || current.resetAt <= now) {
      rateLimitStore.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }

    if (current.count >= max) {
      return res.status(429).json({ message });
    }

    current.count += 1;

    rateLimitCleanupCounter += 1;
    if (rateLimitCleanupCounter >= 100) {
      rateLimitCleanupCounter = 0;
      for (const [entryKey, entryValue] of rateLimitStore.entries()) {
        if (entryValue.resetAt <= now) rateLimitStore.delete(entryKey);
      }
    }

    next();
  };
}

const loginRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 8,
  keyFn: (req) => `login:${req.ip}:${String(req.body?.username || "").trim().toLowerCase() || "unknown"}`,
  message: "Too many login attempts. Please wait before trying again.",
});

const otpRequestRateLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 6,
  keyFn: (req) => `otp-request:${req.ip}:${String(req.body?.email || req.session?.user?.id || "").trim().toLowerCase() || "unknown"}`,
  message: "Too many OTP requests. Please wait before requesting another code.",
});

const otpVerifyRateLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 10,
  keyFn: (req) => `otp-verify:${req.ip}:${String(req.body?.email || req.session?.user?.id || "").trim().toLowerCase() || "unknown"}`,
  message: "Too many verification attempts. Please wait before trying again.",
});

function isMailConfigured() {
  return !!mailTransport && !!SMTP_FROM;
}

async function sendOtpEmail({ to, otp, subject, headline, intro }) {
  if (!isMailConfigured()) {
    throw new Error("SMTP is not configured on the server.");
  }

  const text = [
    intro,
    `Your OTP is: ${otp}`,
    `This OTP expires in ${OTP_EXPIRES_MINUTES} minute(s).`,
    "If you did not request this, you can ignore this email.",
  ].join("\n");

  const html = `
    <div style="font-family:Arial,sans-serif;line-height:1.6;color:#111827">
      <h2>Cloud Deploy Portal</h2>
      <p>${headline}</p>
      <p>Your OTP is:</p>
      <p style="font-size:28px;font-weight:700;letter-spacing:4px">${otp}</p>
      <p>This OTP expires in ${OTP_EXPIRES_MINUTES} minute(s).</p>
      <p>If you did not request this, you can ignore this email.</p>
    </div>
  `;

  await mailTransport.sendMail({
    from: SMTP_FROM,
    to,
    subject,
    text,
    html,
  });
}

async function sendResetOtpEmail({ to, otp }) {
  return sendOtpEmail({
    to,
    otp,
    subject: "Cloud Deploy Portal password reset OTP",
    headline: "You requested a password reset.",
    intro: "You requested a password reset for Cloud Deploy Portal.",
  });
}

async function sendSignupOtpEmail({ to, otp }) {
  return sendOtpEmail({
    to,
    otp,
    subject: "Cloud Deploy Portal account verification OTP",
    headline: "Verify your new Cloud Deploy Portal account.",
    intro: "You started creating a Cloud Deploy Portal account.",
  });
}

async function sendDeleteOtpEmail({ to, otp }) {
  return sendOtpEmail({
    to,
    otp,
    subject: "Cloud Deploy Portal account deletion OTP",
    headline: "Confirm your Cloud Deploy Portal account deletion.",
    intro: "You requested to delete your Cloud Deploy Portal account.",
  });
}

async function sendLifecycleEmail({ to, subject, headline, lines }) {
  if (!isMailConfigured()) {
    throw new Error("SMTP is not configured on the server.");
  }

  const text = [headline, ...lines].join("\n");
  const html = `
    <div style="font-family:Arial,sans-serif;line-height:1.6;color:#111827">
      <h2>Cloud Deploy Portal</h2>
      <p>${headline}</p>
      ${lines.map((line) => `<p>${line}</p>`).join("")}
    </div>
  `;

  await mailTransport.sendMail({
    from: SMTP_FROM,
    to,
    subject,
    text,
    html,
  });
}

async function sendAccountCreatedEmail({ to, username }) {
  return sendLifecycleEmail({
    to,
    subject: "Cloud Deploy Portal account created",
    headline: "Your Cloud Deploy Portal account is now active.",
    lines: [
      `Username: ${username}`,
      "You can now log in with your verified account.",
    ],
  });
}

async function sendAccountDeletedEmail({ to, username }) {
  return sendLifecycleEmail({
    to,
    subject: "Cloud Deploy Portal account deleted",
    headline: "Your Cloud Deploy Portal account has been deleted.",
    lines: [
      `Username: ${username}`,
      "If you did not authorize this deletion, contact support immediately.",
    ],
  });
}

async function sendAccountDeletedEmail({ to, username }) {
  return sendLifecycleEmail({
    to,
    subject: "Cloud Deploy Portal account deleted",
    headline: "Your Cloud Deploy Portal account has been deleted.",
    lines: [
      `Username: ${username}`,
      "If you did not perform this action, contact support immediately.",
    ],
  });
}

async function streamToFile(stream, filePath) {
  await new Promise((resolve, reject) => {
    const writer = fs.createWriteStream(filePath);
    stream.pipe(writer);
    writer.on("finish", resolve);
    writer.on("error", reject);
    stream.on("error", reject);
  });
}

async function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);

    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

async function fetchGithubRepoMetadata(token, repoFullName) {
  const resp = await axios.get(`https://api.github.com/repos/${repoFullName}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "CloudDeployPortal",
    },
  });
  return resp.data;
}

async function downloadGithubRepoZip({ token, repoFullName, ref, destinationPath }) {
  const resp = await axios.get(
    `https://api.github.com/repos/${repoFullName}/zipball/${encodeURIComponent(ref)}`,
    {
      responseType: "stream",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "CloudDeployPortal",
      },
      maxRedirects: 10,
    }
  );

  await streamToFile(resp.data, destinationPath);
}

async function createZipProject(conn, { userId, file, zipSha256 }) {
  const projectName = getProjectNameFromZip(file.originalname);

  const [result] = await conn.query(
    `INSERT INTO projects
      (user_id, project_name, source_type, zip_file_name, stored_file_name, file_size_bytes, zip_sha256, upload_path)
     VALUES (?, ?, 'zip', ?, ?, ?, ?, ?)`,
    [userId, projectName, file.originalname, file.filename || null, file.size || null, zipSha256 || null, file.path]
  );

  return {
    id: result.insertId,
    projectName,
  };
}

async function findExistingZipDeployment(conn, { userId, zipSha256 }) {
  if (!zipSha256) return null;

  const [rows] = await conn.query(
    `SELECT
        d.id,
        d.status,
        d.created_at,
        d.instance_id,
        d.public_ip,
        d.app_url,
        p.id AS project_id,
        p.project_name,
        p.zip_file_name
     FROM projects p
     JOIN deployments d ON d.project_id = p.id
     WHERE p.user_id = ?
       AND p.source_type = 'zip'
       AND p.zip_sha256 = ?
     ORDER BY d.created_at DESC, d.id DESC
     LIMIT 1`,
    [userId, zipSha256]
  );

  return rows[0] || null;
}

async function createGithubProject(
  conn,
  { userId, repoFullName, defaultBranch, zipFileName, uploadPath }
) {
  const projectName = getRepoNameFromFullName(repoFullName);

  const [result] = await conn.query(
    `INSERT INTO projects
      (user_id, project_name, source_type, repo_full_name, default_branch, zip_file_name, upload_path)
     VALUES (?, ?, 'github', ?, ?, ?, ?)`,
    [userId, projectName, repoFullName, defaultBranch, zipFileName, uploadPath]
  );

  return {
    id: result.insertId,
    projectName,
  };
}

async function createDeployment(conn, { projectId }) {
  const [result] = await conn.query(
    `INSERT INTO deployments
      (project_id, status, started_at)
     VALUES (?, 'queued', NOW())`,
    [projectId]
  );

  return {
    id: result.insertId,
    status: "queued",
  };
}

async function addDeploymentLog(conn, { deploymentId, stage, level = "info", message }) {
  await conn.query(
    `INSERT INTO deployment_logs
      (deployment_id, stage, level, message)
     VALUES (?, ?, ?, ?)`,
    [deploymentId, stage, level, message]
  );
}

async function appendDeploymentLog(deploymentId, stage, message, level = "info") {
  try {
    await pool.query(
      `INSERT INTO deployment_logs
        (deployment_id, stage, level, message)
       VALUES (?, ?, ?, ?)`,
      [deploymentId, stage, level, message]
    );
  } catch (err) {
    const text = String(err?.message || err || "");
    if (text.includes("foreign key constraint fails")) return;
    console.error(`Failed to write deployment log ${deploymentId}:`, err);
  }
}

async function updateDeploymentFields(deploymentId, fields) {
  const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
  if (!entries.length) return;

  const setSql = entries.map(([key]) => `${key} = ?`).join(", ");
  const values = entries.map(([, value]) => value);

  const [result] = await pool.query(
    `UPDATE deployments SET ${setSql} WHERE id = ?`,
    [...values, deploymentId]
  );

  if (!result.affectedRows) {
    throw new Error("Deployment record no longer exists");
  }
}

async function setDeploymentStatus(deploymentId, status, extraFields = {}) {
  await updateDeploymentFields(deploymentId, { status, ...extraFields });
}

function isEc2InstanceMissingError(err) {
  const code = String(err?.code || err?.name || "");
  const message = String(err?.message || "");
  return (
    code === "InvalidInstanceID.NotFound" ||
    message.includes("InvalidInstanceID.NotFound") ||
    message.includes("does not exist")
  );
}

async function describeEc2Instance(instanceId) {
  try {
    const out = await ec2Client.send(
      new DescribeInstancesCommand({ InstanceIds: [instanceId] })
    );

    return out?.Reservations?.[0]?.Instances?.[0] || null;
  } catch (err) {
    if (isEc2InstanceMissingError(err)) return null;
    throw err;
  }
}

async function markDeploymentTerminated(deploymentId, deployment, details = {}) {
  const terminatedAt = deployment?.instance_terminated_at || new Date();

  await updateDeploymentFields(deploymentId, {
    status: "terminated",
    public_ip: null,
    app_url: null,
    error_message: null,
    instance_terminated_at: terminatedAt,
  });

  await appendDeploymentLog(
    deploymentId,
    details.stage || "terminated",
    details.message ||
      `Instance ${deployment?.instance_id || "unknown"} marked as terminated.`,
    details.level || "warn"
  );

  return {
    ...deployment,
    status: "terminated",
    public_ip: null,
    app_url: null,
    error_message: null,
    instance_terminated_at: terminatedAt,
  };
}

async function reconcileDeploymentRuntimeState(deployment) {
  if (!deployment?.id || !deployment?.instance_id) return deployment;
  if (deployment.status === "terminated") return deployment;

  const instance = await describeEc2Instance(deployment.instance_id);
  const stateName = String(instance?.State?.Name || "").toLowerCase();

  if (!instance || stateName === "terminated" || stateName === "shutting-down") {
    return markDeploymentTerminated(deployment.id, deployment, {
      message: `Instance ${deployment.instance_id} no longer exists in EC2. Deployment marked as terminated.`,
    });
  }

  if (stateName === "stopped" && deployment.status !== "stopped") {
    const stoppedAt = deployment.instance_stopped_at || new Date();

    await updateDeploymentFields(deployment.id, {
      status: "stopped",
      public_ip: null,
      app_url: null,
      error_message: null,
      instance_stopped_at: stoppedAt,
    });

    return {
      ...deployment,
      status: "stopped",
      public_ip: null,
      app_url: null,
      error_message: null,
      instance_stopped_at: stoppedAt,
    };
  }

  return deployment;
}

async function reconcileDeploymentCollection(deployments) {
  return Promise.all(
    (deployments || []).map((deployment) => reconcileDeploymentRuntimeState(deployment))
  );
}

async function getAccessibleDeployment(actor, deploymentId) {
  const [rows] = await pool.query(
    `SELECT
        d.id,
        d.project_id,
        d.status,
        d.instance_id,
        d.public_ip,
        d.app_url,
        d.instance_started_at,
        d.instance_stopped_at,
        d.instance_terminated_at,
        p.user_id,
        p.project_name,
        p.zip_file_name,
        p.zip_sha256
     FROM deployments d
     JOIN projects p ON p.id = d.project_id
     WHERE d.id = ?
       AND (? = 'admin' OR p.user_id = ?)
     LIMIT 1`,
    [deploymentId, actor.role || 'user', actor.id]
  );

  return rows[0] || null;
}

async function waitForPublicIp(instanceId, deploymentId) {
  for (let i = 1; i <= AWS_PUBLIC_IP_ATTEMPTS; i += 1) {
    const instance = await describeEc2Instance(instanceId);
    if (!instance) {
      throw new Error(`EC2 instance ${instanceId} no longer exists`);
    }
    const publicIp = instance?.PublicIpAddress;

    if (publicIp) {
      await appendDeploymentLog(deploymentId, "ec2", `Public IP assigned: ${publicIp}`);
      return publicIp;
    }

    await appendDeploymentLog(
      deploymentId,
      "ec2",
      `Waiting for public IP... attempt ${i}/${AWS_PUBLIC_IP_ATTEMPTS}`
    );
    await sleep(AWS_POLL_INTERVAL_MS);
  }

  throw new Error("Timed out waiting for EC2 public IP");
}

async function waitForSsmOnline(instanceId, deploymentId) {
  for (let i = 1; i <= AWS_SSM_ONLINE_ATTEMPTS; i += 1) {
    const out = await ssmClient.send(
      new DescribeInstanceInformationCommand({
        Filters: [{ Key: "InstanceIds", Values: [instanceId] }],
      })
    );

    const status = out?.InstanceInformationList?.[0]?.PingStatus || "Unknown";

    if (status === "Online") {
      await appendDeploymentLog(deploymentId, "ssm", "SSM agent is online");
      return;
    }

    await appendDeploymentLog(
      deploymentId,
      "ssm",
      `Waiting for SSM Online... current status: ${status} (attempt ${i}/${AWS_SSM_ONLINE_ATTEMPTS})`
    );
    await sleep(AWS_POLL_INTERVAL_MS);
  }

  throw new Error("Timed out waiting for SSM to come online");
}

async function sendStaticDeployCommand(instanceId, sourceKey) {
  const deployScript = `
set -euxo pipefail

dnf -y install unzip nginx awscli || true

mkdir -p /opt/clouddeploy
rm -rf /opt/clouddeploy/extracted /opt/clouddeploy/site
mkdir -p /opt/clouddeploy/extracted /opt/clouddeploy/site

aws s3 cp "s3://${ARTIFACT_BUCKET}/${sourceKey}" /opt/clouddeploy/source.zip
unzip -o /opt/clouddeploy/source.zip -d /opt/clouddeploy/extracted

find /opt/clouddeploy/extracted -name '__MACOSX' -type d -prune -exec rm -rf {} + || true
find /opt/clouddeploy/extracted -name '.DS_Store' -type f -delete || true

ROOT_DIR="/opt/clouddeploy/extracted"
CONTENT_DIR="$ROOT_DIR"

if [ ! -f "$CONTENT_DIR/index.html" ] && [ ! -f "$CONTENT_DIR/index.htm" ]; then
  TOP_DIRS=$(find "$ROOT_DIR" -mindepth 1 -maxdepth 1 -type d ! -name '__MACOSX')
  TOP_DIR_COUNT=$(printf "%s\\n" "$TOP_DIRS" | sed '/^$/d' | wc -l | tr -d ' ')
  if [ "$TOP_DIR_COUNT" = "1" ]; then
    CONTENT_DIR=$(printf "%s\\n" "$TOP_DIRS" | head -n 1)
  fi
fi

if [ ! -f "$CONTENT_DIR/index.html" ] && [ ! -f "$CONTENT_DIR/index.htm" ]; then
  HTML_FILE=""
  HTML_FILE=$(find "$CONTENT_DIR" -type f \\( -iname 'index.html' -o -iname 'index.htm' \\) | head -n 1 || true)

  if [ -z "$HTML_FILE" ]; then
    for name in home.html home.htm main.html main.htm default.html default.htm adeptskill_website.html; do
      HTML_FILE=$(find "$CONTENT_DIR" -type f -iname "$name" | head -n 1 || true)
      if [ -n "$HTML_FILE" ]; then
        break
      fi
    done
  fi

  if [ -z "$HTML_FILE" ]; then
    HTML_COUNT=$(find "$CONTENT_DIR" -type f \\( -iname '*.html' -o -iname '*.htm' \\) | wc -l | tr -d ' ')
    if [ "$HTML_COUNT" = "1" ]; then
      HTML_FILE=$(find "$CONTENT_DIR" -type f \\( -iname '*.html' -o -iname '*.htm' \\) | head -n 1 || true)
    fi
  fi

  if [ -n "$HTML_FILE" ]; then
    HTML_DIR=$(dirname "$HTML_FILE")
    HTML_BASE=$(basename "$HTML_FILE")
    CONTENT_DIR="$HTML_DIR"

    if [ "$HTML_BASE" != "index.html" ] && [ "$HTML_BASE" != "index.htm" ]; then
      cp "$HTML_FILE" "$CONTENT_DIR/index.html"
      echo "Created index.html from $HTML_FILE"
    fi
  fi
fi

if [ ! -f "$CONTENT_DIR/index.html" ] && [ ! -f "$CONTENT_DIR/index.htm" ]; then
  echo "No deployable HTML entry file found"
  find "$ROOT_DIR" -maxdepth 3 -type f | sort || true
  exit 1
fi

echo "Using CONTENT_DIR=$CONTENT_DIR"
rm -rf /usr/share/nginx/html/*
cp -r "$CONTENT_DIR"/. /usr/share/nginx/html/
chown -R nginx:nginx /usr/share/nginx/html || true

systemctl enable nginx
nginx -t
systemctl restart nginx
`.trim();

  const out = await ssmClient.send(
    new SendCommandCommand({
      InstanceIds: [instanceId],
      DocumentName: "AWS-RunShellScript",
      Comment: "CloudDeploy static ZIP deployment",
      Parameters: {
        commands: [deployScript],
      },
      CloudWatchOutputConfig: {
        CloudWatchOutputEnabled: true,
      },
    })
  );

  const commandId = out?.Command?.CommandId;
  if (!commandId) {
    throw new Error("Failed to create SSM Run Command");
  }

  return commandId;
}

async function waitForSsmCommand(commandId, deploymentId) {
  for (let i = 1; i <= AWS_SSM_COMMAND_ATTEMPTS; i += 1) {
    const out = await ssmClient.send(
      new ListCommandInvocationsCommand({
        CommandId: commandId,
        Details: true,
      })
    );

    const invocation = out?.CommandInvocations?.[0];
    const status = invocation?.Status || "Pending";

    if (status === "Success") {
      await appendDeploymentLog(
        deploymentId,
        "ssm",
        `Run Command completed successfully: ${commandId}`
      );
      return invocation;
    }

    if (["Cancelled", "Cancelling", "Failed", "TimedOut"].includes(status)) {
      const pluginText = (invocation?.CommandPlugins || [])
        .map((plugin) => {
          const parts = [
            plugin?.Name ? `plugin=${plugin.Name}` : "",
            plugin?.Status ? `status=${plugin.Status}` : "",
            plugin?.ResponseCode !== undefined ? `code=${plugin.ResponseCode}` : "",
            plugin?.Output ? `output=${plugin.Output}` : "",
            plugin?.StandardErrorContent ? `stderr=${plugin.StandardErrorContent}` : "",
          ].filter(Boolean);

          return parts.join(" | ");
        })
        .filter(Boolean)
        .join("\\n\\n");

      throw new Error(pluginText || `SSM Run Command failed with status: ${status}`);
    }

    await appendDeploymentLog(
      deploymentId,
      "ssm",
      `Run Command status: ${status} (attempt ${i}/${AWS_SSM_COMMAND_ATTEMPTS})`
    );
    await sleep(AWS_POLL_INTERVAL_MS);
  }

  throw new Error("Timed out waiting for SSM Run Command");
}

async function terminateInstanceBestEffort(instanceId, deploymentId = null) {
  if (!instanceId) return;

  try {
    await ec2Client.send(
      new TerminateInstancesCommand({
        InstanceIds: [instanceId],
      })
    );

    if (deploymentId) {
      await appendDeploymentLog(
        deploymentId,
        "ec2",
        `Termination requested for instance ${instanceId}`,
        "warn"
      );
    }
  } catch (err) {
    console.error(`Failed to terminate instance ${instanceId}:`, err);
    if (deploymentId) {
      await appendDeploymentLog(
        deploymentId,
        "ec2",
        `Failed to terminate instance ${instanceId}: ${err.message || err}`,
        "warn"
      );
    }
  }
}

async function failDeploymentRecovery(deploymentId, message) {
  await updateDeploymentFields(deploymentId, {
    status: "failed",
    error_message: message,
    finished_at: new Date(),
  });
  await appendDeploymentLog(deploymentId, "error", message, "error");
}

async function resumeStaticDeploymentAfterRestart(deployment) {
  const deploymentId = deployment.id;

  try {
    await appendDeploymentLog(
      deploymentId,
      "orchestrator",
      "Resuming deployment after backend restart"
    );

    if (!deployment.instance_id) {
      await failDeploymentRecovery(
        deploymentId,
        "Deployment was interrupted before the EC2 instance was fully prepared. Please redeploy."
      );
      return;
    }

    let publicIp = deployment.public_ip || null;
    if (!publicIp) {
      publicIp = await waitForPublicIp(deployment.instance_id, deploymentId);
      await updateDeploymentFields(deploymentId, {
        public_ip: publicIp,
      });
    }

    const appUrl = makeAppUrl(publicIp);

    if (!deployment.build_job_id) {
      if (!deployment.source_version) {
        await failDeploymentRecovery(
          deploymentId,
          "Deployment source information is missing after restart. Please redeploy."
        );
        return;
      }

      await waitForSsmOnline(deployment.instance_id, deploymentId);
      await setDeploymentStatus(deploymentId, "deploying");

      const sourceKey = makeS3SourceKey({
        userId: deployment.user_id,
        deploymentId,
        originalName: deployment.source_version,
      });

      const commandId = await sendStaticDeployCommand(deployment.instance_id, sourceKey);

      await updateDeploymentFields(deploymentId, {
        build_job_id: commandId,
      });

      await appendDeploymentLog(deploymentId, "ssm", `Run Command resumed: ${commandId}`);
      await waitForSsmCommand(commandId, deploymentId);
    } else {
      await setDeploymentStatus(deploymentId, "deploying");
      await waitForSsmCommand(deployment.build_job_id, deploymentId);
    }

    await updateDeploymentFields(deploymentId, {
      status: "live",
      app_url: appUrl,
      error_message: null,
      finished_at: new Date(),
      instance_started_at: deployment.instance_started_at || new Date(),
      instance_stopped_at: null,
      instance_terminated_at: null,
    });

    await appendDeploymentLog(deploymentId, "live", `Deployment is live at ${appUrl}`);
  } catch (err) {
    const msg = err?.message || String(err);
    console.error(`Failed to recover deployment ${deploymentId}:`, err);
    await failDeploymentRecovery(deploymentId, msg);
  }
}

async function recoverInProgressDeployments() {
  const [rows] = await pool.query(
    `SELECT
        d.id,
        d.status,
        d.build_provider,
        d.source_version,
        d.build_job_id,
        d.instance_id,
        d.public_ip,
        d.app_url,
        d.instance_started_at,
        p.user_id
     FROM deployments d
     JOIN projects p ON p.id = d.project_id
     WHERE d.status IN ('queued', 'building', 'deploying', 'starting')
       AND d.finished_at IS NULL
       AND d.build_provider = 's3-ec2-ssm'
     ORDER BY d.id ASC`
  );

  for (const deployment of rows) {
    setImmediate(() => {
      resumeStaticDeploymentAfterRestart(deployment).catch((err) => {
        console.error(`Unexpected deployment recovery error for ${deployment.id}:`, err);
      });
    });
  }
}

async function runStaticDeployment({
  deploymentId,
  projectId,
  userId,
  localFilePath,
  originalName,
}) {
  let instanceId = null;

  try {
    if (!ARTIFACT_BUCKET || !LAUNCH_TEMPLATE_ID) {
      throw new Error("Static deployment AWS configuration is incomplete");
    }

    await updateDeploymentFields(deploymentId, {
      build_provider: "s3-ec2-ssm",
      source_version: originalName,
      error_message: null,
    });

    await appendDeploymentLog(
      deploymentId,
      "orchestrator",
      `Starting static deployment automation for ${originalName}`
    );

    await setDeploymentStatus(deploymentId, "building");

    const sourceKey = makeS3SourceKey({
      userId,
      deploymentId,
      originalName,
    });

    await s3Client.send(
      new PutObjectCommand({
        Bucket: ARTIFACT_BUCKET,
        Key: sourceKey,
        Body: fs.createReadStream(localFilePath),
        ContentType: "application/zip",
      })
    );

    await appendDeploymentLog(
      deploymentId,
      "s3",
      `ZIP uploaded to S3: s3://${ARTIFACT_BUCKET}/${sourceKey}`
    );

    const deployTag = `deployment-${deploymentId}-${Date.now()}`;

    const runOut = await ec2Client.send(
      new RunInstancesCommand({
        MinCount: 1,
        MaxCount: 1,
        LaunchTemplate: {
          LaunchTemplateId: LAUNCH_TEMPLATE_ID,
          Version: "$Latest",
        },
        TagSpecifications: [
          {
            ResourceType: "instance",
            Tags: [
              { Key: "Name", Value: `clouddeploy-target-${deployTag}` },
              { Key: "CloudDeployManaged", Value: "true" },
              { Key: "CloudDeployProjectId", Value: String(projectId) },
              { Key: "CloudDeployDeploymentId", Value: String(deploymentId) },
            ],
          },
        ],
      })
    );

    instanceId = runOut?.Instances?.[0]?.InstanceId;
    if (!instanceId) {
      throw new Error("EC2 instance launch did not return an instance ID");
    }

    await updateDeploymentFields(deploymentId, {
      instance_id: instanceId,
      instance_started_at: new Date(),
      instance_stopped_at: null,
      instance_terminated_at: null,
    });
    await appendDeploymentLog(deploymentId, "ec2", `New EC2 instance launched: ${instanceId}`);

    const publicIp = await waitForPublicIp(instanceId, deploymentId);
    const appUrl = makeAppUrl(publicIp);

    await updateDeploymentFields(deploymentId, {
      public_ip: publicIp,
    });

    await waitForSsmOnline(instanceId, deploymentId);

    await setDeploymentStatus(deploymentId, "deploying");

    const commandId = await sendStaticDeployCommand(instanceId, sourceKey);

    await updateDeploymentFields(deploymentId, {
      build_job_id: commandId,
    });

    await appendDeploymentLog(deploymentId, "ssm", `Run Command started: ${commandId}`);

    await waitForSsmCommand(commandId, deploymentId);

    await updateDeploymentFields(deploymentId, {
      status: "live",
      app_url: appUrl,
      finished_at: new Date(),
    });

    await appendDeploymentLog(deploymentId, "live", `Deployment is live at ${appUrl}`);
  } catch (err) {
    const msg = err?.message || String(err);

    if (msg.includes("Deployment record no longer exists")) {
      console.warn(`Deployment ${deploymentId} was deleted while automation was running`);
      return;
    }

    console.error(`Static deployment failed for deployment ${deploymentId}:`, err);

    try {
      await updateDeploymentFields(deploymentId, {
        status: "failed",
        error_message: msg,
        finished_at: new Date(),
      });
      await appendDeploymentLog(deploymentId, "error", msg, "error");
    } catch (dbErr) {
      console.error(`Failed to mark deployment ${deploymentId} as failed:`, dbErr);
    }
  }
}

async function startGithubDeployment({ userId, token, repoFullName, ref }) {
  let conn;
  try {
    const meta = await fetchGithubRepoMetadata(token, repoFullName);
    const branch = ref || meta.default_branch || "main";
    const zipBaseName = `${getRepoNameFromFullName(repoFullName)}-${branch}.zip`;
    const localZipPath = path.join(
      githubDownloadDir,
      `${Date.now()}_${safeFileName(zipBaseName)}`
    );

    await downloadGithubRepoZip({
      token,
      repoFullName,
      ref: branch,
      destinationPath: localZipPath,
    });

    conn = await pool.getConnection();
    await conn.beginTransaction();

    const project = await createGithubProject(conn, {
      userId,
      repoFullName,
      defaultBranch: branch,
      zipFileName: zipBaseName,
      uploadPath: localZipPath,
    });

    const deployment = await createDeployment(conn, {
      projectId: project.id,
    });

    await addDeploymentLog(conn, {
      deploymentId: deployment.id,
      stage: "github",
      level: "info",
      message: `GitHub repo selected: ${repoFullName} @ ${branch}`,
    });

    await addDeploymentLog(conn, {
      deploymentId: deployment.id,
      stage: "queue",
      level: "info",
      message: "Deployment created and marked as queued.",
    });

    await conn.commit();

    setImmediate(() => {
      runStaticDeployment({
        deploymentId: deployment.id,
        projectId: project.id,
        userId,
        localFilePath: localZipPath,
        originalName: zipBaseName,
      }).catch((err) => {
        console.error(`Background GitHub deployment error for ${deployment.id}:`, err);
      });
    });

    return {
      project,
      deployment,
      branch,
      zipFileName: zipBaseName,
    };
  } catch (err) {
    if (conn) {
      try {
        await conn.rollback();
      } catch (rollbackErr) {
        console.error("Rollback failed:", rollbackErr);
      }
    }
    throw err;
  } finally {
    if (conn) conn.release();
  }
}

app.get("/me", async (req, res) => {
  if (!req.session.user) return res.status(401).json({ message: "Not logged in" });

  try {
    const [rows] = await pool.query(
      `SELECT id, username, first_name, last_name, email, role, locked_at, created_at, password_reset_at
       FROM users
       WHERE id = ?
       LIMIT 1`,
      [req.session.user.id]
    );

    if (!rows.length) {
      req.session.destroy(() => {});
      return res.status(401).json({ message: "Not logged in" });
    }

    req.session.user = serializeUser(rows[0]);
    res.json({ user: req.session.user });
  } catch (err) {
    console.error("Fetch current user error:", err);
    res.status(500).json({ message: "Failed to load current user." });
  }
});

app.post("/logout", async (req, res) => {
  const sessionUser = req.session.user || null;

  if (sessionUser) {
    await logUserAction({
      req,
      actorUserId: sessionUser.id,
      targetUserId: sessionUser.id,
      actionType: "logout",
      details: {
        username: sessionUser.username,
      },
    });
  }

  req.session.destroy(() => {
    res.clearCookie("connect.sid");
    res.json({ message: "Logged out" });
  });
});

app.post("/register", otpRequestRateLimiter, async (req, res) => {
  try {
    const { username, email, firstName, lastName, password, confirmPassword } = req.body;

    if (!username || !email || !password) {
      return res.status(400).json({ message: "Username, email, and password required." });
    }

    if (confirmPassword !== undefined && password !== confirmPassword) {
      return res.status(400).json({ message: "Passwords do not match." });
    }

    if (String(password).length < 6) {
      return res.status(400).json({ message: "Password should be at least 6 characters." });
    }

    const normalizedUsername = String(username).trim();
    const normalizedEmail = String(email).trim().toLowerCase();
    if (!normalizedUsername || !normalizedEmail) {
      return res.status(400).json({ message: "Username and email are required." });
    }

    const [existingUsers] = await pool.query(
      `SELECT id, username, email
       FROM users
       WHERE username = ? OR email = ?
       LIMIT 2`,
      [normalizedUsername, normalizedEmail]
    );

    for (const existing of existingUsers) {
      if (existing.username === normalizedUsername) {
        return res.status(400).json({ message: "Unable to create account with the provided credentials." });
      }
      if (String(existing.email || "").toLowerCase() === normalizedEmail) {
        return res.status(400).json({ message: "Unable to create account with the provided credentials." });
      }
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const passwordColumns = schema.hasLegacyPassword ? `, password` : "";
    const passwordPlaceholders = schema.hasLegacyPassword ? ", ?" : "";
    const passwordValues = schema.hasLegacyPassword ? [password] : [];
    const [result] = await pool.query(
      `INSERT INTO users (username, first_name, last_name, email, role, ${schema.passwordCol}${passwordColumns})
       VALUES (?, ?, ?, ?, 'user', ?${passwordPlaceholders})`,
      [
        normalizedUsername,
        firstName || null,
        lastName || null,
        normalizedEmail,
        passwordHash,
        ...passwordValues,
      ]
    );

    await logUserAction({
      req,
      actorUserId: result.insertId,
      targetUserId: result.insertId,
      actionType: "account_create",
      details: {
        email: normalizedEmail,
        username: normalizedUsername,
      },
    });

    return res.json({ message: "Account created successfully." });
  } catch (err) {
    console.error("Register request error:", err);
    return res.status(500).json({ message: err.message || "Failed to create account" });
  }
});

app.post("/login", loginRateLimiter, async (req, res) => {
  try {
    const { username, password } = req.body;

    if (!username || !password) {
      return res.status(400).json({ message: "Username and password required." });
    }

    const [rows] = await pool.query(
      `SELECT
          id,
          username,
          first_name,
          last_name,
          email,
          role,
          locked_at,
          created_at,
          password_reset_at,
          password_hash,
          ${schema.hasLegacyPassword ? "password" : "NULL"} AS legacy_pw
       FROM users
       WHERE username = ?
       LIMIT 1`,
      [username]
    );

    if (!rows.length) {
      return res.status(400).json({ message: "Invalid username or password." });
    }

    const row = rows[0];
    const storedHash = row.password_hash || "";
    const legacyPassword = row.legacy_pw || "";

    let ok = false;
    let needsPasswordMigration = false;

    if (storedHash.startsWith("$2")) {
      ok = await bcrypt.compare(password, storedHash);
    } else if (storedHash) {
      ok = storedHash === password;
      needsPasswordMigration = ok;
    } else if (legacyPassword) {
      ok = legacyPassword === password;
      needsPasswordMigration = ok;
    }

    if (!ok) {
      return res.status(400).json({ message: "Invalid username or password." });
    }

    if (needsPasswordMigration) {
      const migratedHash = await bcrypt.hash(password, 10);
      await pool.query(
        `UPDATE users
         SET password_hash = ?
         WHERE id = ?`,
        [migratedHash, row.id]
      );
    }

    if (row.locked_at) {
      return res.status(403).json({ message: "This user account is locked. Contact the administrator." });
    }

    await new Promise((resolve, reject) => {
      req.session.regenerate((err) => {
        if (err) reject(err);
        else resolve();
      });
    });

    req.session.user = serializeUser(row);

    await logUserAction({
      req,
      actorUserId: row.id,
      targetUserId: row.id,
      actionType: "login",
      details: {
        username: row.username,
      },
    });

    res.json({ message: "Login successful", user: req.session.user });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Server error" });
  }
});

app.post("/forgot-password/request", otpRequestRateLimiter, async (req, res) => {
  try {
    const email = String(req.body?.email || "").trim().toLowerCase();
    if (!email) {
      return res.status(400).json({ message: "Email is required." });
    }

    if (
      !schema.hasEmail ||
      !schema.hasResetOtpHash ||
      !schema.hasResetOtpExpiresAt ||
      !schema.hasResetOtpAttemptCount ||
      !schema.hasResetRequestCount ||
      !schema.hasResetRequestWindowStart
    ) {
      return res.status(500).json({ message: "Password reset is not available." });
    }

    const [rows] = await pool.query(
      `SELECT id, email, reset_request_count, reset_request_window_start
       FROM users
       WHERE email = ?
       LIMIT 1`,
      [email]
    );

    if (!rows.length) {
      return res.json({ message: "If the email exists, an OTP has been sent." });
    }

    const otp = generateOtp();
    const otpHash = hashOtp(otp);
    const now = new Date();
    const expiresAt = new Date(Date.now() + OTP_EXPIRES_MINUTES * 60 * 1000);
    const windowStart = rows[0].reset_request_window_start
      ? new Date(rows[0].reset_request_window_start)
      : null;
    const sameDayWindow =
      windowStart && !Number.isNaN(windowStart.getTime()) && isSameUtcDay(windowStart, now);
    const requestCount = sameDayWindow ? Number(rows[0].reset_request_count || 0) : 0;

    if (requestCount >= PASSWORD_RESET_DAILY_LIMIT) {
      return res.status(429).json({
        message: `Password reset can only be requested ${PASSWORD_RESET_DAILY_LIMIT} times per day.`,
      });
    }

    await pool.query(
      `UPDATE users
       SET reset_otp_hash = ?,
           reset_otp_expires_at = ?,
           reset_otp_attempt_count = 0,
           reset_request_count = ?,
           reset_request_window_start = ?
       WHERE id = ?`,
      [otpHash, expiresAt, requestCount + 1, sameDayWindow ? windowStart : now, rows[0].id]
    );

    await sendResetOtpEmail({ to: rows[0].email, otp });
    return res.json({ message: "OTP sent to your email." });
  } catch (err) {
    console.error("Forgot password request error:", err);
    return res.status(500).json({ message: err.message || "Failed to send OTP email" });
  }
});

app.post("/forgot-password/reset", otpVerifyRateLimiter, async (req, res) => {
  try {
    const email = String(req.body?.email || "").trim().toLowerCase();
    const otp = String(req.body?.otp || "").trim();
    const password = String(req.body?.password || "");
    const confirmPassword = String(req.body?.confirmPassword || "");

    if (!email || !otp || !password) {
      return res.status(400).json({ message: "Email, OTP, and new password are required." });
    }

    if (password !== confirmPassword) {
      return res.status(400).json({ message: "Passwords do not match." });
    }

    if (password.length < 6) {
      return res.status(400).json({ message: "Password should be at least 6 characters." });
    }

    const [rows] = await pool.query(
      `SELECT id, reset_otp_hash, reset_otp_expires_at, reset_otp_attempt_count
       FROM users
       WHERE email = ?
       LIMIT 1`,
      [email]
    );

    if (!rows.length) {
      return res.status(400).json({ message: "Invalid email or OTP." });
    }

    const user = rows[0];
    if (!user.reset_otp_hash || !user.reset_otp_expires_at) {
      return res.status(400).json({ message: "OTP not requested or already used." });
    }

    const attemptCount = Number(user.reset_otp_attempt_count || 0);
    if (attemptCount >= OTP_VERIFY_ATTEMPT_LIMIT) {
      await pool.query(
        `UPDATE users
         SET reset_otp_hash = NULL, reset_otp_expires_at = NULL, reset_otp_attempt_count = 0
         WHERE id = ?`,
        [user.id]
      );
      return res.status(429).json({
        message: "Too many incorrect OTP attempts. Request a new OTP.",
      });
    }

    const expiresAt = new Date(user.reset_otp_expires_at);
    if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() < Date.now()) {
      await pool.query(
        `UPDATE users
         SET reset_otp_hash = NULL, reset_otp_expires_at = NULL, reset_otp_attempt_count = 0
         WHERE id = ?`,
        [user.id]
      );
      return res.status(400).json({ message: "OTP has expired. Request a new one." });
    }

    if (hashOtp(otp) !== user.reset_otp_hash) {
      const nextAttemptCount = attemptCount + 1;
      await pool.query(
        `UPDATE users
         SET reset_otp_attempt_count = ?
         WHERE id = ?`,
        [nextAttemptCount, user.id]
      );

      if (nextAttemptCount >= OTP_VERIFY_ATTEMPT_LIMIT) {
        await pool.query(
          `UPDATE users
           SET reset_otp_hash = NULL, reset_otp_expires_at = NULL, reset_otp_attempt_count = 0
           WHERE id = ?`,
          [user.id]
        );
        return res.status(429).json({
          message: "Too many incorrect OTP attempts. Request a new OTP.",
        });
      }

      return res.status(400).json({ message: "Invalid email or OTP." });
    }

    const hash = await bcrypt.hash(password, 10);
    await pool.query(
      `UPDATE users
       SET ${schema.passwordCol} = ?,
           password_reset_at = NOW(),
           reset_otp_hash = NULL,
           reset_otp_expires_at = NULL,
           reset_otp_attempt_count = 0
       WHERE id = ?`,
      [hash, user.id]
    );

    await logUserAction({
      req,
      actorUserId: user.id,
      targetUserId: user.id,
      actionType: "password_reset",
      details: {
        email,
      },
    });

    return res.json({ message: "Password reset successful. Please login." });
  } catch (err) {
    console.error("Forgot password reset error:", err);
    return res.status(500).json({ message: "Failed to reset password" });
  }
});

app.post("/upload", requireAuth, upload.single("file"), async (req, res) => {
  let conn;

  try {
    if (!req.file) {
      return res.status(400).json({ message: "No ZIP file uploaded." });
    }

    const userId = req.session.user.id;
    const zipSha256 = await computeFileSha256(req.file.path);

    conn = await pool.getConnection();
    await conn.beginTransaction();

    const existingDeployment = await findExistingZipDeployment(conn, {
      userId,
      zipSha256,
    });

    if (existingDeployment) {
      await conn.rollback();
      conn.release();
      conn = null;

      try {
        await fs.promises.unlink(req.file.path);
      } catch (unlinkErr) {
        console.error("Failed to remove duplicate uploaded ZIP:", unlinkErr);
      }

      return res.status(409).json({
        message:
          `This ZIP was already uploaded as deployment #${existingDeployment.id}. ` +
          "Use the existing deployment instead of creating a duplicate.",
        duplicate: true,
        sha256: zipSha256,
        deployment: {
          id: existingDeployment.id,
          status: existingDeployment.status,
          createdAt: existingDeployment.created_at,
          instanceId: existingDeployment.instance_id,
          publicIp: existingDeployment.public_ip,
          appUrl: existingDeployment.app_url,
        },
        project: {
          id: existingDeployment.project_id,
          name: existingDeployment.project_name,
          zipFileName: existingDeployment.zip_file_name,
        },
      });
    }

    const project = await createZipProject(conn, {
      userId,
      file: req.file,
      zipSha256,
    });

    const deployment = await createDeployment(conn, {
      projectId: project.id,
    });

    await addDeploymentLog(conn, {
      deploymentId: deployment.id,
      stage: "upload",
      level: "info",
      message: `ZIP uploaded: ${req.file.originalname}`,
    });

    await addDeploymentLog(conn, {
      deploymentId: deployment.id,
      stage: "queue",
      level: "info",
      message: "Deployment created and marked as queued.",
    });

    await conn.commit();

    setImmediate(() => {
      runStaticDeployment({
        deploymentId: deployment.id,
        projectId: project.id,
        userId,
        localFilePath: req.file.path,
        originalName: req.file.originalname,
      }).catch((err) => {
        console.error(`Background deployment error for ${deployment.id}:`, err);
      });
    });

    await logUserAction({
      req,
      actorUserId: userId,
      targetUserId: userId,
      actionType: "upload",
      sourceType: "zip",
      details: {
        fileName: req.file.originalname,
        storedName: req.file.filename,
        fileSizeBytes: req.file.size,
        sha256: zipSha256,
        deploymentId: deployment.id,
        projectId: project.id,
      },
    });

    return res.json({
      message: "ZIP uploaded successfully! Deployment automation started.",
      file: {
        originalName: req.file.originalname,
        storedName: req.file.filename,
        size: req.file.size,
        sha256: zipSha256,
      },
      project: {
        id: project.id,
        name: project.projectName,
      },
      deployment: {
        id: deployment.id,
        status: deployment.status,
      },
    });
  } catch (err) {
    if (conn) {
      try {
        await conn.rollback();
      } catch (rollbackErr) {
        console.error("Rollback failed:", rollbackErr);
      }
    }

    console.error("Upload error:", err);
    return res.status(500).json({
      message: err.message || "Upload failed.",
    });
  } finally {
    if (conn) conn.release();
  }
});

app.get("/deployments", requireAuth, async (req, res) => {
  try {
    const actor = req.session.user;

    const [rows] = await pool.query(
      `SELECT
          d.id,
          d.project_id,
          d.status,
          d.source_version,
          d.build_provider,
          d.build_job_id,
          d.instance_id,
          d.public_ip,
          d.app_url,
          d.error_message,
          d.started_at,
          d.finished_at,
          d.instance_started_at,
          d.instance_stopped_at,
          d.instance_terminated_at,
          d.created_at,
          d.updated_at,
          p.project_name,
          p.source_type,
          p.repo_full_name,
          p.default_branch,
          p.zip_file_name,
          p.stored_file_name,
          p.file_size_bytes,
          p.zip_sha256,
          p.upload_path,
          p.user_id,
          u.username AS owner_username
       FROM deployments d
       JOIN projects p ON p.id = d.project_id
       JOIN users u ON u.id = p.user_id
       WHERE (? = 'admin' OR p.user_id = ?)
         AND d.status <> 'terminated'
       ORDER BY d.id DESC`,
      [actor.role || 'user', actor.id]
    );

    const deployments = (await reconcileDeploymentCollection(rows)).map((row) => ({
      ...row,
      instance_uptime_seconds: computeInstanceUptimeSeconds(row),
    }));

    res.json({ deployments });
  } catch (err) {
    console.error("Fetch deployments error:", err);
    res.status(500).json({ message: "Failed to fetch deployments." });
  }
});

app.get("/deployments/:id", requireAuth, async (req, res) => {
  try {
    const actor = req.session.user;
    const deploymentId = Number(req.params.id);

    if (!Number.isInteger(deploymentId) || deploymentId <= 0) {
      return res.status(400).json({ message: "Invalid deployment id." });
    }

    const [rows] = await pool.query(
      `SELECT
          d.id,
          d.project_id,
          d.status,
          d.source_version,
          d.build_provider,
          d.build_job_id,
          d.instance_id,
          d.public_ip,
          d.app_url,
          d.error_message,
          d.started_at,
          d.finished_at,
          d.instance_started_at,
          d.instance_stopped_at,
          d.instance_terminated_at,
          d.created_at,
          d.updated_at,
          p.project_name,
          p.source_type,
          p.repo_full_name,
          p.default_branch,
          p.zip_file_name,
          p.stored_file_name,
          p.file_size_bytes,
          p.zip_sha256,
          p.upload_path,
          p.user_id,
          u.username AS owner_username
       FROM deployments d
       JOIN projects p ON p.id = d.project_id
       JOIN users u ON u.id = p.user_id
       WHERE d.id = ?
         AND (? = 'admin' OR p.user_id = ?)
         AND d.status <> 'terminated'
       LIMIT 1`,
      [deploymentId, actor.role || 'user', actor.id]
    );

    if (!rows.length) {
      return res.status(404).json({ message: "Deployment not found." });
    }

    const [logs] = await pool.query(
      `SELECT
          id,
          deployment_id,
          stage,
          level,
          message,
          created_at
       FROM deployment_logs
       WHERE deployment_id = ?
       ORDER BY id ASC`,
      [deploymentId]
    );

    const reconciledDeployment = await reconcileDeploymentRuntimeState(rows[0]);
    const deployment = {
      ...reconciledDeployment,
      instance_uptime_seconds: computeInstanceUptimeSeconds(reconciledDeployment),
    };
    const progress = deriveDeploymentProgress({ deployment, logs });

    res.json({
      deployment,
      progress,
      logs,
    });
  } catch (err) {
    console.error("Fetch deployment detail error:", err);
    res.status(500).json({ message: "Failed to fetch deployment." });
  }
});

app.post("/deployments/:id/start", requireAuth, async (req, res) => {
  try {
    const actor = req.session.user;
    const deploymentId = Number(req.params.id);

    if (!Number.isInteger(deploymentId) || deploymentId <= 0) {
      return res.status(400).json({ message: "Invalid deployment id." });
    }

    const deployment = await getAccessibleDeployment(actor, deploymentId);

    if (!deployment) {
      return res.status(404).json({ message: "Deployment not found." });
    }

    if (!deployment.instance_id) {
      return res.status(400).json({ message: "No instance is attached to this deployment." });
    }

    if (deployment.status === "live") {
      return res.status(400).json({ message: "Instance is already running." });
    }

    await updateDeploymentFields(deploymentId, {
      status: "starting",
      error_message: null,
    });

    await appendDeploymentLog(
      deploymentId,
      "ec2",
      `Start requested for instance ${deployment.instance_id}`
    );

    await ec2Client.send(
      new StartInstancesCommand({
        InstanceIds: [deployment.instance_id],
      })
    );

    const publicIp = await waitForPublicIp(deployment.instance_id, deploymentId);
    const appUrl = makeAppUrl(publicIp);

    await waitForSsmOnline(deployment.instance_id, deploymentId);

    await updateDeploymentFields(deploymentId, {
      status: "live",
      public_ip: publicIp,
      app_url: appUrl,
      error_message: null,
      instance_started_at: new Date(),
      instance_stopped_at: null,
      instance_terminated_at: null,
    });

    await appendDeploymentLog(
      deploymentId,
      "live",
      `Instance started successfully. App is live at ${appUrl}`
    );

    return res.json({
      message: "Instance started successfully.",
      deploymentId,
      instanceId: deployment.instance_id,
      publicIp,
      appUrl,
    });
  } catch (err) {
    console.error("Start instance error:", err);

    try {
      const deploymentId = Number(req.params.id);
      if (Number.isInteger(deploymentId) && deploymentId > 0) {
        const deployment = await getAccessibleDeployment(req.session.user, deploymentId);
        if (deployment && isEc2InstanceMissingError(err)) {
          await markDeploymentTerminated(deploymentId, deployment, {
            message: `Start requested for missing instance ${deployment.instance_id}. Deployment marked as terminated.`,
          });
        } else {
          await updateDeploymentFields(deploymentId, {
            status: "failed",
            error_message: err.message || "Failed to start instance.",
          });
          await appendDeploymentLog(
            deploymentId,
            "error",
            err.message || "Failed to start instance.",
            "error"
          );
        }
      }
    } catch (dbErr) {
      console.error("Failed to update deployment after start failure:", dbErr);
    }

    return res.status(500).json({
      message: err.message || "Failed to start instance.",
    });
  }
});

app.post("/deployments/:id/stop", requireAuth, async (req, res) => {
  try {
    const actor = req.session.user;
    const deploymentId = Number(req.params.id);

    if (!Number.isInteger(deploymentId) || deploymentId <= 0) {
      return res.status(400).json({ message: "Invalid deployment id." });
    }

    const deployment = await getAccessibleDeployment(actor, deploymentId);

    if (!deployment) {
      return res.status(404).json({ message: "Deployment not found." });
    }

    if (!deployment.instance_id) {
      return res.status(400).json({ message: "No instance is attached to this deployment." });
    }

    if (deployment.status === "stopped") {
      return res.status(400).json({ message: "Instance is already stopped." });
    }

    await ec2Client.send(
      new StopInstancesCommand({
        InstanceIds: [deployment.instance_id],
      })
    );

    await updateDeploymentFields(deploymentId, {
      status: "stopped",
      public_ip: null,
      app_url: null,
      error_message: null,
      instance_stopped_at: new Date(),
    });

    await appendDeploymentLog(
      deploymentId,
      "ec2",
      `Stop requested for instance ${deployment.instance_id}`
    );

    await appendDeploymentLog(
      deploymentId,
      "stopped",
      `Instance ${deployment.instance_id} is now marked as stopped`
    );

    return res.json({
      message: "Instance stopped successfully.",
      deploymentId,
      instanceId: deployment.instance_id,
    });
  } catch (err) {
    console.error("Stop instance error:", err);
    try {
      const deploymentId = Number(req.params.id);
      if (Number.isInteger(deploymentId) && deploymentId > 0) {
        const deployment = await getAccessibleDeployment(req.session.user, deploymentId);
        if (deployment && isEc2InstanceMissingError(err)) {
          await markDeploymentTerminated(deploymentId, deployment, {
            message: `Stop requested for missing instance ${deployment.instance_id}. Deployment marked as terminated.`,
          });
          return res.json({
            message: "Instance was already missing in EC2 and has been marked as terminated.",
            deploymentId,
            instanceId: deployment.instance_id,
          });
        }
      }
    } catch (dbErr) {
      console.error("Failed to reconcile deployment after stop failure:", dbErr);
    }
    return res.status(500).json({
      message: err.message || "Failed to stop instance.",
    });
  }
});

app.post("/deployments/:id/terminate", requireAuth, requireAdmin, async (req, res) => {
  try {
    const actor = req.session.user;
    const deploymentId = Number(req.params.id);

    if (!Number.isInteger(deploymentId) || deploymentId <= 0) {
      return res.status(400).json({ message: "Invalid deployment id." });
    }

    const deployment = await getAccessibleDeployment(actor, deploymentId);

    if (!deployment) {
      return res.status(404).json({ message: "Deployment not found." });
    }

    if (!deployment.instance_id) {
      return res.status(400).json({ message: "No instance is attached to this deployment." });
    }

    await ec2Client.send(
      new TerminateInstancesCommand({
        InstanceIds: [deployment.instance_id],
      })
    );

    await updateDeploymentFields(deploymentId, {
      status: "terminated",
      public_ip: null,
      app_url: null,
      error_message: null,
      instance_terminated_at: new Date(),
    });

    await appendDeploymentLog(
      deploymentId,
      "ec2",
      `Termination requested by admin for instance ${deployment.instance_id}`,
      "warn"
    );

    await appendDeploymentLog(
      deploymentId,
      "terminated",
      `Instance ${deployment.instance_id} marked as terminated by admin.`,
      "warn"
    );

    return res.json({
      message: "Instance terminated successfully.",
      deploymentId,
      instanceId: deployment.instance_id,
    });
  } catch (err) {
    console.error("Terminate instance error:", err);
    try {
      const actor = req.session.user;
      const deploymentId = Number(req.params.id);
      if (Number.isInteger(deploymentId) && deploymentId > 0) {
        const deployment = await getAccessibleDeployment(actor, deploymentId);
        if (deployment && isEc2InstanceMissingError(err)) {
          await markDeploymentTerminated(deploymentId, deployment, {
            message: `Terminate requested for missing instance ${deployment.instance_id}. Deployment marked as terminated.`,
          });
          return res.json({
            message: "Instance was already missing in EC2 and has been marked as terminated.",
            deploymentId,
            instanceId: deployment.instance_id,
          });
        }
      }
    } catch (dbErr) {
      console.error("Failed to reconcile deployment after terminate failure:", dbErr);
    }
    return res.status(500).json({
      message: err.message || "Failed to terminate instance.",
    });
  }
});

app.get("/admin/overview", requireAuth, requireAdmin, async (req, res) => {
  try {
    const [users] = await pool.query(
      `SELECT id, username, first_name, last_name, email, role, locked_at, created_at, password_reset_at
       FROM users
       ORDER BY created_at DESC, id DESC`
    );

    const [deployments] = await pool.query(
      `SELECT
          d.id,
          d.project_id,
          d.status,
          d.source_version,
          d.build_provider,
          d.build_job_id,
          d.instance_id,
          d.public_ip,
          d.app_url,
          d.error_message,
          d.started_at,
          d.finished_at,
          d.instance_started_at,
          d.instance_stopped_at,
          d.instance_terminated_at,
          d.created_at,
          d.updated_at,
          p.project_name,
          p.source_type,
          p.repo_full_name,
          p.default_branch,
          p.zip_file_name,
          p.stored_file_name,
          p.file_size_bytes,
          p.zip_sha256,
          p.upload_path,
          p.user_id,
          u.username AS owner_username,
          u.email AS owner_email
       FROM deployments d
       JOIN projects p ON p.id = d.project_id
       JOIN users u ON u.id = p.user_id
       WHERE d.status <> 'terminated'
       ORDER BY d.id DESC`
    );

    const deploymentRows = (await reconcileDeploymentCollection(deployments)).map((row) => ({
      ...row,
      instance_uptime_seconds: computeInstanceUptimeSeconds(row),
    }));

    res.json({
      users: users.map(serializeUser),
      deployments: deploymentRows,
      summary: {
        userCount: users.length,
        adminCount: users.filter((user) => user.role === "admin").length,
        deploymentCount: deploymentRows.length,
        liveDeploymentCount: deploymentRows.filter((deployment) => deployment.status === "live").length,
      },
    });
  } catch (err) {
    console.error("Admin overview error:", err);
    res.status(500).json({ message: "Failed to load admin overview." });
  }
});

app.get("/admin/users/:id", requireAuth, requireAdmin, async (req, res) => {
  try {
    const userId = Number(req.params.id);

    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(400).json({ message: "Invalid user id." });
    }

    const [users] = await pool.query(
      `SELECT id, username, first_name, last_name, email, role, locked_at, created_at, password_reset_at
       FROM users
       WHERE id = ?
       LIMIT 1`,
      [userId]
    );

    if (!users.length) {
      return res.status(404).json({ message: "User not found." });
    }

    const [deployments] = await pool.query(
      `SELECT
          d.id,
          d.project_id,
          d.status,
          d.source_version,
          d.build_provider,
          d.build_job_id,
          d.instance_id,
          d.public_ip,
          d.app_url,
          d.error_message,
          d.started_at,
          d.finished_at,
          d.instance_started_at,
          d.instance_stopped_at,
          d.instance_terminated_at,
          d.created_at,
          d.updated_at,
          p.project_name,
          p.source_type,
          p.repo_full_name,
          p.default_branch,
          p.zip_file_name,
          p.stored_file_name,
          p.file_size_bytes,
          p.zip_sha256,
          p.upload_path,
          p.user_id,
          u.username AS owner_username,
          u.email AS owner_email
       FROM deployments d
       JOIN projects p ON p.id = d.project_id
       JOIN users u ON u.id = p.user_id
       WHERE p.user_id = ?
         AND d.status <> 'terminated'
       ORDER BY d.id DESC`,
      [userId]
    );

    const [actions] = await pool.query(
      `SELECT
          id,
          actor_user_id,
          target_user_id,
          action_type,
          source_type,
          ip_address,
          user_agent,
          details_json,
          created_at
       FROM user_actions
       WHERE target_user_id = ?
       ORDER BY id DESC
       LIMIT 100`,
      [userId]
    );

    const reconciledDeployments = await reconcileDeploymentCollection(deployments);

    return res.json({
      user: serializeUser(users[0]),
      deployments: reconciledDeployments.map((row) => ({
        ...row,
        instance_uptime_seconds: computeInstanceUptimeSeconds(row),
      })),
      actions: actions.map((action) => ({
        ...action,
        details: action.details_json ? JSON.parse(action.details_json) : null,
      })),
    });
  } catch (err) {
    console.error("Admin user detail error:", err);
    return res.status(500).json({ message: "Failed to load user details." });
  }
});

app.post("/admin/users/:id/lock", requireAuth, requireAdmin, async (req, res) => {
  try {
    const actor = req.session.user;
    const userId = Number(req.params.id);

    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(400).json({ message: "Invalid user id." });
    }

    if (userId === actor.id) {
      return res.status(400).json({ message: "You cannot lock your own admin account." });
    }

    const [users] = await pool.query(
      `SELECT id, role, locked_at FROM users WHERE id = ? LIMIT 1`,
      [userId]
    );

    if (!users.length) {
      return res.status(404).json({ message: "User not found." });
    }

    if (users[0].role === "admin") {
      return res.status(400).json({ message: "Admin accounts cannot be locked from this control." });
    }

    await pool.query(
      `UPDATE users SET locked_at = NOW() WHERE id = ?`,
      [userId]
    );

    await logUserAction({
      req,
      actorUserId: actor.id,
      targetUserId: userId,
      actionType: "admin_lock",
      details: {
        adminUsername: actor.username,
      },
    });

    return res.json({ message: "User locked successfully." });
  } catch (err) {
    console.error("Lock user error:", err);
    return res.status(500).json({ message: "Failed to lock user." });
  }
});

app.post("/admin/users/:id/unlock", requireAuth, requireAdmin, async (req, res) => {
  try {
    const userId = Number(req.params.id);

    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(400).json({ message: "Invalid user id." });
    }

    const [users] = await pool.query(
      `SELECT id FROM users WHERE id = ? LIMIT 1`,
      [userId]
    );

    if (!users.length) {
      return res.status(404).json({ message: "User not found." });
    }

    await pool.query(
      `UPDATE users SET locked_at = NULL WHERE id = ?`,
      [userId]
    );

    await logUserAction({
      req,
      actorUserId: req.session.user.id,
      targetUserId: userId,
      actionType: "admin_unlock",
      details: {
        adminUsername: req.session.user.username,
      },
    });

    return res.json({ message: "User unlocked successfully." });
  } catch (err) {
    console.error("Unlock user error:", err);
    return res.status(500).json({ message: "Failed to unlock user." });
  }
});

app.delete("/deployments/:id", requireAuth, async (req, res) => {
  let conn;

  try {
    const actor = req.session.user;
    const deploymentId = Number(req.params.id);

    if (!Number.isInteger(deploymentId) || deploymentId <= 0) {
      return res.status(400).json({ message: "Invalid deployment id." });
    }

    conn = await pool.getConnection();
    await conn.beginTransaction();

    const [rows] = await conn.query(
      `SELECT
          d.id,
          d.project_id,
          d.instance_id,
          p.upload_path
       FROM deployments d
       JOIN projects p ON p.id = d.project_id
       WHERE d.id = ?
         AND (? = 'admin' OR p.user_id = ?)
       LIMIT 1`,
      [deploymentId, actor.role || 'user', actor.id]
    );

    if (!rows.length) {
      await conn.rollback();
      return res.status(404).json({ message: "Deployment not found." });
    }

    const deployment = rows[0];
    const projectId = deployment.project_id;
    const instanceId = deployment.instance_id || null;
    const uploadPath = deployment.upload_path || null;

    await conn.query(`DELETE FROM deployments WHERE id = ?`, [deploymentId]);

    const [remaining] = await conn.query(
      `SELECT COUNT(*) AS cnt FROM deployments WHERE project_id = ?`,
      [projectId]
    );

    let projectDeleted = false;

    if (remaining[0].cnt === 0) {
      await conn.query(`DELETE FROM projects WHERE id = ?`, [projectId]);
      projectDeleted = true;
    }

    await conn.commit();

    if (projectDeleted && uploadPath) {
      try {
        if (fs.existsSync(uploadPath)) {
          fs.unlinkSync(uploadPath);
        }
      } catch (fileErr) {
        console.error("File delete warning:", fileErr);
      }
    }

    if (instanceId) {
      terminateInstanceBestEffort(instanceId).catch((err) => {
        console.error(`Terminate instance background error ${instanceId}:`, err);
      });
    }

    return res.json({
      message: "Deployment deleted successfully.",
      deletedDeploymentId: deploymentId,
      deletedProjectId: projectDeleted ? projectId : null,
      terminatedInstanceId: instanceId || null,
    });
  } catch (err) {
    if (conn) {
      try {
        await conn.rollback();
      } catch (rollbackErr) {
        console.error("Rollback failed:", rollbackErr);
      }
    }

    console.error("Delete deployment error:", err);
    return res.status(500).json({ message: "Failed to delete deployment." });
  } finally {
    if (conn) conn.release();
  }
});

app.get("/profile/actions", requireAuth, async (req, res) => {
  try {
    const userId = req.session.user.id;
    const [actions] = await pool.query(
      `SELECT id, actor_user_id, target_user_id, action_type, source_type, ip_address, user_agent, details_json, created_at
       FROM user_actions
       WHERE target_user_id = ?
       ORDER BY id DESC
       LIMIT 100`,
      [userId]
    );

    return res.json({
      actions: actions.map((action) => ({
        ...action,
        details: action.details_json ? JSON.parse(action.details_json) : null,
      })),
    });
  } catch (err) {
    console.error("Profile actions error:", err);
    return res.status(500).json({ message: "Failed to load profile actions." });
  }
});

app.patch("/profile", requireAuth, async (req, res) => {
  try {
    const userId = req.session.user.id;
    const username = String(req.body?.username || "").trim();
    const firstName = String(req.body?.firstName || "").trim();
    const lastName = String(req.body?.lastName || "").trim();

    if (!username) {
      return res.status(400).json({ message: "Username is required." });
    }

    const [existingRows] = await pool.query(
      `SELECT id FROM users WHERE username = ? AND id <> ? LIMIT 1`,
      [username, userId]
    );

    if (existingRows.length) {
      return res.status(400).json({ message: "Username already exists." });
    }

    await pool.query(
      `UPDATE users
       SET username = ?, first_name = ?, last_name = ?
       WHERE id = ?`,
      [username, firstName || null, lastName || null, userId]
    );

    const [rows] = await pool.query(
      `SELECT id, username, first_name, last_name, email, role, locked_at, created_at, password_reset_at
       FROM users
       WHERE id = ?
       LIMIT 1`,
      [userId]
    );

    req.session.user = serializeUser(rows[0]);

    await logUserAction({
      req,
      actorUserId: userId,
      targetUserId: userId,
      actionType: "profile_update",
      details: {
        username,
        firstName,
        lastName,
      },
    });

    return res.json({ message: "Profile updated successfully.", user: req.session.user });
  } catch (err) {
    console.error("Profile update error:", err);
    return res.status(500).json({ message: "Failed to update profile." });
  }
});

app.post("/profile/password", requireAuth, async (req, res) => {
  try {
    const sessionUser = req.session.user;
    const currentPassword = String(req.body?.currentPassword || "");
    const newPassword = String(req.body?.newPassword || "");
    const confirmPassword = String(req.body?.confirmPassword || "");

    if (!currentPassword || !newPassword || !confirmPassword) {
      return res.status(400).json({ message: "Current password, new password, and confirmation are required." });
    }

    if (newPassword !== confirmPassword) {
      return res.status(400).json({ message: "New passwords do not match." });
    }

    if (newPassword.length < 6) {
      return res.status(400).json({ message: "New password should be at least 6 characters." });
    }

    const [rows] = await pool.query(
      `SELECT id, username, password_hash, ${schema.hasLegacyPassword ? "password" : "NULL"} AS legacy_pw
       FROM users
       WHERE id = ?
       LIMIT 1`,
      [sessionUser.id]
    );

    if (!rows.length) {
      return res.status(404).json({ message: "User account not found." });
    }

    const user = rows[0];
    const storedHash = user.password_hash || "";
    const legacyPassword = user.legacy_pw || "";

    let currentPasswordValid = false;

    if (storedHash.startsWith("$2")) {
      currentPasswordValid = await bcrypt.compare(currentPassword, storedHash);
    } else if (storedHash) {
      currentPasswordValid = storedHash === currentPassword;
    } else if (legacyPassword) {
      currentPasswordValid = legacyPassword === currentPassword;
    }

    if (!currentPasswordValid) {
      return res.status(400).json({ message: "Current password is incorrect." });
    }

    const nextHash = await bcrypt.hash(newPassword, 10);
    await pool.query(
      `UPDATE users
       SET password_hash = ?,
           password_reset_at = NOW()
       WHERE id = ?`,
      [nextHash, user.id]
    );

    await logUserAction({
      req,
      actorUserId: user.id,
      targetUserId: user.id,
      actionType: "password_reset",
      details: {
        username: user.username,
        source: "profile_change_password",
      },
    });

    return res.json({ message: "Password updated successfully." });
  } catch (err) {
    console.error("Profile password update error:", err);
    return res.status(500).json({ message: "Failed to update password." });
  }
});

app.post("/profile/delete/request", requireAuth, otpRequestRateLimiter, async (req, res) => {
  try {
    const sessionUser = req.session.user;
    if (sessionUser.role === "admin") {
      return res.status(403).json({ message: "Admin accounts cannot be deleted from the profile page." });
    }

    if (!sessionUser.email) {
      return res.status(400).json({ message: "An email address is required to verify account deletion." });
    }

    if (!isMailConfigured()) {
      return res.status(500).json({ message: "Account deletion verification email is not available." });
    }

    const [rows] = await pool.query(
      `SELECT user_id, request_count, request_window_start
       FROM account_delete_verifications
       WHERE user_id = ?
       LIMIT 1`,
      [sessionUser.id]
    );

    const existing = rows[0] || null;
    const now = new Date();
    const windowStart = existing?.request_window_start ? new Date(existing.request_window_start) : null;
    const sameDayWindow =
      windowStart && !Number.isNaN(windowStart.getTime()) && isSameUtcDay(windowStart, now);
    const requestCount = sameDayWindow ? Number(existing?.request_count || 0) : 0;

    if (requestCount >= PASSWORD_RESET_DAILY_LIMIT) {
      return res.status(429).json({
        message: `Account deletion OTP can only be requested ${PASSWORD_RESET_DAILY_LIMIT} times per day.`,
      });
    }

    const otp = generateOtp();
    const otpHash = hashOtp(otp);
    const expiresAt = new Date(Date.now() + OTP_EXPIRES_MINUTES * 60 * 1000);

    if (existing) {
      await pool.query(
        `UPDATE account_delete_verifications
         SET otp_hash = ?,
             otp_expires_at = ?,
             otp_attempt_count = 0,
             request_count = ?,
             request_window_start = ?
         WHERE user_id = ?`,
        [otpHash, expiresAt, requestCount + 1, sameDayWindow ? windowStart : now, sessionUser.id]
      );
    } else {
      await pool.query(
        `INSERT INTO account_delete_verifications
          (user_id, otp_hash, otp_expires_at, otp_attempt_count, request_count, request_window_start)
         VALUES (?, ?, ?, 0, ?, ?)`,
        [sessionUser.id, otpHash, expiresAt, 1, now]
      );
    }

    await sendDeleteOtpEmail({ to: sessionUser.email, otp });
    return res.json({ message: "Deletion OTP sent to your email." });
  } catch (err) {
    console.error("Profile delete request error:", err);
    return res.status(500).json({ message: err.message || "Failed to send deletion OTP." });
  }
});

app.post("/profile/delete/verify", requireAuth, otpVerifyRateLimiter, async (req, res) => {
  try {
    const sessionUser = req.session.user;
    const otp = String(req.body?.otp || "").trim();

    if (sessionUser.role === "admin") {
      return res.status(403).json({ message: "Admin accounts cannot be deleted from the profile page." });
    }

    if (!otp) {
      return res.status(400).json({ message: "OTP is required." });
    }

    const [rows] = await pool.query(
      `SELECT user_id, otp_hash, otp_expires_at, otp_attempt_count
       FROM account_delete_verifications
       WHERE user_id = ?
       LIMIT 1`,
      [sessionUser.id]
    );

    if (!rows.length) {
      return res.status(400).json({ message: "Deletion OTP not requested or already used." });
    }

    const verification = rows[0];
    const attemptCount = Number(verification.otp_attempt_count || 0);

    if (attemptCount >= OTP_VERIFY_ATTEMPT_LIMIT) {
      await pool.query(`DELETE FROM account_delete_verifications WHERE user_id = ?`, [sessionUser.id]);
      return res.status(429).json({ message: "Too many incorrect OTP attempts. Request a new OTP." });
    }

    const expiresAt = new Date(verification.otp_expires_at);
    if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() < Date.now()) {
      await pool.query(`DELETE FROM account_delete_verifications WHERE user_id = ?`, [sessionUser.id]);
      return res.status(400).json({ message: "OTP has expired. Request a new one." });
    }

    if (hashOtp(otp) !== verification.otp_hash) {
      const nextAttemptCount = attemptCount + 1;
      await pool.query(
        `UPDATE account_delete_verifications
         SET otp_attempt_count = ?
         WHERE user_id = ?`,
        [nextAttemptCount, sessionUser.id]
      );

      if (nextAttemptCount >= OTP_VERIFY_ATTEMPT_LIMIT) {
        await pool.query(`DELETE FROM account_delete_verifications WHERE user_id = ?`, [sessionUser.id]);
        return res.status(429).json({ message: "Too many incorrect OTP attempts. Request a new OTP." });
      }

      return res.status(400).json({ message: "Invalid OTP." });
    }

    await logUserAction({
      req,
      actorUserId: sessionUser.id,
      targetUserId: sessionUser.id,
      actionType: "account_delete",
      details: {
        username: sessionUser.username,
      },
    });

    await pool.query(`DELETE FROM account_delete_verifications WHERE user_id = ?`, [sessionUser.id]);
    await pool.query(`DELETE FROM users WHERE id = ?`, [sessionUser.id]);

    if (sessionUser.email && isMailConfigured()) {
      try {
        await sendAccountDeletedEmail({ to: sessionUser.email, username: sessionUser.username });
      } catch (mailErr) {
        console.error("Account deleted email error:", mailErr);
      }
    }

    req.session.destroy(() => {
      res.clearCookie("connect.sid");
      res.json({ message: "Account deleted successfully." });
    });
  } catch (err) {
    console.error("Profile delete verify error:", err);
    return res.status(500).json({ message: "Failed to delete account." });
  }
});

app.get("/github/status", requireAuth, (req, res) => {
  const configured = !!(
    process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET
  );
  const connected = !!(req.session.github && req.session.github.access_token);
  res.json({ configured, connected });
});

app.get("/github/start", requireAuth, (req, res) => {
  const clientId = process.env.GITHUB_CLIENT_ID;
  if (!clientId) return res.status(501).send("GitHub OAuth not configured");

  const redirectUri =
    process.env.GITHUB_REDIRECT_URI || `http://${req.headers.host}/api/github/callback`;

  const state = Math.random().toString(36).slice(2);
  req.session.github = { state };

  const url =
    `https://github.com/login/oauth/authorize` +
    `?client_id=${encodeURIComponent(clientId)}` +
    `&redirect_uri=${encodeURIComponent(redirectUri)}` +
    `&scope=${encodeURIComponent("repo read:user")}` +
    `&state=${encodeURIComponent(state)}`;

  res.redirect(url);
});

app.get("/github/callback", requireAuth, async (req, res) => {
  try {
    const { code, state } = req.query;
    const clientId = process.env.GITHUB_CLIENT_ID;
    const clientSecret = process.env.GITHUB_CLIENT_SECRET;

    if (!clientId || !clientSecret) {
      return res.status(501).send("GitHub OAuth not configured");
    }

    if (!code) return res.status(400).send("Missing code");
    if (!req.session.github || state !== req.session.github.state) {
      return res.status(400).send("Invalid state");
    }

    const tokenResp = await axios.post(
      "https://github.com/login/oauth/access_token",
      {
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: process.env.GITHUB_REDIRECT_URI,
      },
      { headers: { Accept: "application/json" } }
    );

    req.session.github.access_token = tokenResp.data.access_token || null;
    res.redirect("/");
  } catch (e) {
    console.error(e);
    res.status(500).send("GitHub connect failed");
  }
});

app.get("/github/repos", requireAuth, async (req, res) => {
  try {
    const token = req.session.github?.access_token;
    if (!token) return res.status(401).json({ message: "GitHub not connected" });

    const page = Number(req.query.page || 1);
    const perPage = Math.min(Number(req.query.per_page || 100), 100);

    const gh = await axios.get("https://api.github.com/user/repos", {
      params: {
        per_page: perPage,
        page,
        sort: "updated",
        direction: "desc",
        affiliation: "owner,collaborator,organization_member",
      },
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
      },
    });

    const repos = gh.data.map((r) => ({
      id: r.id,
      name: r.name,
      full_name: r.full_name,
      private: r.private,
      default_branch: r.default_branch,
      updated_at: r.updated_at,
      html_url: r.html_url,
      clone_url: r.clone_url,
    }));

    res.json({ repos });
  } catch (e) {
    console.error(e?.response?.data || e);
    res.status(500).json({ message: "Failed to fetch repos" });
  }
});

app.post("/github/deploy", requireAuth, async (req, res) => {
  try {
    const token = req.session.github?.access_token;
    if (!token) {
      return res.status(401).json({ message: "GitHub not connected" });
    }

    const userId = req.session.user.id;
    const { repoFullName, ref } = req.body || {};

    if (!repoFullName) {
      return res.status(400).json({ message: "repoFullName is required" });
    }

    const result = await startGithubDeployment({
      userId,
      token,
      repoFullName,
      ref,
    });

    await logUserAction({
      req,
      actorUserId: userId,
      targetUserId: userId,
      actionType: "upload",
      sourceType: "github",
      details: {
        repoFullName,
        branch: result.branch,
        deploymentId: result.deployment.id,
        projectId: result.project.id,
      },
    });

    res.json({
      message: "GitHub deployment started successfully!",
      project: {
        id: result.project.id,
        name: result.project.projectName,
      },
      deployment: {
        id: result.deployment.id,
        status: result.deployment.status,
      },
      repo: {
        fullName: repoFullName,
        branch: result.branch,
      },
    });
  } catch (err) {
    console.error("GitHub deploy error:", err?.response?.data || err);
    res.status(500).json({
      message:
        err?.response?.data?.message ||
        err.message ||
        "Failed to start GitHub deployment.",
    });
  }
});

app.post("/github/disconnect", requireAuth, (req, res) => {
  req.session.github = null;
  return res.json({ message: "GitHub disconnected" });
});

(async () => {
  try {
    await pool.query("SELECT 1");
    await ensureSchema();
    await ensureAdminBootstrapAccount();
    await migrateLegacyPasswords();
    await recoverInProgressDeployments();

    console.log("Connected to MySQL database.");
    console.log(
      `Static deploy config: region=${AWS_REGION}, bucket=${ARTIFACT_BUCKET || "MISSING"}, launchTemplate=${LAUNCH_TEMPLATE_ID || "MISSING"}`
    );

    app.listen(PORT, "0.0.0.0", () => {
      console.log(`Server running at http://localhost:${PORT}`);
    });
  } catch (e) {
    console.error("Startup error:", e);
    process.exit(1);
  }
})();
