-- =====================================================================
-- MyTunigo — Désinscription des e-mails commerciaux (RGPD) — 12/12/2026
--
-- Deux catégories d'e-mails sont commerciales (prospection) :
--   'price_alerts'          : e-mails « 💰 Le prix a baissé » (notify-price-drop)
--   'excursion_suggestions' : bloc « 🧭 Excursions à moins de 50 km » ajouté aux
--                             e-mails de réservation (reservation-flow)
-- Les e-mails liés à une réservation, un paiement, un message ou un avis
-- restent toujours envoyés (e-mails de service).
--
-- Chaque e-mail commercial contient un lien de désinscription en un clic,
-- sans connexion : https://mytunigo.com/?unsub=<jeton>&c=<catégorie>.
-- Le jeton est aléatoire, propre à chaque compte, jamais lisible depuis le site.
--
-- À exécuter d'abord dans le projet de RECETTE, puis dans la PROD.
-- Rejouable sans risque.
-- =====================================================================

create table if not exists public.email_preferences (
  user_id               uuid primary key references auth.users(id) on delete cascade,
  token                 uuid not null unique default gen_random_uuid(),
  price_alerts          boolean not null default true,
  excursion_suggestions boolean not null default true,
  updated_at            timestamptz not null default now()
);

alter table public.email_preferences enable row level security;
-- Aucun accès direct depuis le site : tout passe par les fonctions ci-dessous.
revoke all on public.email_preferences from anon, authenticated, public;
grant select on public.email_preferences to service_role;

-- ---------------------------------------------------------------------
-- Serveur (Edge Functions) : préférences + jeton d'un compte.
-- Crée la ligne au premier besoin.
-- ---------------------------------------------------------------------
create or replace function public.fn_email_prefs_for(p_user uuid)
returns table(token uuid, price_alerts boolean, excursion_suggestions boolean)
language plpgsql security definer set search_path = public as $$
begin
  if p_user is null then return; end if;
  insert into public.email_preferences(user_id) values (p_user)
  on conflict (user_id) do nothing;
  return query
    select e.token, e.price_alerts, e.excursion_suggestions
    from public.email_preferences e where e.user_id = p_user;
end $$;
revoke all on function public.fn_email_prefs_for(uuid) from public, anon, authenticated;
grant execute on function public.fn_email_prefs_for(uuid) to service_role;

-- ---------------------------------------------------------------------
-- Lien de l'e-mail (sans connexion) : désinscription / réinscription.
-- Renvoie la catégorie traitée, ou une erreur si le jeton est inconnu.
-- ---------------------------------------------------------------------
create or replace function public.fn_email_set_by_token(p_token uuid, p_category text, p_enabled boolean)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if p_category not in ('price_alerts','excursion_suggestions','all') then
    raise exception 'CATEGORY_INVALID';
  end if;
  update public.email_preferences set
    price_alerts          = case when p_category in ('price_alerts','all') then p_enabled else price_alerts end,
    excursion_suggestions = case when p_category in ('excursion_suggestions','all') then p_enabled else excursion_suggestions end,
    updated_at = now()
  where token = p_token;
  get diagnostics n = row_count;
  if n = 0 then raise exception 'TOKEN_UNKNOWN'; end if;
  return jsonb_build_object('ok', true, 'category', p_category, 'enabled', p_enabled);
end $$;
revoke all on function public.fn_email_set_by_token(uuid, text, boolean) from public;
grant execute on function public.fn_email_set_by_token(uuid, text, boolean) to anon, authenticated;

-- ---------------------------------------------------------------------
-- Mon profil (compte connecté) : lire et modifier ses préférences.
-- ---------------------------------------------------------------------
create or replace function public.fn_my_email_prefs()
returns jsonb
language plpgsql security definer set search_path = public as $$
declare r record;
begin
  if auth.uid() is null then raise exception 'NOT_AUTHENTICATED'; end if;
  insert into public.email_preferences(user_id) values (auth.uid())
  on conflict (user_id) do nothing;
  select price_alerts, excursion_suggestions into r
  from public.email_preferences where user_id = auth.uid();
  return jsonb_build_object('price_alerts', r.price_alerts, 'excursion_suggestions', r.excursion_suggestions);
end $$;
revoke all on function public.fn_my_email_prefs() from public, anon;
grant execute on function public.fn_my_email_prefs() to authenticated;

create or replace function public.fn_set_my_email_pref(p_category text, p_enabled boolean)
returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'NOT_AUTHENTICATED'; end if;
  if p_category not in ('price_alerts','excursion_suggestions') then
    raise exception 'CATEGORY_INVALID';
  end if;
  insert into public.email_preferences(user_id) values (auth.uid())
  on conflict (user_id) do nothing;
  update public.email_preferences set
    price_alerts          = case when p_category = 'price_alerts' then p_enabled else price_alerts end,
    excursion_suggestions = case when p_category = 'excursion_suggestions' then p_enabled else excursion_suggestions end,
    updated_at = now()
  where user_id = auth.uid();
  return public.fn_my_email_prefs();
end $$;
revoke all on function public.fn_set_my_email_pref(text, boolean) from public, anon;
grant execute on function public.fn_set_my_email_pref(text, boolean) to authenticated;

-- Vérification : doit afficher 1 table et 4 fonctions.
select 'table' as objet, count(*) from information_schema.tables
 where table_schema='public' and table_name='email_preferences'
union all
select 'fonctions', count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace
 where n.nspname='public' and p.proname in ('fn_email_prefs_for','fn_email_set_by_token','fn_my_email_prefs','fn_set_my_email_pref');
