'use strict';
/**
 * 数据访问层 —— MonoSheet
 *
 * 两种运行模式（自动切换，路由层无需关心）：
 *   supabase : 配置了 SUPABASE_URL + SUPABASE_SERVICE_KEY 时使用 Postgres，
 *              适用于 Vercel Serverless（无状态、多实例、冷启动）。
 *   file     : 未配置数据库凭证时降级为本地 data/db.json，仅用于本地开发 /
 *              端到端自测。生产环境永远不应该走到这个分支。
 *
 * 所有方法均为 async，返回普通 JS 对象，字段与前端 state.docs / users 一致。
 */
const fs = require('fs');
const path = require('path');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const BUCKET = process.env.SUPABASE_STORAGE_BUCKET || 'monosheet-images';

const mode = SUPABASE_URL && SUPABASE_SERVICE_KEY ? 'supabase' : 'file';

let _client = null;
function client() {
  if (!_client) {
    const { createClient } = require('@supabase/supabase-js');
    _client = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false }
    });
  }
  return _client;
}

/* ------------------------------------------------------------------ */
/* 本地文件模式                                                        */
/* ------------------------------------------------------------------ */
const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

function emptyFileDb() {
  return { users: [], docs: [], qq_requests: [], verification_codes: [] };
}
function readFileDb() {
  try {
    if (!fs.existsSync(DB_FILE)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(DB_FILE, JSON.stringify(emptyFileDb(), null, 2));
    }
    return { ...emptyFileDb(), ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) };
  } catch (e) {
    console.error('[db:file] 读取失败，返回空库:', e.message);
    return emptyFileDb();
  }
}
function writeFileDb(db) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}

/* ------------------------------------------------------------------ */
/* 公共辅助                                                            */
/* ------------------------------------------------------------------ */
function genId(prefix) {
  return prefix + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}
function genShareCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 8; i++) s += alphabet[Math.floor(Math.random() * alphabet.length)];
  return s;
}
function nowLabel() {
  return new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}

// 前端 req 对象 <-> qq_requests 表行
function reqToRow(req, docId) {
  return {
    id: req.id,
    doc_id: docId,
    qq: req.qq,
    note: req.note || '',
    status: req.status || 'pending',
    granted_perm: req.grantedPerm ?? null,
    time: req.time || nowLabel()
  };
}
function rowToReq(row) {
  return {
    id: row.id,
    qq: row.qq,
    note: row.note || '',
    status: row.status,
    grantedPerm: row.granted_perm ?? null,
    time: row.time || ''
  };
}

function splitDoc(doc) {
  const payload = { ...doc };
  delete payload.qqRequests;
  return payload;
}

function isVisible(doc, email, qq) {
  if (doc.ownerEmail === email) return true;
  if ((doc.admins || []).some(a => a.qq === qq)) return true;
  if ((doc.qqRequests || []).some(r => r.qq === qq && r.status === 'approved')) return true;
  return false;
}

/* ------------------------------------------------------------------ */
/* users                                                              */
/* ------------------------------------------------------------------ */
async function getUserByEmail(email) {
  if (mode === 'supabase') {
    const { data, error } = await client().from('users').select('*').eq('email', email).maybeSingle();
    if (error) throw new Error('[supabase users] ' + error.message);
    return data ? {
      id: data.id, email: data.email, qq: data.qq, nick: data.nick,
      passwordHash: data.password_hash, createdAt: data.created_at
    } : null;
  }
  return readFileDb().users.find(u => u.email === email) || null;
}

async function createUser(user) {
  if (mode === 'supabase') {
    const { error } = await client().from('users').insert({
      id: user.id, email: user.email, qq: user.qq, nick: user.nick,
      password_hash: user.passwordHash, created_at: user.createdAt
    });
    if (error) throw new Error('[supabase users insert] ' + error.message);
    return user;
  }
  const db = readFileDb();
  if (db.users.some(u => u.email === user.email)) throw new Error('EMAIL_TAKEN');
  db.users.push(user);
  writeFileDb(db);
  return user;
}

async function updateUserNick(email, nick) {
  if (mode === 'supabase') {
    const { error } = await client().from('users').update({ nick }).eq('email', email);
    if (error) throw new Error('[supabase users update] ' + error.message);
    return;
  }
  const db = readFileDb();
  const u = db.users.find(x => x.email === email);
  if (u) { u.nick = nick; writeFileDb(db); }
}

