# 墨白表格 MonoSheet — 后端改造与 Vercel 上线指南

> 本项目已从「纯 localStorage 演示版」改造为 **Supabase (Postgres + Storage) + Vercel Serverless** 的真实全栈应用。
> `public/index.html` 的界面排版、日夜间模式、AI 写词标签点选、截图 OCR、导出、防复制保护与分级权限逻辑 **全部保留**，仅把数据层替换为真实 `/api/...` 接口。

---

## 一、本次改造内容（已完成）

| 项目 | 改造前 | 改造后 |
| --- | --- | --- |
| 数据存储 | `data/db.json` 本地文件（Vercel 上会丢失） | Supabase Postgres：`users` / `docs` / `qq_requests` / `verification_codes` |
| 验证码 | 内存 `Map`（Serverless 多实例下必然失效）+ 前端明文显示 | 落库 `verification_codes`，10 分钟有效，60 秒发送节流；生产不回传验证码 |
| 注册 / 登录 | 前端 `localStorage` 模拟，密码明文 | 后端 `bcrypt` 哈希 + JWT（30 天），`POST /api/auth/*` |
| 图片 | base64 存 localStorage，体积受限 | Supabase Storage **签名直传**（前端 PUT 二进制到 Storage，不经过函数请求体），表格里只存公网 URL |
| Serverless 入口 | `app.listen()`，Vercel 无法调用 | `module.exports = app`，仅在本地开发时 `listen` |
| 分享 / 审核 | 本地数组 | 真实 `qq_requests` 表 + 主人审核接口，未审核访客服务端剥离表格内容 |
| 权限 | 仅前端判断（可绕过） | 服务端 `computeRole` 校验，主人 / 管理员 / 访客分级，管理员不能改权限 |
| 会话 | 刷新即丢演示数据 | Token 存本地，`/api/auth/me` 恢复；**新注册用户工作台默认空白** |

### 目录结构

```
server.js                  Express 路由 + Vercel Serverless 入口（导出 app）
lib/db.js                  数据访问层：Supabase / 本地文件 双模式自动切换
supabase/schema.sql        一次性建表 + 存储桶 + RLS 初始化脚本
public/index.html          完整 UI（未删改排版），数据层已对接 API
scripts/e2e-test.js        本地端到端自测脚本
vercel.json                /api/* → server.js，其余 → public/index.html
.env.example               环境变量模板
```

`vercel.json` 的路由原本就是正确的（`/api/(.*)` → 后端，`/(.*)` → 前端），真正导致部署后接口 404 的原因是 **`server.js` 没有导出 Serverless handler**，本次已修复。

### 本地已验证（无需任何密钥）

```bash
npm install
npm start                 # 另一个终端
npm run test:e2e
```

本地未配置 Supabase / SMTP 时自动进入 **file 开发模式**（`/api/health` 返回 `mode: file`），验证码在 `send-code` 响应里回传便于自测。自测已跑通 **37 项断言**：

> 验证码注册 → 空白工作台 → 新建表格 → 插图 / 标签 / 新增行保存后刷新不丢失 → 分享码打开 → 未审核访客内容剥离 → QQ 申请 → 主人审核 → 访客可见 → 管理员任命与权限隔离 → 图片上传 → 昵称修改 → 重新登录数据持久化 → 无 Token / 越权访问被拒。

---

## 二、上线前你需要准备的东西（清单）

> ⚠️ **安全前提**：下面的 `QQ_SMTP_PASS`（16 位 QQ 邮箱授权码）与 `SUPABASE_SERVICE_KEY` 是最高敏感凭证。
> **请只在你自己的 Vercel 控制台里填写，不要粘贴到聊天、工单、邮件或发给任何 AI / 第三方工具。**
> 我不需要、也不会向你索取这些明文值。仓库里 `.env`、`data/` 已加入 `.gitignore`。

