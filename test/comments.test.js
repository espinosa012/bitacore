const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createServer, setDatabaseForTests,
  normalizeComments, buildCommentTree, commentSubtreeIds, validateCommentText,
  extractMentions, canModifyComment, commentNotifications
} = require('../server');
const { createToken } = require('../auth');
const { createFakeDb } = require('./fake-mongo');

/* ------------------------------------------------------------------
 * Pure helpers
 * ------------------------------------------------------------------ */

test('normalizeComments fills defaults and gives id-less comments a stable id', () => {
  const raw = [{ text: 'old', author: 'ana', timestamp: 't1' }, { id: 'c2', parentId: '', text: 'x' }, 'garbage'];
  const a = normalizeComments(raw);
  const b = normalizeComments(raw);
  assert.match(a[0].id, /^comm-legacy-[0-9a-f]{12}$/);
  assert.equal(a[0].id, b[0].id);
  assert.notEqual(a[0].id, a[2].id);
  assert.equal(a[1].parentId, null);
  assert.deepEqual(a[1].mentions, []);
  assert.equal(a[1].deleted, false);
  assert.equal(a[2].text, '');
  assert.deepEqual(normalizeComments(undefined), []);
});

test('normalizeComments hides the text of deleted comments', () => {
  assert.equal(normalizeComments([{ id: 'c', text: 'secret', deleted: true }])[0].text, '');
});

test('buildCommentTree nests replies at any depth, oldest first, and keeps orphans', () => {
  const list = normalizeComments([
    { id: 'b', text: 'b', timestamp: '2' },
    { id: 'a', text: 'a', timestamp: '1' },
    { id: 'a2', parentId: 'a', timestamp: '4' },
    { id: 'a1', parentId: 'a', timestamp: '3' },
    { id: 'a1x', parentId: 'a1', timestamp: '5' },
    { id: 'orphan', parentId: 'gone', timestamp: '6' },
    { id: 'self', parentId: 'self', timestamp: '7' }
  ]);
  const tree = buildCommentTree(list);
  assert.deepEqual(tree.map(n => n.id), ['a', 'b', 'orphan', 'self']);
  assert.deepEqual(tree[0].replies.map(n => n.id), ['a1', 'a2']);
  assert.deepEqual(tree[0].replies[0].replies.map(n => n.id), ['a1x']);
  assert.deepEqual(tree[1].replies, []);
});

test('commentSubtreeIds collects a comment and all of its descendants', () => {
  const list = [{ id: 'a' }, { id: 'b', parentId: 'a' }, { id: 'c', parentId: 'b' }, { id: 'd' }];
  assert.deepEqual([...commentSubtreeIds(list, 'a')].sort(), ['a', 'b', 'c']);
  assert.deepEqual([...commentSubtreeIds(list, 'd')], ['d']);
});

test('validateCommentText requires non-empty bounded strings', () => {
  assert.deepEqual(validateCommentText('  hola  '), { ok: true, text: 'hola' });
  assert.equal(validateCommentText('   ').ok, false);
  assert.equal(validateCommentText(42).ok, false);
  assert.equal(validateCommentText({ $ne: '' }).ok, false);
  assert.equal(validateCommentText('x'.repeat(20001)).ok, false);
});

test('extractMentions matches known users only, longest name first, respecting word boundaries', () => {
  const users = ['ana', 'ana.maria', 'bob'];
  assert.deepEqual(extractMentions('hi @ana.maria and @BOB, cc @ana', users), ['ana.maria', 'ana', 'bob']);
  assert.deepEqual(extractMentions('mail ana@ana.com or @anax or @carl', users), []);
  assert.deepEqual(extractMentions('@bob @bob', users), ['bob']);
  assert.deepEqual(extractMentions('', users), []);
});