/* ------------------------------------------------------------------ */
/* verification_codes（验证码持久化，Serverless 内存 Map 不可靠）        */
/* ------------------------------------------------------------------ */
async function setCode(email, code, expiresAtMs) {
  const expires_at = new Date(expiresAtMs).toISOString();
  if (mode === 'supabase') {
    const { error } = await client().from('verification_codes').upsert(
      { email, code, expires_at, created_at: new Date().toISOString() },
      { onConflict: 'email' }
    );
    if (error) throw new Error('[supabase codes] ' + error.message);
    return;
  }
  const db = readFileDb();
  db.verification_codes = db.verification_codes.filter(c => c.email !== email);
  db.verification_codes.push({ email, code, expires_at });
  writeFileDb(db);
}

async function getCode(email) {
  if (mode === 'supabase') {
    const { data, error } = await client().from('verification_codes')
      .select('*').eq('email', email).maybeSingle();
    if (error) throw new Error('[supabase codes] ' + error.message);
    return data ? { code: data.code, expiresAt: new Date(data.expires_at).getTime() } : null;
  }
  const c = readFileDb().verification_codes.find(x => x.email === email);
  return c ? { code: c.code, expiresAt: new Date(c.expires_at).getTime() } : null;
}

async function deleteCode(email) {
  if (mode === 'supabase') {
    const { error } = await client().from('verification_codes').delete().eq('email', email);
    if (error) throw new Error('[supabase codes] ' + error.message);
    return;
  }
  const db = readFileDb();
  db.verification_codes = db.verification_codes.filter(c => c.email !== email);
  writeFileDb(db);
}

/* ------------------------------------------------------------------ */
/* docs                                                               */
/* ------------------------------------------------------------------ */
async function listAllDocs() {
  if (mode === 'supabase') {
    const { data: rows, error } = await client().from('docs').select('*');
    if (error) throw new Error('[supabase docs] ' + error.message);
    const { data: reqRows, error: reqErr } = await client().from('qq_requests').select('*');
    if (reqErr) throw new Error('[supabase qq_requests] ' + reqErr.message);
    return (rows || []).map(row => ({
      ...(row.payload || {}),
      id: row.id,
      shareCode: row.share_code,
      ownerEmail: row.owner_email,
      ownerNick: row.owner_nick,
      title: row.title,
      qqRequests: (reqRows || []).filter(r => r.doc_id === row.id).map(rowToReq)
    }));
  }
  const db = readFileDb();
  return db.docs.map(d => ({ ...d, qqRequests: d.qqRequests || [] }));
}

async function getDocsVisibleTo(email, qq) {
  const all = await listAllDocs();
  return all.filter(d => isVisible(d, email, qq));
}

async function getDocById(idOrCode) {
  const all = await listAllDocs();
  return all.find(d => d.id === idOrCode || d.shareCode === idOrCode) || null;
}

async function createDoc(doc) {
  const shareCode = doc.shareCode || genShareCode();
  const full = {
    ...doc,
    shareCode,
    qqRequests: doc.qqRequests || [],
    admins: doc.admins || [],
    updatedAt: doc.updatedAt || nowLabel()
  };
  if (mode === 'supabase') {
    const { error } = await client().from('docs').insert({
      id: full.id,
      share_code: shareCode,
      owner_email: full.ownerEmail,
      owner_nick: full.ownerNick || '',
      title: full.title || '未命名表格',
      payload: splitDoc(full),
      updated_at: new Date().toISOString()
    });
    if (error) throw new Error('[supabase docs insert] ' + error.message);
    if (full.qqRequests.length) {
      const { error: e2 } = await client().from('qq_requests')
        .insert(full.qqRequests.map(r => reqToRow(r, full.id)));
      if (e2) throw new Error('[supabase qq_requests insert] ' + e2.message);
    }
    return full;
  }
  const db = readFileDb();
  db.docs.unshift(full);
  db.qq_requests.push(...full.qqRequests.map(r => reqToRow(r, full.id)));
  writeFileDb(db);
  return full;
}

/**
 * 全量覆盖一份文档。qqRequests 采用 upsert（不删除服务端已有记录），
 * 避免「访客刚提交申请」被主人同时保存的旧快照覆盖掉。
 */