| 序号 | 项目 | 从哪获取 | 填到哪 |
| --- | --- | --- | --- |
| 1 | Supabase 项目 | https://supabase.com 新建免费项目 | 拿到 `SUPABASE_URL`、`SUPABASE_SERVICE_KEY` |
| 2 | 建表 | 项目 SQL Editor 执行 `supabase/schema.sql` | 生成 4 张表 + `monosheet-images` 公开桶 |
| 3 | `JWT_SECRET` | `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` | Vercel 环境变量 |
| 4 | `QQ_SMTP_USER` | 发信 QQ 邮箱（默认 `3589967632@qq.com`） | Vercel 环境变量 |
| 5 | `QQ_SMTP_PASS` | QQ 邮箱 → 设置 → 账户 → 开启 POP3/SMTP 服务 → 生成 **16 位授权码** | Vercel 环境变量（**本人填写**） |
| 6 | `SUPABASE_URL` | Project Settings → API → Project URL | Vercel 环境变量 |
| 7 | `SUPABASE_SERVICE_KEY` | Project Settings → API → `service_role` / secret key | Vercel 环境变量（**本人填写**） |
| 8 | Vercel 账号授权 | 用 GitHub 登录 https://vercel.com 并授权读取仓库 | 导入项目时使用 |
| 9 | 你的域名 | 已有域名（含 Cloudflare 管理权） | Vercel → Settings → Domains |

可选：`SUPABASE_STORAGE_BUCKET`（默认 `monosheet-images`）。

**Vercel 环境变量完整列表**（Settings → Environment Variables，全部勾选 Production / Preview / Development）：

```
JWT_SECRET=<32 位以上随机字符串>
QQ_SMTP_USER=3589967632@qq.com
QQ_SMTP_PASS=<16 位 QQ 邮箱 SMTP 授权码>
SUPABASE_URL=https://xxxxxxxxxxxx.supabase.co
SUPABASE_SERVICE_KEY=<service_role 密钥>
SUPABASE_STORAGE_BUCKET=monosheet-images
```

配置后访问 `https://<你的部署域名>/api/health`，应返回：

```json
{"ok":true,"mode":"supabase","storage":"supabase-storage (monosheet-images)","smtpConfigured":true,"jwtConfigured":true}
```

若 `mode` 仍是 `file`，说明 Supabase 两个变量没生效（检查拼写、是否重新部署）。

---

## 三、部署步骤

1. **Supabase**：新建项目 → SQL Editor 粘贴 `supabase/schema.sql` 并 Run → 确认 4 张表与 `monosheet-images`（public）桶已创建。
2. **Vercel**：https://vercel.com/new → Import Git Repository → 选择本仓库（已推送到你的 GitHub）→ Framework 选 **Other** → 直接 Deploy。
   - Build Command 留空，`vercel.json` 已声明 `@vercel/node` + `@vercel/static`。
   - 首次部署可能因缺少环境变量报错，填好上表变量后 **Redeploy** 一次即可。
3. **域名**：Vercel → 项目 → Settings → Domains → 添加域名，按下方记录值配置 DNS。
4. **验收**：按第五节清单逐项实测。

> 说明：Vercel Serverless 函数请求体上限约 4.5MB，因此大图**不走后端**，改用服务端签发的 Storage 签名 URL 由浏览器直传，返回公网 URL 写入表格。单文件上限由 Supabase 桶的 `file_size_limit` 决定（脚本默认 50MB，可在 Dashboard 调大），免费版项目总存储约 1GB —— 是「不受 Vercel 体积限制」，并非字面意义的无限。

---

## 四、域名绑定（含 Cloudflare 准确记录值）

> ⚠️ **重要**：Vercel 现在为每个项目分配**专属** DNS 目标值，`cname.vercel-dns.com` 已是过时写法。
> **一律以 Vercel → Settings → Domains 里该域名卡片显示的 Type / Name / Value 为准**，否则会一直显示 `Invalid Configuration`。

| 场景 | Type | Name / Host | Value / Points to |
| --- | --- | --- | --- |
| 子域（推荐，如 `www`） | `CNAME` | `www` | **域名卡片显示的专属目标**，形如 `d1d4fc829fe7bc7c.vercel-dns-017.com` |
| 根域（apex，`@`） | `A` | `@`（或留空） | **域名卡片显示的值**，多数项目为 `76.76.21.21`；新项目可能分配 `216.198.79.1` 一类 anycast 地址 |
| 根域（apex） | `AAAA` | — | **删除**所有 apex AAAA 记录（Vercel 自定义域名不支持 IPv6，会卡住证书签发） |
| 域名归属验证（如提示） | `TXT` | `vercel` | 域名卡片给出的 `vercel` 验证串 |

**Cloudflare 专属设置（很关键）**：

