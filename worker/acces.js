// App Budget — demandes d'accès pour la saisie de dépenses
// Une personne qui a le lien de consultation (/recap/<code>) peut demander l'accès (nom, prénom, adresse mail).
// Son navigateur garde un secret aléatoire « k » ; le serveur n'en garde que l'empreinte (kh).
// L'administrateur accepte, refuse ou révoque depuis l'application. Une fois acceptée, la personne envoie
// ses dépenses avec « Authorization: Bearer <id>.<k> » ; elles attendent dans acces/saisies/ que l'application les intègre.

import { sha, notifyAll, vapidKeys } from "./push.js";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });
const rid = (n = 12) => {
  const a = "abcdefghijkmnpqrstuvwxyz23456789", b = crypto.getRandomValues(new Uint8Array(n));
  return [...b].map((x) => a[x % a.length]).join("");
};
const str = (v, max) => String(v ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,24}$/;
const IDRE = /^[a-z0-9]{12}$/;
const put = (env, key, o) => env.FILES.put(key, JSON.stringify(o), { httpMetadata: { contentType: "application/json" } });
async function getJson(env, key) { const o = await env.FILES.get(key); return o ? await o.json() : null; }
// identifiants d'accès de la même personne (même adresse e-mail) : un nouvel accès demandé depuis un autre appareil
// ou l'app installée garde la main sur les dépenses saisies avec les accès précédents
// dépense intégrée que la personne peut encore modifier ou supprimer : la sienne (ou d'un de ses accès précédents),
// ni numérotée (comprise dans un état de régie) ni rapprochée d'une situation budgétaire ; renvoie une réponse d'erreur sinon
async function dgEditable(env, d, id, verbe) {
  const cur = await getJson(env, "etat/courant.json");
  const t = cur && cur.regie && Array.isArray(cur.regie.depenses) ? cur.regie.depenses.find((x) => x && x.id === id) : null;
  if (!t) return json({ error: "dépense introuvable : elle n'a peut-être pas encore été intégrée par l'administrateur" }, 404);
  if (t.by !== d.id && !(await sameIds(env, d)).includes(t.by)) return json({ error: "tu ne peux " + (verbe === "supprimée" ? "supprimer" : "modifier") + " que tes propres dépenses" }, 403);
  if (t.etat || (t.piece != null && t.piece !== "")) return json({ error: `dépense déjà numérotée : elle ne peut plus être ${verbe}` }, 409);
  if (t.rap) return json({ error: `engagement rapproché d'une situation budgétaire : il ne peut plus être ${verbe === "supprimée" ? "supprimé" : "modifié"}` }, 409);
  return null;
}
// dépense créée par la personne (ou un de ses accès précédents) encore dans la file d'attente : { key, x } ou null
const QK = /^[0-9]{10,16}-[a-z0-9]{12}-[a-z0-9]{3,12}\.json$/;
async function pendingOf(env, d, key) {
  if (!QK.test(key)) return null;
  const x = await getJson(env, "acces/saisies/" + key);
  if (!x || x.replace || x.del || !x.by) return null;
  return (x.by.id === d.id || (await sameIds(env, d)).includes(x.by.id)) ? x : null;
}
async function sameIds(env, d) {
  const em = String(d.email || "").trim().toLowerCase(), ids = [d.id];
  if (!em) return ids;
  const list = await env.FILES.list({ prefix: "acces/demandes/" });
  for (const o of list.objects) { const x = await getJson(env, o.key); if (x && x.id && x.id !== d.id && String(x.email || "").trim().toLowerCase() === em) ids.push(x.id); }
  return ids;
}
const pub = (d) => ({ id: d.id, nom: d.nom, prenom: d.prenom, email: d.email, at: d.at, status: d.status, decidedAt: d.decidedAt || null, last: d.last || null });
const subject = (url) => "mailto:notifications@" + url.hostname;

async function readBody(request, max = 8192) {
  const t = await request.text();
  if (t.length > max) throw new Error("trop volumineux");
  return JSON.parse(t || "{}");
}

// Personne autorisée à saisir (jeton « id.k »)
async function delegate(request, env) {
  const h = request.headers.get("Authorization") || "";
  const m = h.match(/^Bearer ([a-z0-9]{12})\.([A-Za-z0-9_-]{20,100})$/);
  if (!m) return null;
  const d = await getJson(env, `acces/demandes/${m[1]}.json`);
  if (!d || d.kh !== (await sha(m[2]))) return null;
  return d;
}

