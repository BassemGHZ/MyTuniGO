// =====================================================================
// MyTunigo — Edge Function "notify-price-drop"
// Alertes de baisse de prix sur les logements dont le voyageur suit le prix (🔔).
//
// Appel (POST JSON), par la tâche planifiée fn_check_price_alerts() :
//   { action: "check" }
//       -> pour chaque alerte (price_alerts) dont le logement publié coûte
//          maintenant moins cher que le prix suivi : e-mail au voyageur,
//          puis le prix suivi est mis à jour (pas de double alerte).
//
// Garde-fous anti-spam (13/12/2026, même règle que fn_price_alert_due en base) :
// alerte seulement si le prix a baissé d'au moins 5 % ou 5 € par rapport au
// prix suivi, et au plus une alerte par logement et par voyageur tous les
// 7 jours (price_alerts.last_notified_at). Sinon l'alerte attend : rien
// n'est modifié, une vérification suivante l'enverra au prix du moment.
//
// RGPD (12/12/2026) : e-mail commercial. Envoyé seulement si le voyageur ne
// s'est pas désinscrit (email_preferences.price_alerts, via fn_email_prefs_for) ;
// lien de désinscription en un clic dans l'e-mail + en-tête List-Unsubscribe.
// Si les préférences ne peuvent pas être lues, l'e-mail n'est PAS envoyé.
//
// Sécurité : aucun destinataire ni contenu n'est accepté depuis l'appel ;
// tout est relu en base. Le traitement est idempotent (chaque alerte est
// « réservée » avant l'envoi) : un appel en trop n'envoie rien de plus.
//
// Secrets : RESEND_API_KEY, SB_SERVICE_ROLE_KEY (ou SUPABASE_SERVICE_ROLE_KEY).
// Facultatifs : RESEND_FROM, SITE_URL.
// =====================================================================
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SB_SERVICE_ROLE_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const FROM = Deno.env.get("RESEND_FROM") ?? "MyTunigo <noreply@mytunigo.com>";
const SITE = (Deno.env.get("SITE_URL") ?? "https://mytunigo.com").replace(/\/$/, "");

const admin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

let mailErrors: string[] = [];

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(mailErrors.length ? { ...body, mail_errors: mailErrors } : body), {
    status, headers: { ...cors, "Content-Type": "application/json" },
  });

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const money = (n: unknown) => {
  const v = Number(n);
  return Number.isFinite(v) ? (Number.isInteger(v) ? String(v) : v.toFixed(2)) : "—";
};

async function sendMail(to: string | null | undefined, subject: string, html: string, unsubUrl?: string): Promise<boolean> {
  if (!to) { mailErrors.push(`destinataire vide pour « ${subject} »`); return false; }
  if (!RESEND_API_KEY) { mailErrors.push("RESEND_API_KEY manquant dans les secrets"); return false; }
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: FROM, to: [to], subject, html,
      ...(unsubUrl ? { headers: { "List-Unsubscribe": `<${unsubUrl}>` } } : {}) }),
  });
  if (!r.ok) {
    const txt = await r.text();
    mailErrors.push(`Resend ${r.status} (to: ${to}) : ${txt}`);
    console.error("Resend", r.status, txt);
    return false;
  }
  return true;
}

// Lien de désinscription en un clic (page du site, sans connexion).
const unsubLink = (token: string, cat: "price_alerts" | "excursion_suggestions") =>
  `${SITE}/?unsub=${encodeURIComponent(token)}&c=${cat}`;

type EmailPrefs = { token: string; price_alerts: boolean; excursion_suggestions: boolean };
async function emailPrefs(userId: string): Promise<EmailPrefs | null> {
  const { data, error } = await admin.rpc("fn_email_prefs_for", { p_user: userId });
  if (error) { mailErrors.push(`fn_email_prefs_for : ${error.message}`); return null; }
  const row = Array.isArray(data) ? data[0] : data;
  return row?.token ? row as EmailPrefs : null;
}

