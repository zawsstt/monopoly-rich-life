-- ============================================================
-- 大富翁 · 富贵人生 —— Supabase 初始化
-- 1) game-assets 公开素材桶(img/audio/sfx/models/视频)
-- 2) 排行榜(players)+ 联机房间(mp_rooms / mp_members)
-- 3) RLS + security definer RPC(游戏无登录体系,anon 可用,
--    写路径经 RPC 收窄,防刷/防越权)
-- ============================================================

-- ---------- 1. 存储桶 ----------
insert into storage.buckets (id, name, public)
values ('game-assets', 'game-assets', true)
on conflict (id) do update set public = true;

-- 公开读
drop policy if exists "game assets public read" on storage.objects;
create policy "game assets public read"
  on storage.objects for select
  to anon, authenticated
  using (bucket_id = 'game-assets');

-- ---------- 2. 排行榜 ----------
create table if not exists public.players (
  client_id   uuid primary key,           -- 设备指纹(localStorage 自生成)
  nickname    text not null default '玩家' check (char_length(nickname) between 1 and 10),
  char_id     text not null default 'boss',
  wins        int  not null default 0,
  rounds      int  not null default 0,    -- 参与局数
  rent_total  bigint not null default 0,  -- 累计收租
  jail_times  int  not null default 0,
  best_money  bigint not null default 0,  -- 单局最佳身价
  updated_at  timestamptz not null default now()
);