test('canModifyComment allows the author (any case) and administrators only', () => {
  const c = { author: 'Ana' };
  assert.equal(canModifyComment(c, { username: 'ana' }), true);
  assert.equal(canModifyComment(c, { username: 'bob' }), false);
  assert.equal(canModifyComment(c, { username: 'bob', isAdmin: true }), true);
  assert.equal(canModifyComment({ author: '' }, { username: '' }), false);
});

test('commentNotifications notifies the parent author and mentions once, never the actor', () => {
  const now = new Date('2026-12-18T10:00:00.000Z');
  const docs = commentNotifications({
    comment: { id: 'c2', parentId: 'c1', text: 'ok @carl @ana', mentions: ['carl', 'ana', 'Bob'] },
    parent: { id: 'c1', author: 'Bob' },
    task: { id: 'lud-1', name: 'Task' },
    projectId: 'p1',
    projectName: 'Project',
    actor: 'ana',
    now
  });
  assert.deepEqual(docs.map(d => [d.recipient, d.type]), [['Bob', 'comment_reply'], ['carl', 'mention']]);
  assert.equal(docs[0].data.commentId, 'c2');
  assert.equal(docs[0].data.parentId, 'c1');
  assert.equal(docs[0].taskId, 'lud-1');
  assert.equal(docs[0].createdAt, now.toISOString());
  assert.equal(docs[0].read, false);

  const none = commentNotifications({
    comment: { id: 'c3', parentId: 'c1', text: 'x', mentions: [] },
    parent: { id: 'c1', author: 'Bob', deleted: true },
    task: { id: 't' }, projectId: 'p1', actor: 'ana'
  });
  assert.deepEqual(none, []);
});

/* ------------------------------------------------------------------
 * Routes against an in-memory database
 * ------------------------------------------------------------------ */

const auth = (username, isAdmin = false) => ({ Authorization: `Bearer ${createToken(username, ['project-ludum'], isAdmin)}` });

async function seed(db) {
  await db.collection('projects').insertOne({ _id: 'project-ludum', id: 'project-ludum', name: 'Ludum', 'task-id-format': 'lud-' });
  await db.collection('projects').insertOne({ _id: 'p2', id: 'p2', name: 'Other' });
  for (const [username, isAdmin, projects] of [['ana', true, ['project-ludum']], ['bob', false, ['project-ludum']], ['carl', false, ['project-ludum']], ['dave', false, ['p2']]]) {
    await db.collection('users').insertOne({ username, usernameLower: username, isAdmin, projects, password: 'x:y' });
  }
  await db.collection('tasks').insertOne({
    _id: 'lud-1', id: 'lud-1', project: 'project-ludum', name: 'Commented',
    comments: [
      { id: 'c1', author: 'bob', text: 'first', mentions: [], timestamp: '2026-01-01T00:00:00.000Z' },
      { author: 'carl', text: 'imported without id', timestamp: '2026-01-02T00:00:00.000Z' }
    ]
  });
  await db.collection('tasks').insertOne({ _id: 'lud-2', id: 'lud-2', project: 'project-ludum', name: 'Empty' });
  await db.collection('tasks').insertOne({ _id: 'p2-1', id: 'p2-1', project: 'p2', name: 'Foreign', comments: [{ id: 'x1', author: 'dave', text: 'hidden' }] });
}

async function withApi(fn) {
  const db = createFakeDb();
  await seed(db);
  setDatabaseForTests(db);
  const server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address();
    const call = async (method, path, { as = 'bob', admin = false, body, raw } = {}) => {
      const headers = { ...auth(as, admin) };
      if (body !== undefined || raw !== undefined) headers['Content-Type'] = 'application/json';
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method, headers, body: raw !== undefined ? raw : (body !== undefined ? JSON.stringify(body) : undefined)
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    const stored = async (taskId = 'lud-1') => (await db.collection('tasks').findOne({ _id: taskId })).comments || [];
    await fn(call, db, stored);
  } finally {
    setDatabaseForTests(null);
    await new Promise((r) => server.close(r));
  }
}

