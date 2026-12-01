'use strict';
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');
const db = require('./lib/db');

const app = express();
const PORT = process.env.PORT || 3000;
const IS_VERCEL = !!process.env.VERCEL;
const JWT_SECRET = process.env.JWT_SECRET || 'dev_only_secret_not_for_production';
const SMTP_USER = process.env.QQ_SMTP_USER || '3589967632@qq.com';
const SMTP_PASS = process.env.QQ_SMTP_PASS;

// 生产环境强制要求 JWT 密钥，避免用弱默认值签发令牌
if (IS_VERCEL && !process.env.JWT_SECRET) {
  throw new Error('缺少环境变量 JWT_SECRET，请在 Vercel Settings -> Environment Variables 中配置');
}

// 大图走 Storage 签名直传，不经过 Serverless 请求体；
// 这里放宽 JSON 体积仅用于本地开发模式的 base64 回退。
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

function signToken(user) {
  return jwt.sign(
    { id: user.id, email: user.email, qq: user.qq, nick: user.nick },
    JWT_SECRET,
    { expiresIn: '30d' }
  );
}
function publicUser(u) {
  return { email: u.email, qq: u.qq, nick: u.nick };
}
function authMiddleware(req, res, next) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return res.status(401).json({ error: '请先登录' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: '登录已过期，请重新登录' });
  }
}

/** 与前端 getUserRoleForDoc 保持一致的权限判定 */
function computeRole(doc, user) {
  if (!user) return 'visitor_unapproved';
  const { email, qq } = user;
  if (doc.ownerEmail === email) return 'owner';
  if ((doc.admins || []).some(a => a.qq === qq)) return 'admin';
  const req = (doc.qqRequests || []).find(r => r.qq === qq && r.status === 'approved');
  if (req) {
    if (req.grantedPerm === 'view_copy') return 'visitor_copy';
    if (req.grantedPerm === 'edit' || req.grantedPerm === 'admin') return 'admin';
    return 'visitor_no_copy';
  }
  if (!doc.requireQQApply) {
    if (doc.defaultVisitorPerm === 'edit') return 'admin';
    if (doc.defaultVisitorPerm === 'view_copy') return 'visitor_copy';
    return 'visitor_no_copy';
  }
  return 'visitor_unapproved';
}

/** 未审核访客只能看到元数据，剥离表格内容与申请人信息，防止越权读取 */
function sanitizeForVisitor(doc, role) {
  if (role !== 'visitor_unapproved') return doc;
  return {
    id: doc.id,
    shareCode: doc.shareCode,
    title: doc.title,
    ownerNick: doc.ownerNick,
    requireQQApply: doc.requireQQApply,
    defaultVisitorPerm: doc.defaultVisitorPerm,
    enableWatermark: doc.enableWatermark,
    activeSheetId: '',
    sheets: [],
    admins: [],
    qqRequests: [],
    updatedAt: doc.updatedAt
  };
}

function smtpTransporter() {
  return nodemailer.createTransport({
    host: 'smtp.qq.com',
    port: 465,
    secure: true,
    auth: { user: SMTP_USER, pass: SMTP_PASS }
  });
}

/* ------------------------------------------------------------------ */
/* 0. 健康检查                                                        */
/* ------------------------------------------------------------------ */
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    mode: db.mode,
    storage: db.mode === 'supabase' ? 'supabase-storage (' + db.bucket + ')' : 'local-dev',
    smtpConfigured: !!SMTP_PASS,
    jwtConfigured: !!process.env.JWT_SECRET
  });
});