async function updateDoc(doc) {
  const full = { ...doc, updatedAt: doc.updatedAt || nowLabel() };
  const reqs = full.qqRequests || [];
  if (mode === 'supabase') {
    const { error } = await client().from('docs').upsert({
      id: full.id,
      share_code: full.shareCode,
      owner_email: full.ownerEmail,
      owner_nick: full.ownerNick || '',
      title: full.title || '未命名表格',
      payload: splitDoc(full),
      updated_at: new Date().toISOString()
    }, { onConflict: 'id' });
    if (error) throw new Error('[supabase docs upsert] ' + error.message);
    if (reqs.length) {
      const { error: e2 } = await client().from('qq_requests')
        .upsert(reqs.map(r => reqToRow(r, full.id)), { onConflict: 'id' });
      if (e2) throw new Error('[supabase qq_requests upsert] ' + e2.message);
    }
    return full;
  }
  const db = readFileDb();
  const idx = db.docs.findIndex(d => d.id === full.id);
  if (idx === -1) throw new Error('DOC_NOT_FOUND');
  db.docs[idx] = full;
  // 同步申请记录镜像
  const ids = new Set(reqs.map(r => r.id));
  db.qq_requests = db.qq_requests.filter(r => r.doc_id !== full.id || ids.has(r.id));
  for (const r of reqs) {
    const row = reqToRow(r, full.id);
    const j = db.qq_requests.findIndex(x => x.id === row.id);
    if (j === -1) db.qq_requests.push(row); else db.qq_requests[j] = row;
  }
  writeFileDb(db);
  return full;
}

/* ------------------------------------------------------------------ */
/* qq_requests                                                        */
/* ------------------------------------------------------------------ */
async function addRequest(docId, req) {
  if (mode === 'supabase') {
    const { error } = await client().from('qq_requests').insert(reqToRow(req, docId));
    if (error) throw new Error('[supabase qq_requests insert] ' + error.message);
    return req;
  }
  const db = readFileDb();
  const doc = db.docs.find(d => d.id === docId);
  if (!doc) throw new Error('DOC_NOT_FOUND');
  doc.qqRequests = doc.qqRequests || [];
  doc.qqRequests.unshift(req);
  db.qq_requests.push(reqToRow(req, docId));
  writeFileDb(db);
  return req;
}

async function updateRequest(docId, reqId, patch) {
  if (mode === 'supabase') {
    const row = {};
    if ('status' in patch) row.status = patch.status;
    if ('grantedPerm' in patch) row.granted_perm = patch.grantedPerm;
    const { error } = await client().from('qq_requests').update(row).eq('id', reqId).eq('doc_id', docId);
    if (error) throw new Error('[supabase qq_requests update] ' + error.message);
    return;
  }
  const db = readFileDb();
  const doc = db.docs.find(d => d.id === docId);
  const req = doc && (doc.qqRequests || []).find(r => r.id === reqId);
  if (req) Object.assign(req, patch);
  const mirror = db.qq_requests.find(r => r.id === reqId && r.doc_id === docId);
  if (mirror) {
    if ('status' in patch) mirror.status = patch.status;
    if ('grantedPerm' in patch) mirror.granted_perm = patch.grantedPerm;
  }
  writeFileDb(db);
}

/* ------------------------------------------------------------------ */
/* Storage：生成签名上传 URL（大图直传，不经过 Serverless 请求体）       */
/* ------------------------------------------------------------------ */
async function createSignedUpload(objectPath) {
  if (mode !== 'supabase') return null;
  const { data, error } = await client().storage.from(BUCKET)
    .createSignedUploadUrl(objectPath, { upsert: true });
  if (error) throw new Error('[supabase storage sign] ' + error.message);
  const { data: pub } = client().storage.from(BUCKET).getPublicUrl(objectPath);
  return {
    signedUrl: data.signedUrl,
    token: data.token,
    path: data.path,
    publicUrl: pub.publicUrl
  };
}

module.exports = {
  mode,
  bucket: BUCKET,
  genId,
  genShareCode,
  nowLabel,
  getUserByEmail,
  createUser,
  updateUserNick,
  setCode,
  getCode,
  deleteCode,
  listAllDocs,
  getDocsVisibleTo,
  getDocById,
  createDoc,
  updateDoc,
  addRequest,
  updateRequest,
  createSignedUpload
};