// Routes publiques, sous /recap/<code>/… (le code du lien a déjà été vérifié)
export async function recapAcces(request, env, url, rest, ctx) {
  // nouvelle demande
  if (rest === "acces" && request.method === "POST") {
    let b;
    try { b = await readBody(request, 2048); } catch (_) { return json({ error: "demande invalide" }, 400); }
    const nom = str(b.nom, 80), prenom = str(b.prenom, 80), email = str(b.email, 200).toLowerCase(), k = String(b.k || "");
    if (!nom || !prenom) return json({ error: "nom et prénom obligatoires" }, 400);
    if (!EMAIL.test(email)) return json({ error: "adresse mail invalide" }, 400);
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(k)) return json({ error: "demande invalide" }, 400);
    const list = await env.FILES.list({ prefix: "acces/demandes/" });
    if (list.objects.length >= 200) return json({ error: "trop de demandes enregistrées" }, 429);
    let attente = 0;
    for (const o of list.objects) { const d = await getJson(env, o.key); if (d && d.status === "attente") attente++; }
    if (attente >= 20) return json({ error: "trop de demandes en attente, réessaie plus tard" }, 429);
    const d = { id: rid(), nom, prenom, email, kh: await sha(k), at: new Date().toISOString(), status: "attente" };
    await put(env, `acces/demandes/${d.id}.json`, d);
    ctx.waitUntil(notifyAll(env, { title: "Demande d'accès", body: `${prenom} ${nom} (${email}) demande à saisir des dépenses.`, url: "/#parametres", tag: "acces-" + d.id }, subject(url)));
    return json({ id: d.id, status: d.status });
  }
  // état de sa propre demande : GET /recap/<code>/acces/<id> avec « Authorization: Bearer <id>.<k> »
  let m = rest.match(/^acces\/([a-z0-9]{12})$/);
  if (m && request.method === "GET") {
    const d = await delegate(request, env);
    if (!d || d.id !== m[1]) return json({ error: "demande introuvable" }, 404);
    return json({ id: d.id, nom: d.nom, prenom: d.prenom, email: d.email, status: d.status, at: d.at, ...(d.status === "active" ? { ids: await sameIds(env, d) } : {}) });
  }
  // notifications de la personne (ex. « accès accordé ») : clé publique, abonnement de son appareil
  if (rest === "push/key" && request.method === "GET") return json({ key: (await vapidKeys(env)).pub });
  m = rest.match(/^acces\/([a-z0-9]{12})\/push$/);
  if (m && (request.method === "POST" || request.method === "DELETE")) {
    const d = await delegate(request, env);
    if (!d || d.id !== m[1]) return json({ error: "accès non reconnu" }, 401);
    let b;
    try { b = await readBody(request, 4096); } catch (_) { return json({ error: "requête invalide" }, 400); }
    const s = b.sub || {};
    if (!/^https:\/\//.test(String(s.endpoint || ""))) return json({ error: "abonnement invalide" }, 400);
    const pre = `acces/dpush/${d.id}/`, key = pre + (await sha(s.endpoint)) + ".json";
    if (request.method === "DELETE") { await env.FILES.delete(key); return json({ ok: true }); }
    if (!s.keys || !s.keys.p256dh || !s.keys.auth) return json({ error: "abonnement invalide" }, 400);
    const have = await env.FILES.list({ prefix: pre });
    if (have.objects.length >= 5 && !have.objects.some((o) => o.key === key)) return json({ error: "trop d'appareils" }, 429);
    const base = url.pathname.replace(/\/acces\/[a-z0-9]{12}\/push$/, "");
    await put(env, key, { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth }, url: base, at: new Date().toISOString() });
    return json({ ok: true });
  }
  // saisie d'une dépense
  // ses dépenses créées pas encore intégrées par l'administrateur : GET /recap/<code>/mes-saisies
  if (rest === "mes-saisies" && request.method === "GET") {
    const d = await delegate(request, env);
    if (!d) return json({ error: "accès non reconnu" }, 401);
    if (d.status !== "active") return json({ saisies: [] });
    const ids = await sameIds(env, d), out = [];
    const list = await env.FILES.list({ prefix: "acces/saisies/" });
    for (const o of list.objects) {
      const key = o.key.split("/").pop(); if (!QK.test(key) || !ids.includes(key.split("-")[1])) continue;
      const x = await getJson(env, o.key); if (x && !x.replace && !x.del && x.d) out.push({ key, at: x.at, d: x.d });
    }
    return json({ saisies: out });
  }
  // suppression d'une de ses dépenses : POST /recap/<code>/suppression { id } — appliquée par l'administrateur à l'intégration
  if (rest === "suppression" && request.method === "POST") {
    const d = await delegate(request, env);
    if (!d) return json({ error: "accès non reconnu" }, 401);
    if (d.status !== "active") return json({ error: d.status === "revoquee" ? "accès révoqué" : "accès pas encore accordé" }, 403);
    let b;
    try { b = await readBody(request, 1024); } catch (_) { return json({ error: "demande invalide" }, 400); }
    if (b.pending != null) {
      const key = String(b.pending), x = await pendingOf(env, d, key);
      if (!x) return json({ error: "dépense déjà intégrée par l'administrateur", integrated: true }, 409);
      await env.FILES.delete("acces/saisies/" + key);
      return json({ ok: true });
    }
    const id = String(b.id || "");
    if (!/^[A-Za-z0-9_-]{3,80}$/.test(id)) return json({ error: "dépense invalide" }, 400);
    const no = await dgEditable(env, d, id, "supprimée");
    if (no) return no;
    const at = new Date().toISOString();
    await put(env, `acces/saisies/${Date.now()}-${d.id}-${rid(6)}.json`, { by: { id: d.id, nom: d.nom, prenom: d.prenom, email: d.email }, at, del: id, info: String(b.info || "").slice(0, 120) });
    d.last = at;
    await put(env, `acces/demandes/${d.id}.json`, d);
    ctx.waitUntil(notifyAll(env, { title: "Dépense supprimée", body: `${d.prenom} ${d.nom} : ${String(b.info || "dépense").slice(0, 120)}`, url: "/#regie", tag: "saisie" }, subject(url)));
    return json({ ok: true });
  }
  if (rest === "saisie" && request.method === "POST") {
    const d = await delegate(request, env);
    if (!d) return json({ error: "accès non reconnu" }, 401);
    if (d.status !== "active") return json({ error: d.status === "revoquee" ? "accès révoqué" : "accès pas encore accordé" }, 403);
    let b;
    try { b = await readBody(request, 8192); } catch (_) { return json({ error: "dépense invalide" }, 400); }
    const x = b.d || {};
    const montant = Math.round(Number(x.montant) * 100) / 100;
    if (!(montant > 0 && montant < 1e6)) return json({ error: "montant invalide" }, 400);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(x.date || ""))) return json({ error: "date invalide" }, 400);
    const dep = {
      date: String(x.date), montant, tiers: str(x.tiers, 200), objet: str(x.objet, 200), compte: str(x.compte, 20), nature: str(x.nature, 200),
      pay: str(x.pay, 40), cheque: str(x.cheque, 40), per: str(x.per, 40), nf: !!x.nf,
    };
    // ventilation par nature (2 à 10 lignes dont la somme fait le montant)
    if (Array.isArray(x.vt) && x.vt.length > 1 && x.vt.length <= 10) {
      const vt = x.vt.map((p) => ({ compte: str(p.compte, 20), nature: str(p.nature, 200), montant: Math.round(Number(p.montant) * 100) / 100 }));
      const tot = Math.round(vt.reduce((s, p) => s + p.montant, 0) * 100) / 100;
      if (vt.every((p) => p.compte && p.montant > 0) && Math.abs(tot - montant) < 0.01) dep.vt = vt;
    }
    if (!dep.compte) return json({ error: "compte manquant" }, 400);
    // modification d'une dépense déjà intégrée : seulement la sienne, tant qu'elle n'est pas numérotée
    // (comprise dans un état de régie) ni rapprochée d'une situation budgétaire (engagement)
    let replace = null;
    if (b.replace != null) {
      replace = String(b.replace);
      if (!/^[A-Za-z0-9_-]{3,80}$/.test(replace)) return json({ error: "dépense invalide" }, 400);
      const no = await dgEditable(env, d, replace, "modifiée");
      if (no) return no;
    }
    if (b.pending != null) {
      const pk = String(b.pending), px = await pendingOf(env, d, pk);
      if (!px) return json({ error: "dépense déjà intégrée par l'administrateur", integrated: true }, 409);
      await put(env, "acces/saisies/" + pk, { ...px, d: dep, modif: new Date().toISOString() });
      return json({ ok: true, key: pk });
    }
    const at = new Date().toISOString();
    const key = `acces/saisies/${Date.now()}-${d.id}-${rid(6)}.json`;
    await put(env, key, { by: { id: d.id, nom: d.nom, prenom: d.prenom, email: d.email }, at, d: dep, ...(replace ? { replace } : {}) });
    d.last = at;
    await put(env, `acces/demandes/${d.id}.json`, d);
    const eur = montant.toLocaleString("fr-FR", { style: "currency", currency: "EUR" });
    ctx.waitUntil(notifyAll(env, { title: replace ? "Dépense modifiée" : "Nouvelle dépense", body: `${d.prenom} ${d.nom} : ${dep.tiers || dep.objet || "dépense"} · ${eur}`, url: "/#regie", tag: "saisie" }, subject(url)));
    return json({ ok: true, key: key.split("/").pop() });
  }
  // demande d'augmentation du prévisionnel d'une période (dépense bloquée)
  if (rest === "prev" && request.method === "POST") {
    const d = await delegate(request, env);
    if (!d) return json({ error: "accès non reconnu" }, 401);
    if (d.status !== "active") return json({ error: "accès pas accordé" }, 403);
    let b;
    try { b = await readBody(request, 2048); } catch (_) { return json({ error: "demande invalide" }, 400); }
    const montant = Math.round(Number(b.montant) * 100) / 100, reste = Math.round(Number(b.reste) * 100) / 100;
    const o = { by: { id: d.id, nom: d.nom, prenom: d.prenom, email: d.email }, at: new Date().toISOString(), per: str(b.per, 40), nom: str(b.nom, 120), montant: montant > 0 ? montant : 0, reste: isFinite(reste) ? reste : 0, tiers: str(b.tiers, 120) };
    if (!o.per) return json({ error: "période manquante" }, 400);
    const list = await env.FILES.list({ prefix: "acces/prev/" });
    if (list.objects.length >= 100) return json({ error: "trop de demandes en attente" }, 429);
    await put(env, `acces/prev/${Date.now()}-${d.id}-${rid(6)}.json`, o);
    const eur = (x) => x.toLocaleString("fr-FR", { style: "currency", currency: "EUR" });
    ctx.waitUntil(notifyAll(env, { title: "Prévisionnel à augmenter", body: `${d.prenom} ${d.nom} : ${o.nom}, dépense de ${eur(o.montant)} bloquée (reste ${eur(o.reste)}).`, url: "/#parametres", tag: "prev" }, subject(url)));
    return json({ ok: true });
  }
  return null;
}

