-- Migration: per-user pantry and saved recipes (2026-12-01).
--
-- Run once in the Supabase dashboard (SQL Editor -> New query -> paste -> Run)
-- BEFORE deploying the backend that requires sign-in. It is idempotent: running
-- it again, or running supabase/schema.sql afterwards, changes nothing.
--
-- DESTRUCTIVE for the old shared data: deletes every existing pantry row (they
-- have no owner) and drops/recreates saved_recipes (old saves have no owner).
-- The recipe catalogue (recipes, recipe_ingredients) is not touched.

begin;

-- 1. Pantry rows belong to a user.
alter table public.ingredients
  add column if not exists user_id uuid references auth.users(id) on delete cascade;
delete from public.ingredients where user_id is null;
alter table public.ingredients alter column user_id set not null;

create index if not exists ingredients_user_id_idx on public.ingredients(user_id);
create unique index if not exists ingredients_user_id_lower_name_key
  on public.ingredients(user_id, lower(name));

-- 2. Saved recipes become per user (old table had recipe_id as primary key).
do $$
begin
  if exists (
    select 1 from information_schema.tables
    where table_schema = 'public' and table_name = 'saved_recipes'
  ) and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'saved_recipes' and column_name = 'user_id'
  ) then
    drop table public.saved_recipes;
  end if;
end $$;

create table if not exists public.saved_recipes (
  user_id   uuid not null references auth.users(id) on delete cascade,
  recipe_id integer not null references public.recipes(id) on delete cascade,
  saved_at  timestamptz not null default now(),
  primary key (user_id, recipe_id)
);

-- 3. RLS stays on; policies are defense in depth for direct client access
--    (the backend's postgres role bypasses RLS).
alter table public.ingredients        enable row level security;
alter table public.recipes            enable row level security;
alter table public.recipe_ingredients enable row level security;
alter table public.saved_recipes      enable row level security;

drop policy if exists "Users manage their own pantry" on public.ingredients;
create policy "Users manage their own pantry" on public.ingredients
  for all to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

drop policy if exists "Users manage their own saved recipes" on public.saved_recipes;
create policy "Users manage their own saved recipes" on public.saved_recipes
  for all to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

drop policy if exists "Signed-in users read recipes" on public.recipes;
create policy "Signed-in users read recipes" on public.recipes
  for select to authenticated
  using (true);

drop policy if exists "Signed-in users read recipe ingredients" on public.recipe_ingredients;
create policy "Signed-in users read recipe ingredients" on public.recipe_ingredients
  for select to authenticated
  using (true);

commit;
