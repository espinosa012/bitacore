/**
 * Minimal in-memory stand-in for the parts of the MongoDB driver that the
 * server's routes use. Supports equality, $in, $nin, $ne, $exists and $or
 * filters (with dotted paths into arrays) and the update operators
 * $set, $setOnInsert, $push, $pull, $addToSet.
 */

const clone = (v) => (v === undefined ? undefined : structuredClone(v));

function getPath(doc, path) {
  const parts = path.split('.');
  let values = [doc];
  for (const part of parts) {
    const next = [];
    for (const v of values) {
      if (v == null) continue;
      if (Array.isArray(v) && !(part in v)) {
        for (const item of v) if (item != null && part in Object(item)) next.push(item[part]);
      } else {
        next.push(v[part]);
      }
    }
    values = next;
  }
  return values;
}

function valueMatches(actual, expected) {
  if (Array.isArray(actual) && !Array.isArray(expected)) return actual.some(a => valueMatches(a, expected));
  if (expected === null) return actual === null || actual === undefined;
  return JSON.stringify(actual) === JSON.stringify(expected);
}

function isOperatorObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).some(k => k.startsWith('$'));
}

function fieldMatches(doc, path, cond) {
  const values = getPath(doc, path);
  const present = values.some(v => v !== undefined);
  if (!isOperatorObject(cond)) {
    return values.length ? values.some(v => valueMatches(v, cond)) : cond === null;
  }
  return Object.entries(cond).every(([op, arg]) => {
    switch (op) {
      case '$in': return arg.some(a => values.some(v => valueMatches(v, a)));
      case '$nin': return !arg.some(a => values.some(v => valueMatches(v, a)));
      case '$ne': return !values.some(v => valueMatches(v, arg));
      case '$exists': return present === Boolean(arg);
      default: throw new Error(`fake-mongo: unsupported operator ${op}`);
    }
  });
}

function matches(doc, filter = {}) {
  return Object.entries(filter).every(([key, cond]) => {
    if (key === '$or') return cond.some(f => matches(doc, f));
    return fieldMatches(doc, key, cond);
  });
}

function setPath(doc, path, value) {
  const parts = path.split('.');
  let cur = doc;
  for (const p of parts.slice(0, -1)) {
    if (cur[p] == null) cur[p] = {};
    cur = cur[p];
  }
  cur[parts[parts.length - 1]] = value;
}

function applyUpdate(doc, update, { inserting = false, arrayFilters } = {}) {
  for (const [op, fields] of Object.entries(update)) {
    for (const [path, value] of Object.entries(fields)) {
      if (op === '$set' || (op === '$setOnInsert' && inserting)) {
        if (path.includes('.$[')) {
          const [arrField] = path.split('.$[');
          const target = arrayFilters[0].elem;
          doc[arrField] = (doc[arrField] || []).map(x => (x === target ? value : x));
        } else {
          setPath(doc, path, clone(value));
        }
      } else if (op === '$push') {
        doc[path] = [...(doc[path] || []), clone(value)];
      } else if (op === '$addToSet') {
        const list = doc[path] || [];
        if (!list.some(x => valueMatches(x, value))) list.push(clone(value));
        doc[path] = list;
      } else if (op === '$pull') {
        doc[path] = (doc[path] || []).filter(item => {
          if (isOperatorObject(value)) return !fieldMatches({ v: item }, 'v', value);
          if (value && typeof value === 'object') return !matches(item, value);
          return !valueMatches(item, value);
        });
      } else if (op !== '$setOnInsert') {
        throw new Error(`fake-mongo: unsupported update ${op}`);
      }
    }
  }
}

class Cursor {
  constructor(docs) {
    this.docs = docs;
    this._skip = 0;
    this._limit = 0;
  }
  sort(spec) {
    const keys = Object.entries(spec);
    this.docs.sort((a, b) => {
      for (const [k, dir] of keys) {
        const av = a[k]; const bv = b[k];
        if (av === bv) continue;
        if (av === undefined) return -dir;
        if (bv === undefined) return dir;
        return av < bv ? -dir : dir;
      }
      return 0;
    });
    return this;
  }
  skip(n) { this._skip = n; return this; }
  limit(n) { this._limit = n; return this; }
  async toArray() {
    const end = this._limit ? this._skip + this._limit : undefined;
    return this.docs.slice(this._skip, end).map(clone);
  }
  async next() { return (await this.toArray())[0] || null; }
}

class Collection {
  constructor() { this.docs = []; }

  find(filter = {}) { return new Cursor(this.docs.filter(d => matches(d, filter))); }
  async findOne(filter = {}) { return clone(this.docs.find(d => matches(d, filter)) || null); }
  async countDocuments(filter = {}) { return this.docs.filter(d => matches(d, filter)).length; }

  async insertOne(doc) {
    if (doc._id !== undefined && this.docs.some(d => d._id === doc._id)) throw new Error('E11000 duplicate key');
    this.docs.push(clone(doc));
    return { insertedId: doc._id };
  }
  async insertMany(docs) { for (const d of docs) await this.insertOne(d); return { insertedCount: docs.length }; }

  async updateOne(filter, update, opts = {}) {
    const doc = this.docs.find(d => matches(d, filter));
    if (doc) {
      const before = JSON.stringify(doc);
      applyUpdate(doc, update, opts);
      return { matchedCount: 1, modifiedCount: before === JSON.stringify(doc) ? 0 : 1 };
    }
    if (!opts.upsert) return { matchedCount: 0, modifiedCount: 0 };
    const fresh = {};
    for (const [k, v] of Object.entries(filter)) if (!k.startsWith('$') && !isOperatorObject(v)) fresh[k] = v;
    applyUpdate(fresh, update, { ...opts, inserting: true });
    if (this.docs.some(d => d._id === fresh._id)) throw new Error('E11000 duplicate key');
    this.docs.push(fresh);
    return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
  }

  async updateMany(filter, update, opts = {}) {
    let modified = 0;
    const hits = this.docs.filter(d => matches(d, filter));
    for (const d of hits) {
      const before = JSON.stringify(d);
      applyUpdate(d, update, opts);
      if (before !== JSON.stringify(d)) modified++;
    }
    return { matchedCount: hits.length, modifiedCount: modified };
  }

  async deleteOne(filter) {
    const i = this.docs.findIndex(d => matches(d, filter));
    if (i === -1) return { deletedCount: 0 };
    this.docs.splice(i, 1);
    return { deletedCount: 1 };
  }

  async deleteMany(filter) {
    const before = this.docs.length;
    this.docs = this.docs.filter(d => !matches(d, filter));
    return { deletedCount: before - this.docs.length };
  }

  async bulkWrite(ops) {
    const errors = [];
    for (const op of ops) {
      try {
        const { filter, update, upsert } = op.updateOne;
        await this.updateOne(filter, update, { upsert });
      } catch (err) {
        errors.push(err);
      }
    }
    if (errors.length) throw errors[0];
    return { ok: 1 };
  }

  async createIndex() { return 'ok'; }
}

function createFakeDb() {
  const collections = new Map();
  return {
    databaseName: 'fake',
    collection(name) {
      if (!collections.has(name)) collections.set(name, new Collection());
      return collections.get(name);
    },
    async command() { return { ok: 1 }; }
  };
}

module.exports = { createFakeDb };
