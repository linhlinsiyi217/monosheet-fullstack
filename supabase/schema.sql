-- =============================================================
-- 墨白表格 MonoSheet — Supabase 初始化脚本
-- 用法：Supabase Dashboard -> 左侧 SQL Editor -> New query -> 粘贴后 Run
-- 只需执行一次。所有表只允许服务端 service_role 密钥访问，
-- 不开放 anon / authenticated，避免数据被浏览器直接读改。
-- =============================================================

-- 1. 用户表
create table if not exists public.users (
  id            text primary key,
  email         text not null unique,
  qq            text not null,
  nick          text not null,
  password_hash text not null,
  created_at    timestamptz not null default now()
);
create index if not exists users_email_idx on public.users (email);

-- 2. 表格表
-- payload 存放完整文档对象（sheets / admins / 权限开关 / 图片 URL 等 jsonb），
-- 单独拆出 owner_email、share_code、title 用于检索与分享码查找。
create table if not exists public.docs (
  id          text primary key,
  share_code  text not null unique,
  owner_email text not null,
  owner_nick  text not null default '',
  title       text not null default '未命名表格',
  payload     jsonb not null default '{}'::jsonb,
  updated_at  timestamptz not null default now()
);
create index if not exists docs_owner_idx on public.docs (owner_email);
create index if not exists docs_share_code_idx on public.docs (share_code);

-- 3. QQ 申请审核表
create table if not exists public.qq_requests (
  id           text primary key,
  doc_id       text not null references public.docs (id) on delete cascade,
  qq           text not null,
  note         text not null default '',
  status       text not null default 'pending',
  granted_perm text,
  time         text not null default '',
  created_at   timestamptz not null default now()
);
create index if not exists qq_requests_doc_idx on public.qq_requests (doc_id);
create index if not exists qq_requests_qq_idx on public.qq_requests (qq);

-- 4. 邮箱验证码表（Serverless 内存 Map 不可靠，必须落库）
create table if not exists public.verification_codes (
  email      text primary key,
  code       text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

-- 5. 行级安全：启用 RLS 且不创建任何公开策略。
--    service_role 密钥默认绕过 RLS，因此后端可正常读写；
--    anon / authenticated 无任何权限，浏览器无法直连数据库。
alter table public.users               enable row level security;
alter table public.docs                enable row level security;
alter table public.qq_requests         enable row level security;
alter table public.verification_codes  enable row level security;

-- 6. 图片存储桶（public，读图走 CDN，写图走服务端签发的签名上传 URL）
insert into storage.buckets (id, name, public)
values ('monosheet-images', 'monosheet-images', true)
on conflict (id) do update set public = true;

-- 单文件上限（字节）。默认 50MB；Supabase Dashboard -> Storage -> Buckets
-- 里可继续调大。注意：免费版项目总存储约 1GB，并非真正「无限」。
update storage.buckets
set file_size_limit = 52428800
where id = 'monosheet-images';

-- 可选：如需限制上传类型，取消下一行注释
-- update storage.buckets set allowed_mime_types = array['image/jpeg','image/png','image/webp','image/gif','image/bmp','image/avif'] where id = 'monosheet-images';