/* ------------------------------------------------------------------ */
/* 1. 发送 QQ 邮箱 6 位验证码（nodemailer + smtp.qq.com）              */
/* ------------------------------------------------------------------ */
app.post('/api/auth/send-code', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    if (!/^[a-zA-Z0-9._-]+@qq\.com$/i.test(email)) {
      return res.status(400).json({ error: '请输入正确的 @qq.com 邮箱地址' });
    }

    // 简单节流：同一邮箱 60 秒内不重复发信
    const prev = await db.getCode(email);
    if (prev && prev.expiresAt - Date.now() > 9 * 60 * 1000) {
      return res.status(429).json({ error: '发送过于频繁，请 60 秒后再试' });
    }

    const code = String(Math.floor(100000 + Math.random() * 900000));
    const expiresAt = Date.now() + 10 * 60 * 1000;
    await db.setCode(email, code, expiresAt);

    // 未配置授权码：本地开发模式，直接把验证码回传给前端便于自测。
    // 生产环境（Vercel）绝不会走这个分支，也不会把验证码返回给客户端。
    if (!SMTP_PASS) {
      if (IS_VERCEL) {
        return res.status(500).json({ error: '服务未配置 QQ_SMTP_PASS，无法发送验证码，请联系管理员' });
      }
      return res.json({
        ok: true,
        devMode: true,
        devCode: code,
        message: '开发模式：未配置 QQ 邮箱 SMTP 授权码，验证码为 ' + code + '（生产环境将真实发信且不返回验证码）'
      });
    }

    const digitTiles = code.split('').map(d =>
      `<span style="display:inline-block;width:40px;height:48px;line-height:48px;text-align:center;background:#111111;color:#FFFFFF;border-radius:12px;font-size:21px;font-weight:700;margin:0 3px;">${d}</span>`
    ).join('');

    await smtpTransporter().sendMail({
      from: `"墨白表格 MonoSheet" <${SMTP_USER}>`,
      to: email,
      subject: '₍˄·͈༝·͈˄*₎◞ ̑̑ 叮咚！您的墨白表格验证码送达啦',
      html: `<div style="max-width:480px;margin:0 auto;background:#FFFFFF;border-radius:26px;border:1px solid #ececf0;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;">
        <div style="padding:20px 24px 16px;border-bottom:1px solid #F2F2F5;">
          <table width="100%" cellpadding="0" cellspacing="0"><tr>
            <td><span style="display:inline-block;width:28px;height:28px;line-height:28px;text-align:center;border-radius:9px;background:#111111;color:#FFFFFF;font-size:13px;vertical-align:middle;margin-right:8px;">✉</span><span style="font-size:14px;font-weight:700;color:#111111;vertical-align:middle;">墨白表格 · MonoSheet</span></td>
            <td align="right"><span style="padding:4px 11px;border-radius:999px;background:#F3F3F6;color:#6E6E73;font-size:11px;font-weight:600;">注册信件</span></td>
          </tr></table>
        </div>
        <div style="text-align:center;padding:28px 24px 16px;">
          <div style="display:inline-block;padding:6px 14px;border-radius:999px;background:#F7F7F9;border:1px solid #ECECF0;font-size:12.5px;color:#333333;margin-bottom:14px;">₍˄·͈༝·͈˄*₎◞ ̑̑ 叮咚！有你的新信件</div>
          <div style="font-size:19px;font-weight:700;color:#111111;line-height:1.4;">泥嚎——验证码送达啦 ✧</div>
          <p style="margin:8px 0 0;font-size:13px;color:#71717A;">欢迎来到你的专属黑白灰词库工作台</p>
        </div>
        <div style="margin:4px 22px 22px;background:#F7F7F9;border-radius:20px;padding:22px 14px;border:1px solid #ECECF0;text-align:center;">
          <div style="font-size:11px;font-weight:600;color:#8E8E93;letter-spacing:1.5px;margin-bottom:14px;">YOUR 6-DIGIT CODE</div>
          <div style="margin-bottom:16px;">${digitTiles}</div>
          <div style="border-top:1px dashed #E2E2E8;padding-top:12px;font-size:12px;color:#6E6E73;line-height:1.65;">
            请在 <strong style="color:#111111;">10 分钟内</strong> 填入页面完成验证<br/>
            仅限本人使用，请勿分享给其他人噢 (´• ω •\`)ﾉ
          </div>
        </div>
        <div style="background:#FAFAFC;border-top:1px solid #F2F2F5;padding:16px 24px 20px;text-align:center;">
          <div style="font-size:12.5px;color:#444448;font-weight:500;">请尽快查收并开启你的表格吧 ✿</div>
          <div style="font-size:11.5px;color:#A1A1AA;margin-top:5px;">( *´︶\`* )✩‧₊ 天天开心 · 创作顺利</div>
          <div style="margin-top:12px;padding-top:10px;border-top:1px solid #EFEFF2;font-size:11px;color:#9A9AA0;">From <span style="color:#111111;font-weight:600;">${SMTP_USER}</span></div>
        </div>
      </div>`
    });

    res.json({ ok: true, message: '验证码已发送至您的 QQ 邮箱，请查收' });
  } catch (err) {
    console.error('[send-code]', err);
    res.status(500).json({ error: '邮件发送失败：' + (err.message || '请检查 QQ_SMTP_USER 与 QQ_SMTP_PASS') });
  }
});

/* ------------------------------------------------------------------ */
/* 2. 注册（新用户工作台默认空白）                                     */
/* ------------------------------------------------------------------ */
app.post('/api/auth/register', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const code = String(req.body.code || '').trim();
    const password = String(req.body.password || '');
    const nick = String(req.body.nick || email.split('@')[0]).trim();

    const record = await db.getCode(email);
    if (!record || record.code !== code || Date.now() > record.expiresAt) {
      return res.status(400).json({ error: '验证码错误或已过期' });
    }
    if (password.length < 6) return res.status(400).json({ error: '密码至少需要 6 位' });

    if (await db.getUserByEmail(email)) {
      return res.status(400).json({ error: '该 QQ 邮箱已注册' });
    }

    const qq = email.split('@')[0];
    const passwordHash = await bcrypt.hash(password, 10);
    const newUser = {
      id: db.genId('u'), email, qq, nick, passwordHash,
      createdAt: new Date().toISOString()
    };
    await db.createUser(newUser);
    await db.deleteCode(email);

    res.json({ token: signToken(newUser), user: publicUser(newUser) });
  } catch (err) {
    if (err.message === 'EMAIL_TAKEN') return res.status(400).json({ error: '该 QQ 邮箱已注册' });
    console.error('[register]', err);
    res.status(500).json({ error: '注册失败：' + err.message });
  }
});

