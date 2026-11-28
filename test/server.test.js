const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer, hashPassword, verifyPassword } = require('../server');

test('hashPassword salts and verifyPassword accepts the right password only', () => {
  const a = hashPassword('secret');
  assert.notEqual(a, hashPassword('secret'));
  assert.equal(verifyPassword('secret', a), true);
  assert.equal(verifyPassword('wrong', a), false);
});

test('verifyPassword rejects malformed stored values', () => {
  assert.equal(verifyPassword('x', undefined), false);
  assert.equal(verifyPassword('x', 'nocolon'), false);
});

test('API rejects unauthenticated requests with 401', async () => {
  const server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/api/tasks`);
    assert.equal(res.status, 401);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('API rejects non-loopback origins with 403', async () => {
  const server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/api/status`, {
      headers: { Origin: 'https://evil.example.com' }
    });
    assert.equal(res.status, 403);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

const crypto = require('crypto');
const { createToken } = require('../auth');
const { fileAccessAllowed, sanitizeNotifications } = require('../server');

function pbkdf2Hash(password, salt = crypto.randomBytes(16)) {
  const hash = crypto.pbkdf2Sync(password, salt, 100000, 32, 'sha256');
  return `pbkdf2:${salt.toString('hex')}:${hash.toString('hex')}`;
}

async function withServer(fn) {
  const server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address();
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const adminAuth = { Authorization: `Bearer ${createToken('ana', ['p1'], true)}` };

test('verifyPassword accepts PBKDF2 hashes created by the old browser client', () => {
  const stored = pbkdf2Hash('secret');
  assert.equal(verifyPassword('secret', stored), true);
  assert.equal(verifyPassword('wrong', stored), false);
});

test('verifyPassword rejects malformed PBKDF2 values', () => {
  assert.equal(verifyPassword('x', 'pbkdf2:'), false);
  assert.equal(verifyPassword('x', 'pbkdf2:abcd'), false);
  assert.equal(verifyPassword('x', 'pbkdf2:abcd:'), false);
  assert.equal(verifyPassword('x', 'pbkdf2:abcd:ef:00'), false);
});

test('browsers can no longer change the MongoDB connection', async () => {
  await withServer(async (base) => {
    for (const path of ['/api/mongo/connect', '/api/mongo/disconnect']) {
      const anon = await fetch(base + path, { method: 'POST', body: '{"uri":"mongodb://evil"}' });
      assert.equal(anon.status, 401, `${path} must require a token`);
      const authed = await fetch(base + path, { method: 'POST', headers: adminAuth, body: '{"uri":"mongodb://evil"}' });
      assert.equal(authed.status, 404, `${path} must not exist`);
    }
  });
});

test('/api/status does not expose the connection string', async () => {
  await withServer(async (base) => {
    const body = await (await fetch(base + '/api/status')).json();
    assert.equal(body.connected, false);
    assert.equal('maskedUri' in body, false);
  });
});

test('files and notifications endpoints require a token', async () => {
  await withServer(async (base) => {
    for (const path of ['/api/files/abc', '/api/files?filename=a.png', '/api/notifications']) {
      assert.equal((await fetch(base + path)).status, 401, path);
    }
    assert.equal((await fetch(base + '/api/files', { method: 'POST' })).status, 401);
  });
});

test('files and notifications endpoints report 403 while MongoDB is down', async () => {
  await withServer(async (base) => {
    assert.equal((await fetch(base + '/api/files/abc', { headers: adminAuth })).status, 403);
    assert.equal((await fetch(base + '/api/notifications', { headers: adminAuth })).status, 403);
  });
});

test('fileAccessAllowed: admins see everything', () => {
  assert.equal(fileAccessAllowed({ isAdmin: true, userProjects: [], fileProject: 'other' }), true);
});

test('fileAccessAllowed: new files are scoped by their project metadata', () => {
  assert.equal(fileAccessAllowed({ isAdmin: false, userProjects: ['p1'], fileProject: 'p1' }), true);
  assert.equal(fileAccessAllowed({ isAdmin: false, userProjects: ['p1'], fileProject: 'p2', referencedProjects: ['p1'] }), false);
});

test('fileAccessAllowed: legacy files need a task reference in one of the user projects', () => {
  assert.equal(fileAccessAllowed({ isAdmin: false, userProjects: ['p1'], referencedProjects: ['p2', 'p1'] }), true);
  assert.equal(fileAccessAllowed({ isAdmin: false, userProjects: ['p1'], referencedProjects: ['p2'] }), false);
  assert.equal(fileAccessAllowed({ isAdmin: false, userProjects: ['p1'] }), false);
});

test('sanitizeNotifications forces the actor and builds clean documents', () => {
  const now = new Date('2026-11-28T10:00:00.000Z');
  const result = sanitizeNotifications([{
    _id: 'ntf-1', recipient: 'Bob', type: 'assigned', project: 'p1', taskId: 7,
    actor: 'mallory', read: true, extra: 'dropped', data: { a: 1 }
  }], { username: 'ana', projects: ['p1'] }, now);
  assert.equal(result.ok, true);
  assert.deepEqual(result.docs[0], {
    _id: 'ntf-1', recipient: 'Bob', recipientLower: 'bob', type: 'assigned', project: 'p1',
    projectName: 'p1', taskId: '7', taskName: null, actor: 'ana', data: { a: 1 },
    createdAt: '2026-11-28T10:00:00.000Z', read: false
  });
});

test('sanitizeNotifications rejects bad batches and foreign projects', () => {
  const user = { username: 'ana', projects: ['p1'] };
  const valid = { recipient: 'bob', type: 't', project: 'p1' };
  assert.equal(sanitizeNotifications([], user).ok, false);
  assert.equal(sanitizeNotifications('nope', user).ok, false);
  assert.equal(sanitizeNotifications(Array(201).fill(valid), user).ok, false);
  assert.equal(sanitizeNotifications([{ type: 't', project: 'p1' }], user).ok, false);
  assert.equal(sanitizeNotifications([{ ...valid, project: 'p2' }], user).ok, false);
  assert.equal(sanitizeNotifications([{ ...valid, project: 'p2' }], { ...user, isAdmin: true }).ok, true);
});

test('sanitizeNotifications replaces unsafe ids', () => {
  const { docs } = sanitizeNotifications([{ _id: { $gt: '' }, recipient: 'bob', type: 't', project: 'p1' }], { username: 'ana', projects: ['p1'] });
  assert.match(docs[0]._id, /^ntf-[0-9a-f-]{36}$/);
});

const { parseMultipartBody } = require('../server');

function multipart(boundary, parts) {
  const chunks = [];
  for (const p of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n${p.headers}\r\n\r\n`), Buffer.isBuffer(p.data) ? p.data : Buffer.from(p.data), Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return Buffer.concat(chunks);
}

test('parseMultipartBody keeps binary file content intact', () => {
  const data = Buffer.from([0, 13, 10, 45, 45, 255, 13, 10]);
  const body = multipart('XyZ', [
    { headers: 'Content-Disposition: form-data; name="file"; filename="captura ñ.png"\r\nContent-Type: image/png', data },
    { headers: 'Content-Disposition: form-data; name="note"', data: 'hola' }
  ]);
  const { fields, files } = parseMultipartBody(body, 'multipart/form-data; boundary=XyZ');
  assert.deepEqual(fields, { note: 'hola' });
  assert.equal(files.length, 1);
  assert.equal(files[0].filename, 'captura ñ.png');
  assert.equal(files[0].contentType, 'image/png');
  assert.deepEqual([...files[0].data], [...data]);
});

test('parseMultipartBody accepts quoted boundaries and ignores non-multipart bodies', () => {
  const body = multipart('a b', [{ headers: 'Content-Disposition: form-data; name="file"; filename="x.txt"', data: 'x' }]);
  assert.equal(parseMultipartBody(body, 'multipart/form-data; boundary="a b"').files[0].data.toString(), 'x');
  assert.deepEqual(parseMultipartBody(Buffer.from('{}'), 'application/json'), { fields: {}, files: [] });
  assert.deepEqual(parseMultipartBody('not a buffer', 'multipart/form-data; boundary=x'), { fields: {}, files: [] });
});