// Routes de l'administrateur, sous /api/… (jeton APP_TOKEN déjà vérifié)
export async function apiAcces(request, env, url, path, ctx) {
  if (path === "acces" && request.method === "GET") {
    const list = await env.FILES.list({ prefix: "acces/demandes/" });
    const out = [];
    for (const o of list.objects) { const d = await getJson(env, o.key); if (d) out.push(pub(d)); }
    out.sort((a, b) => b.at.localeCompare(a.at));
    return json({ demandes: out });
  }
  let m = path.match(/^acces\/([a-z0-9]{12})$/);
  if (m && request.method === "POST") {
    const key = `acces/demandes/${m[1]}.json`, d = await getJson(env, key);
    if (!d) return json({ error: "demande introuvable" }, 404);
    let b;
    try { b = await readBody(request, 1024); } catch (_) { return json({ error: "requête invalide" }, 400); }
    const a = b.action;
    if (a === "supprimer") {
      await env.FILES.delete(key);
      const ps = await env.FILES.list({ prefix: `acces/dpush/${d.id}/` });
      await Promise.all(ps.objects.map((o) => env.FILES.delete(o.key)));
      return json({ ok: true });
    }
    const st = { accepter: "active", refuser: "refusee", revoquer: "revoquee" }[a];
    if (!st) return json({ error: "action inconnue" }, 400);
    const was = d.status;
    d.status = st;
    d.decidedAt = new Date().toISOString();
    await put(env, key, d);
    // confirmation à la personne, sur les appareils où elle a activé les notifications
    if (st === "active" && was !== "active")
      ctx.waitUntil(notifyAll(env, { title: "Accès accordé", body: `Bonjour ${d.prenom}, ton accès est validé : tu peux maintenant saisir des dépenses.`, url: "/", tag: "acces-ok" }, subject(url), `acces/dpush/${d.id}/`));
    return json({ ok: true, demande: pub(d) });
  }
  // notifications : clé publique, abonnement d'un appareil, test
  if (path === "push/key" && request.method === "GET") return json({ key: (await vapidKeys(env)).pub });
  if (path === "push/sub" && (request.method === "POST" || request.method === "DELETE")) {
    let b;
    try { b = await readBody(request, 4096); } catch (_) { return json({ error: "requête invalide" }, 400); }
    const s = b.sub || {};
    if (!/^https:\/\//.test(String(s.endpoint || ""))) return json({ error: "abonnement invalide" }, 400);
    const key = `acces/push/${await sha(s.endpoint)}.json`;
    if (request.method === "DELETE") { await env.FILES.delete(key); return json({ ok: true }); }
    if (!s.keys || !s.keys.p256dh || !s.keys.auth) return json({ error: "abonnement invalide" }, 400);
    await put(env, key, { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth }, at: new Date().toISOString(), ua: str(request.headers.get("User-Agent"), 200) });
    return json({ ok: true });
  }
  if (path === "push/test" && request.method === "POST") {
    const n = await notifyAll(env, { title: "App Budget", body: "Les notifications fonctionnent sur cet appareil.", url: "/#parametres", tag: "test" }, subject(url));
    return json({ ok: true, envoyes: n });
  }
  return null;
}