/* ------------------------------------------------------------------ */
/* 3. 登录 / 会话恢复 / 昵称修改                                       */
/* ------------------------------------------------------------------ */
app.post('/api/auth/login', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const user = await db.getUserByEmail(email);
    if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
      return res.status(401).json({ error: 'QQ 邮箱或密码错误' });
    }
    res.json({ token: signToken(user), user: publicUser(user) });
  } catch (err) {
    console.error('[login]', err);
    res.status(500).json({ error: '登录失败：' + err.message });
  }
});

app.get('/api/auth/me', authMiddleware, async (req, res) => {
  try {
    const user = await db.getUserByEmail(req.user.email);
    if (!user) return res.status(401).json({ error: '账号不存在，请重新登录' });
    res.json({ user: publicUser(user) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/users/me', authMiddleware, async (req, res) => {
  try {
    const nick = String(req.body.nick || '').trim();
    if (!nick) return res.status(400).json({ error: '昵称不能为空' });
    if (nick.length > 24) return res.status(400).json({ error: '昵称最多 24 个字符' });
    await db.updateUserNick(req.user.email, nick);
    const user = await db.getUserByEmail(req.user.email);
    res.json({ user: publicUser(user), token: signToken(user) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ------------------------------------------------------------------ */
/* 4. 表格：列表 / 新建 / 保存 / 分享码打开                            */
/* ------------------------------------------------------------------ */
app.get('/api/docs', authMiddleware, async (req, res) => {
  try {
    const docs = await db.getDocsVisibleTo(req.user.email, req.user.qq);
    res.json({ docs });
  } catch (err) {
    console.error('[docs list]', err);
    res.status(500).json({ error: '读取表格失败：' + err.message });
  }
});

app.post('/api/docs', authMiddleware, async (req, res) => {
  try {
    const body = req.body || {};
    const doc = await db.createDoc({
      ...body,
      id: db.genId('file'),
      ownerEmail: req.user.email,
      ownerNick: req.user.nick,
      title: String(body.title || '未命名表格').slice(0, 80),
      sheets: Array.isArray(body.sheets) ? body.sheets : [],
      activeSheetId: body.activeSheetId || (body.sheets && body.sheets[0] && body.sheets[0].id) || '',
      defaultVisitorPerm: body.defaultVisitorPerm || 'view_no_copy',
      requireQQApply: body.requireQQApply !== false,
      enableWatermark: body.enableWatermark !== false,
      admins: Array.isArray(body.admins) ? body.admins : [],
      qqRequests: [],
      updatedAt: db.nowLabel()
    });
    res.json({ doc });
  } catch (err) {
    console.error('[docs create]', err);
    res.status(500).json({ error: '新建表格失败：' + err.message });
  }
});

app.get('/api/docs/:id', authMiddleware, async (req, res) => {
  try {
    const doc = await db.getDocById(req.params.id);
    if (!doc) return res.status(404).json({ error: '未找到该分享码对应的表格' });
    const role = computeRole(doc, req.user);
    res.json({ doc: sanitizeForVisitor(doc, role), role });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/docs/:id', authMiddleware, async (req, res) => {
  try {
    const existing = await db.getDocById(req.params.id);
    if (!existing) return res.status(404).json({ error: '表格不存在' });

    const isOwner = existing.ownerEmail === req.user.email;
    const isAdmin = (existing.admins || []).some(a => a.qq === req.user.qq);
    if (!isOwner && !isAdmin) return res.status(403).json({ error: '无权修改该表格' });

    const incoming = { ...(req.body || {}) };
    // 不可篡改字段
    incoming.id = existing.id;
    incoming.shareCode = existing.shareCode;
    incoming.ownerEmail = existing.ownerEmail;
    incoming.ownerNick = existing.ownerNick;
    // 管理员只能改图文内容，不能改管理员列表 / 申请审核 / 分享权限
    if (!isOwner) {
      incoming.admins = existing.admins;
      incoming.qqRequests = existing.qqRequests;
      incoming.defaultVisitorPerm = existing.defaultVisitorPerm;
      incoming.requireQQApply = existing.requireQQApply;
      incoming.enableWatermark = existing.enableWatermark;
    }
    incoming.admins = Array.isArray(incoming.admins) ? incoming.admins : existing.admins;
    incoming.qqRequests = Array.isArray(incoming.qqRequests) ? incoming.qqRequests : existing.qqRequests;
    incoming.updatedAt = db.nowLabel();

    const doc = await db.updateDoc(incoming);
    res.json({ doc });
  } catch (err) {
    console.error('[docs update]', err);
    res.status(500).json({ error: '保存失败：' + err.message });
  }
});

/* ------------------------------------------------------------------ */
/* 5. QQ 申请与主人审核                                                */
/* ------------------------------------------------------------------ */
app.post('/api/docs/:id/apply', async (req, res) => {
  try {
    const doc = await db.getDocById(req.params.id);
    if (!doc) return res.status(404).json({ error: '表格不存在' });
    const qq = String(req.body.qq || '').trim();
    if (!/^\d{5,12}$/.test(qq)) return res.status(400).json({ error: '请输入有效 QQ 号' });

    const item = {
      id: db.genId('req'),
      qq,
      note: String(req.body.note || '').trim() || '申请查看表格',
      status: 'pending',
      grantedPerm: null,
      time: db.nowLabel()
    };
    await db.addRequest(doc.id, item);
    res.json({ ok: true, message: '已提交 QQ 访问申请，请等待表格主人审核' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/docs/:id/requests/:rid', authMiddleware, async (req, res) => {
  try {
    const doc = await db.getDocById(req.params.id);
    if (!doc) return res.status(404).json({ error: '表格不存在' });
    if (doc.ownerEmail !== req.user.email) {
      return res.status(403).json({ error: '只有表格主人可以审核申请' });
    }
    const item = (doc.qqRequests || []).find(r => r.id === req.params.rid);
    if (!item) return res.status(404).json({ error: '申请记录不存在' });

    const act = String(req.body.act || '');
    const map = {
      reject: { status: 'rejected', grantedPerm: null },
      approve_no_copy: { status: 'approved', grantedPerm: 'view_no_copy' },
      approve_copy: { status: 'approved', grantedPerm: 'view_copy' },
      approve_admin: { status: 'approved', grantedPerm: 'admin' }
    };
    if (!map[act]) return res.status(400).json({ error: '无效的审核操作' });
    await db.updateRequest(doc.id, item.id, map[act]);

    // 设为管理员时同步写入 admins
    if (act === 'approve_admin') {
      const admins = doc.admins || [];
      if (!admins.some(a => a.qq === item.qq)) {
        admins.push({ id: db.genId('adm'), qq: item.qq, name: '新管理员' });
      }
      await db.updateDoc({ ...doc, admins, qqRequests: (doc.qqRequests || []).map(r => r.id === item.id ? { ...r, ...map[act] } : r) });
    }
    const fresh = await db.getDocById(doc.id);
    res.json({ doc: fresh });
  } catch (err) {
    console.error('[request action]', err);
    res.status(500).json({ error: '审核失败：' + err.message });
  }
});

/* ------------------------------------------------------------------ */
/* 6. 图片：Supabase Storage 签名直传 / 本地开发回退                    */
/* ------------------------------------------------------------------ */
app.post('/api/uploads/sign', authMiddleware, async (req, res) => {
  try {
    const name = String(req.body.name || 'image.png');
    const ext = (name.match(/\.[a-zA-Z0-9]{1,5}$/) || ['.png'])[0].toLowerCase();
    const objectPath = `${req.user.qq}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`;
    const signed = await db.createSignedUpload(objectPath);
    if (!signed) return res.json({ mode: 'dev' });
    res.json({ mode: 'supabase', ...signed });
  } catch (err) {
    console.error('[uploads sign]', err);
    res.status(500).json({ error: '生成上传凭证失败：' + err.message });
  }
});

// 仅本地开发模式使用：把 base64 原样回传为可写入表格的 URL
app.post('/api/uploads/dev', authMiddleware, async (req, res) => {
  if (db.mode === 'supabase') return res.status(400).json({ error: '生产环境请使用签名直传' });
  const dataUrl = String(req.body.dataUrl || '');
  if (!/^data:image\//.test(dataUrl)) return res.status(400).json({ error: '仅支持图片' });
  res.json({ url: dataUrl });
});

/* ------------------------------------------------------------------ */
/* Vercel Serverless 入口：必须导出 app，不能自行 listen                */
/* ------------------------------------------------------------------ */
module.exports = app;

if (!IS_VERCEL && require.main === module) {
  app.listen(PORT, () => {
    console.log(`MonoSheet running: http://localhost:${PORT}`);
    console.log(`  数据层模式 : ${db.mode}`);
    console.log(`  SMTP 发信 : ${SMTP_PASS ? '已配置（真实发信）' : '未配置（开发模式，验证码回传）'}`);
  });
}
