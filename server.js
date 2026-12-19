#!/usr/bin/env node

/**
 * bitacore: HTTP Server & MongoDB Backend
 * Serves the web UI and provides API endpoints for:
 *   - Querying, creating, updating, and deleting tasks (vg-task-manager database)
 *   - Storing, streaming, and deleting attachment files in MongoDB GridFS
 *   - User authentication and authorization via JWT
 *   - Per-user notifications
 *
 * The MongoDB connection is configured on the server only (VG_MONGO_URI or the
 * first CLI argument); the browser never sees or chooses a connection string.
 *
 * Usage:
 *   node server.js [mongo-uri]
 *
 * Environment:
 *   VG_PORT             first port to try (default 8766)
 *   VG_MONGO_URI        MongoDB connection string (required unless passed as CLI argument)
 *   VG_ALLOWED_ORIGINS  extra comma-separated origins allowed for CORS
 *   VG_NO_OPEN=1        do not open the browser automatically
 *   API_JWT_SECRET      JWT signing secret (required in production; random per process if unset)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const net = require('net');
const { exec } = require('child_process');
const { MongoClient, GridFSBucket, ObjectId } = require('mongodb');
const crypto = require('crypto');
const { createToken, verifyToken, verifyRequest, isAdminUser } = require('./auth');

const APP_DIR = __dirname;
const INDEX_FILE = path.join(APP_DIR, 'index.html');
const FIRST_PORT = parseInt(process.env.VG_PORT, 10) || 8766;
const MAX_ATTEMPTS = 20;
const MAX_BODY = 100 * 1024 * 1024; // 100 MB max body size

const DB_NAME = 'vg-task-manager';
const DEFAULT_URI = process.env.VG_MONGO_URI || (process.argv[2] && process.argv[2].startsWith('mongodb') ? process.argv[2] : null);

// MongoDB state
let mongoClient = null;
let mongoDb = null;
let activeUri = null;

// Origins allowed to call the API cross-origin
const ALLOWED_ORIGINS = new Set([
  ...(process.env.VG_ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean)
]);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf'
};

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

// Accounts created by the old browser client store PBKDF2-SHA256 hashes as
// `pbkdf2:<saltHex>:<hashHex>` (100k iterations, 32-byte key)
function verifyPbkdf2Password(password, stored) {
  const parts = stored.split(':');
  if (parts.length !== 3 || !parts[1] || !parts[2]) return false;
  const keyBuf = Buffer.from(parts[2], 'hex');
  const hashBuf = crypto.pbkdf2Sync(password, Buffer.from(parts[1], 'hex'), 100000, keyBuf.length || 32, 'sha256');
  if (keyBuf.length === 0 || keyBuf.length !== hashBuf.length) return false;
  return crypto.timingSafeEqual(hashBuf, keyBuf);
}

function verifyPassword(password, stored) {
  try {
    if (!stored || typeof stored !== 'string' || !stored.includes(':')) return false;
    if (stored.startsWith('pbkdf2:')) return verifyPbkdf2Password(String(password), stored);
    const [salt, key] = stored.split(':');
    const hash = crypto.scryptSync(password, salt, 64).toString('hex');
    const keyBuf = Buffer.from(key, 'hex');
    const hashBuf = Buffer.from(hash, 'hex');
    if (keyBuf.length !== hashBuf.length) return false;
    return crypto.timingSafeEqual(hashBuf, keyBuf);
  } catch (e) {
    return false;
  }
}

const DEFAULT_PROJECT = {
  _id: 'project-ludum',
  id: 'project-ludum',
  name: 'Project Ludum',
  description: 'Default primary project',
  'task-id-format': 'lud-',
  taskIdFormat: 'lud-',
  createdAt: new Date().toISOString()
};

async function seedDefaultProjects(db) {
  try {
    const col = db.collection('projects');
    await col.updateOne(
      { _id: DEFAULT_PROJECT._id },
      {
        $setOnInsert: {
          _id: DEFAULT_PROJECT._id,
          id: DEFAULT_PROJECT.id,
          name: DEFAULT_PROJECT.name,
          description: DEFAULT_PROJECT.description,
          createdAt: DEFAULT_PROJECT.createdAt
        },
        $set: {
          'task-id-format': DEFAULT_PROJECT['task-id-format'],
          taskIdFormat: DEFAULT_PROJECT.taskIdFormat
        }
      },
      { upsert: true }
    );
    return await col.countDocuments();
  } catch (err) {
    console.error('[MongoDB] Error seeding projects:', err.message);
    return 0;
  }
}

const DEFAULT_TASK_TYPES = [
  { id: 'task', name: 'Task', icon: 'check square outline', color: 'blue' },
  { id: 'bug', name: 'Bug', icon: 'bug', color: 'red' },
  { id: 'analysis', name: 'Analysis', icon: 'search', color: 'teal' },
  { id: 'feature', name: 'Feature', icon: 'star', color: 'green' },
  { id: 'openspec-change', name: 'OpenSpec Change', icon: 'code branch', color: 'purple' }
];

// All projects share one database. Tasks carry a `project` field; task types
// and tag registries are stored per project under project-prefixed ids.
function tagRegistryId(projectId) {
  return `registry:${projectId}`;
}

function taskTypeDocId(projectId, typeId) {
  return `${projectId}:${typeId}`;
}

function taskTypeDoc(projectId, t) {
  const typeId = String(t.id || t._id).replace(/^.*:/, '');
  return {
    _id: taskTypeDocId(projectId, typeId),
    id: typeId,
    project: projectId,
    name: t.name || t.label || typeId,
    icon: t.icon || 'check square outline',
    color: t.color || 'blue'
  };
}

function normalizeTaskType(t) {
  return {
    id: t.id || String(t._id).replace(/^.*:/, ''),
    name: t.name,
    icon: t.icon,
    color: t.color
  };
}

async function seedProjectDefaults(db, projectId) {
  for (const tt of DEFAULT_TASK_TYPES) {
    const doc = taskTypeDoc(projectId, tt);
    await db.collection('task_types').updateOne({ _id: doc._id }, { $setOnInsert: doc }, { upsert: true });
  }
  await db.collection('tags').updateOne(
    { _id: tagRegistryId(projectId) },
    { $setOnInsert: { project: projectId, tags: [], updatedAt: new Date() } },
    { upsert: true }
  );
}

async function ensureProjectTaskTypes(db, projectId) {
  try {
    await seedProjectDefaults(db, projectId);
  } catch (err) {
    console.error(`[MongoDB] Error ensuring task_types for project "${projectId}":`, err.message);
  }
}

async function copyProjectDatabase(db, projectId, oldDb) {
  const tasks = await oldDb.collection('tasks').find({}).toArray();
  for (const t of tasks) {
    const id = String(t.id || t._id);
    // Legacy attachment binaries stay in the old database; remember where
    const attachments = Array.isArray(t.attachments)
      ? t.attachments.map(a => (a && !a.database ? { ...a, database: oldDb.databaseName } : a))
      : [];
    try {
      await db.collection('tasks').updateOne(
        { _id: id, project: projectId },
        { $set: { ...t, _id: id, id, project: projectId, attachments } },
        { upsert: true }
      );
    } catch (err) {
      console.warn(`[MongoDB] Could not migrate task ${id} from "${oldDb.databaseName}":`, err.message);
    }
  }

  const types = await oldDb.collection('task_types').find({}).toArray();
  for (const t of types) {
    const doc = taskTypeDoc(projectId, t);
    await db.collection('task_types').updateOne({ _id: doc._id }, { $setOnInsert: doc }, { upsert: true });
  }

  const tagDoc = await oldDb.collection('tags').findOne({ _id: 'registry' });
  if (tagDoc && Array.isArray(tagDoc.tags)) {
    await db.collection('tags').updateOne(
      { _id: tagRegistryId(projectId) },
      { $setOnInsert: { project: projectId, tags: tagDoc.tags, updatedAt: new Date() } },
      { upsert: true }
    );
  }

  const legacyAttachments = await oldDb.collection('attachments').find({}).toArray();
  for (const att of legacyAttachments) {
    const { _id, ...rest } = att;
    await db.collection('attachments').updateOne(
      { taskId: att.taskId, filename: att.filename, project: projectId },
      { $setOnInsert: { ...rest, project: projectId } },
      { upsert: true }
    );
  }
}

/**
 * One-off migration from one database per project (and unscoped task types
 * and tag registry) to the shared database layout. Safe to run repeatedly.
 */
async function migrateToSharedDb(db) {
  const defaultId = DEFAULT_PROJECT.id;
  await db.collection('tasks').updateMany({ project: { $exists: false } }, { $set: { project: defaultId } });
  await db.collection('attachments').updateMany({ project: { $exists: false } }, { $set: { project: defaultId } });

  const legacyTags = await db.collection('tags').findOne({ _id: 'registry' });
  if (legacyTags) {
    await db.collection('tags').updateOne(
      { _id: tagRegistryId(defaultId) },
      { $setOnInsert: { project: defaultId, tags: Array.isArray(legacyTags.tags) ? legacyTags.tags : [], updatedAt: new Date() } },
      { upsert: true }
    );
    await db.collection('tags').deleteOne({ _id: 'registry' });
  }

  const legacyTypes = await db.collection('task_types').find({ project: { $exists: false } }).toArray();
  for (const t of legacyTypes) {
    const doc = taskTypeDoc(defaultId, t);
    await db.collection('task_types').updateOne({ _id: doc._id }, { $setOnInsert: doc }, { upsert: true });
  }
  if (legacyTypes.length > 0) {
    await db.collection('task_types').deleteMany({ project: { $exists: false } });
  }

  const projects = await db.collection('projects').find({ dbName: { $exists: true } }).toArray();
  for (const p of projects) {
    const projectId = p.id || p._id;
    const oldDbName = String(p.dbName || '').trim();
    if (oldDbName && oldDbName !== DB_NAME) {
      await copyProjectDatabase(db, projectId, mongoClient.db(oldDbName));
    }
    await db.collection('projects').updateOne(
      { _id: p._id },
      { $set: { migratedFromDb: oldDbName || null }, $unset: { dbName: '' } }
    );
  }

  await db.collection('tasks').createIndex({ project: 1 });
  await db.collection('task_types').createIndex({ project: 1 });
  await db.collection('attachments').createIndex({ project: 1, taskId: 1, filename: 1 });
}

async function getAllDescendantIds(db, projectId, rootTaskId) {
  const descendantIds = [];
  const queue = [rootTaskId];
  while (queue.length > 0) {
    const currentId = queue.shift();
    const children = await db.collection('tasks').find({ project: projectId, parentId: currentId }, { projection: { _id: 1, id: 1 } }).toArray();
    for (const child of children) {
      const childId = String(child.id || child._id);
      if (!descendantIds.includes(childId)) {
        descendantIds.push(childId);
        queue.push(childId);
      }
    }
  }
  return descendantIds;
}

// Scans every project's tasks: ids are collection-wide `_id`s, so they must
// stay unique even if two projects share a prefix
async function generateNextTaskId(db, format = 'lud-') {
  const rawFormat = String(format || 'lud-').trim();
  const hasPlaceholder = /\{n\}/i.test(rawFormat);
  const prefix = hasPlaceholder ? rawFormat.replace(/\{n\}/gi, '') : rawFormat;
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`^${escaped}(\\d+)$`, 'i');

  const tasks = await db.collection('tasks').find(
    {},
    { projection: { id: 1, _id: 1 } }
  ).toArray();

  let maxNum = 0;
  for (const t of tasks) {
    const idStr = String(t.id || t._id || '');
    const match = idStr.match(regex);
    if (match) {
      const num = parseInt(match[1], 10);
      if (!isNaN(num) && num > maxNum) {
        maxNum = num;
      }
    }
  }

  const nextNum = maxNum + 1;
  if (/\{n\}/.test(rawFormat)) {
    return rawFormat.replace(/\{n\}/g, String(nextNum));
  }
  if (/\{N\}/.test(rawFormat)) {
    return rawFormat.replace(/\{N\}/g, String(nextNum));
  }
  return `${rawFormat}${nextNum}`;
}

async function connectMongo(uri) {
  if (!uri || typeof uri !== 'string') {
    throw new Error('A valid MongoDB connection URI is required');
  }
  const cleanUri = uri.trim().replace(/^["']|["']$/g, '');

  if (mongoClient) {
    try {
      await mongoClient.close();
    } catch (e) {
      // ignore
    }
    mongoClient = null;
    mongoDb = null;
    activeUri = null;
  }

  const client = new MongoClient(cleanUri, {
    serverSelectionTimeoutMS: 10000,
    connectTimeoutMS: 10000
  });

  await client.connect();
  const db = client.db(DB_NAME);
  await db.command({ ping: 1 });

  mongoClient = client;
  mongoDb = db;
  activeUri = cleanUri;

  const projectCount = await seedDefaultProjects(db);
  try {
    await migrateToSharedDb(db);
  } catch (err) {
    console.error('[MongoDB] Shared database migration failed:', err.message);
  }
  const allProjects = await db.collection('projects').find({}).toArray().catch(() => []);
  for (const p of allProjects) {
    const pid = p.id || String(p._id);
    await ensureProjectTaskTypes(db, pid);
  }
  await ensureProjectTaskTypes(db, DEFAULT_PROJECT.id);
  const typeCount = await db.collection('task_types').countDocuments().catch(() => 0);
  const taskCount = await db.collection('tasks').countDocuments().catch(() => 0);
  const userCount = await db.collection('users').countDocuments().catch(() => 0);
  console.log(`[MongoDB] Connected to database "${DB_NAME}". Total tasks: ${taskCount}, Total users: ${userCount}, Task types: ${typeCount}, Total projects: ${projectCount}`);
  return { ok: true, database: DB_NAME, taskCount, userCount, typeCount, projectCount };
}

async function disconnectMongo() {
  if (mongoClient) {
    try {
      await mongoClient.close();
    } catch (e) {
      // ignore
    }
  }
  mongoClient = null;
  mongoDb = null;
  activeUri = null;
  console.log('[MongoDB] Disconnected.');
  return { ok: true };
}

function maskUri(uri) {
  if (!uri) return null;
  return uri.replace(/:([^@]+)@/, ':****@');
}

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? `open "${url}"`
    : process.platform === 'win32' ? `start "" "${url}"`
    : `xdg-open "${url}"`;
  exec(cmd, (err) => {
    if (err) console.error(`Could not open browser automatically: ${err.message}`);
  });
}

function checkPort(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen(port, '127.0.0.1');
  });
}