test('GET /comments lists comments flat, with stable ids for old ones', async () => {
  await withApi(async (call) => {
    const res = await call('GET', '/api/tasks/lud-1/comments');
    assert.equal(res.status, 200);
    assert.equal(res.body.count, 2);
    assert.equal(res.body.comments[0].id, 'c1');
    assert.match(res.body.comments[1].id, /^comm-legacy-/);
    const again = await call('GET', '/api/tasks/lud-1/comments');
    assert.equal(again.body.comments[1].id, res.body.comments[1].id);

    const empty = await call('GET', '/api/tasks/lud-2/comments');
    assert.deepEqual(empty.body.comments, []);
  });
});

test('GET /comments returns 404 for unknown tasks and hides other projects', async () => {
  await withApi(async (call) => {
    assert.equal((await call('GET', '/api/tasks/nope/comments')).status, 404);
    assert.equal((await call('GET', '/api/tasks/p2-1/comments')).status, 404);
  });
});

test('POST /comments creates a top-level comment authored by the token user', async () => {
  await withApi(async (call, db, stored) => {
    const res = await call('POST', '/api/tasks/lud-1/comments', { body: { text: '  hello  ', author: 'mallory', id: 'forged' } });
    assert.equal(res.status, 201);
    assert.equal(res.body.comment.author, 'bob');
    assert.equal(res.body.comment.text, 'hello');
    assert.equal(res.body.comment.parentId, null);
    assert.notEqual(res.body.comment.id, 'forged');
    assert.match(res.body.comment.id, /^comm-\d+-[0-9a-f]{10}$/);
    const all = await stored();
    assert.equal(all.length, 3);
    assert.equal(all[2].id, res.body.comment.id);
    const task = await db.collection('tasks').findOne({ _id: 'lud-1' });
    assert.ok(task.updated_at);
  });
});

test('replies can be created with parentId or by posting to the parent, and nest in the tree', async () => {
  await withApi(async (call) => {
    const r1 = await call('POST', '/api/tasks/lud-1/comments', { as: 'carl', body: { text: 'reply', parentId: 'c1' } });
    assert.equal(r1.status, 201);
    assert.equal(r1.body.comment.parentId, 'c1');
    const r2 = await call('POST', `/api/tasks/lud-1/comments/${r1.body.comment.id}`, { body: { text: 'reply to reply' } });
    assert.equal(r2.status, 201);
    assert.equal(r2.body.comment.parentId, r1.body.comment.id);

    const tree = await call('GET', '/api/tasks/lud-1/comments?tree=true');
    assert.equal(tree.body.comments.length, 2);
    const c1 = tree.body.comments.find(c => c.id === 'c1');
    assert.equal(c1.replies[0].id, r1.body.comment.id);
    assert.equal(c1.replies[0].replies[0].id, r2.body.comment.id);

    const thread = await call('GET', '/api/tasks/lud-1/comments/c1');
    assert.equal(thread.status, 200);
    assert.equal(thread.body.comment.id, 'c1');
    assert.equal(thread.body.comment.replies[0].replies[0].text, 'reply to reply');

    const sub = await call('GET', `/api/tasks/lud-1/comments/${r1.body.comment.id}`);
    assert.equal(sub.body.comment.parentId, 'c1');
    assert.equal(sub.body.comment.replies.length, 1);
  });
});

test('replying to an old comment without id stores that id so the reply stays attached', async () => {
  await withApi(async (call, db, stored) => {
    const legacyId = (await call('GET', '/api/tasks/lud-1/comments')).body.comments[1].id;
    const res = await call('POST', '/api/tasks/lud-1/comments', { body: { text: 'about the import', parentId: legacyId } });
    assert.equal(res.status, 201);
    const all = await stored();
    assert.equal(all[1].id, legacyId);
    assert.equal(all[2].parentId, legacyId);
  });
});