1. SSL/TLS → Overview → 加密模式设为 **Full**（不要 Flexible，否则 `ERR_TOO_MANY_REDIRECTS`）。
2. DNS 记录代理状态：验证阶段先设为 **DNS only（灰云）**，等 Vercel 显示 `Valid Configuration` 且证书签发完成后，再按需改回 Proxied（橙云）。橙云会挡住 Vercel 对 A 记录精确值的校验与 HTTP-01 证书挑战。
3. 若配置了 CAA 记录，加入 `0 issue "letsencrypt.org"`，否则证书无法签发。
4. TTL 设 300 秒便于快速生效；用 `dig A 你的域名 +short` 与 `dig CNAME www.你的域名 +short` 核对返回值与域名卡片是否完全一致。
5. 建议把 `www` 设为主域、根域 301 跳转到 `www`（Vercel 域名卡片里的 Redirect），可避开部分网络对 apex A 记录的连通性问题。

---

## 五、上线验收清单（需真实凭证，请在部署后自行完成）

| # | 操作 | 预期结果 |
| --- | --- | --- |
| 1 | `/api/health` | `mode: supabase`、`smtpConfigured: true` |
| 2 | 用**真实 QQ 邮箱**点「获取验证码」注册 | QQ 邮箱收到 6 位验证码邮件；填入后注册成功 |
| 3 | 新账号首次登录 | 工作台**空白**，无任何演示表格 |
| 4 | 新建表格 → 插图（图片上传到 Supabase Storage）→ 点选 AI 写词标签 → 输入关键词 | 图片显示为公网 `https://...supabase.co/storage/v1/object/public/...` URL |
| 5 | 刷新页面 / 换个浏览器登录同一账号 | 标题、插图、标签、行数据**全部不丢失** |
| 6 | 复制分享码，用**另一个 QQ 账号**输入分享码打开 | 出现「提交 QQ 号申请查看」门禁，看不到表格内容 |
| 7 | 提交申请 → 主人账号在「分享与权限」里通过 / 设为管理员 | 访客刷新后按授予权限可见 / 可编辑；防复制、水印按权限生效 |
| 8 | 检查 Storage 桶与该行数据 | 图片对象存在，表格里存的是 URL 而非 base64 |

本地 `npm run test:e2e` 已覆盖同样的逻辑链路（用 file 模式与开发验证码代替真实邮件），线上只需把凭证与真实邮箱接入即可复现。

---

## 六、常见问题

- **注册时提示「邮件发送失败」**：`QQ_SMTP_PASS` 必须是 QQ 邮箱的 **16 位授权码**（不是 QQ 登录密码），且已开启 POP3/SMTP 服务；`QQ_SMTP_USER` 要与授权码对应。
- **收不到验证码**：先查垃圾箱；本地开发模式不会发信，验证码在 `send-code` 响应里，页面会显示「开发模式」提示。
- **`/api/health` 一直是 `file` 模式**：`SUPABASE_URL` / `SUPABASE_SERVICE_KEY` 未生效，检查变量名并在 Vercel 重新部署。
- **图片上传失败**：确认 `monosheet-images` 桶为 **public**、`schema.sql` 已执行、service key 有 Storage 权限；签名 URL 有效期 2 小时。
- **域名一直 `Invalid Configuration`**：以域名卡片的专属值为准；Cloudflare 关橙云、删 AAAA、SSL 设 Full。
- **Supabase 免费项目 7 天无访问会被暂停**，需到 Dashboard 恢复。

---

## 七、接口一览

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| GET | `/api/health` | 否 | 运行模式自检 |
| POST | `/api/auth/send-code` | 否 | 发送 6 位 QQ 邮箱验证码 |
| POST | `/api/auth/register` | 否 | 验证码注册，返回 JWT |
| POST | `/api/auth/login` | 否 | 登录，返回 JWT |
| GET | `/api/auth/me` | JWT | 会话恢复 |
| PATCH | `/api/users/me` | JWT | 修改昵称 |
| GET | `/api/docs` | JWT | 有权限的表格列表 |
| POST | `/api/docs` | JWT | 新建表格 |
| GET | `/api/docs/:id` | JWT | 按 ID / 分享码打开（含权限裁剪） |
| PUT | `/api/docs/:id` | JWT | 保存内容 / 权限 / 管理员 |
| POST | `/api/docs/:id/apply` | 否 | 访客提交 QQ 查看申请 |
| POST | `/api/docs/:id/requests/:rid` | JWT(主人) | 审核通过 / 拒绝 / 设为管理员 |
| POST | `/api/uploads/sign` | JWT | 签发 Storage 签名上传 URL |
| POST | `/api/uploads/dev` | JWT | 仅本地开发模式的 base64 回退 |