async function findAvailablePort(startPort, attempts) {
  for (let p = startPort; p < startPort + attempts; p++) {
    const available = await checkPort(p);
    if (available) return p;
  }
  throw new Error(`No free port found between ${startPort} and ${startPort + attempts - 1}`);
}

function isLoopbackOrigin(origin) {
  try {
    const host = new URL(origin).hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  } catch (e) {
    return false;
  }
}

/** CORS headers */
function corsHeaders(req) {
  const origin = req.headers.origin;
  if (!origin) return {};
  if (origin === 'null') {
    return {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, PUT, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Allow-Private-Network': 'true'
    };
  }
  if (!ALLOWED_ORIGINS.has(origin) && !isLoopbackOrigin(origin)) return null;
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, PUT, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Private-Network': 'true',
    'Vary': 'Origin'
  };
}

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('Payload too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function isSafeSegment(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 255 &&
    !name.includes('/') && !name.includes('\\') && !name.includes('\0');
}

/**
 * Parses a multipart/form-data body.
 * @param {Buffer} bodyBuffer
 * @param {string} contentType - Request Content-Type header (carries the boundary).
 * @returns {{ fields: Object<string,string>, files: { name: string, filename: string|null, data: Buffer, contentType: string|null }[] }}
 */
function parseMultipartBody(bodyBuffer, contentType) {
  const boundaryMatch = String(contentType || '').match(/boundary=(?:"([^"]+)"|([^;\s]+))/);
  if (!boundaryMatch || !Buffer.isBuffer(bodyBuffer)) {
    return { fields: {}, files: [] }; // Not multipart - no files
  }
  const delimiter = Buffer.from('--' + (boundaryMatch[1] || boundaryMatch[2]));
  const fields = {};
  const files = [];

  let start = bodyBuffer.indexOf(delimiter);
  while (start !== -1) {
    let partStart = start + delimiter.length;
    // "--" right after a delimiter marks the end of the body
    if (bodyBuffer.slice(partStart, partStart + 2).toString() === '--') break;
    if (bodyBuffer.slice(partStart, partStart + 2).toString() === '\r\n') partStart += 2;
    const next = bodyBuffer.indexOf(delimiter, partStart);
    if (next === -1) break;
    // Part content ends with the CRLF that precedes the next delimiter
    const partEnd = bodyBuffer.slice(next - 2, next).toString() === '\r\n' ? next - 2 : next;
    const part = bodyBuffer.slice(partStart, partEnd);
    start = next;

    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd === -1) continue;
    const headerStr = part.slice(0, headerEnd).toString('utf8');
    const data = part.slice(headerEnd + 4);

    const nameMatch = headerStr.match(/name="([^"]*)"/);
    if (!nameMatch) continue;
    const filenameMatch = headerStr.match(/filename="([^"]*)"/);
    if (filenameMatch) {
      const typeMatch = headerStr.match(/Content-Type:\s*([^\r\n;]+)/i);
      files.push({
        name: nameMatch[1],
        filename: filenameMatch[1] || null,
        data,
        contentType: typeMatch ? typeMatch[1].trim() : null
      });
    } else {
      fields[nameMatch[1]] = data.toString('utf8');
    }
  }
  return { fields, files };
}

/**
 * Whether a user may read or delete a GridFS file.
 * New uploads record their project in `metadata.project`; older files are
 * only reachable through the tasks that reference them.
 * @param {{ isAdmin: boolean, userProjects: string[], fileProject?: string|null, referencedProjects?: string[] }} ctx
 * @returns {boolean}
 */
function fileAccessAllowed({ isAdmin, userProjects, fileProject = null, referencedProjects = [] }) {
  if (isAdmin) return true;
  const mine = new Set(Array.isArray(userProjects) ? userProjects : []);
  if (fileProject) return mine.has(fileProject);
  return referencedProjects.some(p => mine.has(p));
}

/** GridFS ids are ObjectIds; accept their hex form and fall back to the raw value */
function parseFileId(raw) {
  const id = String(raw || '');
  return /^[0-9a-f]{24}$/i.test(id) ? new ObjectId(id) : id;
}

const NOTIFICATION_MAX_BATCH = 200;

/**
 * Validates notification documents sent by a client. The sender is always the
 * authenticated user, and non-admins can only notify about their own projects.
 * @param {any} list - Raw `notifications` array from the request body.
 * @param {{ username: string, isAdmin?: boolean, projects?: string[] }} user
 * @param {Date} [now]
 * @returns {{ ok: true, docs: object[] } | { ok: false, error: string }}
 */
function sanitizeNotifications(list, user, now = new Date()) {
  if (!Array.isArray(list) || list.length === 0) {
    return { ok: false, error: 'Body must contain a non-empty "notifications" array.' };
  }
  if (list.length > NOTIFICATION_MAX_BATCH) {
    return { ok: false, error: `At most ${NOTIFICATION_MAX_BATCH} notifications per request.` };
  }
  const allowed = new Set(Array.isArray(user.projects) ? user.projects : []);
  const docs = [];
  for (const n of list) {
    const recipient = n && typeof n.recipient === 'string' ? n.recipient.trim() : '';
    const type = n && typeof n.type === 'string' ? n.type.trim() : '';
    const project = n && typeof n.project === 'string' ? n.project.trim() : '';
    if (!recipient || !type || !project) {
      return { ok: false, error: 'Each notification needs "recipient", "type" and "project".' };
    }
    if (!user.isAdmin && !allowed.has(project)) {
      return { ok: false, error: `Access denied to project "${project}".` };
    }
    docs.push({
      _id: (typeof n._id === 'string' && /^[\w:.-]{1,100}$/.test(n._id)) ? n._id : `ntf-${crypto.randomUUID()}`,
      recipient,
      recipientLower: recipient.toLowerCase(),
      type,
      project,
      projectName: typeof n.projectName === 'string' ? n.projectName : project,
      taskId: n.taskId != null ? String(n.taskId) : null,
      taskName: typeof n.taskName === 'string' ? n.taskName : null,
      actor: user.username,
      data: n.data && typeof n.data === 'object' && !Array.isArray(n.data) ? n.data : {},
      createdAt: now.toISOString(),
      read: false
    });
  }
  return { ok: true, docs };
}

const TASK_ID_MAX_LENGTH = 200;
const TASKS_MAX_LIMIT = 5000;

/** Task ids are strings used as Mongo `_id` and URL segments: reject operator objects and path separators */
function isValidTaskId(id) {
  return typeof id === 'string' && id.trim() === id && id.length > 0 &&
    id.length <= TASK_ID_MAX_LENGTH && isSafeSegment(id);
}

/** Trimmed string value, or '' for anything that is not a string */
function str(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Checks the shape of a task sent by a client before it reaches MongoDB.
 * @param {any} task
 * @param {{ requireId?: boolean }} [opts]
 * @returns {string|null} An error message, or null when the task is acceptable.
 */
function validateTaskPayload(task, { requireId = false } = {}) {
  if (!isPlainObject(task)) return 'Task must be a JSON object.';
  const id = task.id !== undefined ? task.id : task._id;
  if (id !== undefined || requireId) {
    if (!isValidTaskId(id)) return 'Task "id" must be a non-empty string without slashes.';
  }
  if (task.parentId !== undefined && task.parentId !== null && task.parentId !== '' && !isValidTaskId(task.parentId)) {
    return '"parentId" must be a task id or null.';
  }
  for (const field of ['linkedTaskIds', 'tags']) {
    if (task[field] !== undefined && (!Array.isArray(task[field]) || task[field].some(v => typeof v !== 'string'))) {
      return `"${field}" must be an array of strings.`;
    }
  }
  for (const field of ['history', 'comments', 'attachments']) {
    if (task[field] !== undefined && !Array.isArray(task[field])) return `"${field}" must be an array.`;
  }
  for (const field of ['name', 'status', 'priority', 'type', 'assignee']) {
    if (task[field] !== undefined && task[field] !== null && typeof task[field] !== 'string') {
      return `"${field}" must be a string.`;
    }
  }
  return null;
}

/**
 * Status aliases of every state other than "planned" (mirrors STATE_MAPPINGS
 * in js/constants.js, where empty or unknown statuses count as planned).
 */
const NON_PLANNED_STATUSES = new Set([
  'en progreso', 'en-progreso', 'progreso', 'in progress', 'in-progress', 'doing',
  'en revisión', 'en revision', 'revision', 'in review', 'review',
  'hecha', 'hechas', 'completada', 'completadas', 'done', 'finished',
  'bloqueada', 'bloqueadas', 'blocked'
]);

/** A task's description can only change while it is planned (pending to do) */
function isDescriptionEditable(status) {
  return !NON_PLANNED_STATUSES.has(String(status || '').trim().toLowerCase());
}

/** Whether `next` (as sent by a client) changes the stored description */
function descriptionChanged(stored, next) {
  if (next === undefined) return false;
  return String(next === null ? '' : next).trim() !== String(stored === null || stored === undefined ? '' : stored).trim();
}

const DESCRIPTION_LOCKED_ERROR = 'The description can only be edited while the task is planned.';

function parseNonNegativeInt(raw, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/**
 * Translates GET /api/tasks query parameters into a MongoDB filter and paging.
 * `status` accepts a comma-separated list.
 * @param {URLSearchParams} params
 * @param {string} projectId
 */
function buildTaskQuery(params, projectId) {
  const filter = { project: projectId };
  const status = params.get('status');
  if (status) {
    const list = status.split(',').map(s => s.trim()).filter(Boolean);
    if (list.length) filter.status = { $in: list };
  }
  for (const [param, field] of [['priority', 'priority'], ['assignee', 'assignee'], ['tag', 'tags'], ['type', 'type']]) {
    if (params.get(param)) filter[field] = params.get(param);
  }
  if (params.get('parentId') !== null) {
    const pid = params.get('parentId');
    filter.parentId = (pid === 'null' || pid === '') ? null : pid;
  }
  if (params.get('favorite') !== null) {
    const fav = params.get('favorite');
    filter.favorite = fav === 'true' || fav === '1';
  }
  const requested = parseNonNegativeInt(params.get('limit'), TASKS_MAX_LIMIT);
  const limit = Math.min(requested === 0 ? TASKS_MAX_LIMIT : requested, TASKS_MAX_LIMIT);
  const offset = parseNonNegativeInt(params.get('offset'), 0);
  const search = (params.get('search') || '').trim().toLowerCase();
  return { filter, limit, offset, search };
}

/** Case-insensitive match on name, description, OpenSpec id, type, tags and attachment names */
function taskMatchesSearch(task, term) {
  if (!term) return true;
  const text = [task.name, task.description, task['openspec-id'], task.type, ...(Array.isArray(task.tags) ? task.tags : [])]
    .filter(v => v !== undefined && v !== null)
    .join(' ')
    .toLowerCase();
  if (text.includes(term)) return true;
  return (Array.isArray(task.attachments) ? task.attachments : [])
    .some(a => a && typeof a.filename === 'string' && a.filename.toLowerCase().includes(term));
}

/** API shape of a stored task */
function normalizeTaskDoc(t) {
  const copy = {
    ...t,
    id: String(t.id || t._id),
    type: t.type || 'task',
    parentId: t.parentId || null,
    linkedTaskIds: Array.isArray(t.linkedTaskIds) ? t.linkedTaskIds : [],
    favorite: Boolean(t.favorite)
  };
  delete copy._id;
  return copy;
}

const USERNAME_PATTERN = /^[\w.-]{2,40}$/;
const PASSWORD_MIN_LENGTH = 8;

/**
 * Validates the fields an administrator sends to create or update a user.
 * @param {any} body
 * @param {{ partial?: boolean }} [opts] - partial: fields are optional (updates).
 * @returns {{ ok: true, value: object } | { ok: false, error: string }}
 */
function validateUserInput(body, { partial = false } = {}) {
  if (!isPlainObject(body)) return { ok: false, error: 'Body must be a JSON object.' };
  const value = {};
  if (!partial || body.username !== undefined) {
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    if (!USERNAME_PATTERN.test(username)) {
      return { ok: false, error: 'Username must be 2-40 letters, numbers, underscores, dots or hyphens.' };
    }
    value.username = username;
  }
  if (!partial || body.password !== undefined) {
    if (typeof body.password !== 'string' || body.password.length < PASSWORD_MIN_LENGTH) {
      return { ok: false, error: `Password must be at least ${PASSWORD_MIN_LENGTH} characters long.` };
    }
    value.password = body.password;
  }
  if (body.projects !== undefined) {
    if (!Array.isArray(body.projects) || body.projects.some(p => typeof p !== 'string' || !p.trim())) {
      return { ok: false, error: '"projects" must be an array of project ids.' };
    }
    value.projects = [...new Set(body.projects.map(p => p.trim()))];
  }
  if (body.isAdmin !== undefined) {
    if (typeof body.isAdmin !== 'boolean') return { ok: false, error: '"isAdmin" must be a boolean.' };
    value.isAdmin = body.isAdmin;
  }
  return { ok: true, value };
}

/**
 * Users visible to the requester: admins see everyone; other users only see
 * people who share a project with them, and only the shared projects.
 */
function visibleUsers(users, viewer) {
  if (viewer && viewer.isAdmin) return users;
  const mine = new Set(viewer && Array.isArray(viewer.projects) ? viewer.projects : []);
  return users
    .map(u => ({ ...u, projects: (u.projects || []).filter(p => mine.has(p)) }))
    .filter(u => u.projects.length > 0);
}

/**
 * Counts failed logins per username and blocks further attempts for a while.
 */
class LoginRateLimiter {
  constructor({ maxAttempts = 10, windowMs = 15 * 60 * 1000, now = () => Date.now() } = {}) {
    this.maxAttempts = maxAttempts;
    this.windowMs = windowMs;
    this.now = now;
    this.failures = new Map();
  }

  key(username) {
    return String(username || '').toLowerCase();
  }

  /** Milliseconds until the user may try again, or 0 when allowed */
  retryAfter(username) {
    const entry = this.failures.get(this.key(username));
    if (!entry) return 0;
    const elapsed = this.now() - entry.first;
    if (elapsed >= this.windowMs) {
      this.failures.delete(this.key(username));
      return 0;
    }
    return entry.count >= this.maxAttempts ? this.windowMs - elapsed : 0;
  }

  fail(username) {
    const k = this.key(username);
    const entry = this.failures.get(k);
    if (!entry || this.now() - entry.first >= this.windowMs) {
      this.failures.set(k, { count: 1, first: this.now() });
    } else {
      entry.count += 1;
    }
  }

  succeed(username) {
    this.failures.delete(this.key(username));
  }
}

const loginLimiter = new LoginRateLimiter();

/* ------------------------------------------------------------------
 * Comments. Stored in `task.comments` as a flat list; a reply carries the
 * `parentId` of the comment it answers, so threads nest to any depth.
 * ------------------------------------------------------------------ */

const COMMENT_MAX_LENGTH = 20000;

/**
 * Stable id for comments stored without one (old imports): derived from the
 * comment's content so every read returns the same id.
 */
function legacyCommentId(c, index) {
  const seed = `${index}|${c && c.timestamp}|${c && c.author}|${c && c.text}`;
  return 'comm-legacy-' + crypto.createHash('sha1').update(seed).digest('hex').slice(0, 12);
}

/** API shape of a stored comment */
function normalizeComment(c, index) {
  const src = isPlainObject(c) ? c : {};
  return {
    ...src,
    id: typeof src.id === 'string' && src.id ? src.id : legacyCommentId(src, index),
    parentId: typeof src.parentId === 'string' && src.parentId ? src.parentId : null,
    author: typeof src.author === 'string' ? src.author : '',
    text: src.deleted ? '' : (typeof src.text === 'string' ? src.text : ''),
    mentions: Array.isArray(src.mentions) ? src.mentions : [],
    timestamp: src.timestamp || null,
    deleted: Boolean(src.deleted)
  };
}

function normalizeComments(list) {
  return (Array.isArray(list) ? list : []).map(normalizeComment);
}

/**
 * Nests a flat comment list into threads (`replies` arrays), oldest first.
 * Replies whose parent is missing are shown at the top level so nothing is lost.
 */
function buildCommentTree(comments) {
  const nodes = new Map(comments.map(c => [c.id, { ...c, replies: [] }]));
  const roots = [];
  const byTime = (a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || ''));
  for (const node of nodes.values()) {
    const parent = node.parentId && node.parentId !== node.id ? nodes.get(node.parentId) : null;
    (parent ? parent.replies : roots).push(node);
  }
  const sortDeep = (list) => { list.sort(byTime); list.forEach(n => sortDeep(n.replies)); return list; };
  return sortDeep(roots);
}

/** Ids of `rootId` and every reply below it */
function commentSubtreeIds(comments, rootId) {
  const ids = new Set([rootId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const c of comments) {
      if (c.parentId && ids.has(c.parentId) && !ids.has(c.id)) { ids.add(c.id); grew = true; }
    }
  }
  return ids;
}

/** Comment text from a request body: trimmed, non-empty and bounded */
function validateCommentText(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, error: 'Comment "text" is required.' };
  if (raw.length > COMMENT_MAX_LENGTH) return { ok: false, error: `Comment text is limited to ${COMMENT_MAX_LENGTH} characters.` };
  return { ok: true, text: raw.trim() };
}