test('replies are rejected for missing, foreign, malformed or deleted parents', async () => {
  await withApi(async (call, db) => {
    assert.equal((await call('POST', '/api/tasks/lud-1/comments', { body: { text: 'x', parentId: 'nope' } })).status, 400);
    assert.equal((await call('POST', '/api/tasks/lud-1/comments', { body: { text: 'x', parentId: 'x1' } })).status, 400);
    assert.equal((await call('POST', '/api/tasks/lud-1/comments', { body: { text: 'x', parentId: { $ne: null } } })).status, 400);
    assert.equal((await call('POST', '/api/tasks/lud-1/comments/nope', { body: { text: 'x' } })).status, 404);

    await db.collection('tasks').updateOne({ _id: 'lud-1' }, { $set: { 'comments.0.deleted': true } });
    assert.equal((await call('POST', '/api/tasks/lud-1/comments/c1', { body: { text: 'x' } })).status, 400);
  });
});

test('POST /comments validates the body', async () => {
  await withApi(async (call) => {
    assert.equal((await call('POST', '/api/tasks/lud-1/comments', { body: { text: '' } })).status, 400);
    assert.equal((await call('POST', '/api/tasks/lud-1/comments', { body: {} })).status, 400);
    assert.equal((await call('POST', '/api/tasks/lud-1/comments', { body: ['x'] })).status, 400);
    assert.equal((await call('POST', '/api/tasks/lud-1/comments', { raw: '{bad' })).status, 400);
    assert.equal((await call('POST', '/api/tasks/nope/comments', { body: { text: 'x' } })).status, 404);
  });
});

test('new comments extract mentions of project members and notify them and the parent author', async () => {
  await withApi(async (call, db) => {
    const res = await call('POST', '/api/tasks/lud-1/comments', {
      as: 'carl', body: { text: 'agree @ana, @dave is not here, @carl is me', parentId: 'c1' }
    });
    assert.deepEqual(res.body.comment.mentions.sort(), ['ana', 'carl']);
    const notifications = await db.collection('notifications').find({}).toArray();
    assert.deepEqual(notifications.map(n => [n.recipient, n.type]).sort(), [['ana', 'mention'], ['bob', 'comment_reply']]);
    assert.ok(notifications.every(n => n.actor === 'carl' && n.taskId === 'lud-1' && n.project === 'project-ludum'));
  });
});

test('replying to your own comment does not notify yourself', async () => {
  await withApi(async (call, db) => {
    await call('POST', '/api/tasks/lud-1/comments/c1', { as: 'bob', body: { text: 'me again' } });
    assert.equal(await db.collection('notifications').countDocuments({}), 0);
  });
});

test('PUT /comments/<id> lets the author edit and records editedAt and mentions', async () => {
  await withApi(async (call, db, stored) => {
    const res = await call('PUT', '/api/tasks/lud-1/comments/c1', { body: { text: 'edited for @carl' } });
    assert.equal(res.status, 200);
    assert.equal(res.body.comment.text, 'edited for @carl');
    assert.deepEqual(res.body.comment.mentions, ['carl']);
    const c1 = (await stored())[0];
    assert.equal(c1.text, 'edited for @carl');
    assert.ok(c1.editedAt);
    assert.equal(c1.author, 'bob');
  });
});

test('PUT /comments/<id> is limited to the author or an admin and validates text', async () => {
  await withApi(async (call) => {
    assert.equal((await call('PUT', '/api/tasks/lud-1/comments/c1', { as: 'carl', body: { text: 'hijack' } })).status, 403);
    assert.equal((await call('PUT', '/api/tasks/lud-1/comments/c1', { as: 'ana', admin: true, body: { text: 'moderated' } })).status, 200);
    assert.equal((await call('PUT', '/api/tasks/lud-1/comments/c1', { body: { text: ' ' } })).status, 400);
    assert.equal((await call('PUT', '/api/tasks/lud-1/comments/nope', { body: { text: 'x' } })).status, 404);
    assert.equal((await call('PUT', '/api/tasks/lud-1/comments', { body: { text: 'x' } })).status, 405);
  });
});

