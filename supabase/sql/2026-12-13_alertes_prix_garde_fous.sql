-- =====================================================================
-- MyTunigo — Alertes de prix : garde-fous anti-spam — 13/12/2026
--
-- Une alerte (e-mail + notification push) ne part que si :
--   1. le prix par nuit a baissé d'au moins 5 % OU d'au moins 5 €
--      par rapport au prix suivi (les micro-baisses sont ignorées et le
--      prix suivi n'est pas modifié : plusieurs petites baisses finissent
--      par compter) ;
--   2. aucune alerte n'a été envoyée pour ce logement à ce voyageur dans
--      les 7 derniers jours (sinon elle partira ensuite, au prix du moment,
--      lors d'une vérification planifiée — toutes les 3 h).
--
-- La règle est dans fn_price_alert_due, utilisée par la notification push
-- (fn_push_price_drop) ; notify-price-drop v20 applique la même règle et
-- note l'heure d'envoi dans price_alerts.last_notified_at.
--
-- À exécuter d'abord dans le projet de RECETTE, puis dans la PROD.
-- Rejouable sans risque. L'adresse du projet écrite dans fn_push_price_drop
-- n'est pas touchée (seule la condition de l'alerte est remplacée).
-- =====================================================================

alter table public.price_alerts add column if not exists last_notified_at timestamptz;

create or replace function public.fn_price_alert_due(p_tracked numeric, p_last timestamptz, p_new numeric)
returns boolean
language sql stable set search_path = public as $$
  select p_tracked is not null and p_new is not null
     and p_new < p_tracked
     and (p_tracked - p_new) >= least(5, p_tracked * 0.05)
     and (p_last is null or p_last <= now() - interval '7 days');
$$;
revoke all on function public.fn_price_alert_due(numeric, timestamptz, numeric) from public, anon, authenticated;
grant execute on function public.fn_price_alert_due(numeric, timestamptz, numeric) to service_role;

-- Notification push : même règle que l'e-mail, titre sans « favori ».
do $$
declare d text; n text;
begin
  d := pg_get_functiondef('public.fn_push_price_drop'::regproc);
  if position('fn_price_alert_due' in d) > 0 then
    raise notice 'fn_push_price_drop déjà à jour';
    return;
  end if;
  n := replace(d, 'AND pa.tracked_price > NEW.price_night',
                  'AND public.fn_price_alert_due(pa.tracked_price, pa.last_notified_at, NEW.price_night)');
  if n = d then
    raise exception 'fn_push_price_drop : condition introuvable, rien n''a été modifié';
  end if;
  n := replace(n, '''💰 Baisse de prix sur un favori''', '''💰 Baisse de prix''');
  execute n;
end $$;

-- Vérification : doit afficher colonne 1, regle 1, push_a_jour true.
select
  (select count(*) from information_schema.columns
    where table_schema='public' and table_name='price_alerts' and column_name='last_notified_at') as colonne,
  (select count(*) from pg_proc where proname='fn_price_alert_due') as regle,
  position('fn_price_alert_due' in pg_get_functiondef('public.fn_push_price_drop'::regproc)) > 0 as push_a_jour;