/**
 * `@username` mentions in text, as canonical names from `candidates`.
 * Mirrors js/mentions.js: longest names win, so "@ana.maria" never counts as "@ana".
 */
function extractMentions(text, candidates) {
  const source = String(text || '');
  const lower = source.toLowerCase();
  const boundary = (ch) => !ch || !/[\w@.-]/.test(ch);
  const names = [...new Set((candidates || []).filter(n => typeof n === 'string' && n))]
    .sort((a, b) => b.length - a.length);
  const found = [];
  const taken = [];
  for (const name of names) {
    const needle = '@' + name.toLowerCase();
    let from = 0;
    let idx;
    while ((idx = lower.indexOf(needle, from)) !== -1) {
      const end = idx + needle.length;
      from = end;
      if (!boundary(source[idx - 1]) || !boundary(source[end])) continue;
      if (taken.some(([s, e]) => idx < e && end > s)) continue;
      taken.push([idx, end]);
      if (!found.includes(name)) found.push(name);
    }
  }
  return found;
}

/** Who may edit or delete a comment: its author or an administrator */
function canModifyComment(comment, user) {
  if (user && user.isAdmin) return true;
  return Boolean(user && user.username && comment.author &&
    comment.author.toLowerCase() === String(user.username).toLowerCase());
}

/**
 * Notifications for a new comment: its mentions and, for a reply, the author
 * of the parent comment. Never notifies the actor or the same person twice.
 */
function commentNotifications({ comment, parent, task, projectId, projectName, actor, now = new Date() }) {
  const out = [];
  const seen = new Set([String(actor).toLowerCase()]);
  const excerpt = comment.text.length > 140 ? comment.text.slice(0, 137) + '…' : comment.text;
  const push = (recipient, type) => {
    const key = String(recipient || '').toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push({
      _id: `ntf-${crypto.randomUUID()}`,
      recipient,
      recipientLower: key,
      type,
      project: projectId,
      projectName: projectName || projectId,
      taskId: String(task.id || task._id),
      taskName: task.name || null,
      actor,
      data: { commentId: comment.id, parentId: comment.parentId, excerpt },
      createdAt: now.toISOString(),
      read: false
    });
  };
  if (parent && !parent.deleted) push(parent.author, 'comment_reply');
  comment.mentions.forEach(m => push(m, 'mention'));
  return out;
}

/**
 * Gives comments stored without an id the id that reads already show, so
 * replies and edits can point at them. Only touches entries still missing it.
 */
async function persistLegacyCommentIds(tasksCol, task, taskFilter) {
  const raw = Array.isArray(task.comments) ? task.comments : [];
  const set = {};
  const filter = { ...taskFilter };
  raw.forEach((c, i) => {
    if (isPlainObject(c) && !(typeof c.id === 'string' && c.id)) {
      set[`comments.${i}.id`] = legacyCommentId(c, i);
      filter[`comments.${i}.id`] = { $exists: false };
    }
  });
  if (Object.keys(set).length) await tasksCol.updateOne(filter, { $set: set });
}

/** Usernames that can be mentioned in a project: its members and the administrators */
async function projectUsernames(projectId) {
  const users = await mongoDb.collection('users')
    .find({ $or: [{ projects: projectId }, { isAdmin: true }] }, { projection: { username: 1 } })
    .toArray();
  return users.map(u => u.username).filter(Boolean);
}

/** Parses a JSON request body; throws an error carrying status 400 when it is malformed */
async function readJson(req) {
  const body = await readBody(req);
  try {
    return JSON.parse(body.toString('utf8'));
  } catch (err) {
    throw Object.assign(new Error('Invalid JSON: ' + err.message), { status: 400 });
  }
}

/**
 * Re-reads the token's user so deleted accounts lose access and role or
 * project changes apply at once instead of when the token expires.
 * @returns {Promise<boolean>} false when the account no longer exists.
 */
async function refreshAuthenticatedUser(req) {
  if (!mongoDb || !req.user || !req.user.username) return true;
  const userDoc = await mongoDb.collection('users').findOne(
    { usernameLower: String(req.user.username).toLowerCase() },
    { projection: { projects: 1, isAdmin: 1, username: 1 } }
  );
  if (!userDoc) return false;
  req.user.isAdmin = Boolean(userDoc.isAdmin);
  req.user.projects = Array.isArray(userDoc.projects) ? userDoc.projects : ['project-ludum'];
  return true;
}

/** Projects the authenticated user belongs to, read fresh from the users collection */
async function loadUserProjects(req) {
  let projects = req.user && Array.isArray(req.user.projects) ? req.user.projects : [];
  if (mongoDb && req.user && req.user.username) {
    const userDoc = await mongoDb.collection('users').findOne(
      { usernameLower: req.user.username.toLowerCase() },
      { projection: { projects: 1 } }
    ).catch(() => null);
    if (userDoc) projects = Array.isArray(userDoc.projects) ? userDoc.projects : ['project-ludum'];
  }
  req.user.projects = projects;
  return projects;
}

/** Finds a GridFS file by id (or by filename for legacy attachments without one) and checks access */
async function findAccessibleFile(req, { fileId, filename }) {
  const filesCol = mongoDb.collection('fs.files');
  const fileDoc = fileId
    ? await filesCol.findOne({ _id: parseFileId(fileId) })
    : await filesCol.find({ filename }).sort({ uploadDate: -1 }).limit(1).next();
  if (!fileDoc) return { ok: false, status: 404, error: 'File not found' };

  const isAdmin = Boolean(req.user && req.user.isAdmin);
  const userProjects = isAdmin ? [] : await loadUserProjects(req);
  const fileProject = fileDoc.metadata && fileDoc.metadata.project ? String(fileDoc.metadata.project) : null;
  let referencedProjects = [];
  if (!isAdmin && !fileProject) {
    const refs = await mongoDb.collection('tasks').find(
      { $or: [{ 'attachments.fileId': String(fileDoc._id) }, { 'attachments.filename': fileDoc.filename }] },
      { projection: { project: 1 } }
    ).toArray();
    referencedProjects = refs.map(t => t.project).filter(Boolean);
  }
  if (!fileAccessAllowed({ isAdmin, userProjects, fileProject, referencedProjects })) {
    return { ok: false, status: 403, error: 'Access denied to this file' };
  }
  return { ok: true, fileDoc };
}

async function resolveProjectContext(req) {
  if (!mongoDb || !mongoClient) {
    return { ok: false, status: 403, error: 'Not connected to MongoDB' };
  }

  let userProjects = req.user && Array.isArray(req.user.projects) ? req.user.projects : ['project-ludum'];
  if (req.user && req.user.username) {
    try {
      const userDoc = await mongoDb.collection('users').findOne(
        { usernameLower: req.user.username.toLowerCase() },
        { projection: { projects: 1 } }
      );
      if (userDoc) {
        userProjects = Array.isArray(userDoc.projects) ? userDoc.projects : ['project-ludum'];
        req.user.projects = userProjects;
      }
    } catch (e) {
      // ignore
    }
  }

  const isAdmin = req.user && Boolean(req.user.isAdmin);
  if (!isAdmin && userProjects.length === 0) {
    return {
      ok: false,
      status: 403,
      error: 'No projects assigned to user account.'
    };
  }

  const urlObj = new URL(req.url, 'http://localhost');
  const requestedProjectId = req.headers['x-project-id'] || urlObj.searchParams.get('projectId') || null;

  if (!isAdmin && requestedProjectId && !userProjects.includes(requestedProjectId)) {
    return {
      ok: false,
      status: 403,
      error: `Access denied. You are not a member of project "${requestedProjectId}".`
    };
  }

  const targetProjectId = requestedProjectId || userProjects[0] || 'project-ludum';

  const projectsCol = mongoDb.collection('projects');
  let projectDoc = await projectsCol.findOne({ _id: targetProjectId });
  if (!projectDoc) {
    projectDoc = await projectsCol.findOne({ id: targetProjectId });
  }
  if (!projectDoc && targetProjectId === 'project-ludum') {
    projectDoc = DEFAULT_PROJECT;
  }

  if (!projectDoc) {
    return {
      ok: false,
      status: 404,
      error: `Project "${targetProjectId}" not found.`
    };
  }

  if (!projectDoc['task-id-format'] && !projectDoc.taskIdFormat) {
    const format = targetProjectId === 'project-ludum' ? 'lud-' : `${targetProjectId}-`;
    projectDoc['task-id-format'] = format;
    projectDoc.taskIdFormat = format;
  }

  const projectId = projectDoc.id || projectDoc._id;
  await ensureProjectTaskTypes(mongoDb, projectId);

  return {
    ok: true,
    project: projectDoc,
    projectId
  };
}