-- ---------- 3. 联机房间 ----------
create table if not exists public.mp_rooms (
  code          text primary key check (char_length(code) = 5),
  host_client   uuid not null,
  status        text not null default 'lobby' check (status in ('lobby','playing','closed')),
  theme         text not null default 'classic',
  max_rounds    int  not null default 0,
  start_money   int  not null default 30000,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

create table if not exists public.mp_members (
  room_code   text not null references public.mp_rooms(code) on delete cascade,
  client_id   uuid not null,
  seat        int  not null default -1,
  nickname    text not null default '玩家',
  char_id     text not null default 'boss',
  heartbeat   timestamptz not null default now(),
  primary key (room_code, client_id)
);

create index if not exists mp_members_room on public.mp_members (room_code);
create index if not exists mp_rooms_live on public.mp_rooms (status, updated_at desc);

-- ---------- 4. RLS ----------
alter table public.players    enable row level security;
alter table public.mp_rooms   enable row level security;
alter table public.mp_members enable row level security;

-- 全部只读开放,写入只走 RPC
drop policy if exists "players public read" on public.players;
create policy "players public read" on public.players for select to anon, authenticated using (true);

drop policy if exists "rooms public read" on public.mp_rooms;
create policy "rooms public read" on public.mp_rooms for select to anon, authenticated using (true);

drop policy if exists "members public read" on public.mp_members;
create policy "members public read" on public.mp_members for select to anon, authenticated using (true);

-- 排行榜去重表（report_round 可选 p_match_token 幂等键，防止网络重试双计战绩）
create table if not exists public.report_dedup (
  client_id   uuid not null,
  match_token text not null,
  created_at  timestamptz not null default now(),
  primary key (client_id, match_token)
);
alter table public.report_dedup enable row level security;

-- ---------- 5. RPC ----------
-- 清理:关掉陈旧房间(心跳超时 3 分钟)
create or replace function public.mp_room_gc() returns void
language plpgsql security definer set search_path = public as $$
begin
  update mp_rooms set status = 'closed', updated_at = now()
  where status in ('lobby', 'playing') and updated_at < now() - interval '3 minutes';
end $$;

-- 上报一局结果(security definer;增量式,昵称裁剪 + 数值封顶防刷 + 可选 match_token 幂等)
drop function if exists public.report_round(uuid, text, text, boolean, bigint, int, bigint);
create or replace function public.report_round(
  p_client_id uuid, p_nickname text, p_char_id text,
  p_won boolean, p_rent bigint, p_jail int, p_money bigint,
  p_match_token text default null
) returns void
language plpgsql security definer set search_path = public as $$
declare
  v_nick  text;
  v_char  text;
  v_rent  bigint;
  v_jail  int;
  v_money bigint;
  v_tok   text;
begin
  v_tok := nullif(left(trim(coalesce(p_match_token, '')), 64), '');
  if v_tok is not null then
    insert into report_dedup (client_id, match_token)
    values (p_client_id, v_tok)
    on conflict (client_id, match_token) do nothing;
    if not found then
      return;
    end if;
  end if;

  v_nick := coalesce(
    nullif(left(trim(regexp_replace(coalesce(p_nickname, ''), '[<>&"''[:cntrl:]]', '', 'g')), 10), ''),
    '玩家'
  );
  v_char := case when p_char_id in ('boss', 'qian', 'tang', 'tu', 'ren', 'doudou') then p_char_id else 'boss' end;
  v_rent  := least(greatest(coalesce(p_rent, 0), 0), 5000000);
  v_jail  := least(greatest(coalesce(p_jail, 0), 0), 50);
  v_money := least(greatest(coalesce(p_money, 0), 0), 10000000);

  insert into players (client_id, nickname, char_id, wins, rounds, rent_total, jail_times, best_money)
  values (p_client_id, v_nick, v_char,
          case when p_won then 1 else 0 end, 1,
          v_rent, v_jail, v_money)
  on conflict (client_id) do update set
    nickname   = excluded.nickname,
    char_id    = excluded.char_id,
    wins       = players.wins + case when p_won then 1 else 0 end,
    rounds     = players.rounds + 1,
    rent_total = players.rent_total + v_rent,
    jail_times = players.jail_times + v_jail,
    best_money = greatest(players.best_money, v_money),
    updated_at = now();
end $$;

-- 房间生命周期（无偏 32 字符表，与 mock-supabase.mjs 对齐，且顺带触发陈旧房间清理）
create or replace function public.mp_room_create(
  p_host uuid, p_theme text, p_max_rounds int, p_start_money int
) returns text
language plpgsql security definer set search_path = public as $$
declare
  v_alpha constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_code  text;
  v_try   int := 0;
  v_i     int;
  v_hex   text;
  v_idx   int;
begin
  perform public.mp_room_gc();
  loop
    v_hex := replace(gen_random_uuid()::text, '-', '');
    v_code := '';
    for v_i in 0..4 loop
      -- 每字符取 1 字节 (0..255) mod 32，256 = 8 * 32，完全无偏
      v_idx := (('x' || substr(v_hex, 1 + v_i * 2, 2))::bit(8)::int % 32) + 1;
      v_code := v_code || substr(v_alpha, v_idx, 1);
    end loop;
    begin
      insert into mp_rooms (code, host_client, theme, max_rounds, start_money)
      values (
        v_code, p_host,
        case when p_theme in ('classic', 'modern') then p_theme else 'classic' end,
        least(greatest(coalesce(p_max_rounds, 0), 0), 200),
        least(greatest(coalesce(p_start_money, 30000), 5000), 200000)
      );
      return v_code;
    exception when unique_violation then
      v_try := v_try + 1;
      if v_try > 8 then raise 'code exhausted'; end if;
    end;
  end loop;
end $$;

create or replace function public.mp_room_join(p_code text, p_client uuid, p_nickname text, p_char_id text)
returns int  -- 分配的座位(1-3),-1 房间不存在/已关闭/已满
language plpgsql security definer set search_path = public as $$
declare
  v_code   text := upper(trim(coalesce(p_code, '')));
  v_status text;
  v_taken  int[];
  v_seat   int;
  v_nick   text := coalesce(
    nullif(left(trim(regexp_replace(coalesce(p_nickname, ''), '[<>&"''[:cntrl:]]', '', 'g')), 10), ''),
    '玩家'
  );
begin
  -- 行锁串行化同房并发入座，并拒绝已关闭或超时失效的房间
  select status into v_status
  from mp_rooms
  where code = v_code
    and status <> 'closed'
    and updated_at > now() - interval '3 minutes'
  for update;
  if v_status is null then return -1; end if;

  -- 同客户端若已有有效客人座位(1..3)，保留原座位并刷新心跳
  select seat into v_seat
  from mp_members
  where room_code = v_code and client_id = p_client and seat between 1 and 3;

  if v_seat is null then
    select coalesce(array_agg(seat) filter (where seat between 1 and 3), '{}') into v_taken
    from mp_members
    where room_code = v_code and client_id <> p_client and heartbeat > now() - interval '45 seconds';

    select coalesce((select s from generate_series(1, 3) s where not (s = any(v_taken)) order by s limit 1), -1)
    into v_seat;
  end if;

  if v_seat < 1 then
    return -1;
  end if;

  insert into mp_members (room_code, client_id, seat, nickname, char_id, heartbeat)
  values (v_code, p_client, v_seat, v_nick, coalesce(p_char_id, 'boss'), now())
  on conflict (room_code, client_id) do update set
    seat      = case when mp_members.seat < 1 then excluded.seat else mp_members.seat end,
    nickname  = excluded.nickname,
    char_id   = excluded.char_id,
    heartbeat = now();

  return (select seat from mp_members where room_code = v_code and client_id = p_client);
end $$;

create or replace function public.mp_room_close(p_code text, p_host uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  update mp_rooms set status = 'closed', updated_at = now()
  where code = upper(trim(coalesce(p_code, ''))) and host_client = p_host;
end $$;

-- 心跳:成员续命仅对未关闭房间生效;房间续命与状态切换仅限房主且未关闭
create or replace function public.mp_heartbeat(p_code text, p_client uuid, p_playing boolean default null)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_code text := upper(trim(coalesce(p_code, '')));
begin
  update mp_members m set heartbeat = now()
  from mp_rooms r
  where m.room_code = v_code
    and m.client_id = p_client
    and r.code = m.room_code
    and r.status <> 'closed';

  update mp_rooms set
    updated_at = now(),
    status = case when p_playing is null then status
                  when p_playing then 'playing'
                  else 'lobby' end
  where code = v_code
    and host_client = p_client
    and status <> 'closed';
end $$;

grant execute on function public.report_round(uuid, text, text, boolean, bigint, int, bigint, text) to anon, authenticated;
grant execute on function public.mp_room_create(uuid, text, int, int) to anon, authenticated;
grant execute on function public.mp_room_join(text, uuid, text, text) to anon, authenticated;
grant execute on function public.mp_room_close(text, uuid) to anon, authenticated;
grant execute on function public.mp_heartbeat(text, uuid, boolean) to anon, authenticated;
grant execute on function public.mp_room_gc() to anon, authenticated;