function priceDropHtml(firstName: string, propName: string, oldPrice: number, newPrice: number, annonceId: string, unsubUrl: string) {
  const pct = oldPrice > 0 ? Math.round(((oldPrice - newPrice) / oldPrice) * 100) : 0;
  return `<!doctype html><html><body style="margin:0;background:#f3f6fa;font-family:-apple-system,'Segoe UI',Arial,sans-serif;color:#212529;">
  <div style="max-width:560px;margin:0 auto;padding:24px 16px;">
    <div style="background:#003580;color:#fff;border-radius:12px 12px 0 0;padding:20px 24px;">
      <div style="font-size:20px;font-weight:800;">My<span style="color:#FEBB02;">Tunigo</span></div>
      <div style="font-size:18px;font-weight:700;margin-top:8px;">💰 Le prix a baissé !</div>
    </div>
    <div style="background:#fff;border-radius:0 0 12px 12px;padding:24px;border:1px solid #e9ecef;border-top:none;">
      <div style="font-size:15px;line-height:1.65;margin-bottom:18px;">Bonjour ${esc(firstName)},<br><br>Bonne nouvelle : le prix d'un logement que vous suivez vient de baisser.</div>
      <div style="background:#f8f9fa;border-radius:8px;padding:16px;font-size:15px;">
        <div>🏠 <strong>${esc(propName)}</strong></div>
        <div style="margin-top:8px;">
          <span style="text-decoration:line-through;color:#888;">${money(oldPrice)} €</span>
          <span style="font-size:20px;font-weight:800;color:#0d9e6e;margin-left:8px;">${money(newPrice)} €</span>
          <span style="font-size:13px;color:#6c757d;"> / nuit</span>
          ${pct > 0 ? `<span style="background:#0d9e6e;color:#fff;font-size:12px;font-weight:800;padding:2px 8px;border-radius:12px;margin-left:8px;">-${pct}%</span>` : ""}
        </div>
      </div>
      <div style="text-align:center;margin:24px 0 8px;"><a href="${SITE}/?logement=${encodeURIComponent(annonceId)}" style="display:inline-block;background:#0071c2;color:#fff;text-decoration:none;font-weight:800;font-size:16px;padding:13px 28px;border-radius:8px;">Voir l'annonce</a></div>
      <div style="font-size:13px;color:#6c757d;line-height:1.6;margin-top:16px;">Vous recevez cet e-mail car vous suivez le prix de ce logement sur MyTunigo. Pour arrêter, désactivez la cloche 🔔 sur sa fiche.<br>
        <a href="${esc(unsubUrl)}" style="color:#6c757d;">Ne plus recevoir les alertes de prix par e-mail</a></div>
    </div>
  </div></body></html>`;
}

const MIN_DROP_EUR = 5, MIN_DROP_PCT = 0.05, COOLDOWN_MS = 7 * 24 * 3600 * 1000;
function alertDue(tracked: number, last: string | null | undefined, price: number): boolean {
  if (!Number.isFinite(tracked) || !Number.isFinite(price) || !(price < tracked)) return false;
  if (tracked - price < Math.min(MIN_DROP_EUR, tracked * MIN_DROP_PCT) - 1e-9) return false;
  return !last || Date.now() - Date.parse(last) >= COOLDOWN_MS;
}

async function checkAlerts() {
  const { data: alerts, error } = await admin.from("price_alerts").select("id,user_id,annonce_id,tracked_price,last_notified_at");
  if (error) return json({ error: error.message }, 500);
  if (!alerts?.length) return json({ ok: true, sent: 0, skipped: 0 });

  const annIds = [...new Set(alerts.map((a) => a.annonce_id))];
  const userIds = [...new Set(alerts.map((a) => a.user_id))];
  const [{ data: anns, error: annErr }, { data: profs, error: profErr }] = await Promise.all([
    admin.from("annonces").select("id,name,price_night,status").in("id", annIds),
    admin.from("profiles").select("id,email,first_name").in("id", userIds),
  ]);
  // Sans ces données, on n'envoie rien (et on ne touche pas aux prix suivis).
  if (annErr || profErr) return json({ error: (annErr ?? profErr)!.message }, 500);
  const annMap = Object.fromEntries((anns ?? []).map((a) => [a.id, a]));
  const profMap = Object.fromEntries((profs ?? []).map((p) => [p.id, p]));

  let sent = 0, skipped = 0;
  for (const al of alerts) {
    const ann = annMap[al.annonce_id];
    if (!ann || ann.status !== "publiée") continue;
    const oldPrice = Number(al.tracked_price), newPrice = Number(ann.price_night);
    if (!alertDue(oldPrice, al.last_notified_at, newPrice)) continue;

    // « Réserve » l'alerte : seul l'appel qui met à jour le prix suivi envoie l'e-mail.
    const { data: claimed, error: claimErr } = await admin.from("price_alerts")
      .update({ tracked_price: newPrice, last_notified_at: new Date().toISOString() })
      .eq("id", al.id).eq("tracked_price", al.tracked_price).select("id");
    if (claimErr) return json({ error: claimErr.message, sent }, 500);
    if (!claimed?.length) continue;

    // Désinscrit (ou préférences illisibles) : pas d'e-mail. Le prix suivi
    // est quand même mis à jour, pour ne pas envoyer d'alerte en retard.
    const prefs = await emailPrefs(al.user_id);
    if (!prefs || !prefs.price_alerts) { skipped++; continue; }
    const prof = profMap[al.user_id];
    const unsub = unsubLink(prefs.token, "price_alerts");
    if (await sendMail(prof?.email,
      // Prix dans l'objet : chaque alerte a un objet différent, Gmail ne la
      // regroupe pas avec les précédentes (sinon il masque le contenu répété).
      `💰 ${ann.name ?? "Un logement suivi"} : ${money(oldPrice)} € → ${money(newPrice)} € la nuit`.slice(0, 150),
      priceDropHtml(prof?.first_name ?? "", ann.name ?? "", oldPrice, newPrice, String(ann.id), unsub), unsub)) sent++;
  }
  return json({ ok: true, sent, skipped });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  mailErrors = [];
  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { /* corps vide */ }
  try {
    if (body.action === "check") return await checkAlerts();
    return json({ error: "action invalide" }, 400);
  } catch (err) {
    console.error("notify-price-drop:", (err as Error).message);
    return json({ error: (err as Error).message }, 500);
  }
});