async function handleApi(req, res, pathname, cors) {
  // 1. Connection status: GET /api/status or /api/mongo/status
  if ((pathname === '/api/status' || pathname === '/api/mongo/status') && req.method === 'GET') {
    const isConnected = !!mongoDb;
    let count = 0;
    let userCount = 0;
    if (isConnected) {
      try {
        count = await mongoDb.collection('tasks').countDocuments();
        userCount = await mongoDb.collection('users').countDocuments().catch(() => 0);
      } catch (e) {
        // ignore
      }
    }
    return sendJson(res, 200, {
      ok: true,
      app: 'bitacore',
      connected: isConnected,
      database: isConnected ? DB_NAME : null,
      taskCount: count,
      userCount
    }, cors);
  }

  // The connection is fixed server-side (VG_MONGO_URI); browsers cannot change it

  // 2.2 Bootstrap Status: GET /api/auth/bootstrap-status
  if (pathname === '/api/auth/bootstrap-status' && req.method === 'GET') {
    if (!mongoDb) {
      return sendJson(res, 200, { ok: true, bootstrapNeeded: false, error: 'Not connected to MongoDB' }, cors);
    }
    try {
      const userCount = await mongoDb.collection('users').countDocuments().catch(() => 0);
      return sendJson(res, 200, { ok: true, bootstrapNeeded: userCount === 0 }, cors);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message }, cors);
    }
  }

  // 2.3 Bootstrap Initial Administrator: POST /api/auth/bootstrap
  if (pathname === '/api/auth/bootstrap' && req.method === 'POST') {
    if (!mongoDb) {
      return sendJson(res, 403, { ok: false, error: 'Not connected to MongoDB. Please connect first.' }, cors);
    }
    try {
      const usersCol = mongoDb.collection('users');
      const userCount = await usersCol.countDocuments().catch(() => 0);
      if (userCount > 0) {
        return sendJson(res, 403, { ok: false, error: 'Bootstrap registration is disabled because users already exist.' }, cors);
      }

      const input = validateUserInput(await readJson(req));
      if (!input.ok) {
        return sendJson(res, 400, { ok: false, error: input.error }, cors);
      }
      const { username, password } = input.value;

      const passwordHash = hashPassword(password);
      const userDoc = {
        username,
        usernameLower: username.toLowerCase(),
        password: passwordHash,
        projects: ['project-ludum'],
        isAdmin: true,
        createdAt: new Date().toISOString()
      };
      await usersCol.insertOne(userDoc);
      const token = createToken(username, ['project-ludum'], true);
      return sendJson(res, 201, {
        ok: true,
        token,
        user: { username, projects: ['project-ludum'], isAdmin: true, createdAt: userDoc.createdAt }
      }, cors);
    } catch (err) {
      if (err.status) throw err;
      return sendJson(res, 500, { ok: false, error: 'Failed to bootstrap administrator: ' + err.message }, cors);
    }
  }

  // 3. Register User: POST /api/auth/register (restricted to administrator)
  if (pathname === '/api/auth/register' && req.method === 'POST') {
    if (!mongoDb) {
      return sendJson(res, 403, { ok: false, error: 'Not connected to MongoDB. Please connect first.' }, cors);
    }
    if (!isAdminUser(req)) {
      return sendJson(res, 403, { ok: false, error: 'Public registration is disabled. Only administrators can create users.' }, cors);
    }
    const input = validateUserInput(await readJson(req));
    if (!input.ok) {
      return sendJson(res, 400, { ok: false, error: input.error }, cors);
    }
    const { username, password } = input.value;

    try {
      const usersCol = mongoDb.collection('users');
      const lower = username.toLowerCase();
      const existing = await usersCol.findOne({ usernameLower: lower });
      if (existing) {
        return sendJson(res, 409, { ok: false, error: 'Username is already taken. Please choose another.' }, cors);
      }

      const projects = input.value.projects && input.value.projects.length > 0
        ? input.value.projects
        : ['project-ludum'];
      const passwordHash = hashPassword(password);
      const userDoc = {
        username,
        usernameLower: lower,
        password: passwordHash,
        projects,
        isAdmin: Boolean(input.value.isAdmin),
        createdAt: new Date().toISOString()
      };
      await usersCol.insertOne(userDoc);
      // No token for the new account: the administrator must not act as that user
      return sendJson(res, 201, {
        ok: true,
        user: { username, projects, isAdmin: userDoc.isAdmin, createdAt: userDoc.createdAt }
      }, cors);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: 'Failed to register user: ' + err.message }, cors);
    }
  }

  // 3.1 Login User: POST /api/auth/login
  if (pathname === '/api/auth/login' && req.method === 'POST') {
    if (!mongoDb) {
      return sendJson(res, 403, { ok: false, error: 'Not connected to MongoDB. Please connect first.' }, cors);
    }
    const parsed = await readJson(req);
    const username = (parsed && typeof parsed.username === 'string' ? parsed.username : '').trim();
    const password = parsed && typeof parsed.password === 'string' ? parsed.password : '';

    if (!username || !password) {
      return sendJson(res, 400, { ok: false, error: 'Username and password are required.' }, cors);
    }

    const waitMs = loginLimiter.retryAfter(username);
    if (waitMs > 0) {
      return sendJson(res, 429, { ok: false, error: 'Too many failed login attempts. Try again later.' },
        { ...cors, 'Retry-After': String(Math.ceil(waitMs / 1000)) });
    }

    try {
      const usersCol = mongoDb.collection('users');
      const lower = username.toLowerCase();
      const userDoc = await usersCol.findOne({ usernameLower: lower });
      if (!userDoc || !verifyPassword(password, userDoc.password)) {
        loginLimiter.fail(username);
        return sendJson(res, 401, { ok: false, error: 'Invalid username or password.' }, cors);
      }
      loginLimiter.succeed(username);

      const userProjects = Array.isArray(userDoc.projects) && userDoc.projects.length > 0
        ? userDoc.projects
        : ['project-ludum'];
      const isAdmin = Boolean(userDoc.isAdmin);
      const token = createToken(userDoc.username, userProjects, isAdmin);
      return sendJson(res, 200, {
        ok: true,
        token,
        user: { username: userDoc.username, projects: userProjects, isAdmin, createdAt: userDoc.createdAt }
      }, cors);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: 'Failed to authenticate: ' + err.message }, cors);
    }
  }

  // 3.2 Logout User: POST /api/auth/logout
  if (pathname === '/api/auth/logout' && req.method === 'POST') {
    // JWT tokens can't be invalidated server-side.
    // Server returns success; clients must discard the token.
    return sendJson(res, 200, { ok: true, message: 'Logged out. Discard your token.' }, cors);
  }

  // 3.3 List Users: GET /api/users
  if (pathname === '/api/users' && req.method === 'GET') {
    if (!mongoDb) {
      return sendJson(res, 403, { ok: false, error: 'Not connected to MongoDB' }, cors);
    }
    try {
      const list = await mongoDb.collection('users')
        .find({}, { projection: { password: 0 } })
        .sort({ username: 1 })
        .toArray();
      const users = visibleUsers(list.map(u => ({
        username: u.username,
        projects: Array.isArray(u.projects) && u.projects.length > 0 ? u.projects : ['project-ludum'],
        isAdmin: Boolean(u.isAdmin),
        createdAt: u.createdAt
      })), req.user);
      return sendJson(res, 200, { ok: true, users }, cors);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message }, cors);
    }
  }

  // 3.3.1 Admin Users Management: /api/admin/users
  if (pathname.startsWith('/api/admin/users')) {
    if (!mongoDb) {
      return sendJson(res, 403, { ok: false, error: 'Not connected to MongoDB' }, cors);
    }
    if (!isAdminUser(req)) {
      return sendJson(res, 403, { ok: false, error: 'Access denied. Administrative role required.' }, cors);
    }

    const subpath = pathname.replace('/api/admin/users', '').replace(/^\/+/, '');
    const usersCol = mongoDb.collection('users');

    // GET /api/admin/users -> List all users
    if (req.method === 'GET' && !subpath) {
      try {
        const list = await usersCol.find({}, { projection: { password: 0 } }).sort({ username: 1 }).toArray();
        const users = list.map(u => ({
          username: u.username,
          projects: Array.isArray(u.projects) && u.projects.length > 0 ? u.projects : ['project-ludum'],
          isAdmin: Boolean(u.isAdmin),
          createdAt: u.createdAt
        }));
        return sendJson(res, 200, { ok: true, users }, cors);
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message }, cors);
      }
    }

    // POST /api/admin/users -> Create user
    if (req.method === 'POST' && !subpath) {
      const input = validateUserInput(await readJson(req));
      if (!input.ok) {
        return sendJson(res, 400, { ok: false, error: input.error }, cors);
      }
      const { username, password } = input.value;
      const lower = username.toLowerCase();
      const existing = await usersCol.findOne({ usernameLower: lower });
      if (existing) {
        return sendJson(res, 409, { ok: false, error: 'Username already exists.' }, cors);
      }
      const projects = input.value.projects && input.value.projects.length > 0 ? input.value.projects : ['project-ludum'];
      const userDoc = {
        username,
        usernameLower: lower,
        password: hashPassword(password),
        projects,
        isAdmin: Boolean(input.value.isAdmin),
        createdAt: new Date().toISOString()
      };
      await usersCol.insertOne(userDoc);
      return sendJson(res, 201, {
        ok: true,
        user: { username, projects, isAdmin: userDoc.isAdmin, createdAt: userDoc.createdAt }
      }, cors);
    }

    // PUT /api/admin/users/:username -> Update user projects/password/isAdmin
    if (req.method === 'PUT' && subpath) {
      const targetUser = decodeURIComponent(subpath);
      const parsed = await readJson(req);
      if (isPlainObject(parsed) && parsed.password === '') delete parsed.password;
      const input = validateUserInput(isPlainObject(parsed) ? { ...parsed, username: undefined } : parsed, { partial: true });
      if (!input.ok) {
        return sendJson(res, 400, { ok: false, error: input.error }, cors);
      }
      const isSelf = req.user && String(req.user.username || '').toLowerCase() === targetUser.toLowerCase();
      if (isSelf && input.value.isAdmin === false) {
        return sendJson(res, 400, { ok: false, error: 'You cannot remove your own administrator role.' }, cors);
      }
      const updateFields = {};
      if (input.value.projects) updateFields.projects = input.value.projects;
      if (input.value.isAdmin !== undefined) updateFields.isAdmin = input.value.isAdmin;
      if (input.value.password) updateFields.password = hashPassword(input.value.password);
      updateFields.updatedAt = new Date().toISOString();

      const result = await usersCol.updateOne(
        { usernameLower: targetUser.toLowerCase() },
        { $set: updateFields }
      );
      if (result.matchedCount === 0) {
        return sendJson(res, 404, { ok: false, error: `User "${targetUser}" not found.` }, cors);
      }
      return sendJson(res, 200, { ok: true, message: `User "${targetUser}" updated.` }, cors);
    }

    // DELETE /api/admin/users/:username -> Delete user
    if (req.method === 'DELETE' && subpath) {
      const targetUser = decodeURIComponent(subpath);
      if (req.user && req.user.username && req.user.username.toLowerCase() === targetUser.toLowerCase()) {
        return sendJson(res, 400, { ok: false, error: 'You cannot delete your own administrator account.' }, cors);
      }
      const result = await usersCol.deleteOne({ usernameLower: targetUser.toLowerCase() });
      if (result.deletedCount === 0) {
        return sendJson(res, 404, { ok: false, error: `User "${targetUser}" not found.` }, cors);
      }
      return sendJson(res, 200, { ok: true, message: `User "${targetUser}" deleted.` }, cors);
    }
  }

  // 3.3.2 Admin Projects Management: /api/admin/projects
  if (pathname === '/api/admin/projects') {
    if (!mongoDb) {
      return sendJson(res, 403, { ok: false, error: 'Not connected to MongoDB' }, cors);
    }
    if (!isAdminUser(req)) {
      return sendJson(res, 403, { ok: false, error: 'Access denied. Administrative role required.' }, cors);
    }

    if (req.method === 'GET') {
      const allProjects = await mongoDb.collection('projects').find({}).toArray();
      const normalized = allProjects.map(p => ({
        id: p.id || p._id,
        name: p.name,
        description: p.description || '',
        'task-id-format': p['task-id-format'] || p.taskIdFormat || `${p.id || p._id}-`,
        createdAt: p.createdAt || null
      }));
      return sendJson(res, 200, { ok: true, projects: normalized }, cors);
    }

    if (req.method === 'POST') {
      const body = await readBody(req);
      let parsed;
      try { parsed = JSON.parse(body.toString('utf8')) || {}; } catch (e) {
        return sendJson(res, 400, { ok: false, error: 'Invalid JSON: ' + e.message }, cors);
      }

      const id = str(parsed.id).toLowerCase().replace(/[^a-z0-9_-]/g, '-');
      const name = str(parsed.name);
      const description = str(parsed.description);

      if (!id || id.length < 2) {
        return sendJson(res, 400, { ok: false, error: 'Project ID is required (min 2 alphanumeric/hyphen characters).' }, cors);
      }
      if (!name) {
        return sendJson(res, 400, { ok: false, error: 'Project display name is required.' }, cors);
      }

      const projectsCol = mongoDb.collection('projects');
      const existing = await projectsCol.findOne({ $or: [{ _id: id }, { id: id }] });
      if (existing) {
        return sendJson(res, 409, { ok: false, error: `Project with ID "${id}" already exists.` }, cors);
      }

      const format = `${id}-`;
      const newProjectDoc = {
        _id: id,
        id,
        name,
        description,
        'task-id-format': format,
        taskIdFormat: format,
        createdAt: new Date().toISOString()
      };
      await projectsCol.insertOne(newProjectDoc);

      // Seed the new project's default task types & tag registry
      try {
        await seedProjectDefaults(mongoDb, id);
      } catch (seedErr) {
        console.warn(`[Admin] Warning initializing new project "${id}":`, seedErr.message);
      }

      return sendJson(res, 201, { ok: true, project: newProjectDoc }, cors);
    }
  }

  // 3.3.3 List User Projects: GET /api/projects
  if (pathname === '/api/projects' && req.method === 'GET') {
    if (!mongoDb) {
      return sendJson(res, 403, { ok: false, error: 'Not connected to MongoDB' }, cors);
    }
    try {
      const isAdmin = req.user && Boolean(req.user.isAdmin);
      let projects;
      if (isAdmin) {
        projects = await mongoDb.collection('projects').find({}).toArray();
      } else {
        let userProjects = req.user && Array.isArray(req.user.projects) ? req.user.projects : ['project-ludum'];
        if (req.user && req.user.username) {
          const userDoc = await mongoDb.collection('users').findOne(
            { usernameLower: req.user.username.toLowerCase() },
            { projection: { projects: 1 } }
          );
          if (userDoc) {
            userProjects = Array.isArray(userDoc.projects) ? userDoc.projects : ['project-ludum'];
            req.user.projects = userProjects;
          }
        }
        if (userProjects.length === 0) {
          return sendJson(res, 200, { ok: true, projects: [] }, cors);
        }
        projects = await mongoDb.collection('projects')
          .find({ _id: { $in: userProjects } })
          .toArray();
      }

      const normalized = projects.map(p => {
        const format = p['task-id-format'] || p.taskIdFormat || (p.id === 'project-ludum' || p._id === 'project-ludum' ? 'lud-' : `${p.id || p._id}-`);
        return {
          id: p.id || p._id,
          name: p.name,
          description: p.description || '',
          'task-id-format': format,
          taskIdFormat: format
        };
      });

      const seesDefault = isAdmin || (req.user && Array.isArray(req.user.projects) && req.user.projects.includes(DEFAULT_PROJECT.id));
      if (seesDefault && !normalized.some(p => p.id === 'project-ludum')) {
        normalized.unshift({
          id: DEFAULT_PROJECT.id,
          name: DEFAULT_PROJECT.name,
          description: DEFAULT_PROJECT.description,
          'task-id-format': DEFAULT_PROJECT['task-id-format'],
          taskIdFormat: DEFAULT_PROJECT.taskIdFormat
        });
      }

      return sendJson(res, 200, { ok: true, projects: normalized }, cors);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: 'Failed to list projects: ' + err.message }, cors);
    }
  }

  // 3.4 List Task Types: GET /api/task-types
  if (pathname === '/api/task-types' && req.method === 'GET') {
    const projCtx = await resolveProjectContext(req);
    if (!projCtx.ok) {
      return sendJson(res, projCtx.status, { ok: false, error: projCtx.error }, cors);
    }
    try {
      const list = await mongoDb.collection('task_types')
        .find({ project: projCtx.projectId })
        .sort({ name: 1 })
        .toArray();
      const taskTypes = list.map(normalizeTaskType);
      return sendJson(res, 200, { ok: true, taskTypes, projectId: projCtx.projectId }, cors);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message }, cors);
    }
  }

  // 4. Tasks endpoints: GET / PUT / POST /api/tasks
  if (pathname === '/api/tasks') {
    const projCtx = await resolveProjectContext(req);
    if (!projCtx.ok) {
      return sendJson(res, projCtx.status, { ok: false, error: projCtx.error }, cors);
    }
    const projectId = projCtx.projectId;

    if (req.method === 'GET') {
      try {
        const urlObj = new URL(req.url, 'http://localhost');
        const { filter, limit, offset, search } = buildTaskQuery(urlObj.searchParams, projectId);
        const tasksCol = mongoDb.collection('tasks');
        const sort = { board_order: 1, updated_at: -1 };

        let total;
        let page;
        if (search) {
          // Free-text search runs before paging so `total` counts every match
          const matches = (await tasksCol.find(filter).sort(sort).toArray())
            .map(normalizeTaskDoc)
            .filter(t => taskMatchesSearch(t, search));
          total = matches.length;
          page = matches.slice(offset, offset + limit);
        } else {
          [total, page] = await Promise.all([
            tasksCol.countDocuments(filter),
            tasksCol.find(filter).sort(sort).skip(offset).limit(limit).toArray()
          ]);
          page = page.map(normalizeTaskDoc);
        }

        const tagDoc = await mongoDb.collection('tags').findOne({ _id: tagRegistryId(projectId) }).catch(() => null);
        const tags = tagDoc && Array.isArray(tagDoc.tags) ? tagDoc.tags : [];

        return sendJson(res, 200, {
          ok: true,
          projectId,
          tags,
          tasks: page,
          pagination: { total, returned: page.length, limit, offset }
        }, cors);
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: 'Failed to read tasks from MongoDB: ' + err.message }, cors);
      }
    }

    if (req.method === 'PUT' || req.method === 'POST') {
      const parsed = await readJson(req);

      // Check if this is a single task creation via POST
      if (req.method === 'POST' && parsed && typeof parsed === 'object' && !Array.isArray(parsed) && !Array.isArray(parsed.tasks) && (parsed.name || parsed.nombre)) {
        const invalid = validateTaskPayload({ ...parsed, name: parsed.name || parsed.nombre });
        if (invalid) {
          return sendJson(res, 400, { ok: false, error: invalid }, cors);
        }
        try {
          const now = new Date().toISOString();
          const taskName = (parsed.name || parsed.nombre).trim();
          if (!taskName) {
            return sendJson(res, 400, { ok: false, error: 'Task name is required' }, cors);
          }
          let id = parsed.id;
          if (!id) {
            const format = projCtx.project['task-id-format'] || projCtx.project.taskIdFormat || (projCtx.project.id === 'project-ludum' ? 'lud-' : `${projCtx.project.id}-`);
            id = await generateNextTaskId(mongoDb, format);
          }
          const singleDoc = {
            ...parsed,
            _id: id,
            id,
            project: projectId,
            name: taskName,
            type: parsed.type || 'task',
            parentId: parsed.parentId || null,
            linkedTaskIds: Array.isArray(parsed.linkedTaskIds) ? parsed.linkedTaskIds : [],
            status: parsed.status || 'planned',
            priority: parsed.priority || 'medium',
            favorite: Boolean(parsed.favorite),
            created_at: parsed.created_at || now,
            updated_at: parsed.updated_at || now,
            history: parsed.history || [{
              from_status: null,
              to_status: parsed.status || 'planned',
              timestamp: now,
              reason: 'Initial creation via API',
              user: req.user && req.user.username
            }],
            comments: parsed.comments || [],
            attachments: parsed.attachments || []
          };
          delete singleDoc.nombre;
          const clash = await mongoDb.collection('tasks').findOne({ _id: id, project: { $ne: projectId } }, { projection: { _id: 1 } });
          if (clash) {
            return sendJson(res, 409, { ok: false, error: `Task id "${id}" is already used by another project.` }, cors);
          }
          const before = await mongoDb.collection('tasks').findOne({ _id: id, project: projectId }, { projection: { status: 1, description: 1 } });
          if (before && !isDescriptionEditable(before.status) && descriptionChanged(before.description, parsed.description)) {
            return sendJson(res, 409, { ok: false, error: DESCRIPTION_LOCKED_ERROR }, cors);
          }
          await mongoDb.collection('tasks').updateOne({ _id: id, project: projectId }, { $set: singleDoc }, { upsert: true });
          const normalized = { ...singleDoc };
          delete normalized._id;
          return sendJson(res, 201, { ok: true, id, task: normalized, projectId }, cors);
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: 'Failed to create task: ' + err.message }, cors);
        }
      }

      const tasksList = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.tasks) ? parsed.tasks : null);
      if (!tasksList) {
        return sendJson(res, 400, { ok: false, error: 'JSON payload must contain an array of tasks or { tags, tasks }' }, cors);
      }
      for (let i = 0; i < tasksList.length; i++) {
        const invalid = validateTaskPayload(tasksList[i], { requireId: true });
        if (invalid) {
          return sendJson(res, 400, { ok: false, error: `Task #${i}: ${invalid}` }, cors);
        }
      }
      const seenIds = new Set();
      for (const t of tasksList) {
        const id = t.id || t._id;
        if (seenIds.has(id)) {
          return sendJson(res, 400, { ok: false, error: `Duplicate task id "${id}".` }, cors);
        }
        seenIds.add(id);
      }

      try {
        // Save tags registry
        if (parsed && Array.isArray(parsed.tags)) {
          await mongoDb.collection('tags').updateOne(
            { _id: tagRegistryId(projectId) },
            { $set: { project: projectId, tags: parsed.tags, updatedAt: new Date() } },
            { upsert: true }
          );
        }

        const taskCol = mongoDb.collection('tasks');
        const stored = new Map((await taskCol.find(
          { project: projectId, _id: { $in: [...seenIds] } },
          { projection: { status: 1, description: 1 } }
        ).toArray()).map(d => [String(d._id), d]));
        const descriptionLocked = [];
        if (tasksList.length > 0) {
          const ops = tasksList.map(t => {
            const id = t.id || t._id;
            const before = stored.get(id);
            const keepDescription = before && !isDescriptionEditable(before.status) &&
              descriptionChanged(before.description, t.description);
            if (keepDescription) descriptionLocked.push(id);
            const doc = {
              ...t,
              _id: id,
              id,
              project: projectId,
              type: t.type || 'task',
              parentId: t.parentId || null,
              linkedTaskIds: Array.isArray(t.linkedTaskIds) ? t.linkedTaskIds : []
            };
            // The stored description stays: it is locked outside "planned"
            if (keepDescription) delete doc.description;
            return {
              updateOne: {
                // A task id owned by another project fails instead of being overwritten
                filter: { _id: id, project: projectId },
                update: { $set: doc },
                upsert: true
              }
            };
          });
          await taskCol.bulkWrite(ops, { ordered: false });
        }

        // Remove deleted tasks from collection. An empty list never wipes the
        // project: single deletions go through DELETE /api/tasks/<id>
        const currentIds = tasksList.map(t => t.id || t._id);
        if (currentIds.length > 0) {
          await taskCol.deleteMany({ project: projectId, _id: { $nin: currentIds } });
        }

        return sendJson(res, 200, { ok: true, count: tasksList.length, descriptionLocked, projectId }, cors);
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: 'Failed to save tasks to MongoDB: ' + err.message }, cors);
      }
    }
  }

  // 5. Single Task: PUT / DELETE /api/tasks/<id>
  const taskMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
  if (taskMatch) {
    const projCtx = await resolveProjectContext(req);
    if (!projCtx.ok) {
      return sendJson(res, projCtx.status, { ok: false, error: projCtx.error }, cors);
    }
    const projectId = projCtx.projectId;
    const taskId = decodeURIComponent(taskMatch[1]);

    // GET method for single task
    if (req.method === 'GET') {
      try {
        const doc = await mongoDb.collection('tasks').findOne({ _id: taskId, project: projectId });
        if (!doc) {
          return sendJson(res, 404, { ok: false, error: 'Task not found' }, cors);
        }
        return sendJson(res, 200, { ok: true, task: normalizeTaskDoc(doc), projectId }, cors);
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message }, cors);
      }
    }

    if (req.method === 'DELETE') {
      try {
        const exists = await mongoDb.collection('tasks').findOne({ _id: taskId, project: projectId }, { projection: { _id: 1 } });
        if (!exists) {
          return sendJson(res, 404, { ok: false, error: 'Task not found' }, cors);
        }
        const descendantIds = await getAllDescendantIds(mongoDb, projectId, taskId);
        const allIdsToDelete = [taskId, ...descendantIds];
        await mongoDb.collection('tasks').deleteMany({ project: projectId, _id: { $in: allIdsToDelete } });
        await mongoDb.collection('attachments').deleteMany({ project: projectId, taskId: { $in: allIdsToDelete } });
        await mongoDb.collection('tasks').updateMany(
          { project: projectId, linkedTaskIds: { $in: allIdsToDelete } },
          { $pull: { linkedTaskIds: { $in: allIdsToDelete } } }
        );
        return sendJson(res, 200, { ok: true, deletedCount: allIdsToDelete.length, deletedIds: allIdsToDelete, projectId }, cors);
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message }, cors);
      }
    }

    if (req.method === 'PUT') {
      const task = await readJson(req);
      const invalid = validateTaskPayload(task);
      if (invalid) {
        return sendJson(res, 400, { ok: false, error: invalid }, cors);
      }
      const bodyId = task.id !== undefined ? task.id : task._id;
      if (bodyId !== undefined && bodyId !== taskId) {
        return sendJson(res, 400, { ok: false, error: 'Task id in the body does not match the URL.' }, cors);
      }
      try {
        const now = new Date().toISOString();

        // Hierarchy validation: self-referencing check
        if (task.parentId && task.parentId === taskId) {
          return sendJson(res, 400, { ok: false, error: 'A task cannot be its own subtask' }, cors);
        }

        // Check if status changed to record history entry
        const existing = await mongoDb.collection('tasks').findOne({ _id: taskId, project: projectId });

        if (existing && !isDescriptionEditable(existing.status) && descriptionChanged(existing.description, task.description)) {
          return sendJson(res, 409, { ok: false, error: DESCRIPTION_LOCKED_ERROR }, cors);
        }

        // Hierarchy validation: cycle and sibling checks
        if (task.parentId) {
          const descendants = await getAllDescendantIds(mongoDb, projectId, taskId);
          if (descendants.includes(task.parentId)) {
            return sendJson(res, 400, { ok: false, error: 'Cannot set parentId to a descendant task (cycle detected)' }, cors);
          }
          if (existing && existing.parentId) {
            const parentDoc = await mongoDb.collection('tasks').findOne({ _id: task.parentId, project: projectId });
            if (parentDoc && parentDoc.parentId && parentDoc.parentId === existing.parentId) {
              return sendJson(res, 400, { ok: false, error: 'Cannot assign a sibling task as a subtask' }, cors);
            }
          }
        }

        if (existing) {
          task._id = taskId;
          task.id = taskId;
          task.type = task.type || existing.type || 'task';
          task.parentId = task.parentId !== undefined ? (task.parentId || null) : (existing.parentId || null);
          task.linkedTaskIds = task.linkedTaskIds !== undefined
            ? (Array.isArray(task.linkedTaskIds) ? task.linkedTaskIds : [])
            : (Array.isArray(existing.linkedTaskIds) ? existing.linkedTaskIds : []);
          // Preserve created_at, update updated_at
          task.updated_at = now;
          delete task.created_at;
          if (!task.history) task.history = Array.isArray(existing.history) ? [...existing.history] : [];

          // If status changed, append a history entry
          const prevStatus = existing.status;
          const newStatus = task.status;
          if (newStatus !== undefined && prevStatus !== newStatus) {
            task.history.push({
              from_status: prevStatus || null,
              to_status: newStatus,
              timestamp: now,
              reason: 'Status changed via API',
              user: req.user && req.user.username
            });
          }
        } else {
          task._id = taskId;
          task.id = taskId;
          task.type = task.type || 'task';
          task.parentId = task.parentId || null;
          task.linkedTaskIds = Array.isArray(task.linkedTaskIds) ? task.linkedTaskIds : [];
          task.created_at = now;
          task.updated_at = now;
          if (!task.history) task.history = [];
        }

        task.project = projectId;
        const clash = existing ? null : await mongoDb.collection('tasks').findOne({ _id: taskId, project: { $ne: projectId } }, { projection: { _id: 1 } });
        if (clash) {
          return sendJson(res, 409, { ok: false, error: `Task id "${taskId}" is already used by another project.` }, cors);
        }
        await mongoDb.collection('tasks').updateOne({ _id: taskId, project: projectId }, { $set: task }, { upsert: true });
        const saved = await mongoDb.collection('tasks').findOne({ _id: taskId, project: projectId });
        return sendJson(res, existing ? 200 : 201, { ok: true, task: normalizeTaskDoc(saved || task), projectId }, cors);
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message }, cors);
      }
    }
  }

  // 5.1 Comments and replies: /api/tasks/<id>/comments[/<commentId>]
  const commentMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/comments(?:\/([^/]+))?\/?$/);
  if (commentMatch) {
    const projCtx = await resolveProjectContext(req);
    if (!projCtx.ok) {
      return sendJson(res, projCtx.status, { ok: false, error: projCtx.error }, cors);
    }
    const projectId = projCtx.projectId;
    const taskId = decodeURIComponent(commentMatch[1]);
    const commentId = commentMatch[2] ? decodeURIComponent(commentMatch[2]) : null;
    const tasksCol = mongoDb.collection('tasks');
    const taskFilter = { _id: taskId, project: projectId };

    if (!['GET', 'POST', 'PUT', 'DELETE'].includes(req.method) || (!commentId && ['PUT', 'DELETE'].includes(req.method))) {
      return sendJson(res, 405, { ok: false, error: `Method ${req.method} not allowed here` }, cors);
    }

    const task = await tasksCol.findOne(taskFilter);
    if (!task) {
      return sendJson(res, 404, { ok: false, error: 'Task not found' }, cors);
    }
    if (req.method !== 'GET') {
      await persistLegacyCommentIds(tasksCol, task, taskFilter);
    }
    const comments = normalizeComments(task.comments);
    const index = commentId ? comments.findIndex(c => c.id === commentId) : -1;
    const target = index >= 0 ? comments[index] : null;
    if (commentId && !target) {
      return sendJson(res, 404, { ok: false, error: 'Comment not found' }, cors);
    }

    // GET /comments (?tree=true nests replies) and GET /comments/<id> (with its replies)
    if (req.method === 'GET') {
      if (target) {
        const ids = commentSubtreeIds(comments, target.id);
        // The target's own parent is outside the subtree, so it comes back as the single root
        const [thread] = buildCommentTree(comments.filter(c => ids.has(c.id)));
        return sendJson(res, 200, { ok: true, comment: thread, projectId }, cors);
      }
      const tree = new URL(req.url, 'http://localhost').searchParams.get('tree') === 'true';
      return sendJson(res, 200, {
        ok: true,
        taskId,
        count: comments.filter(c => !c.deleted).length,
        comments: tree ? buildCommentTree(comments) : comments,
        projectId
      }, cors);
    }

    // DELETE carries no body
    const parsed = req.method === 'DELETE' ? {} : await readJson(req);
    if (!isPlainObject(parsed)) {
      return sendJson(res, 400, { ok: false, error: 'Body must be a JSON object.' }, cors);
    }
    const now = new Date().toISOString();

    // POST /comments { text, parentId? } or POST /comments/<id> { text } (reply to <id>)
    if (req.method === 'POST') {
      const text = validateCommentText(parsed.text);
      if (!text.ok) return sendJson(res, 400, { ok: false, error: text.error }, cors);

      let parent = target;
      if (!parent && parsed.parentId !== undefined && parsed.parentId !== null) {
        if (typeof parsed.parentId !== 'string' || !parsed.parentId) {
          return sendJson(res, 400, { ok: false, error: '"parentId" must be a comment id or null.' }, cors);
        }
        parent = comments.find(c => c.id === parsed.parentId) || null;
        if (!parent) {
          return sendJson(res, 400, { ok: false, error: `Parent comment "${parsed.parentId}" does not exist in this task.` }, cors);
        }
      }
      if (parent && parent.deleted) {
        return sendJson(res, 400, { ok: false, error: 'Cannot reply to a deleted comment.' }, cors);
      }

      const comment = {
        id: `comm-${Date.now()}-${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`,
        parentId: parent ? parent.id : null,
        author: req.user.username,
        text: text.text,
        mentions: extractMentions(text.text, await projectUsernames(projectId)),
        timestamp: now
      };
      await tasksCol.updateOne(taskFilter, { $push: { comments: comment }, $set: { updated_at: now } });

      const notifications = commentNotifications({
        comment, parent, task, projectId, projectName: projCtx.project.name, actor: req.user.username
      });
      if (notifications.length) {
        await mongoDb.collection('notifications').insertMany(notifications, { ordered: false })
          .catch(err => console.warn('[Comments] Could not store notifications:', err.message));
      }
      return sendJson(res, 201, { ok: true, comment: normalizeComment(comment), projectId }, cors);
    }

    if (!canModifyComment(target, req.user)) {
      return sendJson(res, 403, { ok: false, error: 'Only the author or an administrator can change this comment.' }, cors);
    }
    // Guard every positional update: if the list shifted meanwhile, report a conflict
    const atIndex = { ...taskFilter, [`comments.${index}.id`]: target.id };

    // PUT /comments/<id> { text }
    if (req.method === 'PUT') {
      if (target.deleted) {
        return sendJson(res, 409, { ok: false, error: 'A deleted comment cannot be edited.' }, cors);
      }
      const text = validateCommentText(parsed.text);
      if (!text.ok) return sendJson(res, 400, { ok: false, error: text.error }, cors);
      const mentions = extractMentions(text.text, await projectUsernames(projectId));
      const result = await tasksCol.updateOne(atIndex, {
        $set: {
          [`comments.${index}.text`]: text.text,
          [`comments.${index}.mentions`]: mentions,
          [`comments.${index}.editedAt`]: now,
          updated_at: now
        }
      });
      if (result.matchedCount === 0) {
        return sendJson(res, 409, { ok: false, error: 'The comments changed meanwhile. Reload and try again.' }, cors);
      }
      return sendJson(res, 200, {
        ok: true,
        comment: { ...target, text: text.text, mentions, editedAt: now },
        projectId
      }, cors);
    }

    // DELETE /comments/<id>: a comment with replies keeps its place in the thread
    if (req.method === 'DELETE') {
      if (comments.some(c => c.parentId === target.id)) {
        const result = await tasksCol.updateOne(atIndex, {
          $set: {
            [`comments.${index}.deleted`]: true,
            [`comments.${index}.text`]: '',
            [`comments.${index}.mentions`]: [],
            [`comments.${index}.deletedAt`]: now,
            [`comments.${index}.deletedBy`]: req.user.username,
            updated_at: now
          }
        });
        if (result.matchedCount === 0) {
          return sendJson(res, 409, { ok: false, error: 'The comments changed meanwhile. Reload and try again.' }, cors);
        }
        return sendJson(res, 200, { ok: true, mode: 'soft', removedIds: [], projectId }, cors);
      }

      // Hard delete, then drop deleted ancestors that no longer have replies
      const removedIds = [target.id];
      let parentId = target.parentId;
      while (parentId) {
        const p = comments.find(c => c.id === parentId);
        if (!p || !p.deleted) break;
        const otherReplies = comments.some(c => c.parentId === p.id && !removedIds.includes(c.id));
        if (otherReplies) break;
        removedIds.push(p.id);
        parentId = p.parentId;
      }
      await tasksCol.updateOne(taskFilter, { $pull: { comments: { id: { $in: removedIds } } }, $set: { updated_at: now } });
      return sendJson(res, 200, { ok: true, mode: 'hard', removedIds, projectId }, cors);
    }
  }

  // 6. Attachment endpoints: /api/tasks/<id>/attachments
  const taskAttachmentsMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/attachments\/?$/);
  if (taskAttachmentsMatch) {
    const projCtx = await resolveProjectContext(req);
    if (!projCtx.ok) {
      return sendJson(res, projCtx.status, { ok: false, error: projCtx.error }, cors);
    }
    const projectId = projCtx.projectId;
    const taskId = decodeURIComponent(taskAttachmentsMatch[1]);

    if (req.method === 'GET') {
      // List attachments
      try {
        const task = await mongoDb.collection('tasks').findOne({ _id: taskId, project: projectId });
        if (!task) return sendJson(res, 404, { ok: false, error: 'Task not found' }, cors);
        return sendJson(res, 200, { ok: true, attachments: task.attachments || [] }, cors);
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message }, cors);
      }
    }

    if (req.method === 'POST') {
      // Upload file to task
      try {
        const body = await readBody(req);
        const contentType = req.headers['content-type'] || '';
        const { fields, files } = parseMultipartBody(body, contentType);
        if (files.length === 0) return sendJson(res, 400, { ok: false, error: 'No file uploaded' }, cors);
        if (files.length > 1) return sendJson(res, 400, { ok: false, error: 'Only one file can be uploaded at a time' }, cors);
        const file = files[0];
        if (!file.filename || !file.data) return sendJson(res, 400, { ok: false, error: 'Invalid file data' }, cors);
        const attachment = {
          filename: file.filename,
          contentType: MIME_TYPES[path.extname(file.filename).toLowerCase()] || 'application/octet-stream',
          size: file.data.length,
          uploadedAt: new Date().toISOString(),
          userId: req.user?.username || null
        };
        const result = await mongoDb.collection('tasks').updateOne(
          { _id: taskId, project: projectId },
          { $push: { attachments: attachment }, $set: { updated_at: new Date().toISOString() } }
        );
        if (result.matchedCount === 0) return sendJson(res, 404, { ok: false, error: 'Task not found' }, cors);
        return sendJson(res, 200, { ok: true, attachment, message: 'File uploaded successfully' }, cors);
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: 'Failed to upload file: ' + err.message }, cors);
      }
    }

    if (req.method === 'DELETE') {
      // Delete all attachments for a task
      try {
        const result = await mongoDb.collection('tasks').updateOne(
          { _id: taskId, project: projectId },
          { $set: { 'attachments': [], 'updated_at': new Date().toISOString() } }
        );
        if (result.matchedCount === 0) return sendJson(res, 404, { ok: false, error: 'Task not found' }, cors);
        return sendJson(res, 200, { ok: true, message: 'All attachments deleted' }, cors);
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message }, cors);
      }
    }
  }

  // 7. Single attachment CRUD for a task: /api/tasks/<id>/attachments/<filename>
  const singleAttachmentMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/attachments\/([^/]+)$/);
  if (singleAttachmentMatch) {
    const projCtx = await resolveProjectContext(req);
    if (!projCtx.ok) {
      return sendJson(res, projCtx.status, { ok: false, error: projCtx.error }, cors);
    }
    const projectId = projCtx.projectId;
    const taskId = decodeURIComponent(singleAttachmentMatch[1]);
    const filename = decodeURIComponent(singleAttachmentMatch[2]);

    if (!isSafeSegment(taskId) || !isSafeSegment(filename)) {
      return sendJson(res, 400, { ok: false, error: 'Invalid task id or filename' }, cors);
    }

    if (req.method === 'GET') {
      try {
        const task = await mongoDb.collection('tasks').findOne({ _id: taskId, project: projectId });
        if (!task || !task.attachments) return sendJson(res, 404, { ok: false, error: 'Attachment not found' }, cors);
        const att = task.attachments.find(a => a.filename === filename);
        if (!att) return sendJson(res, 404, { ok: false, error: 'Attachment not found' }, cors);
        return sendJson(res, 200, { ok: true, attachment: att }, cors);
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message }, cors);
      }
    }

    if (req.method === 'PUT') {
      // Upload/update file for task
      try {
        const body = await readBody(req);
        const contentType = req.headers['content-type'] || '';
        
        // Parse multipart data
        const { fields, files } = parseMultipartBody(body, contentType);
        
        // Expect exactly one file
        if (files.length === 0) {
          return sendJson(res, 400, { ok: false, error: 'No file uploaded' }, cors);
        }
        if (files.length > 1) {
          return sendJson(res, 400, { ok: false, error: 'Only one file can be uploaded at a time' }, cors);
        }
        
        const file = files[0];
        if (!file.filename || !file.data) {
          return sendJson(res, 400, { ok: false, error: 'Invalid file data' }, cors);
        }
        
        // Create/update attachment object
        const attachment = {
          filename: file.filename,
          contentType: req.headers['content-type']?.includes('boundary') 
            ? (file.data.length > 0 ? 'application/octet-stream' : '')
            : 'application/octet-stream',
          size: file.data.length,
          uploadedAt: new Date().toISOString(),
          userId: req.user?.username || null
        };
        
        if (attachment.contentType === 'application/octet-stream') {
          const ext = path.extname(file.filename).toLowerCase();
          attachment.contentType = MIME_TYPES[ext] || 'application/octet-stream';
        }
        
        // First remove any existing attachment with same filename, then add new one
        await mongoDb.collection('tasks').updateOne(
          { _id: taskId, project: projectId },
          { 
            $pull: { attachments: { filename: file.filename } },
            $set: { updated_at: new Date().toISOString() }
          }
        );
        
        // Then add the new attachment
        const result = await mongoDb.collection('tasks').updateOne(
          { _id: taskId, project: projectId },
          { 
            $push: { attachments: attachment },
            $set: { updated_at: new Date().toISOString() }
          }
        );
        
        if (result.matchedCount === 0) {
          return sendJson(res, 404, { ok: false, error: 'Task not found' }, cors);
        }
        
        return sendJson(res, 200, { 
          ok: true, 
          attachment: attachment,
          message: 'File uploaded successfully' 
        }, cors);
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: 'Failed to upload file: ' + err.message }, cors);
      }
    }

    if (req.method === 'DELETE') {
      try {
        const result = await mongoDb.collection('tasks').updateOne(
          { _id: taskId, project: projectId },
          { $pull: { attachments: { filename: filename } }, $set: { updated_at: new Date().toISOString() } }
        );
        if (result.matchedCount === 0) {
          return sendJson(res, 404, { ok: false, error: 'Task not found' }, cors);
        }
        if (result.modifiedCount === 0) {
          return sendJson(res, 404, { ok: false, error: 'Attachment not found' }, cors);
        }
        return sendJson(res, 200, { ok: true }, cors);
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message }, cors);
      }
    }
  }

  // Legacy attachment endpoints (backwards-compatible with original /api/attachments)
  if (pathname === '/api/attachments' && req.method === 'GET') {
    const projCtx = await resolveProjectContext(req);
    if (!projCtx.ok) {
      return sendJson(res, projCtx.status, { ok: false, error: projCtx.error }, cors);
    }
    const projectId = projCtx.projectId;
    try {
      const list = await mongoDb.collection('attachments')
        .find({ project: projectId }, { projection: { data: 0 } })
        .toArray();
      return sendJson(res, 200, list, cors);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message }, cors);
    }
  }

  // Legacy single attachment: GET / PUT / DELETE /api/attachments/<taskId>/<filename>
  const attMatch = pathname.match(/^\/api\/attachments\/([^/]+)\/([^/]+)$/);
  if (attMatch) {
    const projCtx = await resolveProjectContext(req);
    if (!projCtx.ok) {
      return sendJson(res, projCtx.status, { ok: false, error: projCtx.error }, cors);
    }
    const projectId = projCtx.projectId;
    const taskId = decodeURIComponent(attMatch[1]);
    const filename = decodeURIComponent(attMatch[2]);
    if (!isSafeSegment(taskId) || !isSafeSegment(filename)) {
      return sendJson(res, 400, { ok: false, error: 'Invalid task id or filename' }, cors);
    }

    if (req.method === 'GET') {
      try {
        const doc = await mongoDb.collection('attachments').findOne({ taskId, filename, project: projectId });
        if (!doc || !doc.data) {
          return sendJson(res, 404, { ok: false, error: 'Attachment not found in MongoDB' }, cors);
        }
        const ext = path.extname(filename).toLowerCase();
        const contentType = doc.contentType || MIME_TYPES[ext] || 'application/octet-stream';
        const buffer = doc.data.buffer ? Buffer.from(doc.data.buffer) : doc.data;
        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Length': buffer.length,
          'Cache-Control': 'no-cache',
          ...cors
        });
        return res.end(buffer);
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message }, cors);
      }
    }

    if (req.method === 'PUT') {
      try {
        const body = await readBody(req);
        const ext = path.extname(filename).toLowerCase();
        const contentType = req.headers['content-type'] || MIME_TYPES[ext] || 'application/octet-stream';
        await mongoDb.collection('attachments').updateOne(
          { taskId, filename, project: projectId },
          {
            $set: {
              taskId,
              filename,
              project: projectId,
              data: body,
              size: body.length,
              contentType,
              updatedAt: new Date()
            }
          },
          { upsert: true }
        );
        return sendJson(res, 200, { ok: true, size: body.length }, cors);
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message }, cors);
      }
    }

    if (req.method === 'DELETE') {
      try {
        await mongoDb.collection('attachments').deleteOne({ taskId, filename, project: projectId });
        return sendJson(res, 200, { ok: true }, cors);
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message }, cors);
      }
    }
  }

  // 7.1 GridFS files: POST /api/files, GET|DELETE /api/files/<id>, GET|DELETE /api/files?filename=
  const fileMatch = pathname.match(/^\/api\/files(?:\/([^/]+))?$/);
  if (fileMatch) {
    if (!mongoDb) {
      return sendJson(res, 403, { ok: false, error: 'Not connected to MongoDB' }, cors);
    }
    const bucket = new GridFSBucket(mongoDb);
    const urlObj = new URL(req.url, 'http://localhost');
    const fileId = fileMatch[1] ? decodeURIComponent(fileMatch[1]) : null;

    if (req.method === 'POST' && !fileId) {
      const projCtx = await resolveProjectContext(req);
      if (!projCtx.ok) {
        return sendJson(res, projCtx.status, { ok: false, error: projCtx.error }, cors);
      }
      const body = await readBody(req);
      const { files } = parseMultipartBody(body, req.headers['content-type'] || '');
      if (files.length !== 1 || !files[0].filename) {
        return sendJson(res, 400, { ok: false, error: 'Send exactly one file in the "file" field' }, cors);
      }
      const file = files[0];
      if (!isSafeSegment(file.filename)) {
        return sendJson(res, 400, { ok: false, error: 'Invalid filename' }, cors);
      }
      const contentType = file.contentType || MIME_TYPES[path.extname(file.filename).toLowerCase()] || 'application/octet-stream';
      const upload = bucket.openUploadStream(file.filename, {
        metadata: {
          contentType,
          originalFilename: file.filename,
          project: projCtx.projectId,
          uploadedBy: req.user && req.user.username
        }
      });
      await new Promise((resolve, reject) => {
        upload.once('finish', resolve);
        upload.once('error', reject);
        upload.end(file.data);
      });
      return sendJson(res, 201, {
        ok: true,
        fileId: String(upload.id),
        filename: file.filename,
        contentType,
        length: file.data.length
      }, cors);
    }

    if (req.method === 'GET' || req.method === 'DELETE') {
      const filename = urlObj.searchParams.get('filename');
      if (!fileId && !filename) {
        return sendJson(res, 400, { ok: false, error: 'File id or "filename" is required' }, cors);
      }
      const access = await findAccessibleFile(req, { fileId, filename });
      if (!access.ok) {
        return sendJson(res, access.status, { ok: false, error: access.error }, cors);
      }
      const { fileDoc } = access;

      if (req.method === 'DELETE') {
        await bucket.delete(fileDoc._id);
        return sendJson(res, 200, { ok: true }, cors);
      }

      const meta = fileDoc.metadata || {};
      const contentType = meta.contentType || fileDoc.contentType ||
        MIME_TYPES[path.extname(fileDoc.filename || '').toLowerCase()] || 'application/octet-stream';
      const headers = {
        'Content-Type': contentType,
        'Content-Length': fileDoc.length,
        'Cache-Control': 'private, no-cache',
        'X-Content-Type-Options': 'nosniff',
        ...cors
      };
      if (urlObj.searchParams.get('download') === 'true') {
        headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(fileDoc.filename || 'file')}`;
      }
      res.writeHead(200, headers);
      const stream = bucket.openDownloadStream(fileDoc._id);
      stream.on('error', () => res.destroy());
      return stream.pipe(res);
    }
  }

  // 7.2 Notifications for the authenticated user: /api/notifications
  const notifMatch = pathname.match(/^\/api\/notifications(?:\/([^/]+))?(?:\/(read))?$/);
  if (notifMatch) {
    if (!mongoDb) {
      return sendJson(res, 403, { ok: false, error: 'Not connected to MongoDB' }, cors);
    }
    const col = mongoDb.collection('notifications');
    const me = String(req.user.username || '').toLowerCase();
    const [, segment, readSuffix] = notifMatch;

    // GET /api/notifications?limit=50
    if (req.method === 'GET' && !segment) {
      const urlObj = new URL(req.url, 'http://localhost');
      const limit = Math.min(Math.max(parseInt(urlObj.searchParams.get('limit') || '50', 10) || 50, 1), 200);
      const [notifications, unreadCount] = await Promise.all([
        col.find({ recipientLower: me }).sort({ createdAt: -1 }).limit(limit).toArray(),
        col.countDocuments({ recipientLower: me, read: false })
      ]);
      return sendJson(res, 200, { ok: true, notifications, unreadCount }, cors);
    }

    // POST /api/notifications { notifications: [...] }
    if (req.method === 'POST' && !segment) {
      const body = await readBody(req);
      let parsed;
      try { parsed = JSON.parse(body.toString('utf8')) || {}; } catch (e) {
        return sendJson(res, 400, { ok: false, error: 'Invalid JSON: ' + e.message }, cors);
      }
      const projects = req.user.isAdmin ? [] : await loadUserProjects(req);
      const result = sanitizeNotifications(parsed && parsed.notifications, { ...req.user, projects });
      if (!result.ok) {
        return sendJson(res, 400, { ok: false, error: result.error }, cors);
      }
      await col.insertMany(result.docs, { ordered: false });
      return sendJson(res, 201, { ok: true, count: result.docs.length }, cors);
    }

    // POST /api/notifications/read-all
    if (req.method === 'POST' && segment === 'read-all' && !readSuffix) {
      const r = await col.updateMany(
        { recipientLower: me, read: false },
        { $set: { read: true, readAt: new Date().toISOString() } }
      );
      return sendJson(res, 200, { ok: true, updated: r.modifiedCount }, cors);
    }

    // POST /api/notifications/<id>/read
    if (req.method === 'POST' && segment && readSuffix) {
      const id = decodeURIComponent(segment);
      const r = await col.updateOne(
        { _id: id, recipientLower: me },
        { $set: { read: true, readAt: new Date().toISOString() } }
      );
      if (r.matchedCount === 0) {
        return sendJson(res, 404, { ok: false, error: 'Notification not found' }, cors);
      }
      return sendJson(res, 200, { ok: true }, cors);
    }
  }

  // 8. Tags endpoints: GET / POST /api/tags
  if (pathname === '/api/tags') {
    const projCtx = await resolveProjectContext(req);
    if (!projCtx.ok) {
      return sendJson(res, projCtx.status, { ok: false, error: projCtx.error }, cors);
    }
    const projectId = projCtx.projectId;

    if (req.method === 'GET') {
      try {
        const tagDoc = await mongoDb.collection('tags').findOne({ _id: tagRegistryId(projectId) });
        const tags = tagDoc && Array.isArray(tagDoc.tags) ? tagDoc.tags : [];
        return sendJson(res, 200, { ok: true, tags, projectId }, cors);
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message }, cors);
      }
    }

    if (req.method === 'POST') {
      const parsed = await readJson(req);
      try {
        const raw = isPlainObject(parsed) ? (parsed.tag || parsed.name) : null;
        const tagName = typeof raw === 'string' ? raw.trim() : '';
        if (!tagName) {
          return sendJson(res, 400, { ok: false, error: 'Tag name is required' }, cors);
        }
        await mongoDb.collection('tags').updateOne(
          { _id: tagRegistryId(projectId) },
          { $addToSet: { tags: tagName }, $set: { project: projectId, updatedAt: new Date() } },
          { upsert: true }
        );
        return sendJson(res, 201, { ok: true, tag: tagName, projectId }, cors);
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message }, cors);
      }
    }
  }

  // 9. Project Task Types Management: /api/projects/:projectId/task-types
  const taskTypeMatch = pathname.match(/^\/api\/projects\/([^\/]+)\/task-types(?:\/([^\/]+))?$/);
  if (taskTypeMatch) {
    if (!mongoDb) {
      return sendJson(res, 403, { ok: false, error: 'Not connected to MongoDB' }, cors);
    }
    if (!isAdminUser(req)) {
      return sendJson(res, 403, { ok: false, error: 'Access denied. Administrative role required.' }, cors);
    }
    const projectId = decodeURIComponent(taskTypeMatch[1]);
    const typeId = taskTypeMatch[2] ? decodeURIComponent(taskTypeMatch[2]) : null;

    const projectsCol = mongoDb.collection('projects');
    let projectDoc = await projectsCol.findOne({ $or: [{ _id: projectId }, { id: projectId }] });
    if (!projectDoc && projectId === 'project-ludum') projectDoc = DEFAULT_PROJECT;
    if (!projectDoc) {
      return sendJson(res, 404, { ok: false, error: `Project "${projectId}" not found.` }, cors);
    }

    if (req.method === 'GET' && !typeId) {
      const list = await mongoDb.collection('task_types').find({ project: projectId }).sort({ name: 1 }).toArray();
      const taskTypes = list.map(normalizeTaskType);
      return sendJson(res, 200, { ok: true, taskTypes, projectId }, cors);
    }

    if (req.method === 'POST' && !typeId) {
      const body = await readBody(req);
      let parsed;
      try { parsed = JSON.parse(body.toString('utf8')) || {}; } catch (e) {
        return sendJson(res, 400, { ok: false, error: 'Invalid JSON: ' + e.message }, cors);
      }
      const id = str(parsed.id || parsed.name).toLowerCase().replace(/[^a-z0-9_-]/g, '-');
      const name = str(parsed.name) || id;
      const icon = str(parsed.icon) || 'check square outline';
      const color = str(parsed.color) || 'blue';

      if (!id || !name) {
        return sendJson(res, 400, { ok: false, error: 'Task type ID and name are required.' }, cors);
      }
      const existing = await mongoDb.collection('task_types').findOne({ _id: taskTypeDocId(projectId, id) });
      if (existing) {
        return sendJson(res, 409, { ok: false, error: `Task type "${id}" already exists in project.` }, cors);
      }
      const doc = taskTypeDoc(projectId, { id, name, icon, color });
      await mongoDb.collection('task_types').insertOne(doc);
      return sendJson(res, 201, { ok: true, taskType: doc, projectId }, cors);
    }

    if (req.method === 'PUT' && typeId) {
      const body = await readBody(req);
      let parsed;
      try { parsed = JSON.parse(body.toString('utf8')) || {}; } catch (e) {
        return sendJson(res, 400, { ok: false, error: 'Invalid JSON: ' + e.message }, cors);
      }
      const updateData = {};
      if (str(parsed.name)) updateData.name = str(parsed.name);
      if (str(parsed.icon)) updateData.icon = str(parsed.icon);
      if (str(parsed.color)) updateData.color = str(parsed.color);
      if (Object.keys(updateData).length === 0) {
        return sendJson(res, 400, { ok: false, error: 'Nothing to update: send "name", "icon" or "color".' }, cors);
      }

      const result = await mongoDb.collection('task_types').updateOne(
        { _id: taskTypeDocId(projectId, typeId) },
        { $set: updateData }
      );
      if (result.matchedCount === 0) {
        return sendJson(res, 404, { ok: false, error: `Task type "${typeId}" not found.` }, cors);
      }
      return sendJson(res, 200, { ok: true, message: `Task type "${typeId}" updated.`, projectId }, cors);
    }

    if (req.method === 'DELETE' && typeId) {
      if (typeId === 'task') {
        return sendJson(res, 400, { ok: false, error: 'The default "task" type cannot be deleted.' }, cors);
      }
      const reassignResult = await mongoDb.collection('tasks').updateMany(
        { project: projectId, type: typeId },
        { $set: { type: 'task', updated_at: new Date().toISOString() } }
      );
      await mongoDb.collection('task_types').deleteOne(
        { _id: taskTypeDocId(projectId, typeId) }
      );
      return sendJson(res, 200, {
        ok: true,
        message: `Task type "${typeId}" deleted.`,
        reassignedTasksCount: reassignResult.modifiedCount,
        projectId
      }, cors);
    }
  }

  // 10. Project Tags Management: /api/projects/:projectId/tags
  const tagMatch = pathname.match(/^\/api\/projects\/([^\/]+)\/tags(?:\/([^\/]+))?$/);
  if (tagMatch) {
    if (!mongoDb) {
      return sendJson(res, 403, { ok: false, error: 'Not connected to MongoDB' }, cors);
    }
    if (!isAdminUser(req)) {
      return sendJson(res, 403, { ok: false, error: 'Access denied. Administrative role required.' }, cors);
    }
    const projectId = decodeURIComponent(tagMatch[1]);
    const tagName = tagMatch[2] ? decodeURIComponent(tagMatch[2]) : null;

    const projectsCol = mongoDb.collection('projects');
    let projectDoc = await projectsCol.findOne({ $or: [{ _id: projectId }, { id: projectId }] });
    if (!projectDoc && projectId === 'project-ludum') projectDoc = DEFAULT_PROJECT;
    if (!projectDoc) {
      return sendJson(res, 404, { ok: false, error: `Project "${projectId}" not found.` }, cors);
    }

    if (req.method === 'GET' && !tagName) {
      const tagDoc = await mongoDb.collection('tags').findOne({ _id: tagRegistryId(projectId) });
      const rawTags = tagDoc && Array.isArray(tagDoc.tags) ? tagDoc.tags : [];
      const allTasks = await mongoDb.collection('tasks').find({ project: projectId }, { projection: { tags: 1 } }).toArray();
      const countMap = {};
      allTasks.forEach(t => {
        (t.tags || []).forEach(name => {
          const k = String(name).toLowerCase();
          countMap[k] = (countMap[k] || 0) + 1;
        });
      });
      const tagsWithCounts = rawTags.map(t => {
        const name = typeof t === 'string' ? t : t.name;
        const color = (t && typeof t === 'object' && t.color) ? t.color : 'grey';
        return {
          name,
          color,
          taskCount: countMap[String(name).toLowerCase()] || 0
        };
      });
      return sendJson(res, 200, { ok: true, tags: tagsWithCounts, projectId }, cors);
    }

    if (req.method === 'POST' && !tagName) {
      const body = await readBody(req);
      let parsed;
      try { parsed = JSON.parse(body.toString('utf8')) || {}; } catch (e) {
        return sendJson(res, 400, { ok: false, error: 'Invalid JSON: ' + e.message }, cors);
      }
      const newTagName = str(parsed.tag || parsed.name);
      const color = str(parsed.color) || 'blue';
      if (!newTagName) {
        return sendJson(res, 400, { ok: false, error: 'Tag name is required.' }, cors);
      }
      const tagDoc = await mongoDb.collection('tags').findOne({ _id: tagRegistryId(projectId) });
      const tagsList = tagDoc && Array.isArray(tagDoc.tags) ? tagDoc.tags : [];
      const lower = newTagName.toLowerCase();
      if (tagsList.some(t => (typeof t === 'string' ? t : t.name).toLowerCase() === lower)) {
        return sendJson(res, 409, { ok: false, error: `Tag "${newTagName}" already exists.` }, cors);
      }
      tagsList.push({ name: newTagName, color });
      await mongoDb.collection('tags').updateOne(
        { _id: tagRegistryId(projectId) },
        { $set: { project: projectId, tags: tagsList, updatedAt: new Date() } },
        { upsert: true }
      );
      return sendJson(res, 201, { ok: true, tag: { name: newTagName, color }, projectId }, cors);
    }

    if (req.method === 'PUT' && tagName) {
      const body = await readBody(req);
      let parsed;
      try { parsed = JSON.parse(body.toString('utf8')) || {}; } catch (e) {
        return sendJson(res, 400, { ok: false, error: 'Invalid JSON: ' + e.message }, cors);
      }
      const newName = str(parsed.newName || parsed.name);
      const color = str(parsed.color) || null;
      if (!newName) {
        return sendJson(res, 400, { ok: false, error: 'New tag name is required.' }, cors);
      }

      const taskUpdate = await mongoDb.collection('tasks').updateMany(
        { project: projectId, tags: tagName },
        { $set: { "tags.$[elem]": newName, updated_at: new Date().toISOString() } },
        { arrayFilters: [{ "elem": tagName }] }
      );

      const tagDoc = await mongoDb.collection('tags').findOne({ _id: tagRegistryId(projectId) });
      let tagsList = tagDoc && Array.isArray(tagDoc.tags) ? tagDoc.tags : [];
      tagsList = tagsList.map(t => {
        const curName = typeof t === 'string' ? t : t.name;
        if (curName.toLowerCase() === tagName.toLowerCase()) {
          return { name: newName, color: color || (typeof t === 'object' && t.color ? t.color : 'blue') };
        }
        return typeof t === 'string' ? { name: t, color: 'grey' } : t;
      });
      await mongoDb.collection('tags').updateOne(
        { _id: tagRegistryId(projectId) },
        { $set: { project: projectId, tags: tagsList, updatedAt: new Date() } },
        { upsert: true }
      );

      return sendJson(res, 200, {
        ok: true,
        message: `Tag "${tagName}" renamed to "${newName}".`,
        updatedTasksCount: taskUpdate.modifiedCount,
        projectId
      }, cors);
    }

    if (req.method === 'DELETE' && tagName) {
      const taskUpdate = await mongoDb.collection('tasks').updateMany(
        { project: projectId, tags: tagName },
        { $pull: { tags: tagName }, $set: { updated_at: new Date().toISOString() } }
      );

      const tagDoc = await mongoDb.collection('tags').findOne({ _id: tagRegistryId(projectId) });
      let tagsList = tagDoc && Array.isArray(tagDoc.tags) ? tagDoc.tags : [];
      tagsList = tagsList.filter(t => {
        const curName = typeof t === 'string' ? t : t.name;
        return curName.toLowerCase() !== tagName.toLowerCase();
      });
      await mongoDb.collection('tags').updateOne(
        { _id: tagRegistryId(projectId) },
        { $set: { project: projectId, tags: tagsList, updatedAt: new Date() } },
        { upsert: true }
      );

      return sendJson(res, 200, {
        ok: true,
        message: `Tag "${tagName}" deleted and removed from tasks.`,
        affectedTasksCount: taskUpdate.modifiedCount,
        projectId
      }, cors);
    }
  }

  return sendJson(res, 404, { ok: false, error: 'Unknown API endpoint' }, cors);
}

function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain' });
    return res.end('Method Not Allowed');
  }

  const targetFile = (pathname === '/' || pathname === '/index.html')
    ? INDEX_FILE
    : path.join(APP_DIR, pathname.replace(/^\/+/, ''));

  const safeTarget = path.normalize(targetFile);
  const relative = path.relative(APP_DIR, safeTarget);
  const isHidden = relative.split(path.sep).some(seg => seg.startsWith('.'));
  if ((!safeTarget.startsWith(APP_DIR + path.sep) && safeTarget !== INDEX_FILE) || isHidden) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    return res.end('Forbidden');
  }

  fs.stat(safeTarget, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('404 Not Found');
    }

    const ext = path.extname(safeTarget).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache, no-store, must-revalidate'
    });

    if (req.method === 'HEAD') return res.end();

    const stream = fs.createReadStream(safeTarget);
    stream.on('error', streamErr => {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Error reading file: ' + streamErr.message);
    });
    stream.pipe(res);
  });
}

function createServer() {
  return http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url, 'http://localhost');
    const pathname = parsedUrl.pathname;

    if (pathname.startsWith('/api/')) {
      const cors = corsHeaders(req);
      if (cors === null) {
        return sendJson(res, 403, { error: `Origin ${req.headers.origin} is not allowed` });
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, cors);
        return res.end();
      }

      // JWT auth middleware - verifyRequest protects all routes except public ones
      const verify = verifyRequest(req, res, pathname);
      if (!verify.valid) {
        return sendJson(res, 401, verify.error, cors);
      }

      try {
        if (!(await refreshAuthenticatedUser(req))) {
          return sendJson(res, 401, { ok: false, error: 'User account no longer exists' }, cors);
        }
        await handleApi(req, res, pathname, cors);
      } catch (err) {
        if (!res.headersSent) sendJson(res, err.status || 500, { ok: false, error: err.message }, cors);
      }
      return;
    }

    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      return res.end('Bad Request');
    }
    serveStatic(req, res, decoded);
  });
}

const RECONNECT_DELAY_MS = 15000;

/** Connects once; on failure keeps retrying in the background so a late MongoDB start recovers */
async function connectWithRetry(uri) {
  try {
    await connectMongo(uri);
  } catch (err) {
    console.warn(`MongoDB connection failed: ${err.message}. Retrying in ${RECONNECT_DELAY_MS / 1000}s...`);
    setTimeout(() => { connectWithRetry(uri); }, RECONNECT_DELAY_MS).unref();
  }
}

async function main() {
  try {
    const port = await findAvailablePort(FIRST_PORT, MAX_ATTEMPTS);
    const server = createServer();

    // The connection string only comes from the server configuration
    if (DEFAULT_URI) {
      console.log(`Connecting to MongoDB using configured URI...`);
      await connectWithRetry(DEFAULT_URI);
    } else {
      console.warn('No MongoDB URI configured. Set VG_MONGO_URI (or pass it as the first argument).');
    }

    server.listen(port, '127.0.0.1', () => {
      const url = `http://localhost:${port}/`;
      console.log(`\nbitacore running: ${url} (Press Ctrl+C to stop)`);
      console.log(`MongoDB target: database "${DB_NAME}", collection "tasks"`);
      if (mongoDb) {
        console.log(`Status: Connected to MongoDB (${maskUri(activeUri)})\n`);
      } else {
        console.log(`Status: MongoDB not connected yet\n`);
      }
      if (!process.env.VG_NO_OPEN) openBrowser(url);
    });

    const shutdown = async () => {
      console.log('\nStopping bitacore...');
      await disconnectMongo();
      server.close(() => process.exit(0));
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  } catch (err) {
    console.error(`Error starting bitacore: ${err.message}`);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
} else {
  module.exports = {
    createServer,
    connectMongo,
    disconnectMongo,
    hashPassword,
    verifyPassword,
    fileAccessAllowed,
    sanitizeNotifications,
    parseMultipartBody,
    isValidTaskId,
    validateTaskPayload,
    isDescriptionEditable,
    descriptionChanged,
    buildTaskQuery,
    taskMatchesSearch,
    validateUserInput,
    visibleUsers,
    LoginRateLimiter,
    normalizeComments,
    buildCommentTree,
    commentSubtreeIds,
    validateCommentText,
    extractMentions,
    canModifyComment,
    commentNotifications,
    /** Test hook: use an in-memory database instead of a real MongoDB connection */
    setDatabaseForTests(db) {
      mongoDb = db;
      mongoClient = db ? { close: async () => {} } : null;
      loginLimiter.failures.clear();
    }
  };
}