test('PUT reports a conflict when the comment moved meanwhile', async () => {
  await withApi(async (call, db) => {
    // Simulate a concurrent writer reordering the list between the read and the write
    const col = db.collection('tasks');
    const original = col.updateOne.bind(col);
    let first = true;
    col.updateOne = async (filter, update, opts) => {
      if (first && filter['comments.0.id'] === 'c1') {
        first = false;
        const doc = col.docs.find(d => d._id === 'lud-1');
        doc.comments.unshift({ id: 'sneaky', author: 'carl', text: 'x' });
      }
      return original(filter, update, opts);
    };
    const res = await call('PUT', '/api/tasks/lud-1/comments/c1', { body: { text: 'edit' } });
    assert.equal(res.status, 409);
  });
});

test('DELETE of a comment without replies removes it', async () => {
  await withApi(async (call, db, stored) => {
    const res = await call('DELETE', '/api/tasks/lud-1/comments/c1');
    assert.equal(res.status, 200);
    assert.equal(res.body.mode, 'hard');
    assert.deepEqual(res.body.removedIds, ['c1']);
    assert.deepEqual((await stored()).map(c => c.author), ['carl']);
  });
});

test('DELETE of a comment with replies keeps a placeholder so the thread survives', async () => {
  await withApi(async (call, db, stored) => {
    const reply = await call('POST', '/api/tasks/lud-1/comments/c1', { as: 'carl', body: { text: 'reply' } });
    const res = await call('DELETE', '/api/tasks/lud-1/comments/c1');
    assert.equal(res.body.mode, 'soft');
    const c1 = (await stored()).find(c => c.id === 'c1');
    assert.equal(c1.deleted, true);
    assert.equal(c1.text, '');
    assert.equal(c1.deletedBy, 'bob');

    const list = await call('GET', '/api/tasks/lud-1/comments?tree=true');
    assert.equal(list.body.count, 2);
    const node = list.body.comments.find(c => c.id === 'c1');
    assert.equal(node.deleted, true);
    assert.equal(node.replies[0].id, reply.body.comment.id);

    assert.equal((await call('PUT', '/api/tasks/lud-1/comments/c1', { body: { text: 'revive' } })).status, 409);
  });
});

test('deleting the last reply of a deleted comment removes the placeholder too', async () => {
  await withApi(async (call, db, stored) => {
    const reply = await call('POST', '/api/tasks/lud-1/comments/c1', { as: 'carl', body: { text: 'reply' } });
    await call('DELETE', '/api/tasks/lud-1/comments/c1');
    const res = await call('DELETE', `/api/tasks/lud-1/comments/${reply.body.comment.id}`, { as: 'carl' });
    assert.equal(res.body.mode, 'hard');
    assert.deepEqual(res.body.removedIds, [reply.body.comment.id, 'c1']);
    assert.equal((await stored()).some(c => c.id === 'c1'), false);
  });
});

test('DELETE is limited to the author or an admin', async () => {
  await withApi(async (call, db, stored) => {
    assert.equal((await call('DELETE', '/api/tasks/lud-1/comments/c1', { as: 'carl' })).status, 403);
    assert.equal((await stored()).length, 2);
    assert.equal((await call('DELETE', '/api/tasks/lud-1/comments/c1', { as: 'ana', admin: true })).status, 200);
    assert.equal((await call('DELETE', '/api/tasks/lud-1/comments/c1')).status, 404);
    assert.equal((await call('DELETE', '/api/tasks/lud-1/comments')).status, 405);
  });
});

test('comment endpoints require a token', async () => {
  setDatabaseForTests(null);
  const server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/api/tasks/lud-1/comments`);
    assert.equal(res.status, 401);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
