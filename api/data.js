// api/data.js - VERSIONE SICURA BASE
import { createClient } from '@vercel/kv';
import { gzipSync } from 'zlib';
import crypto from 'crypto';
import { verifySuperAdmin, timingSafeStrEq } from './_sa-auth.js';
import { hashPasswordScrypt } from './auth/_password.js';
import { bachecaSocietyId, leggiBachecaConfig, salvaBachecaConfig, leggiPostSocieta, salvaPostSocieta, leggiImmaginiPost, salvaImmaginePost } from './_bacheca.js';
import { applicaAthleteDocs } from './_athlete-docs.js';
import { revocaSessioniSocieta } from './auth/_sessions.js';
import { puoUsareAnnata } from './_annate-access.js';
import { applyMatchPatch, sanificaDatiGara, sanificaNuova, applicaGara, purgeGaraAtleta, patchTroppoGrande, patchOltreLimiti } from './_match-gara.js';

const kv = createClient({
url: process.env.UPSTASH_KV_REST_API_URL || process.env.KV_REST_API_URL,
token: process.env.UPSTASH_KV_REST_API_TOKEN || process.env.KV_REST_API_TOKEN,
});

// Durata della sessione, condivisa da tutti gli endpoint che la rinnovano.
// TTL scorrevole: ogni chiamata autenticata la riporta a questo valore, quindi
// conta l'INATTIVITA, non il tempo dal login. Deve restare allineata a
// SESSION_DURATION_MS in public/auth-multi-annata.js: se il client scade prima
// del server l'utente si ritrova la password richiesta mentre la sessione e
// ancora valida lato server (era il difetto delle 8 ore fisse).
const SESSION_TTL_SEC = 30 * 24 * 60 * 60; // 30 giorni

// Purge completo dati società demo: cancella prima i dati figli
// (annate/atleti/utenti), marca 'purged' sulla licenza SOLO alla fine.
// Se il processo si interrompe a metà resta in uno stato "parzialmente
// pulito" recuperabile al giro successivo, invece di un falso 'purged'
// con dati orfani invisibili.
// Estratta a livello di modulo (non più chiusura locale del blocco cron)
// per essere riusabile anche da un reset manuale superadmin.
// releaseAntiAbuse: di default false (comportamento cron invariato — una
// demo scaduta naturalmente NON deve permettere una seconda demo gratuita
// con la stessa email/telefono). Va messo a true SOLO per un reset
// manuale esplicito da superadmin (es. demo di test creata per errore),
// mai dal ciclo automatico del cron.
async function purgeDemoSociety(lic, licKey, releaseAntiAbuse = false) {
  const societyId = lic.societyId;
  const allAnnate = (await kv.get('annate:list')) || [];
  const societyAnnate = allAnnate.filter(a => a.societyId === societyId);
  const remainingAnnate = allAnnate.filter(a => a.societyId !== societyId);

  for (const annata of societyAnnate) {
    const keysToDelete = [
      `annate:${annata.id}:athletes`, `annate:${annata.id}:evaluations`, `annate:${annata.id}:gpsData`,
      `annate:${annata.id}:awards`, `annate:${annata.id}:trainingSessions`, `annate:${annata.id}:formationData`,
      `annate:${annata.id}:matchResults`, `annate:${annata.id}:calendarEvents`, `annate:${annata.id}:calendarResponses`,
      `annate:${annata.id}:formazioniSalvate`, `annate:${annata.id}:tacticalBoards`,
      `society:${societyId}:inventoryCatPhotos:${annata.id}`,
    ];
    for (const k of keysToDelete) { try { await kv.del(k); } catch (e) { /* già assente: ok, idempotente */ } }
  }
  await kv.set('annate:list', remainingAnnate);

  const allUsers = (await kv.get('auth:users')) || [];
  const remainingUsers = allUsers.filter(u => u.societyId !== societyId);
  const removedUsers = allUsers.filter(u => u.societyId === societyId);
  await kv.set('auth:users', remainingUsers);
  for (const u of removedUsers) { try { await kv.del(`auth:user:${String(u.username).toLowerCase()}`); } catch (e) { /* idempotente */ } }
  // Gli utenti non esistono più: chiude anche le loro sessioni ancora aperte.
  try { await revocaSessioniSocieta(kv, societyId); } catch (e) { console.error('revoca sessioni demo:', e.message); }

  try { await kv.del(`licenze_society:${societyId}`); } catch (e) { /* idempotente */ }

  // Retention-log PRIMA del flag 'purged': se questa scrittura fallisce,
  // l'eccezione risale con la licenza ancora non marcata, così il prossimo
  // giro del cron ritenta l'intero purge (idempotente) invece di perdere
  // per sempre la voce di audit GDPR con la licenza già 'purged'.
  const retentionLog = (await kv.get('gdpr:retention-log')) || [];
  retentionLog.push({
    type: 'demo-purge', societyId, societyName: lic.societyName,
    email: lic.email, purgedAt: new Date().toISOString(),
    manualReset: !!releaseAntiAbuse,
  });
  await kv.set('gdpr:retention-log', retentionLog);

  if (releaseAntiAbuse) {
    // Reset manuale esplicito (superadmin): libera email/telefono in modo che
    // la stessa persona possa registrare una nuova demo. Il cron automatico
    // non passa mai releaseAntiAbuse:true, quindi il comportamento standard
    // (una demo scaduta blocca per sempre una seconda demo) resta invariato.
    try {
      await Promise.all([
        kv.srem('demo:usedEmails', lic.email),
        lic.notes && /Tel:\s*([+\d]+)/.test(lic.notes)
          ? kv.srem('demo:usedPhones', lic.notes.match(/Tel:\s*([+\d]+)/)[1])
          : Promise.resolve(),
      ]);
    } catch (e) { /* non bloccante: il reset manuale prosegue comunque */ }
  }

  lic.demoStatus = 'purged';
  // 'active:false' evita che il check 'esiste già una licenza attiva per questa
  // email' in api/licenze.js (action=create) blocchi per sempre la creazione di
  // una licenza a pagamento per la stessa email dopo che i dati demo sono già
  // stati cancellati — senza questo, l'unico modo per sbloccarla sarebbe
  // l'eliminazione manuale della voce dal pannello superadmin.
  lic.active = false;
  await kv.set(`licenze:${licKey}`, lic);
}

function setCors(req, res) {
const origin = req.headers['origin'] || '';
const allowed = [
'https://app-allenamento-r1.vercel.app',
'https://sport-monitoring.vercel.app',
'http://localhost:3000',
'http://localhost:3001',
'http://127.0.0.1:3000'
];
// Setta Allow-Origin SOLO per origini in whitelist. Per un'origine
// sconosciuta non settiamo l'header: il browser blocca la richiesta
// cross-origin. Le richieste senza header Origin (same-origin, cron,
// server-to-server, backup bot) non sono soggette a CORS e passano comunque.
if (origin && allowed.includes(origin)) {
res.setHeader('Access-Control-Allow-Origin', origin);
}
res.setHeader('Vary', 'Origin');
}

async function getSessionInfo(req) {
const rawAuth = String(req.headers['x-auth-session'] || '').trim();
const empty = { isAuthenticated: false, role: '', username: '', societyId: '' };
// Serve un token di sessione reale (creato dal login, TTL 8h). Niente più flag 'true'.
if (!rawAuth || rawAuth === 'true') return empty;
let sessionData = null;
try {
sessionData = await kv.get(`session:${rawAuth}`);
} catch (e) {
console.warn('Errore lookup sessione:', e?.message || e);
return empty;
}
// Una sessione senza società non vale come accesso: prima formava un gruppo
// a parte ("legacy") che vedeva tutte le annate senza società. Oggi ogni
// utente ha la sua società; una sessione che ne è priva è trattata da anonimo.
if (!sessionData || !String(sessionData.societyId || '').trim()) return empty;
// TTL scorrevole: ogni chiamata API con sessione valida rinnova la scadenza a
// 8h da ora, così l'utente attivo non viene disconnesso mentre lavora. Le
// sessioni inattive >8h scadono comunque. Soft: un errore qui non blocca la richiesta.
try { await kv.expire(`session:${rawAuth}`, SESSION_TTL_SEC); } catch (e) { /* non bloccante */ }
// Ruolo/utente/società vengono dalla sessione salvata server-side, NON dagli header
// del client (che sarebbero falsificabili). Questo impedisce l'escalation di privilegi.
return {
isAuthenticated: true,
role: String(sessionData.role || '').trim(),
username: String(sessionData.username || '').trim(),
societyId: String(sessionData.societyId || '').trim()
};
}

function isValidId(value) {
return /^[a-z0-9_-]+$/i.test(String(value || '').trim());
}
// Stagione calcistica: 01 Agosto -> 31 Luglio. "2026-03-15" -> "2025-26".
// Duplicata rispetto a public/script.js: non esiste un modulo condiviso client/server in questo progetto.
function seasonOfDate(isoDate) {
  const iso = String(isoDate || '').slice(0, 10);
  const y = parseInt(iso.substring(0, 4), 10);
  const m = parseInt(iso.substring(5, 7), 10);
  const startYear = m >= 8 ? y : y - 1;
  return `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`;
}
function currentSeasonKey() {
  return seasonOfDate(new Date().toISOString().slice(0, 10));
}
function isValidSeasonKey(value) {
  return /^\d{4}-\d{2}$/.test(String(value || '').trim());
}

// Nome squadra ISOLATO per società: ricavato dal societyName della licenza
// della società indicata. Questo evita che il nome sia condiviso tra società
// (la vecchia chiave global:teamName era unica per tutti). Fallback in ordine:
// societyName licenza → global:teamName (retrocompat mono-società) → generico.
async function resolveTeamName(societyId) {
  try {
    if (societyId) {
      const licKey = await kv.get(`licenze_society:${societyId}`);
      if (licKey) {
        const lic = await kv.get(`licenze:${licKey}`);
        if (lic && lic.societyName) return lic.societyName;
      }
    }
  } catch (e) { /* fallback sotto */ }
  const legacy = await kv.get('global:teamName');
  return legacy || 'La mia squadra';
}

// ── iCal feed helpers (integrati qui per non superare il limite di funzioni
//    serverless del piano Hobby; logica originariamente in api/ical.js) ──────
function icalSecret() { return process.env.ICAL_SECRET || process.env.BACKUP_SECRET || ''; }
function icalSign(athleteId, annataId) {
  return crypto.createHmac('sha256', icalSecret()).update(`${athleteId}:${annataId}`).digest('hex').substring(0, 32);
}

// ── Demo gratuita: token HMAC per conferma email (stesso meccanismo di icalSign,
//    riusato qui per non introdurre una nuova dipendenza) ──────────────────────
function demoTokenSecret() { return process.env.ICAL_SECRET || process.env.BACKUP_SECRET || ''; }
function generateDemoToken(email, ts) {
  const sig = crypto.createHmac('sha256', demoTokenSecret()).update(`demo:${email}:${ts}`).digest('hex').substring(0, 32);
  return Buffer.from(`${email}:${ts}:${sig}`).toString('base64url');
}
function verifyDemoToken(token) {
  try {
    const decoded = Buffer.from(String(token || ''), 'base64url').toString('utf8');
    const parts = decoded.split(':');
    if (parts.length !== 3) return { ok: false };
    const [email, ts, sig] = parts;
    const expected = crypto.createHmac('sha256', demoTokenSecret()).update(`demo:${email}:${ts}`).digest('hex').substring(0, 32);
    if (!timingSafeStrEq(sig, expected)) return { ok: false };
    const ageMs = Date.now() - Number(ts);
    if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > 48 * 60 * 60 * 1000) return { ok: false, expired: true };
    return { ok: true, email, ts: Number(ts) };
  } catch (e) { return { ok: false }; }
}

function icalEsc(s) {
  return String(s == null ? '' : s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}
function icalParseTime(t) {
  const m = String(t || '').match(/(\d{1,2}):(\d{2})/g) || [];
  const toHHMMSS = hm => hm.replace(':', '').padStart(4, '0') + '00';
  return { start: m[0] ? toHHMMSS(m[0]) : '180000', end: m[1] ? toHHMMSS(m[1]) : null };
}
const ICAL_TYPE_ICON = { Allenamento:'🏃', Partita:'⚽', Torneo:'🏆', Campionato:'🏅', Finale:'🥇', Semifinale:'🥈', Individual:'🏋️', Visita:'🏥', Evento:'📅', Varie:'🎉' };

// ── Firma link genitore (parentMode) ────────────────────────────────────────
// I genitori accedono SENZA login: l'annataId viaggia in chiaro nel link.
// Per impedire che chiunque conosca/indovini un annataId manometta i dati di
// un'annata, il link generato dall'app include una firma HMAC dell'annataId
// (stesso meccanismo di icalSign). Transizione morbida: i link VECCHI senza
// firma continuano a funzionare (parentSigOk ritorna true se non c'è firma),
// ma una firma PRESENTE deve essere valida — così non si può inventarne una.
function parentSecret() { return process.env.ICAL_SECRET || process.env.BACKUP_SECRET || ''; }
function parentSign(annataId) {
  const sec = parentSecret();
  if (!sec) return '';
  return crypto.createHmac('sha256', sec).update(`parent:${annataId}`).digest('hex').substring(0, 32);
}
// Ritorna true se la richiesta genitore è accettabile:
//  - firma assente  → true  (link legacy, transizione morbida)
//  - firma presente → true SOLO se coincide (timing-safe) con quella attesa
function parentSigOk(annataId, providedSig) {
  const sig = String(providedSig || '').trim();
  if (!sig) return true;                 // nessuna firma: link vecchio, consentito
  const expected = parentSign(annataId);
  if (!expected) return true;            // secret non configurato: non blocchiamo
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  try { return crypto.timingSafeEqual(a, b); } catch { return false; }
}

// Valida una risposta a sondaggio prima di salvarla. Ritorna true se valida,
// false altrimenti — nessuna eccezione, il chiamante decide cosa rispondere.
// Regole (spec docs/superpowers/specs/2026-08-28-sondaggi-org-design.md):
// 1) il surveyId deve esistere in surveys
// 2) il sondaggio deve essere aperto: status === "open" e (closesAt nullo o non ancora passata)
// 3) le choices devono essere tutte incluse in options
// 4) se multiple === false, choices deve avere esattamente 1 elemento
function isValidSurveyResponse(surveys, surveyId, choices) {
  if (!surveys || typeof surveys !== 'object') return false;
  const survey = surveys[surveyId];
  if (!survey) return false;
  if (survey.status !== 'open') return false;
  if (survey.closesAt !== null && survey.closesAt !== undefined && Date.now() > survey.closesAt) return false;
  if (!Array.isArray(choices) || choices.length === 0) return false;
  const validOptions = new Set(survey.options || []);
  if (!choices.every(c => validOptions.has(c))) return false;
  if (!survey.multiple && choices.length !== 1) return false;
  return true;
}

// Normalizzazione UNICA del ruolo, usata da tutti i controlli di permesso.
// Il ruolo arriva scritto in modi diversi a seconda di dove e stato creato
// ('coach_l1', 'coachl1', 'Coach_L1', a volte con spazi di troppo): senza una
// normalizzazione condivisa ogni funzione ne accettava un sottoinsieme diverso.
// Era un difetto reale, non teorico: canSeasonReset toglieva solo gli underscore
// e confrontava con 'dirigente', cosi 'dirigente_l1' diventava 'dirigentel1' e
// NON matchava. In produzione sono 9 utenti su 19 che ricevevano 403 sul cambio
// stagione pur essendo elencati fra gli autorizzati nel commento della funzione.
function normalizzaRuolo(role) {
  return String(role || '').toLowerCase().replace(/[_\s-]/g, '');
}

// Chi può scrivere i dati generali (creare/editare atleti, calendario, ecc.).
// DEVE combaciare con i ruoli che hanno canEditGeneral:true in:
//   - api/auth/login.js getPermissions()  → admin, coach_l0/l1/l2
//   - client DASHBOARD_APP_PERMS           → societa_l1, dirigente_l1
// BUG STORICO: la vecchia lista ['admin','coach','coachl1','coachl2'] senza
// rimuovere l'underscore NON matchava 'coach_l1'/'coach_l2' (salvati con _),
// e ometteva del tutto dirigente_l1/societa_l1 → il salvataggio veniva rifiutato
// (403) pur mostrando l'atleta lato client, che spariva al refresh.
function canWrite(role) {
  const r = normalizzaRuolo(role);
  return ['admin', 'coachl0', 'coachl1', 'coachl2', 'societal1', 'dirigentel1', 'dirigentel2'].includes(r);
}

// ── Firma link playlist pubblica (esercizi, senza login) ────────────────────
// Scope SEPARATO dal link genitore (parentSign): una playlist pubblica non
// deve mai poter essere aperta con la firma del calendario genitori e
// viceversa. A differenza di parentSigOk, qui la firma è SEMPRE richiesta
// (nessuna transizione "link legacy"): senza secret configurato l'endpoint
// pubblico rifiuta, non apre in chiaro.
function playlistSign(annataId, playlistId) {
  const sec = parentSecret();
  if (!sec) return '';
  return crypto.createHmac('sha256', sec).update(`playlist:${annataId}:${playlistId}`).digest('hex').substring(0, 32);
}
function playlistSigOk(annataId, playlistId, providedSig) {
  const sig = String(providedSig || '').trim();
  const expected = playlistSign(annataId, playlistId);
  if (!sig || !expected) return false;
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  try { return crypto.timingSafeEqual(a, b); } catch { return false; }
}

// Il cambio stagione è un'operazione delicata (archivia + azzera): consentita
// SOLO ad admin, dirigente (D-L1) e coach_l1 (C-L1). Usa normalizzaRuolo()
// così matcha sia 'coach_l1' sia 'coachl1'. La lista DEVE restare allineata
// a quella del tab .season-only in public/index.html: se divergono, l'utente
// vede un tab che il server gli rifiuta, o viceversa.
function canSeasonReset(role) {
  const r = normalizzaRuolo(role);
  // 'dirigentel1' era ASSENTE da questa lista: la normalizzazione produce
  // 'dirigentel1' ma si confrontava con 'dirigente', che non combacia mai.
  // 'dirigente' resta per eventuali utenti storici senza livello.
  return ['admin', 'dirigente', 'dirigentel1', 'coachl1'].includes(r);
}

// Applica una differenza { data: { atleta: { campo: valore | null } } } alle
// valutazioni salvate; null = campo eliminato, record e giorni rimasti vuoti
// spariscono. Speculare a applyEvalPatch in public/script.js.
function applyEvalPatch(cur, patch) {
  const vietata = k => k === '__proto__' || k === 'constructor' || k === 'prototype';
  const isObj = x => x && typeof x === 'object' && !Array.isArray(x);
  for (const d of Object.keys(patch)) {
    if (vietata(d) || !isObj(patch[d])) continue;
    for (const aid of Object.keys(patch[d])) {
      if (vietata(aid) || !isObj(patch[d][aid])) continue;
      for (const f of Object.keys(patch[d][aid])) {
        if (vietata(f)) continue;
        const v = patch[d][aid][f];
        if (v === null) {
          if (isObj(cur[d]) && isObj(cur[d][aid])) {
            delete cur[d][aid][f];
            if (!Object.keys(cur[d][aid]).length) delete cur[d][aid];
            if (!Object.keys(cur[d]).length) delete cur[d];
          }
        } else {
          if (!isObj(cur[d])) cur[d] = {};
          if (!isObj(cur[d][aid])) cur[d][aid] = {};
          cur[d][aid][f] = v;
        }
      }
    }
  }
  return cur;
}

// ── R2: cancellazione atleta che propaga (GDPR art. 17) ───────────────────────
// Le strutture per-atleta sono chiavi Redis SEPARATE: una delete fatta solo
// lato client (che carica/salva un sottoinsieme) lascerebbe dati orfani in
// ratingSheets, pagamenti, athleteDocs, materiale.assignments, convocazioni.
// purgeAthlete() rimuove l'atleta da TUTTE le chiavi del prefix, lato server,
// in modo affidabile. Usata sia dalla delete manuale (action=purge-athlete)
// sia dal cron di retention (auto-oblio dopo 12 mesi di archiviazione).
// Ritorna true se l'atleta era presente ed è stato rimosso.
async function purgeAthlete(prefix, athleteId) {
  const aid = String(athleteId);
  if (!aid) return false;

  const athletes = (await kv.get(`${prefix}:athletes`)) || [];
  const existed = athletes.some(a => String(a.id) === aid);
  const writes = [];

  // 1. anagrafica (include individualPackage, parents, scadenze: tutto dentro l'oggetto)
  const newAthletes = athletes.filter(a => String(a.id) !== aid);
  writes.push(kv.set(`${prefix}:athletes`, newAthletes));

  // 2. mappe {date:{id:...}} → cancella la voce dell'atleta in ogni data
  for (const k of ['evaluations', 'calendarResponses']) {
    const obj = await kv.get(`${prefix}:${k}`);
    if (obj && typeof obj === 'object') {
      let dirty = false;
      for (const date of Object.keys(obj)) {
        if (obj[date] && typeof obj[date] === 'object' && aid in obj[date]) {
          delete obj[date][aid]; dirty = true;
        }
      }
      if (dirty) writes.push(kv.set(`${prefix}:${k}`, obj));
    }
  }

  // 3. mappe {id:...} → cancella la chiave dell'atleta
  for (const k of ['gpsData', 'ratingSheets', 'pagamenti', 'athleteDocs', 'infortuni']) {
    const obj = await kv.get(`${prefix}:${k}`);
    if (obj && typeof obj === 'object' && aid in obj) {
      delete obj[aid];
      writes.push(kv.set(`${prefix}:${k}`, obj));
    }
  }

  // 4. awards {date:[{athleteId}]} → filtra
  const awards = await kv.get(`${prefix}:awards`);
  if (awards && typeof awards === 'object') {
    let dirty = false;
    for (const date of Object.keys(awards)) {
      if (Array.isArray(awards[date])) {
        const before = awards[date].length;
        awards[date] = awards[date].filter(a => String(a.athleteId) !== aid);
        if (awards[date].length !== before) dirty = true;
      }
    }
    if (dirty) writes.push(kv.set(`${prefix}:awards`, awards));
  }

  // 5. matchResults {matchId:{scorers,cards,assists}} → filtra ogni lista
  const matchResults = await kv.get(`${prefix}:matchResults`);
  if (matchResults && typeof matchResults === 'object') {
    let dirty = false;
    for (const mid of Object.keys(matchResults)) {
      const m = matchResults[mid];
      if (!m || typeof m !== 'object') continue;
      for (const list of ['scorers', 'cards', 'assists']) {
        if (Array.isArray(m[list])) {
          const before = m[list].length;
          m[list] = m[list].filter(x => String(x.athleteId) !== aid);
          if (m[list].length !== before) dirty = true;
        }
      }
      // Il blocco di Andamento Gara (convocati, titolari, cambi, espulsioni)
      if (purgeGaraAtleta(m, aid)) dirty = true;
    }
    if (dirty) writes.push(kv.set(`${prefix}:matchResults`, matchResults));
  }

  // 6. formationData {starters,bench,tokens} → filtra per athleteId
  const formationData = await kv.get(`${prefix}:formationData`);
  if (formationData && typeof formationData === 'object') {
    let dirty = false;
    for (const list of ['starters', 'bench', 'tokens']) {
      if (Array.isArray(formationData[list])) {
        const before = formationData[list].length;
        formationData[list] = formationData[list].filter(p => String(p.athleteId) !== aid);
        if (formationData[list].length !== before) dirty = true;
      }
    }
    if (dirty) writes.push(kv.set(`${prefix}:formationData`, formationData));
  }

  // 6-bis. formazioniSalvate: array di slot, ognuno con la stessa forma di
  // formationData ({starters,bench,tokens,sostituzioni}). Senza questo blocco
  // un atleta cancellato sparirebbe dal campo ma sopravviverebbe dentro le
  // formazioni salvate, e tornerebbe a vista ricaricando uno slot: art.17
  // aggirato in silenzio, senza nessun errore.
  const formazioniSalvate = await kv.get(`${prefix}:formazioniSalvate`);
  if (Array.isArray(formazioniSalvate)) {
    let dirty = false;
    for (const slot of formazioniSalvate) {
      if (!slot || typeof slot !== 'object') continue;
      for (const list of ['starters', 'bench', 'tokens']) {
        if (Array.isArray(slot[list])) {
          const before = slot[list].length;
          slot[list] = slot[list].filter(p => String(p.athleteId) !== aid);
          if (slot[list].length !== before) dirty = true;
        }
      }
      // sostituzioni e' una mappa athleteId -> "7, 11": la voce dell'atleta
      // cancellato va via con la sua chiave.
      if (slot.sostituzioni && typeof slot.sostituzioni === 'object'
          && Object.prototype.hasOwnProperty.call(slot.sostituzioni, aid)) {
        delete slot.sostituzioni[aid];
        dirty = true;
      }
    }
    if (dirty) writes.push(kv.set(`${prefix}:formazioniSalvate`, formazioniSalvate));
  }

  // 7. materiale.assignments {id:{...}} → cancella la chiave dell'atleta
  const materiale = await kv.get(`${prefix}:materiale`);
  if (materiale && typeof materiale === 'object' && materiale.assignments && aid in materiale.assignments) {
    delete materiale.assignments[aid];
    writes.push(kv.set(`${prefix}:materiale`, materiale));
  }

  // 8. convocazioni [{atletiIds,staffIds}] → rimuovi l'id dalle liste
  const convocazioni = await kv.get(`${prefix}:convocazioni`);
  if (Array.isArray(convocazioni)) {
    let dirty = false;
    for (const c of convocazioni) {
      if (!c || typeof c !== 'object') continue;
      for (const list of ['atletiIds', 'staffIds']) {
        if (Array.isArray(c[list])) {
          const before = c[list].length;
          c[list] = c[list].filter(x => String(x) !== aid);
          if (c[list].length !== before) dirty = true;
        }
      }
    }
    if (dirty) writes.push(kv.set(`${prefix}:convocazioni`, convocazioni));
  }

  await Promise.all(writes);
  return existed;
}

// Log adempimento art. 17 SENZA dati personali: solo data/annata/conteggio.
// Serve come prova documentale che l'oblio per retention è stato applicato.
// `extra` (opz.) aggiunge campi non personali, es. {kind:'season', label:'2025-26'}.
async function logRetentionPurge(annataId, count, extra) {
  if (!count) return;
  try {
    const key = 'gdpr:retention-log';
    const log = (await kv.get(key)) || [];
    log.push({ date: new Date().toISOString().split('T')[0], annataId: String(annataId), count, ...(extra || {}) });
    // tieni le ultime 500 righe per non far crescere all'infinito
    await kv.set(key, log.slice(-500));
  } catch (e) { console.error('[retention-log]', e?.message || e); }
}

export default async function handler(req, res) {
setCors(req, res);
res.setHeader('Access-Control-Allow-Headers',
'Content-Type, X-Annata-Id, X-Auth-Session, X-Auth-User, X-User-Role, X-Society-Id, X-Sa-Key, X-Parent-Sig');
res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

if (req.method === 'OPTIONS') return res.status(200).end();

// ── iCal feed (pubblico, protetto da firma HMAC) — PRIMA dell'auth ─────────
// ?action=ical&sub=link&a=<id>&annata=<id>  → link feed firmato (per genitore)
// ?action=ical&a=<id>&annata=<id>&sig=<HMAC> → .ics live (per Google/Apple)
if (req.query?.action === 'ical') {
  const aId = String(req.query.a || '').trim();
  const annId = String(req.query.annata || '').trim();
  if (!aId || !annId || !isValidId(annId)) return res.status(400).json({ error: 'Parametri non validi' });
  if (!icalSecret()) return res.status(503).json({ error: 'Feed non configurato' });

  if (req.query.sub === 'link') {
    const sig = icalSign(aId, annId);
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    const base = `${host}/api/data?action=ical&a=${encodeURIComponent(aId)}&annata=${encodeURIComponent(annId)}&sig=${sig}`;
    return res.status(200).json({ url: `https://${base}`, webcal: `webcal://${base}` });
  }

  // Verifica firma (timing-safe)
  const got = String(req.query.sig || '').trim();
  const exp = icalSign(aId, annId);
  const ga = Buffer.from(got), gb = Buffer.from(exp);
  if (ga.length !== gb.length || !crypto.timingSafeEqual(ga, gb)) {
    return res.status(403).json({ error: 'Firma non valida' });
  }

  const [evRaw, respRaw, annListRaw] = await Promise.all([
    kv.get(`annate:${annId}:calendarEvents`),
    kv.get(`annate:${annId}:calendarResponses`),
    kv.get('annate:list'),
  ]);
  const evs = evRaw || {}, resp = respRaw || {};
  const annata = (annListRaw || []).find(x => String(x.id) === annId);
  const calName = `${(annata && (annata.nome || annata.label)) || 'Squadra'} — Calendario`;
  const nowStamp = new Date().toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
  let ics = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Sport Monitoring//Calendario//IT\r\nCALSCALE:GREGORIAN\r\nMETHOD:PUBLISH\r\n'
    + `X-WR-CALNAME:${icalEsc(calName)}\r\nX-WR-TIMEZONE:Europe/Rome\r\n`;
  Object.keys(evs).sort().forEach(date => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
    const ev = evs[date];
    if (!ev || !ev.type) return;
    const rec = resp[date] && (resp[date][aId] || resp[date][String(aId)]);
    const status = rec ? (typeof rec === 'object' ? rec.status : rec) : null;
    if (status === 'Assente') return; // esclude le assenze segnalate
    const { start, end } = icalParseTime(ev.time);
    const d = date.replace(/-/g, '');
    const icon = ICAL_TYPE_ICON[ev.type] || '📌';
    const summary = `${icon} ${ev.type}${ev.note ? ' — ' + ev.note : ''}`;
    const desc = [];
    if (ev.time) desc.push(`Orario: ${ev.time}`);
    if (ev.note) desc.push(ev.note);
    if (ev.athleteName) desc.push(`Atleta: ${ev.athleteName}`);
    ics += 'BEGIN:VEVENT\r\n'
      + `UID:${date}-${aId}-${annId}@sportmonitoring\r\n`
      + `DTSTAMP:${nowStamp}\r\n`
      + `DTSTART;TZID=Europe/Rome:${d}T${start}\r\n`
      + (end ? `DTEND;TZID=Europe/Rome:${d}T${end}\r\n` : '')
      + `SUMMARY:${icalEsc(summary)}\r\n`
      + (desc.length ? `DESCRIPTION:${icalEsc(desc.join('\n'))}\r\n` : '')
      + 'STATUS:CONFIRMED\r\nEND:VEVENT\r\n';
  });
  ics += 'END:VCALENDAR\r\n';
  res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
  res.setHeader('Content-Disposition', 'inline; filename="calendario.ics"');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  return res.status(200).send(ics);
}

// ── CONTACT: form contatti del sito vetrina (sport-monitoring.vercel.app) ──
// Pubblico, nessuna auth: riceve il POST classico (urlencoded) del form della
// landing, invia l'email via Gmail e riporta il visitatore al sito con l'esito
// (?sent=1 ok, ?sent=0 errore). POST di navigazione: il CORS non si applica.
// Protezioni: honeypot, limiti di lunghezza, rate limit 5 invii/ora per IP.
if (req.query?.action === 'contact' && req.method === 'POST') {
  const SITE = 'https://sport-monitoring.vercel.app';
  const back = (q) => { res.setHeader('Location', `${SITE}/?${q}#contatti`); return res.status(303).end(); };
  const b = req.body || {};
  // honeypot: i bot compilano anche i campi nascosti — finto ok, nessuna email
  if (String(b._honey || '').trim()) return back('sent=1');
  const nome = String(b.nome || '').trim().slice(0, 100);
  const email = String(b.email || '').trim().slice(0, 150);
  const squadra = String(b.squadra || '').trim().slice(0, 50);
  const messaggio = String(b.messaggio || '').trim().slice(0, 2000);
  if (!nome || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return back('sent=0');
  try {
    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'noip';
    const rlKey = `contact:rl:${ip}`;
    const n = await kv.incr(rlKey);
    if (n === 1) await kv.expire(rlKey, 3600);
    if (n > 5) return back('sent=0');
  } catch (e) { /* rate limit soft: un errore KV non blocca il contatto */ }
  try {
    const { createTransport } = await import('nodemailer');
    const t = createTransport({ service: 'gmail', auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_PASS } });
    const esc = s => String(s).replace(/</g, '&lt;').replace(/>/g, '&gt;');
    await t.sendMail({
      from: `"Sport Monitoring — Sito" <${process.env.GMAIL_USER}>`,
      to: process.env.CONTACT_EMAIL || 'info.mondo2026@gmail.com',
      replyTo: email,
      subject: `Richiesta info dal sito — ${nome}`,
      html: `<h2>Nuova richiesta dal sito Sport Monitoring</h2>
        <table cellpadding="6" style="border-collapse:collapse;border:1px solid #ddd">
          <tr><td><b>Nome</b></td><td>${esc(nome)}</td></tr>
          <tr><td><b>Email</b></td><td>${esc(email)}</td></tr>
          <tr><td><b>Squadra</b></td><td>${esc(squadra) || '-'}</td></tr>
          <tr><td><b>Messaggio</b></td><td>${esc(messaggio).replace(/\n/g, '<br>') || '-'}</td></tr>
        </table>`
    });
    return back('sent=1');
  } catch (e) {
    console.error('[contact]', e?.message || e);
    return back('sent=0');
  }
}

// ── DEMO GRATUITA: registrazione self-service (15 giorni, 3 atleti + 1 dirigente + 1 coach) ──
if (req.query?.action === 'demo-signup' && req.method === 'POST') {
  // Rate limit 5 richieste/ora per IP, stesso pattern del blocco 'contact' sopra.
  try {
    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'noip';
    const rlKey = `demo-signup:rl:${ip}`;
    const n = await kv.incr(rlKey);
    if (n === 1) await kv.expire(rlKey, 3600);
    if (n > 5) {
      return res.status(429).json({ success: false, message: 'Troppi tentativi. Riprova più tardi.' });
    }
  } catch (e) { /* rate limit soft: un errore KV non blocca la richiesta, coerente con 'contact' */ }

  const { societyName, refName, email: rawEmail, phone: rawPhone } = req.body || {};

  const email = String(rawEmail || '').trim().toLowerCase();
  const phone = String(rawPhone || '').replace(/[^\d+]/g, '');
  const nomeSocieta = String(societyName || '').trim().slice(0, 120);
  const nomeReferente = String(refName || '').trim().slice(0, 120);

  if (!nomeSocieta || !nomeReferente) {
    return res.status(400).json({ success: false, message: 'Nome società e nome referente obbligatori' });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ success: false, message: 'Email non valida' });
  }
  if (!/^(\+39)?3\d{8,9}$/.test(phone)) {
    return res.status(400).json({ success: false, message: 'Numero di telefono non valido (formato italiano)' });
  }

  // ── Anti-abuso: blocca se email O telefono hanno già usufruito della demo ──
  const [emailUsed, phoneUsed] = await Promise.all([
    kv.sismember('demo:usedEmails', email),
    kv.sismember('demo:usedPhones', phone),
  ]);
  if (emailUsed || phoneUsed) {
    return res.status(400).json({ success: false, message: 'Questa email o questo numero ha già usufruito della prova gratuita.' });
  }

  // ── Blocca anche un pending non ancora confermato con stesso contatto ──
  const pendingKey = `demo:pending:${email}`;
  const existingPending = await kv.get(pendingKey);
  if (existingPending && (Date.now() - existingPending.ts) < 48 * 60 * 60 * 1000) {
    return res.status(400).json({ success: false, message: 'Hai già una registrazione in attesa di conferma. Controlla la tua email.' });
  }

  // ── Lock atomico anti-race sulla email normalizzata: due richieste quasi
  // simultanee con la stessa email non devono poter creare due utenti/società
  // in parallelo (il controllo duplicati sopra + il read-modify-write di
  // auth:users più sotto, da soli, hanno una finestra di race). Il client
  // @vercel/kv (basato su @upstash/redis) supporta nx+ex nella stessa set().
  const signupLockKey = `demo:signup-lock:${email}`;
  const gotLock = await kv.set(signupLockKey, '1', { nx: true, ex: 60 });
  if (!gotLock) {
    return res.status(400).json({ success: false, message: 'Riprova tra qualche istante (conflitto temporaneo).' });
  }

  // ── Crea società/annata/licenza/utente pending ──
  // NOTA (comportamento noto, non risolto qui): se l'utente non conferma mai
  // il link entro 48h, il pending (demo:pending:<email>) scade da solo (TTL),
  // ma società/annata/licenza/utente creati qui sotto restano orfani a tempo
  // indeterminato — nessun TTL su quelle chiavi. La pulizia va aggiunta al
  // cron esistente (Task 7 del piano): quando demoStatus === 'pending' e sono
  // passate più di 48h dalla creazione, fare purge come per le demo scadute.
  const societyId = crypto.randomUUID().replace(/-/g, '').substring(0, 20);
  const annataId = crypto.randomBytes(8).toString('hex');
  const now = new Date();
  const annataNome = String(now.getFullYear());

  const newAnnata = {
    id: annataId,
    nome: annataNome,
    societyId,
    dataInizio: '',
    dataFine: '',
    descrizione: 'Annata demo',
    createdAt: now.toISOString(),
  };
  const annate = (await kv.get('annate:list')) || [];
  annate.push(newAnnata);

  const licenseTs = Date.now();
  const licensePayload = { email, expiry: '2099-01-01', societyId, ts: licenseTs };
  const licenseSignature = crypto
    .createHmac('sha256', process.env.LICENSE_SECRET_KEY || '')
    .update(JSON.stringify(licensePayload))
    .digest('hex')
    .substring(0, 16)
    .toUpperCase();
  const licenseKey = 'DEMO-' + crypto.randomBytes(6).toString('hex').toUpperCase();

  const licenseData = {
    email,
    societyName: nomeSocieta,
    societyId,
    expiry: '2099-01-01', // placeholder finché non confermata: demoExpiresAt parte dalla conferma
    plan: 'demo',
    notes: `Referente: ${nomeReferente} · Tel: ${phone}`,
    active: true,
    signature: licenseSignature,
    ts: licenseTs,
    createdAt: now.toISOString(),
    lastAccess: null,
    demoExpiresAt: null,
    demoLimits: { maxAtleti: 3, maxDirigenti: 1, maxCoach: 1 },
    demoStatus: 'pending',
    demoReminder7Sent: false,
    demoReminder2Sent: false,
  };

  const usernameDemo = ('demo_' + email.split('@')[0]).replace(/[^a-z0-9_]/gi, '').slice(0, 30).toLowerCase();
  const users = (await kv.get('auth:users')) || [];
  if (users.find(u => String(u.username || '').toLowerCase() === usernameDemo)) {
    return res.status(400).json({ success: false, message: 'Riprova tra qualche istante (conflitto temporaneo).' });
  }
  const newUser = {
    username: usernameDemo,
    password: null, // impostata alla conferma (Flusso 2)
    email,
    nome: nomeReferente,
    cognome: '',
    note: 'Utente demo — pending conferma email',
    role: 'admin',
    annate: [annataId],
    societyId,
    expiryDate: null,
    createdAt: now.toISOString(),
    createdBySuperAdmin: false,
    demoPending: true,
  };

  const demoToken = generateDemoToken(email, licenseTs);

  await Promise.all([
    kv.set('annate:list', annate),
    kv.set(`annate:${annataId}:athletes`, []),
    kv.set(`annate:${annataId}:evaluations`, {}),
    kv.set(`annate:${annataId}:gpsData`, {}),
    kv.set(`annate:${annataId}:awards`, {}),
    kv.set(`annate:${annataId}:trainingSessions`, {}),
    kv.set(`annate:${annataId}:formationData`, { starters: [], bench: [], tokens: [] }),
    kv.set(`annate:${annataId}:formazioniSalvate`, []),
    kv.set(`annate:${annataId}:matchResults`, {}),
    kv.set(`annate:${annataId}:calendarEvents`, {}),
    kv.set(`annate:${annataId}:calendarResponses`, {}),
    kv.set(`licenze:${licenseKey}`, licenseData),
    kv.set(`licenze_email:${email}`, licenseKey),
    kv.set(`licenze_society:${societyId}`, licenseKey),
    kv.sadd('licenze:index', licenseKey),
    kv.set('auth:users', [...users, newUser]),
    kv.set(`auth:user:${usernameDemo}`, newUser),
    kv.set(pendingKey, { ts: Date.now(), email, phone, societyId, licenseKey, username: usernameDemo }),
  ]);
  await kv.expire(pendingKey, 48 * 60 * 60);

  // ── Email di conferma al referente ──
  try {
    const { createTransport } = await import('nodemailer');
    const transporter = createTransport({ service: 'gmail', auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_PASS } });
    const confirmUrl = `https://app-allenamento-r1.vercel.app/verify-demo.html?token=${encodeURIComponent(demoToken)}`;
    const appLoginUrl = 'https://app-allenamento-r1.vercel.app/index.html';
    // Stesso escaping HTML del blocco 'contact' sopra (funzione locale a
    // quello scope, quindi replicata qui identica): nomeReferente/nomeSocieta/
    // email/phone sono input utente e vanno escapati prima di finire nell'HTML.
    const esc = s => String(s).replace(/</g, '&lt;').replace(/>/g, '&gt;');
    await transporter.sendMail({
      from: process.env.GMAIL_USER,
      to: email,
      subject: 'Conferma la tua prova gratuita — Sport Monitoring',
      html: `<p>Ciao ${esc(nomeReferente)},</p><p>Conferma la tua registrazione a Sport Monitoring cliccando qui:</p><p><a href="${confirmUrl}">${confirmUrl}</a></p><p>Il tuo nome utente per accedere sarà: <strong>${esc(usernameDemo)}</strong> (te lo richiederemo anche nella pagina di conferma).</p><p>Dopo aver confermato e scelto la password, potrai accedere all'app da qui: <a href="${appLoginUrl}">${appLoginUrl}</a></p><p><strong>Demo valida 15 giorni</strong>, contatta SPORT MONITORING per estendere la prova o acquistare la licenza che fa per te.</p><p>Nella prova gratuita puoi caricare al massimo <strong>3 atleti e 1 dirigente</strong>.</p><p>Il link scade tra 48 ore.</p>`,
    });
    await transporter.sendMail({
      from: process.env.GMAIL_USER,
      to: process.env.GMAIL_USER,
      subject: `🆕 Nuovo lead demo: ${nomeSocieta}`,
      html: `<p>Società: ${esc(nomeSocieta)}<br>Referente: ${esc(nomeReferente)}<br>Email: ${esc(email)}<br>Telefono: ${esc(phone)}</p>`,
    });
  } catch (e) {
    console.error('[demo-signup] invio email fallito:', e?.message || e);
  }

  return res.status(200).json({ success: true, message: 'Controlla la tua email per confermare la registrazione.' });
}

// ── DEMO GRATUITA: verifica token di conferma (chiamato da verify-demo.html) ──
if (req.query?.action === 'demo-verify' && req.method === 'GET') {
  const check = verifyDemoToken(req.query.token);
  if (!check.ok) {
    return res.status(400).json({ success: false, message: check.expired ? 'Link scaduto.' : 'Link non valido.' });
  }
  const pendingKey = `demo:pending:${check.email}`;
  const pending = await kv.get(pendingKey);
  if (!pending) {
    return res.status(400).json({ success: false, message: 'Registrazione non trovata o già confermata.' });
  }
  return res.status(200).json({ success: true, email: check.email, username: pending.username, societyName: (await kv.get(`licenze:${pending.licenseKey}`))?.societyName || '' });
}

// ── DEMO GRATUITA: attivazione — imposta password, marca attiva, avvia i 15gg ──
if (req.query?.action === 'demo-activate' && req.method === 'POST') {
  const { token, password } = req.body || {};
  const check = verifyDemoToken(token);
  if (!check.ok) {
    return res.status(400).json({ success: false, message: check.expired ? 'Link scaduto.' : 'Link non valido.' });
  }
  if (!password || String(password).length < 8) {
    return res.status(400).json({ success: false, message: 'La password deve avere almeno 8 caratteri' });
  }

  // ── Lock atomico anti-race sull'email verificata: due conferme quasi
  // simultanee con lo stesso token non devono poter eseguire due volte le
  // scritture sotto (licenza/utente/pending) in parallelo. Stesso pattern di
  // demo-signup (nx+ex nella stessa set()), TTL breve perché le operazioni
  // sono rapide; non serve rilascio esplicito, scade da solo.
  const activateLockKey = `demo:activate-lock:${check.email}`;
  const gotActivateLock = await kv.set(activateLockKey, '1', { nx: true, ex: 30 });
  if (!gotActivateLock) {
    return res.status(400).json({ success: false, message: 'Riprova tra qualche istante (conflitto temporaneo).' });
  }

  const pendingKey = `demo:pending:${check.email}`;
  const pending = await kv.get(pendingKey);
  if (!pending) {
    return res.status(400).json({ success: false, message: 'Registrazione non trovata o già confermata.' });
  }

  const license = await kv.get(`licenze:${pending.licenseKey}`);
  if (!license) return res.status(404).json({ success: false, message: 'Licenza non trovata' });

  const demoExpiresAt = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000);
  license.demoExpiresAt = demoExpiresAt.toISOString();
  license.expiry = demoExpiresAt.toISOString().split('T')[0];
  license.demoStatus = 'active';

  const hashed = hashPasswordScrypt(String(password));
  const users = (await kv.get('auth:users')) || [];
  const idx = users.findIndex(u => u.username === pending.username);
  if (idx === -1) return res.status(404).json({ success: false, message: 'Utente non trovato' });
  users[idx].password = hashed;
  users[idx].demoPending = false;

  const indUser = await kv.get(`auth:user:${pending.username}`);
  if (indUser) { indUser.password = hashed; indUser.demoPending = false; }

  // ── Scrittura non atomica (comportamento noto, non risolto qui): se una di
  // queste operazioni fallisce dopo che altre sono già andate a buon fine, lo
  // stato può restare temporaneamente incoerente (es. password già impostata
  // ma pendingKey non ancora cancellato). È recuperabile: un retry con lo
  // stesso token ritrova comunque il pending presente e riscrive tutto in modo
  // idempotente (stessi valori), quindi non serve una transazione qui.
  await Promise.all([
    kv.set(`licenze:${pending.licenseKey}`, license),
    kv.set('auth:users', users),
    indUser ? kv.set(`auth:user:${pending.username}`, indUser) : Promise.resolve(),
    kv.sadd('demo:usedEmails', pending.email),
    kv.sadd('demo:usedPhones', pending.phone),
    kv.del(pendingKey),
  ]);

  return res.status(200).json({ success: true, message: 'Account attivato. Ora puoi accedere.', username: pending.username });
}

try {
const session = await getSessionInfo(req);

const rawAnnata = req.headers['x-annata-id'] || req.headers['X-Annata-Id'] || '';
const annataId = String(rawAnnata).split(',')[0].trim();

if (annataId && !isValidId(annataId)) {
return res.status(400).json({ success: false, message: 'Formato annataId non valido' });
}

// ── Isolamento multi-società (gate anticipato) ─────────────────────────────
// X-Annata-Id lo manda il client, quindi è falsificabile: un utente staff di
// una società può indicare l'annata di un'altra. Il gate che lo impediva stava
// in fondo al file, ma ~32 handler di azione rispondono ed escono prima di
// arrivarci — quattro senza alcun controllo di società: purge-athlete (cancella
// un atleta da 12 strutture, irreversibile), infortuni (dati sanitari, art. 9
// GDPR), area-tecnica e season-archive. L'annataId, inoltre, non è un segreto:
// viaggia in chiaro nel link genitori (public/calendario-standalone.js:1565).
// Il controllo va quindi fatto UNA volta qui, appena annataId è noto, così
// protegge tutte le azioni presenti e quelle che verranno aggiunte in futuro.
//
// Si applica solo agli utenti autenticati, per non rompere i percorsi che non
// hanno una sessione e non devono averla: link genitori, cron, backup via
// token, superadmin via x-sa-key. Se l'annata non è in elenco non si blocca
// nulla (potrebbe essere in creazione): stessa logica del gate originale e di
// parent-sign. Una sessione ha sempre una società (getSessionInfo scarta
// quelle che ne sono prive), quindi un'annata senza società è sempre negata.
let _annataDiAltraSocieta = false;
if (annataId && session.isAuthenticated) {
  const _al = (await kv.get('annate:list')) || [];
  const _am = _al.find(a => String(a.id) === annataId);
  if (_am && (_am.societyId || null) !== (session.societyId || null)) {
    _annataDiAltraSocieta = true;
  }
}
if (_annataDiAltraSocieta) {
  console.warn(`⛔ Accesso annata negato: user=${session.username} soc=${session.societyId || null} → annata=${annataId}`);
  return res.status(403).json({ success: false, message: 'Accesso negato: annata di un\'altra società' });
}

// ── Annate assegnate (dentro la società) ───────────────────────────────────
// L'admin assegna a ogni allenatore/dirigente le sue annate, ma finora il
// filtro era solo nel client: con X-Annata-Id di un'altra annata della stessa
// società si leggeva e scriveva tutto. Stesso punto e stessa logica del gate
// sopra, così vale per tutte le azioni. Admin e ruoli Dashboard lavorano su
// tutte le annate (vedi api/_annate-access.js); gli anonimi non sono toccati.
if (annataId && session.isAuthenticated && !(await puoUsareAnnata(kv, session, annataId))) {
  console.warn(`⛔ Annata non assegnata: user=${session.username} ruolo=${session.role} → annata=${annataId}`);
  return res.status(403).json({ success: false, message: 'Accesso negato: annata non assegnata a questo utente' });
}

// ── X-GPS: collegamento con l'app Android X-GPS ───────────────────────────
// X-GPS (app dei sensori Xseed Pro / Action Tracer) non ha un login: usa un
// CODICE DI COLLEGAMENTO legato a una sola annata, creato qui da chi può
// modificare i Dati Performance. Con quel codice X-GPS può solo DEPOSITARE
// sessioni in una casella d'arrivo (annate:<id>:xgpsInbox); non legge né
// modifica nient'altro. Le sessioni entrano nei Dati Performance solo quando
// l'allenatore le importa da Gestione Squadra, scegliendo l'atleta.
//   xgps-token  (sessione) GET: codice attuale · POST {regenerate|revoke}
//   xgps-upload (codice in X-XGPS-Token) POST {sessions:[...]}
//   xgps-inbox  (sessione) GET: casella + abbinamenti · POST {remove, pairing}
//   xgps-pin    (sessione) POST: codice breve di 6 cifre, valido 10 minuti e
//               una sola volta, che X-GPS scambia con il codice lungo
//   xgps-claim  (pubblico, limite per IP) POST {pin}: restituisce il codice lungo
const XGPS_INBOX_MAX = 500;
// Pettorina: corsa e velocità. Parastinchi: passaggi e tiri per piede (campi già
// presenti nei Dati Performance). Ogni sensore arriva come riga a sé, con il suo atleta.
const XGPS_METRICS = ['distanza_totale', 'tempo_totale', 'distanza_sprint', 'velocita_massima',
  'numero_di_sprint', 'max_acc', 'max_dec',
  'passaggi_piede_sinistro', 'passaggi_piede_destro', 'tiri_piede_sx', 'tiri_piede_dx'];
const xgpsHash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const xgpsCanEdit = (role) => ['admin', 'coachl0', 'coachl1'].includes(normalizzaRuolo(role));
const xgpsStr = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);

if (req.query?.action === 'xgps-claim' && req.method === 'POST') {
  // Il codice breve si digita a mano sul telefono: 6 cifre, 10 minuti, uso
  // singolo, e al massimo 10 tentativi ogni 10 minuti per IP.
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'noip';
  const rlKey = `ratelimit:xgpsclaim:${xgpsHash(ip).slice(0, 16)}`;
  const n = await kv.incr(rlKey);
  if (n === 1) await kv.expire(rlKey, 600);
  if (n > 10) return res.status(429).json({ success: false, message: 'Troppi tentativi. Riprova tra 10 minuti.' });
  const pin = String(req.body?.pin || '').replace(/\D/g, '');
  if (!/^\d{6}$/.test(pin)) return res.status(400).json({ success: false, message: 'Il codice deve avere 6 cifre' });
  const pinKey = `xgps:pin:${pin}`;
  const rec = await kv.get(pinKey);
  if (!rec?.token) return res.status(404).json({ success: false, message: 'Codice scaduto o errato: generane uno nuovo in Sport Monitoring' });
  await kv.del(pinKey);
  const link = await kv.get(`xgps:tok:${xgpsHash(rec.token)}`);
  if (!link) return res.status(404).json({ success: false, message: 'Collegamento disattivato: generane uno nuovo in Sport Monitoring' });
  return res.status(200).json({ success: true, token: rec.token });
}

if (req.query?.action === 'xgps-upload' && req.method === 'POST') {
  const token = String(req.headers['x-xgps-token'] || '').trim();
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) {
    return res.status(401).json({ success: false, message: 'Codice di collegamento mancante o non valido' });
  }
  const link = await kv.get(`xgps:tok:${xgpsHash(token)}`);
  if (!link || !isValidId(link.annataId)) {
    return res.status(401).json({ success: false, message: 'Codice di collegamento non riconosciuto (rigeneralo in Sport Monitoring)' });
  }
  const _xl = (await kv.get('annate:list')) || [];
  const _xa = _xl.find(a => String(a.id) === String(link.annataId));
  if (!_xa || (_xa.societyId || null) !== (link.societyId || null)) {
    return res.status(401).json({ success: false, message: 'Annata del codice non più disponibile' });
  }
  const rlKey = `ratelimit:xgps:${xgpsHash(token).slice(0, 16)}`;
  const n = await kv.incr(rlKey);
  if (n === 1) await kv.expire(rlKey, 3600);
  if (n > 120) return res.status(429).json({ success: false, message: 'Troppi invii. Riprova tra un\'ora.' });

  const list = Array.isArray(req.body?.sessions) ? req.body.sessions.slice(0, 50) : [];
  const clean = [];
  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    const uid = xgpsStr(s.uid, 80);
    const date = xgpsStr(s.date, 10);
    if (!/^[A-Za-z0-9_.:-]{4,80}$/.test(uid) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const time = /^\d{2}:\d{2}$/.test(xgpsStr(s.time, 5)) ? xgpsStr(s.time, 5) : '';
    const metrics = {};
    for (const k of XGPS_METRICS) {
      const v = Number(s.metrics?.[k]);
      if (Number.isFinite(v) && Math.abs(v) < 1e6) metrics[k] = Math.round(v * 100) / 100;
    }
    if (!Object.keys(metrics).length) continue;
    clean.push({
      uid, date, time, metrics,
      sensorId: xgpsStr(s.sensorId, 40),
      sensorName: xgpsStr(s.sensorName, 60),
      sensorKind: xgpsStr(s.sensorKind, 30),
      ...(['Partita', 'Allenamento'].includes(s.tipo) ? { tipo: s.tipo } : {}),
      receivedAt: new Date().toISOString(),
    });
  }
  const inboxKey = `annate:${link.annataId}:xgpsInbox`;
  const inbox = (await kv.get(inboxKey)) || [];
  const known = new Set(inbox.map(i => i.uid));
  const importedKey = `annate:${link.annataId}:xgpsImported`;
  const imported = new Set((await kv.get(importedKey)) || []);
  let added = 0, updated = 0;
  for (const c of clean) {
    if (imported.has(c.uid)) continue;
    if (known.has(c.uid)) {
      // Ancora in casella (non importata): X-GPS la rimanda aggiornata, per es.
      // quando il secondo parastinco viene scaricato dopo il primo.
      const i = inbox.findIndex(x => x.uid === c.uid);
      if (i >= 0 && JSON.stringify(inbox[i].metrics) !== JSON.stringify(c.metrics)) { inbox[i] = c; updated++; }
      continue;
    }
    inbox.push(c); known.add(c.uid); added++;
  }
  if (added || updated) await kv.set(inboxKey, inbox.slice(-XGPS_INBOX_MAX));
  return res.status(200).json({ success: true, received: clean.length, added, updated, duplicates: clean.length - added - updated });
}

if (['xgps-token', 'xgps-inbox', 'xgps-pin'].includes(req.query?.action)) {
  if (!session.isAuthenticated || !xgpsCanEdit(session.role)) {
    return res.status(403).json({ success: false, message: 'Permesso negato' });
  }
  if (!annataId) return res.status(400).json({ success: false, message: 'Annata mancante' });
  const tokKey = `annate:${annataId}:xgpsToken`;

  if (req.query.action === 'xgps-token') {
    if (req.method === 'GET') {
      const cur = await kv.get(tokKey);
      return res.status(200).json({ success: true, token: cur?.token || '', createdAt: cur?.createdAt || '' });
    }
    if (req.method === 'POST') {
      const cur = await kv.get(tokKey);
      if (cur?.token) await kv.del(`xgps:tok:${xgpsHash(cur.token)}`);
      if (req.body?.revoke) {
        await kv.del(tokKey);
        return res.status(200).json({ success: true, token: '' });
      }
      const token = crypto.randomBytes(18).toString('base64url');
      const createdAt = new Date().toISOString();
      await kv.set(`xgps:tok:${xgpsHash(token)}`, { annataId, societyId: session.societyId, createdAt });
      await kv.set(tokKey, { token, createdAt, createdBy: session.username });
      return res.status(200).json({ success: true, token, createdAt });
    }
  }

  if (req.query.action === 'xgps-pin' && req.method === 'POST') {
    // Se l'annata non ha ancora un codice lungo lo crea; il codice breve rimanda
    // a quello, quindi i telefoni già collegati continuano a funzionare.
    let cur = await kv.get(tokKey);
    if (!cur?.token) {
      const token = crypto.randomBytes(18).toString('base64url');
      cur = { token, createdAt: new Date().toISOString(), createdBy: session.username };
      await kv.set(`xgps:tok:${xgpsHash(token)}`, { annataId, societyId: session.societyId, createdAt: cur.createdAt });
      await kv.set(tokKey, cur);
    }
    let pin = '';
    for (let i = 0; i < 5 && !pin; i++) {
      const p = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      if (await kv.set(`xgps:pin:${p}`, { token: cur.token }, { nx: true, ex: 600 })) pin = p;
    }
    if (!pin) return res.status(503).json({ success: false, message: 'Riprova' });
    return res.status(200).json({ success: true, pin, expiresIn: 600, token: cur.token });
  }

  if (req.query.action === 'xgps-inbox') {
    const inboxKey = `annate:${annataId}:xgpsInbox`;
    const pairKey = `annate:${annataId}:xgpsPairing`;
    if (req.method === 'GET') {
      const [inbox, pairing] = await Promise.all([kv.get(inboxKey), kv.get(pairKey)]);
      return res.status(200).json({ success: true, inbox: inbox || [], pairing: pairing || {} });
    }
    if (req.method === 'POST') {
      const body = req.body || {};
      if (body.pairing && typeof body.pairing === 'object') {
        const pairing = (await kv.get(pairKey)) || {};
        for (const [sid, aid] of Object.entries(body.pairing).slice(0, 200)) {
          const k = xgpsStr(sid, 40);
          if (!k) continue;
          if (aid === null || aid === '') delete pairing[k];
          else pairing[k] = xgpsStr(aid, 60);
        }
        await kv.set(pairKey, pairing);
      }
      if (Array.isArray(body.remove) && body.remove.length) {
        const rm = new Set(body.remove.map(u => String(u)));
        const inbox = (await kv.get(inboxKey)) || [];
        await kv.set(inboxKey, inbox.filter(i => !rm.has(String(i.uid))));
        // Ricorda gli uid importati/scartati: un nuovo invio dallo stesso
        // telefono non li rimette nella casella.
        if (body.markImported !== false) {
          const importedKey = `annate:${annataId}:xgpsImported`;
          const imp = (await kv.get(importedKey)) || [];
          await kv.set(importedKey, [...imp, ...rm].slice(-2000));
        }
      }
      return res.status(200).json({ success: true });
    }
  }
  return res.status(405).json({ success: false, message: 'Metodo non consentito' });
}

// ── PARENT-SIGN: firma per il link genitore ────────────────────────────────
// Il coach autenticato chiede la firma HMAC dell'annata corrente, che poi
// inserisce nel link condiviso con i genitori (&psig=...). Solo autenticati:
// un anonimo non deve poter ottenere firme valide. La firma dipende SOLO
// dall'annata (non scade), coerente con la natura del link condiviso.
if (req.query?.action === 'parent-sign' && req.method === 'GET') {
  if (!session.isAuthenticated) {
    return res.status(401).json({ success: false, message: 'Non autorizzato' });
  }
  if (!annataId || !isValidId(annataId)) {
    return res.status(400).json({ success: false, message: 'annataId non valido' });
  }
  // Isolamento: la firma è per un'annata della PROPRIA società.
  const _al = (await kv.get('annate:list')) || [];
  const _am = _al.find(a => String(a.id) === annataId);
  if (_am && (_am.societyId || null) !== (session.societyId || null)) {
    return res.status(403).json({ success: false, message: 'Annata di un\'altra società' });
  }
  return res.status(200).json({ success: true, sig: parentSign(annataId) });
}

// ── PUSH: subscribe ────────────────────────────────────────────────────────
// Endpoint pubblico (genitori/bacheca senza login): non richiede auth, ma è
// indurito contro abusi — id annata valido, annata esistente, endpoint https,
// e cap sul numero di sottoscrizioni per annata per evitare di gonfiare il KV.
if (req.query?.action === 'push-subscribe' && req.method === 'POST') {
  const { subscription, annataId: subAnnataId } = req.body || {};
  if (!subAnnataId || !subscription?.endpoint) {
    return res.status(400).json({ success: false, message: 'Dati mancanti' });
  }
  if (!isValidId(subAnnataId)) {
    return res.status(400).json({ success: false, message: 'annataId non valido' });
  }
  // L'endpoint push deve essere un URL https (web push valido)
  if (typeof subscription.endpoint !== 'string' || !subscription.endpoint.startsWith('https://')) {
    return res.status(400).json({ success: false, message: 'subscription non valida' });
  }
  // L'annata deve esistere: niente liste push per annate inventate
  const pushAnnateList = (await kv.get('annate:list')) || [];
  if (!pushAnnateList.some(a => String(a.id) === String(subAnnataId))) {
    return res.status(404).json({ success: false, message: 'Annata non trovata' });
  }
  // athleteId (facoltativo): arriva solo dal link del genitore. Lega il
  // dispositivo all'atleta, così il sollecito prima della scadenza delle
  // assenze va solo a chi non ha ancora risposto. Un telefono può seguire più
  // figli: si tiene una lista. Deve essere un atleta vero di quell'annata.
  // Chi si iscrive senza athleteId (staff, bacheca, iscrizioni vecchie) resta
  // "non legato" e riceve i promemoria generici di prima.
  // Un athleteId non valido NON fa fallire l'iscrizione: le notifiche restano
  // attive, solo senza legame (riceveranno i promemoria generici).
  let subAthleteId = null;
  if (req.body?.athleteId != null && req.body.athleteId !== '') {
    const cand = String(req.body.athleteId).trim();
    if (isValidId(cand) && cand.length <= 64) {
      const annAthletes = (await kv.get(`annate:${subAnnataId}:athletes`)) || [];
      if (Array.isArray(annAthletes) && annAthletes.some(a => a && String(a.id) === cand)) {
        subAthleteId = cand;
      }
    }
  }
  const key = `push:annata:${subAnnataId}:subs`;
  const subs = (await kv.get(key)) || [];
  const existing = subs.find(s => s.endpoint === subscription.endpoint);
  if (!existing) {
    if (subs.length >= 2000) {
      return res.status(429).json({ success: false, message: 'Limite sottoscrizioni raggiunto' });
    }
    // Si salvano solo i campi che servono a web-push, più la lista atleti.
    const entry = { endpoint: subscription.endpoint, keys: subscription.keys };
    if (subscription.expirationTime != null) entry.expirationTime = subscription.expirationTime;
    if (subAthleteId) entry.athleteIds = [subAthleteId];
    subs.push(entry);
    await kv.set(key, subs);
    const annateList = (await kv.get('push:annate')) || [];
    if (!annateList.includes(subAnnataId)) { annateList.push(subAnnataId); await kv.set('push:annate', annateList); }
  } else if (subAthleteId) {
    const ids = Array.isArray(existing.athleteIds) ? existing.athleteIds : [];
    if (!ids.includes(subAthleteId)) {
      existing.athleteIds = [...ids, subAthleteId].slice(-10);
      await kv.set(key, subs);
    }
  }
  return res.status(200).json({ success: true });
}

// ── Scadenza visita medica: scrittura di UN SOLO campo di UN SOLO atleta ─────
// Nasce dal foglio "Visite Mediche" della Dashboard, dove l'amministrazione
// aggiorna la data appena riceve il certificato nuovo.
//
// PERCHE' UN ENDPOINT DEDICATO E NON IL POST GENERICO.
// Il POST generico salva gli atleti con `kv.set(athletes, body.athletes)`: una
// sovrascrittura dell'INTERO elenco, senza merge, in cui vince l'ultimo che
// scrive. Due conseguenze, entrambe perdita di dati silenziosa:
//   1. la Dashboard mostra una lista GIA' FILTRATA (senza ospiti, staff e
//      archiviati): rimandandola indietro avrebbe CANCELLATO quelle persone;
//   2. un allenatore che salva la rosa in Gestione Squadra nello stesso minuto
//      avrebbe perso le sue modifiche, o fatto perdere questa.
// Qui il client NON manda nessuna rosa: manda l'id dell'atleta e la data. La
// lista viene riletta da KV adesso e si tocca solo quel campo, quindi qualunque
// modifica concorrente sugli altri atleti (e sugli altri campi di questo)
// sopravvive. E' lo stesso principio del merge a tre vie usato su AppOrdini.
//
// PERMESSI: canWrite() non comprende societa_l3 (Segreteria) ne direttivo, ma
// sono proprio i profili che in societa ricevono materialmente i certificati e
// che vedono questo foglio. Li si abilita qui, e SOLO qui: possono scrivere
// questa data, non l'anagrafica ne il resto della scheda. Nascondere o mostrare
// il campo lato client non autorizza nulla: il perimetro e' questa lista.
// 'staff' e' la Segreteria (A3): in Dashboard la sessione porta il ruolo
// ORIGINALE (staff/direttivo/dirigente), non societa_l3, che qui da sola
// lasciava fuori la Segreteria.
const CAN_SET_SCADENZA_VISITA = [
  'admin', 'coachl0', 'coachl1', 'coachl2', 'societal1', 'societal3',
  'dirigentel1', 'dirigentel2', 'direttivo', 'staff'
];
if (req.query?.action === 'set-scadenza-visita' && req.method === 'POST') {
  if (!session.isAuthenticated ||
      !CAN_SET_SCADENZA_VISITA.includes(normalizzaRuolo(session.role))) {
    return res.status(403).json({ success: false, message: 'Permesso negato' });
  }
  if (!annataId || !isValidId(annataId)) {
    return res.status(400).json({ success: false, message: 'annataId non valido' });
  }
  const athleteId = String((req.body && req.body.athleteId) || '').trim();
  if (!athleteId) {
    return res.status(400).json({ success: false, message: 'athleteId mancante' });
  }
  // La data arriva dal <input type="date">, quindi in formato ISO. Si valida
  // comunque: una stringa arbitraria qui finirebbe in archivio e poi in un
  // `new Date(...)` che produce "Invalid Date", cioe' una scadenza che non
  // scade mai piu' e un alert che non parte. Stringa vuota = cancellazione
  // della data, caso legittimo (certificato revocato o inserito per errore).
  const raw = req.body && req.body.scadenzaVisita;
  let scadenza = '';
  if (raw !== null && raw !== undefined && String(raw).trim() !== '') {
    scadenza = String(raw).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(scadenza) || isNaN(new Date(scadenza).getTime())) {
      return res.status(400).json({ success: false, message: 'Data non valida (atteso AAAA-MM-GG)' });
    }
  }
  try {
    const key = `annate:${annataId}:athletes`;
    const lista = (await kv.get(key)) || [];
    const idx = lista.findIndex(a => String(a.id) === athleteId);
    if (idx === -1) {
      return res.status(404).json({ success: false, message: 'Atleta non trovato' });
    }
    const precedente = lista[idx].scadenzaVisita || '';
    lista[idx] = { ...lista[idx], scadenzaVisita: scadenza };
    await kv.set(key, lista);
    console.log(`[set-scadenza-visita] ${session.username} (${session.role}) atleta=${athleteId} ${precedente || '(vuota)'} -> ${scadenza || '(vuota)'}`);
    return res.status(200).json({ success: true, scadenzaVisita: scadenza, precedente });
  } catch (e) {
    console.error('[set-scadenza-visita]', e?.message || e);
    return res.status(500).json({ success: false, message: 'Errore salvataggio' });
  }
}

// ── Andamento Gara -> Risultati ──────────────────────────────────────────────
// La gara (PWA /gara/) salva UNA partita: punteggio, marcatori, cartellini e
// il blocco `gara`. Non passa per il POST generico, che riscrive tutto
// matchResults: la gara non ha in memoria i Risultati completi e aggiornati.
// matchId assente = gara fuori calendario: si crea la partita da `nuova`.
// Società: il gate anticipato sopra rifiuta solo le annate di un'ALTRA
// società; un'annata che non è in annate:list passa (potrebbe essere in
// creazione), come nel POST generico. Regola esistente e accettata.
if (req.query?.action === 'match-gara' && req.method === 'POST') {
  if (!session.isAuthenticated || !canWrite(session.role)) {
    return res.status(403).json({ success: false, message: 'Permesso negato: il tuo ruolo non può modificare i Risultati' });
  }
  if (!annataId || !isValidId(annataId)) {
    return res.status(400).json({ success: false, message: 'Annata non impostata' });
  }
  const body = req.body || {};
  // Stesso tetto della patch del POST generico: il corpo arriva da un telefono
  if (patchTroppoGrande(body)) {
    return res.status(413).json({ success: false, message: 'Dati gara troppo grandi' });
  }
  const dati = sanificaDatiGara(body.dati);
  if (!dati) return res.status(400).json({ success: false, message: 'Dati gara non validi' });
  try {
    const key = `annate:${annataId}:matchResults`;
    const letto = await kv.get(key);
    // Archivio non oggetto (array/stringa da un vecchio bug o da un ripristino
    // sbagliato): NON lo si sovrascrive, e non si risponde 200, altrimenti la
    // partita nuova sparirebbe dal JSON e il telefono crederebbe di averla salvata.
    if (letto != null && (typeof letto !== 'object' || Array.isArray(letto))) {
      console.error(`[match-gara] matchResults non oggetto annata=${annataId} tipo=${Array.isArray(letto) ? 'array' : typeof letto}`);
      return res.status(500).json({ success: false, message: "Archivio Risultati in formato non valido: contatta l'amministratore." });
    }
    const all = letto || {};
    let id = body.matchId != null && body.matchId !== '' ? String(body.matchId) : '';
    if (id) {
      // hasOwnProperty: un id "toString" leggerebbe la funzione ereditata
      if (id === '__proto__' || id === 'constructor' || id === 'prototype'
          || !Object.prototype.hasOwnProperty.call(all, id) || !all[id] || typeof all[id] !== 'object') {
        return res.status(404).json({ success: false, message: 'La partita non è più in Risultati (forse è stata eliminata): scegline un\'altra in Dati gara.' });
      }
    } else {
      const nuova = sanificaNuova(body.nuova);
      if (!nuova) return res.status(400).json({ success: false, message: 'Per aggiungere la partita servono data e avversario (Dati gara).' });
      id = String(Date.now());
      while (Object.prototype.hasOwnProperty.call(all, id)) id = String(Number(id) + 1);
      all[id] = Object.assign({ id, scorers: [], assists: [], cards: [] }, nuova);
    }
    all[id] = applicaGara(all[id], dati, session.username);
    await kv.set(key, all);
    console.log(`POST match-gara - annata=${annataId} match=${id} user=${session.username}`);
    return res.status(200).json({ success: true, matchId: id, match: all[id] });
  } catch (e) {
    console.error('[match-gara]', e?.message || e);
    return res.status(500).json({ success: false, message: 'Errore del server: la gara resta sul telefono, riprova.' });
  }
}

// ── R2: cancellazione atleta che propaga (GDPR art. 17) ──────────────────────
// Cancella un atleta da TUTTE le chiavi del prefix lato server (no orfani).
// Solo ruoli con permesso di scrittura. annataId dall'header (X-Annata-Id).
if (req.query?.action === 'purge-athlete' && req.method === 'POST') {
  if (!session.isAuthenticated || !canWrite(session.role)) {
    return res.status(403).json({ success: false, message: 'Permesso negato' });
  }
  if (!annataId || !isValidId(annataId)) {
    return res.status(400).json({ success: false, message: 'annataId non valido' });
  }
  const athleteId = String((req.body && req.body.athleteId) || '').trim();
  if (!athleteId) {
    return res.status(400).json({ success: false, message: 'athleteId mancante' });
  }
  try {
    const removed = await purgeAthlete(`annate:${annataId}`, athleteId);
    return res.status(200).json({ success: true, removed });
  } catch (e) {
    console.error('[purge-athlete]', e?.message || e);
    return res.status(500).json({ success: false, message: 'Errore cancellazione' });
  }
}

// ── INFORTUNI: storico per atleta (dato sensibile art.9 — SOLO staff) ────────
// Struttura: annate:<id>:infortuni = { athleteId: [ {id,dataInizio,
// dataRientroPrevista,dataRientroEffettiva,tipo,zona,note,attivo}, ... ] }.
// NON è incluso nel GET dati (né va ai genitori): endpoint dedicato e protetto.
// Lo stato "infortunato" sull'atleta è derivato: c'è un infortunio attivo.
if (req.query?.action === 'infortuni') {
  if (!session.isAuthenticated || !canWrite(session.role)) {
    return res.status(403).json({ success: false, message: 'Permesso negato' });
  }
  if (!annataId || !isValidId(annataId)) {
    return res.status(400).json({ success: false, message: 'annataId non valido' });
  }
  const prefix = `annate:${annataId}`;
  const key = `${prefix}:infortuni`;

  if (req.method === 'GET') {
    const infortuni = (await kv.get(key)) || {};
    return res.status(200).json({ success: true, infortuni });
  }

  if (req.method === 'POST') {
    const athleteId = String((req.body && req.body.athleteId) || '').trim();
    if (!athleteId) return res.status(400).json({ success: false, message: 'athleteId mancante' });
    const { infortunio, deleteId } = req.body || {};
    const all = (await kv.get(key)) || {};
    let lista = Array.isArray(all[athleteId]) ? all[athleteId] : [];

    if (deleteId) {
      lista = lista.filter(x => x.id !== deleteId);
    } else if (infortunio && typeof infortunio === 'object') {
      // tipo limitato a categorie generiche (no diagnosi mediche dettagliate)
      const tipiOk = ['muscolare', 'articolare', 'trauma', 'altro'];
      const v = {
        id: infortunio.id || ('inf' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)),
        dataInizio: String(infortunio.dataInizio || '').slice(0, 10),
        dataRientroPrevista: String(infortunio.dataRientroPrevista || '').slice(0, 10),
        dataRientroEffettiva: String(infortunio.dataRientroEffettiva || '').slice(0, 10),
        tipo: tipiOk.includes(infortunio.tipo) ? infortunio.tipo : 'altro',
        zona: String(infortunio.zona || '').slice(0, 60),
        note: String(infortunio.note || '').slice(0, 300),
        linkDoc: (/^(https?:\/\/|file:\/\/|\\\\)/i.test(String(infortunio.linkDoc || '').trim())) ? String(infortunio.linkDoc).trim().slice(0, 500) : '',
        attivo: !infortunio.dataRientroEffettiva
      };
      const idx = lista.findIndex(x => x.id === v.id);
      if (idx >= 0) lista[idx] = v; else lista.push(v);
    }

    if (lista.length) all[athleteId] = lista; else delete all[athleteId];
    await kv.set(key, all);

    // Aggiorna lo stato derivato sull'atleta (infortunato + dataRientro) così la
    // UI esistente (badge card, formazioni) resta coerente senza altre fetch.
    try {
      const athletes = (await kv.get(`${prefix}:athletes`)) || [];
      const att = lista.find(x => x.attivo);
      const i = athletes.findIndex(a => String(a.id) === athleteId);
      if (i >= 0) {
        if (att) { athletes[i].infortunato = true; athletes[i].dataRientro = att.dataRientroPrevista || ''; }
        else { athletes[i].infortunato = false; delete athletes[i].dataRientro; }
        await kv.set(`${prefix}:athletes`, athletes);
      }
    } catch (e) { console.error('[infortuni] sync athlete state:', e?.message || e); }

    return res.status(200).json({ success: true, infortuni: all });
  }
}

// ── AREA TECNICA: libreria video + (futuro) esercizi/schede/documenti ────────
// Storage annate:<id>:areaTecnica = [ {id,tipo,titolo,url,fonte,categoria,data,
// note,createdAt}, ... ]. tipo: video|esercizio|scheda|documento (Fase 1: video).
// SOLO staff (canWrite). url validato come per infortuni (https/\\/file://).
if (req.query?.action === 'area-tecnica') {
  if (!session.isAuthenticated || !canWrite(session.role)) {
    return res.status(403).json({ success: false, message: 'Permesso negato' });
  }
  if (!annataId || !isValidId(annataId)) {
    return res.status(400).json({ success: false, message: 'annataId non valido' });
  }
  const key = `annate:${annataId}:areaTecnica`;

  if (req.method === 'GET') {
    const items = (await kv.get(key)) || [];
    return res.status(200).json({ success: true, items });
  }

  if (req.method === 'POST') {
    const { item, deleteId } = req.body || {};
    let items = (await kv.get(key)) || [];
    if (deleteId) {
      items = items.filter(x => x.id !== deleteId);
    } else if (item && typeof item === 'object') {
      const tipiOk = ['video', 'esercizio', 'scheda', 'documento'];
      const catOk = ['allenamento', 'partita', 'stralcio', 'tattica', 'altro'];
      const fontiOk = ['drive', 'youtube', 'locale', 'altro'];
      const url = String(item.url || '').trim();
      if (!/^(https?:\/\/|file:\/\/|\\\\)/i.test(url)) {
        return res.status(400).json({ success: false, message: 'Link non valido (usa https://, percorso di rete \\\\… o file://)' });
      }
      const colore = String(item.colore || '').trim();
      const cover  = String(item.cover  || '').trim();
      const v = {
        id: item.id || ('at' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)),
        tipo: tipiOk.includes(item.tipo) ? item.tipo : 'video',
        titolo: String(item.titolo || '').slice(0, 120),
        url: url.slice(0, 600),
        fonte: fontiOk.includes(item.fonte) ? item.fonte : 'altro',
        categoria: catOk.includes(item.categoria) ? item.categoria : 'altro',
        data: String(item.data || '').slice(0, 10),
        note: String(item.note || '').slice(0, 400),
        createdAt: item.createdAt || new Date().toISOString()
      };
      if (colore && /^#[0-9a-fA-F]{6}$/.test(colore)) v.colore = colore;
      if (cover  && /^https?:\/\//i.test(cover))       v.cover  = cover.slice(0, 500);
      const idx = items.findIndex(x => x.id === v.id);
      if (idx >= 0) items[idx] = v; else items.push(v);
    }
    await kv.set(key, items);
    return res.status(200).json({ success: true, items });
  }
}

// ── PLAYLIST PUBBLICHE ESERCIZI ──────────────────────────────────────────────
// Storage annate:<id>:playlists = [ {id,nome,itemIds:[...],createdAt}, ... ].
// itemIds referenzia le card di annate:<id>:areaTecnica (solo tipo 'esercizio'
// è pensato per finirci, ma il filtro per tipo è responsabilità di chi crea la
// playlist, non del server). Stessi permessi di area-tecnica (canWrite),
// SOLO staff — la lettura pubblica passa dall'action separata sotto.
if (req.query?.action === 'area-tecnica-playlist') {
  if (!session.isAuthenticated || !canWrite(session.role)) {
    return res.status(403).json({ success: false, message: 'Permesso negato' });
  }
  if (!annataId || !isValidId(annataId)) {
    return res.status(400).json({ success: false, message: 'annataId non valido' });
  }
  const key = `annate:${annataId}:playlists`;

  if (req.method === 'GET') {
    const playlists = (await kv.get(key)) || [];
    const withSig = playlists.map(p => ({ ...p, sig: playlistSign(annataId, p.id) }));
    return res.status(200).json({ success: true, playlists: withSig });
  }

  if (req.method === 'POST') {
    const { playlist, deleteId } = req.body || {};
    let playlists = (await kv.get(key)) || [];
    if (deleteId) {
      playlists = playlists.filter(x => x.id !== deleteId);
    } else if (playlist && typeof playlist === 'object') {
      const itemIds = Array.isArray(playlist.itemIds) ? playlist.itemIds.map(String).slice(0, 200) : [];
      const v = {
        id: playlist.id || ('pl' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)),
        nome: String(playlist.nome || '').slice(0, 120),
        itemIds,
        createdAt: playlist.createdAt || new Date().toISOString()
      };
      const idx = playlists.findIndex(x => x.id === v.id);
      if (idx >= 0) playlists[idx] = v; else playlists.push(v);
    }
    await kv.set(key, playlists);
    const withSig = playlists.map(p => ({ ...p, sig: playlistSign(annataId, p.id) }));
    return res.status(200).json({ success: true, playlists: withSig });
  }
}

// ── PLAYLIST PUBBLICA (lettura, SENZA login) ─────────────────────────────────
// Usata da public/playlist.html?a=<annataId>&p=<playlistId>&sig=<firma>.
// Nessuna sessione richiesta: la firma HMAC (scope 'playlist', separato dal
// link genitore) è l'unica autorizzazione. Ritorna SOLO nome playlist + le
// card di areaTecnica referenziate da itemIds — nessun altro dato dell'annata.
if (req.query?.action === 'area-tecnica-playlist-pubblica' && req.method === 'GET') {
  const pAnnataId = String(req.query?.a || '');
  const playlistId = String(req.query?.p || '');
  const sig = String(req.query?.sig || '');
  if (!pAnnataId || !isValidId(pAnnataId) || !playlistId) {
    return res.status(400).json({ success: false, message: 'Parametri mancanti' });
  }
  if (!playlistSigOk(pAnnataId, playlistId, sig)) {
    return res.status(403).json({ success: false, message: 'Link non valido' });
  }
  const playlists = (await kv.get(`annate:${pAnnataId}:playlists`)) || [];
  const pl = playlists.find(x => x.id === playlistId);
  if (!pl) {
    return res.status(404).json({ success: false, message: 'Playlist non trovata' });
  }
  const items = (await kv.get(`annate:${pAnnataId}:areaTecnica`)) || [];
  const idSet = new Set(pl.itemIds || []);
  const playlistItems = items.filter(x => idSet.has(x.id));
  return res.status(200).json({
    success: true,
    nome: pl.nome,
    items: playlistItems.map(x => ({
      id: x.id, titolo: x.titolo, url: x.url, fonte: x.fonte,
      categoria: x.categoria, note: x.note, colore: x.colore, cover: x.cover
    }))
  });
}

// ── PERSONALIZZA MENU: configurazione admin per società ──────────────────────
// Pannello 1 (governance): l'admin decide quali tab opzionali sono "fisse per
// tutti" e quali "personalizzabili" dal singolo utente. Salvata PER SOCIETÀ in
// society:<id>:menuConfig = { locked: [...], hidden: [...] }.
//   locked = tab sempre visibili a tutti (l'utente non può nasconderle);
//   hidden = tab nascoste a tutta la società (tranne l'admin, che le vede sempre
//            per poterle riattivare). Le tab non in nessuno dei due sono
//            "libere": personalizzabili dal singolo utente. Pannello 2 (vista utente) è 100% client/localStorage e non
// passa di qui. GET: tutti gli autenticati (serve all'utente per sapere cosa può
// personalizzare). POST: solo admin. Niente nuovo file serverless (limite Hobby).
if (req.query?.action === 'menu-config') {
  if (!session.isAuthenticated) {
    return res.status(401).json({ success: false, message: 'Non autorizzato' });
  }
  const sid = session.societyId || '_default';
  const key = `society:${sid}:menuConfig`;

  if (req.method === 'GET') {
    const cfg = (await kv.get(key)) || { locked: [], hidden: [] };
    if (!Array.isArray(cfg.locked)) cfg.locked = [];
    if (!Array.isArray(cfg.hidden)) cfg.hidden = []; // retrocompat: config vecchie non hanno hidden
    return res.status(200).json({ success: true, config: cfg });
  }

  if (req.method === 'POST') {
    if (String(session.role).toLowerCase() !== 'admin') {
      return res.status(403).json({ success: false, message: 'Solo l\'amministratore può configurare il menu della società' });
    }
    const clean = (arr) => (Array.isArray(arr) ? arr : [])
      .filter(x => typeof x === 'string' && /^[\w-]{1,60}$/.test(x))
      .slice(0, 40);
    // locked = fisse per tutti; hidden = nascoste a tutti (tranne admin).
    let locked = clean(req.body && req.body.locked);
    let hidden = clean(req.body && req.body.hidden);
    // Coerenza: una voce non può essere insieme fissa e nascosta → locked vince.
    const lockedSet = new Set(locked);
    hidden = hidden.filter(k => !lockedSet.has(k));
    const cfg = { locked, hidden, updatedAt: new Date().toISOString() };
    await kv.set(key, cfg);
    return res.status(200).json({ success: true, config: cfg });
  }
}

// ── INVENTARIO MATERIALE (per annata) ────────────────────────────────────────
// Chiavi: society:<sid>:inventory:<annataId>  → array di voci
//         society:<sid>:inventoryCategories   → array di stringhe (categorie custom)
// Permessi scrittura: admin, dirigente, coach_l1. Lettura: tutti gli autenticati.
// Niente nuovo file serverless (limite Hobby 12 route).
// Inventario/categorie ora seguono la STESSA regola dell'edit generale (canWrite):
// chi può editare atleti può editare anche inventario/kit/categorie/foto.
// Ruoli edit: admin, coach_l1, coach_l2, dirigente_l1, dirigente_l2, societa_l1.
// (Prima D-L3/L4 editavano l'inventario pur non editando atleti, e coach_l2 no:
//  incoerenza rimossa allineando tutto a canWrite.)
function canInventory(role) { return canWrite(role); }
function canInventoryCat(role) { return canWrite(role); }

const INV_DEFAULT_CATS = ['Maglie da calcio', 'Pantaloncini', 'Calzettoni', 'Palloni', 'Porte / Reti', 'Coni / Paletti', 'Pettorine', 'Altro'];

function sanitizeInvItem(raw) {
  const TAGLIE = ['', 'XS', 'S', 'M', 'L', 'XL', 'XXL', '6 anni', '8 anni', '10 anni', '12 anni', '14 anni', 'Unica',
                  '6', '8', '10', '12', '14',
                  '23-26 (n°5)', '27-30 (n°6)', '31-34 (n°7)', '35-38 (n°8)',
                  '39-42 (n°9)', '43-46 (n°10)', '47-49 (n°11)',
                  '37', '38', '39', '40', '41', '42', '43', '44', '45',
                  '3', '4', '5'];
  const COND = ['buono', 'riparazione', 'fuori_uso', 'mancante'];
  const item = {
    id:         String(raw.id || '').replace(/[^a-z0-9_-]/gi, '').slice(0, 40) || crypto.randomUUID().replace(/-/g,'').slice(0,16),
    categoria:  String(raw.categoria || 'Altro').slice(0, 80),
    nome:       String(raw.nome || '').slice(0, 120),
    quantita:   Math.max(0, Math.min(9999, parseInt(raw.quantita) || 0)),
    taglia:     TAGLIE.includes(raw.taglia) ? raw.taglia : '',
    condizione: COND.includes(raw.condizione) ? raw.condizione : 'buono',
    note:       String(raw.note || '').slice(0, 500),
    updatedAt:  new Date().toISOString(),
  };
  // Metadati kit maglie numerato
  // Normalizza _ktName (legacy) → _kitName: tutti i nuovi item usano sempre _kitName
  const resolvedKitName = String(raw._kitName || raw._ktName || '').slice(0, 80);
  if (resolvedKitName) item._kitName = resolvedKitName;
  if (raw._kitNum  != null) item._kitNum = String(raw._kitNum).replace(/[^a-zA-Z0-9]/g, '').slice(0, 4) || '1';
  if (raw._kitExtra) item._kitExtra = true;
  // Colore voce singola (non-kit)
  if (raw.colore) item.colore = String(raw.colore).slice(0, 60);
  // Colore + Tipologia a livello di set (testo libero)
  if (raw._kitColore)    item._kitColore    = String(raw._kitColore).slice(0, 40);
  if (raw._kitTipologia) item._kitTipologia = String(raw._kitTipologia).slice(0, 60);
  // _ktName NON viene più salvato (legacy sostituito da _kitName sopra)
  // Sponsor
  item.sponsor     = !!raw.sponsor;
  item.sponsorNome = item.sponsor ? String(raw.sponsorNome || '').slice(0, 120) : '';
  return item;
}

if (req.query?.action === 'inventory') {
  if (!session.isAuthenticated) return res.status(401).json({ success: false, message: 'Non autorizzato' });
  const sid    = session.societyId || '_default';
  const catKey = `society:${sid}:inventoryCategories`;
  // Le foto sono per ANNATA (non più per società): due annate diverse possono avere
  // un kit/categoria con lo stesso nome ma foto diverse. Bug segnalato dall'utente:
  // prima la chiave non includeva annataId e le foto "sparivano" perché finivano
  // condivise/sovrascritte fra annate con nomi coincidenti.
  const photosKeyFor = (aid) => `society:${sid}:inventoryCatPhotos:${aid}`; // { "<categoria>": ["link1",...max5] }

  // save-categories è per-società (non per-annata): gestito prima del check annataId
  if (req.method === 'POST' && String((req.body && req.body.act) || '') === 'save-categories') {
    if (!canInventoryCat(session.role)) return res.status(403).json({ success: false, message: 'Solo admin o dirigente' });
    let cats = (req.body && req.body.categories) || [];
    if (!Array.isArray(cats)) cats = [];
    cats = cats.map(c => String(c).trim().slice(0, 80)).filter(c => c && !INV_DEFAULT_CATS.includes(c)).slice(0, 20);
    await kv.set(catKey, cats);
    return res.status(200).json({ success: true, categories: [...INV_DEFAULT_CATS, ...cats] });
  }

  // Tutte le altre operazioni richiedono annataId (incluso save-cat-photos, ora per-annata)
  if (!annataId || !isValidId(annataId)) return res.status(400).json({ success: false, message: 'annataId mancante' });
  const invKey = `society:${sid}:inventory:${annataId}`;
  const photosKey = photosKeyFor(annataId);

  const wlKey = `society:${sid}:wishlist:${annataId}`;

  // save-cat-photos: fino a 5 link foto (Google Drive o URL http) per categoria O per kit.
  // Per annata (come l'inventario stesso). Solo admin/dirigente.
  // Le foto di un kit sono salvate nella stessa mappa sotto la chiave "kit:<nomeKit>".
  if (req.method === 'POST' && String((req.body && req.body.act) || '') === 'save-cat-photos') {
    if (!canInventoryCat(session.role)) return res.status(403).json({ success: false, message: 'Solo admin o dirigente' });
    const kitName = String((req.body && req.body.kit) || '').trim().slice(0, 80);
    const categoria = kitName ? '' : String((req.body && req.body.categoria) || '').trim().slice(0, 80);
    const mapKey = kitName ? `kit:${kitName}` : categoria;
    if (!mapKey) return res.status(400).json({ success: false, message: 'Categoria o kit mancante' });
    let photos = (req.body && req.body.photos) || [];
    if (!Array.isArray(photos)) photos = [];
    // Solo link http(s), max 5, deduplicati, ognuno max 600 char
    photos = photos
      .map(p => String(p || '').trim())
      .filter(p => /^https?:\/\//i.test(p))
      .map(p => p.slice(0, 600))
      .filter((p, i, arr) => arr.indexOf(p) === i)
      .slice(0, 5);
    const map = (await kv.get(photosKey)) || {};
    if (photos.length) map[mapKey] = photos; else delete map[mapKey];
    await kv.set(photosKey, map);
    return res.status(200).json({ success: true, categoria, kit: kitName, photos });
  }

  if (req.method === 'GET') {
    const [items, customCats, wishlist, catPhotos] = await Promise.all([kv.get(invKey), kv.get(catKey), kv.get(wlKey), kv.get(photosKey)]);
    const cats = [...INV_DEFAULT_CATS, ...((Array.isArray(customCats) ? customCats : []).filter(c => !INV_DEFAULT_CATS.includes(c)))];
    return res.status(200).json({ success: true, items: Array.isArray(items) ? items : [], categories: cats, wishlist: Array.isArray(wishlist) ? wishlist : [], catPhotos: (catPhotos && typeof catPhotos === 'object') ? catPhotos : {} });
  }

  if (req.method === 'POST') {
    if (!canInventory(session.role)) return res.status(403).json({ success: false, message: 'Permesso negato' });
    const act = String((req.body && req.body.act) || '');

    if (act === 'upsert') {
      const item = sanitizeInvItem(req.body.item || {});
      let items = (await kv.get(invKey)) || [];
      if (!Array.isArray(items)) items = [];
      const idx = items.findIndex(i => i.id === item.id);
      if (idx >= 0) items[idx] = item; else items.push(item);
      await kv.set(invKey, items);
      return res.status(200).json({ success: true, item });
    }

    // Inserisce più voci in una sola chiamata (importa da Materiale)
    if (act === 'upsert-many') {
      let rawItems = (req.body && Array.isArray(req.body.items)) ? req.body.items : [];
      rawItems = rawItems.slice(0, 300);
      const sanitized = rawItems.map(sanitizeInvItem);
      let items = (await kv.get(invKey)) || [];
      if (!Array.isArray(items)) items = [];
      // Replace per kit: se l'import contiene item di un kit (_kitName), rimuovo
      // PRIMA tutti gli item esistenti di quei kit, così re-importare non duplica.
      const importedKits = new Set(sanitized.map(i => i._kitName).filter(Boolean));
      if (importedKits.size) {
        items = items.filter(i => !(i._kitName && importedKits.has(i._kitName)));
      }
      sanitized.forEach(item => {
        const idx = item.id ? items.findIndex(i => i.id === item.id) : -1;
        if (idx >= 0) items[idx] = item; else items.push(item);
      });
      await kv.set(invKey, items);
      return res.status(200).json({ success: true, count: sanitized.length });
    }

    // Salva un intero kit (array di voci) in una sola chiamata — replace atomico del set
    if (act === 'upsert-kit') {
      let rawItems = (req.body && Array.isArray(req.body.items)) ? req.body.items : [];
      rawItems = rawItems.slice(0, 100); // max 100 voci per kit
      const sanitized = rawItems.map(sanitizeInvItem);
      // kitName = nome VECCHIO da rimuovere; newKitName = nome NUOVO da assegnare (rinomina)
      // Se newKitName non è presente, il kit mantiene lo stesso nome.
      const kitName    = String((req.body && req.body.kitName)    || '').slice(0, 80) || null;
      const newKitName = String((req.body && req.body.newKitName) || '').slice(0, 80) || kitName;
      // Se il client ha inviato newKitName diverso da kitName, aggiorna _kitName su tutti i nuovi item
      // e MIGRA le foto associate al kit (altrimenti restano orfane sotto il nome vecchio,
      // invisibili dall'UI che cerca sempre col nome corrente — bug segnalato dall'utente).
      // Le foto sono per questa stessa annata (photosKey già calcolata sopra).
      if (newKitName && newKitName !== kitName) {
        sanitized.forEach(it => { if (it._kitName) it._kitName = newKitName; });
        if (kitName) {
          const photosMap = (await kv.get(photosKey)) || {};
          const oldKey = `kit:${kitName}`;
          const newKey = `kit:${newKitName}`;
          const oldPhotos = Array.isArray(photosMap[oldKey]) ? photosMap[oldKey] : [];
          if (oldPhotos.length) {
            const existingNew = Array.isArray(photosMap[newKey]) ? photosMap[newKey] : [];
            // Merge deduplicato, max 5 (stesso limite di save-cat-photos)
            const merged = [...existingNew, ...oldPhotos].filter((p, i, arr) => arr.indexOf(p) === i).slice(0, 5);
            photosMap[newKey] = merged;
            delete photosMap[oldKey];
            await kv.set(photosKey, photosMap);
          }
        }
      }
      // id espliciti da rimuovere (passati dal client per evitare orfani/duplicati)
      const removeIds = new Set((Array.isArray(req.body?.removeIds) ? req.body.removeIds : [])
                                  .map(x => String(x)));
      let items = (await kv.get(invKey)) || [];
      if (!Array.isArray(items)) items = [];
      // Replace atomico con protezione hard: può essere rimosso SOLO
      // - un item del kit originale (per _kitName / _ktName legacy), oppure
      // - un item in removeIds che sia dello stesso kit o senza kit (orfano).
      // Gli item di ALTRI kit non sono mai rimovibili da questa azione,
      // anche se il client inviasse removeIds errati.
      items = items.filter(i => {
        const sameKit = kitName && (i._kitName === kitName || i._ktName === kitName);
        if (sameKit) return false;
        const isOrphan = !i._kitName && !i._ktName;
        if (isOrphan && removeIds.has(String(i.id))) return false;
        return true;
      });
      items = items.concat(sanitized);
      await kv.set(invKey, items);
      return res.status(200).json({ success: true, count: sanitized.length, total: items.length });
    }

    if (act === 'delete') {
      const id = String((req.body && req.body.id) || '').replace(/[^a-z0-9_-]/gi, '');
      if (!id) return res.status(400).json({ success: false, message: 'id mancante' });
      let items = (await kv.get(invKey)) || [];
      if (!Array.isArray(items)) items = [];
      items = items.filter(i => i.id !== id);
      await kv.set(invKey, items);
      return res.status(200).json({ success: true });
    }

    // Rimuove i duplicati: per gli item con _kitName+_kitNum tiene il primo che
    // ha una taglia valorizzata (o il primo in assoluto). Gli item senza _kitNum
    // (scorte/mancanti/voci singole) non vengono toccati.
    if (act === 'dedup-kit') {
      let items = (await kv.get(invKey)) || [];
      if (!Array.isArray(items)) items = [];
      // Prima passata: normalizza _ktName (legacy) → _kitName su tutti gli item
      items = items.map(it => {
        if (!it._kitName && it._ktName) {
          const clone = { ...it, _kitName: it._ktName };
          delete clone._ktName;
          return clone;
        }
        return it;
      });
      // Seconda passata: deuplica per _kitName+_kitNum (tieni quello con taglia)
      const seen = new Map();
      const result = [];
      let removed = 0;
      items.forEach(it => {
        if (it._kitName && it._kitNum != null && !it._kitExtra) {
          const key = it._kitName + '||' + it._kitNum;
          if (!seen.has(key)) {
            seen.set(key, result.length);
            result.push(it);
          } else {
            const idx = seen.get(key);
            if (!result[idx].taglia && it.taglia) result[idx] = it;
            removed++;
          }
        } else {
          result.push(it);
        }
      });
      await kv.set(invKey, result);
      return res.status(200).json({ success: true, removed });
    }

    if (act === 'delete-kit') {
      const kitName = String((req.body && req.body.kitName) || '').slice(0, 80);
      if (!kitName) return res.status(400).json({ success: false, message: 'kitName mancante' });
      let items = (await kv.get(invKey)) || [];
      if (!Array.isArray(items)) items = [];
      const before = items.length;
      items = items.filter(i => i._kitName !== kitName && i._ktName !== kitName);
      await kv.set(invKey, items);
      // Le foto sono per-annata: rimuovile senza dover controllare altre annate.
      const photosMap = (await kv.get(photosKey)) || {};
      if (photosMap[`kit:${kitName}`]) { delete photosMap[`kit:${kitName}`]; await kv.set(photosKey, photosMap); }
      return res.status(200).json({ success: true, deleted: before - items.length });
    }

    if (act === 'delete-cat') {
      const categoria = String((req.body && req.body.categoria) || '').slice(0, 80);
      if (!categoria) return res.status(400).json({ success: false, message: 'categoria mancante' });
      let items = (await kv.get(invKey)) || [];
      if (!Array.isArray(items)) items = [];
      const before = items.length;
      items = items.filter(i => (i.categoria || 'Altro') !== categoria);
      await kv.set(invKey, items);
      // Le foto sono per-annata: rimuovile senza dover controllare altre annate.
      const photosMap = (await kv.get(photosKey)) || {};
      if (photosMap[categoria]) { delete photosMap[categoria]; await kv.set(photosKey, photosMap); }
      return res.status(200).json({ success: true, deleted: before - items.length });
    }

    // Copia struttura inventario in un'altra annata (solo admin)
    if (act === 'template-copy') {
      if (String(session.role || '').toLowerCase() !== 'admin') {
        return res.status(403).json({ success: false, message: 'Solo admin' });
      }
      const destAnnataId = String(req.headers['x-dest-annata-id'] || '').replace(/[^a-z0-9_-]/gi, '').slice(0, 40);
      if (!destAnnataId) return res.status(400).json({ success: false, message: 'annata destinazione mancante' });
      let rawItems = (req.body && Array.isArray(req.body.items)) ? req.body.items : [];
      rawItems = rawItems.slice(0, 200);
      const destKey = `society:${sid}:inventory:${destAnnataId}`;
      let destItems = (await kv.get(destKey)) || [];
      if (!Array.isArray(destItems)) destItems = [];
      const existingNames = new Set(destItems.map(i => (i.categoria || '') + '|' + (i.nome || '')));
      let added = 0;
      rawItems.forEach(raw => {
        const item = sanitizeInvItem(raw); // genera nuovo id, azzera condizione/note
        item.quantita  = 0;
        item.condizione = 'buono';
        item.note       = '';
        const key = (item.categoria || '') + '|' + (item.nome || '');
        if (!existingNames.has(key)) {
          destItems.push(item);
          existingNames.add(key);
          added++;
        }
      });
      await kv.set(destKey, destItems);
      return res.status(200).json({ success: true, added });
    }

    // ── Wishlist: salva/modifica voce ──
    if (act === 'wishlist-save') {
      // Wishlist edit = edit generale (allineato a canWrite).
      if (!canWrite(session.role))
        return res.status(403).json({ success: false, message: 'Permesso negato' });
      const raw = req.body.item || {};
      const item = {
        id:        String(raw.id || '').replace(/[^a-z0-9_-]/gi,'').slice(0,40) || crypto.randomUUID().replace(/-/g,'').slice(0,16),
        nome:      String(raw.nome || '').slice(0, 120),
        quantita:  Math.max(1, Math.min(9999, parseInt(raw.quantita) || 1)),
        categoria: String(raw.categoria || 'Altro').slice(0, 80),
        note:      String(raw.note || '').slice(0, 300),
        autore:    String(raw.autore || '').slice(0, 60),
        acquistato: false,
        createdAt:  new Date().toISOString()
      };
      let wl = (await kv.get(wlKey)) || [];
      if (!Array.isArray(wl)) wl = [];
      const idx = wl.findIndex(x => x.id === item.id);
      if (idx >= 0) { item.acquistato = wl[idx].acquistato; item.createdAt = wl[idx].createdAt; wl[idx] = item; }
      else wl.push(item);
      await kv.set(wlKey, wl);
      return res.status(200).json({ success: true, wishlist: wl });
    }

    // ── Wishlist: toggle acquistato ──
    if (act === 'wishlist-toggle') {
      // Wishlist edit = edit generale (allineato a canWrite).
      if (!canWrite(session.role))
        return res.status(403).json({ success: false, message: 'Permesso negato' });
      const id = String((req.body && req.body.id) || '').slice(0, 40);
      let wl = (await kv.get(wlKey)) || [];
      if (!Array.isArray(wl)) wl = [];
      const it = wl.find(x => x.id === id);
      if (it) { it.acquistato = !it.acquistato; it.acquistatoAt = it.acquistato ? new Date().toISOString() : null; }
      await kv.set(wlKey, wl);
      return res.status(200).json({ success: true, wishlist: wl });
    }

    // ── Wishlist: elimina voce (solo admin/dirigente) ──
    if (act === 'wishlist-delete') {
      if (!canInventoryCat(session.role)) return res.status(403).json({ success: false, message: 'Solo admin o dirigente' });
      const id = String((req.body && req.body.id) || '').slice(0, 40);
      let wl = (await kv.get(wlKey)) || [];
      if (!Array.isArray(wl)) wl = [];
      wl = wl.filter(x => x.id !== id);
      await kv.set(wlKey, wl);
      return res.status(200).json({ success: true, wishlist: wl });
    }

    return res.status(400).json({ success: false, message: 'act non valido' });
  }
}

// ── CAMBIO STAGIONE: reset + archivio ────────────────────────────────────────
// Le 4 categorie "di stagione" (risultati partite, presenze, hall of fame,
// calendario) vengono copiate in annate:<id>:archive[<label>] con archivedAt
// (timer di conservazione 1 anno), poi le chiavi correnti vengono AZZERATE.
// La rosa atleti, pagamenti, certificati e GPS restano intatti.
// Le valutazioni (evaluations) includono il campo presenza-allenamento → il
// report presenze allenamenti legge da lì, quindi vanno archiviate/azzerate
// insieme; trainingSessions sono gli allenamenti a calendario.
// Niente nuovo file serverless: tutto passa da data.js (limite Hobby 12 route).
const SEASON_KEYS = ['matchResults', 'calendarResponses', 'awards', 'calendarEvents', 'evaluations', 'trainingSessions', 'multe'];

if (req.query?.action === 'season-reset' && req.method === 'POST') {
  if (!session.isAuthenticated || !canSeasonReset(session.role)) {
    return res.status(403).json({ success: false, message: 'Permesso negato: solo Admin, Dirigente (D-L1) e Coach L1 (C-L1)' });
  }
  if (!annataId || !isValidId(annataId)) {
    return res.status(400).json({ success: false, message: 'annataId non valido' });
  }
  // Etichetta stagione che si sta chiudendo (es. "2025-26"). Validata e usata
  // come chiave dell'archivio: deve essere leggibile e priva di caratteri strani.
  const label = String((req.body && req.body.label) || '').trim();
  if (!label || !/^[\w .\-\/]{1,40}$/.test(label)) {
    return res.status(400).json({ success: false, message: 'Etichetta stagione non valida (es. "2025-26")' });
  }
  try {
    const prefix = `annate:${annataId}`;
    const sid = session.societyId || '_default';
    // Snapshot delle categorie correnti
    const snapshot = {};
    for (const k of SEASON_KEYS) {
      snapshot[k] = (await kv.get(`${prefix}:${k}`)) || {};
    }
    // Includi anche inventario nel snapshot (archiviato per società+annata)
    snapshot['inventory'] = (await kv.get(`society:${sid}:inventory:${annataId}`)) || [];
    const archive = (await kv.get(`${prefix}:archive`)) || {};
    if (archive[label]) {
      return res.status(409).json({ success: false, message: `Esiste già un archivio "${label}". Usa un'etichetta diversa.` });
    }
    archive[label] = {
      label,
      archivedAt: new Date().toISOString(),
      data: snapshot,
    };
    await kv.set(`${prefix}:archive`, archive);
    // Azzera le categorie correnti (la nuova stagione parte pulita)
    const writes = SEASON_KEYS.map(k => kv.set(`${prefix}:${k}`, {}));
    writes.push(kv.set(`society:${sid}:inventory:${annataId}`, []));
    await Promise.all(writes);
    return res.status(200).json({ success: true, label, archivedAt: archive[label].archivedAt });
  } catch (e) {
    console.error('[season-reset]', e?.message || e);
    return res.status(500).json({ success: false, message: 'Errore reset stagione' });
  }
}

// ── CAMBIO STAGIONE: lettura archivi (sola lettura) ──────────────────────────
// ?action=season-archive            → lista archivi (label, date, conteggi)
// ?action=season-archive&label=...  → dettaglio completo di una stagione
if (req.query?.action === 'season-archive' && req.method === 'GET') {
  if (!session.isAuthenticated) {
    return res.status(401).json({ success: false, message: 'Non autorizzato' });
  }
  if (!annataId || !isValidId(annataId)) {
    return res.status(400).json({ success: false, message: 'annataId non valido' });
  }
  const RETENTION_DAYS = 365, DAY = 24 * 60 * 60 * 1000;
  const archive = (await kv.get(`annate:${annataId}:archive`)) || {};
  const wantLabel = String(req.query.label || '').trim();
  if (wantLabel) {
    const entry = archive[wantLabel];
    if (!entry) return res.status(404).json({ success: false, message: 'Archivio non trovato' });
    return res.status(200).json({ success: true, archive: entry });
  }
  // Lista sintetica: per ogni stagione, conteggi + data prevista cancellazione
  const list = Object.values(archive).map(entry => {
    const d = entry.data || {};
    const archMs = new Date(entry.archivedAt).getTime();
    const expiresAt = isNaN(archMs) ? null : new Date(archMs + RETENTION_DAYS * DAY).toISOString();
    return {
      label: entry.label,
      archivedAt: entry.archivedAt,
      expiresAt,
      counts: {
        matchResults: d.matchResults ? Object.keys(d.matchResults).length : 0,
        calendarResponses: d.calendarResponses ? Object.keys(d.calendarResponses).length : 0,
        awards: d.awards ? Object.keys(d.awards).length : 0,
        calendarEvents: d.calendarEvents ? Object.keys(d.calendarEvents).length : 0,
        evaluations: d.evaluations ? Object.keys(d.evaluations).length : 0,
        trainingSessions: d.trainingSessions ? Object.keys(d.trainingSessions).length : 0,
        multe: d.multe ? Object.values(d.multe).reduce((n, arr) => n + (Array.isArray(arr) ? arr.length : 0), 0) : 0,
      },
    };
  }).sort((a, b) => String(b.archivedAt).localeCompare(String(a.archivedAt)));
  return res.status(200).json({ success: true, archives: list });
}

// ── CAMBIO STAGIONE: ripristino selettivo da archivio (merge additivo) ──────
// Riporta nella stagione corrente le categorie scelte da un archivio esistente,
// SENZA MAI sovrascrivere: per ogni categoria, gli elementi già presenti (per
// id, o per data+atleta, o per nome+taglia) vengono saltati. L'archivio non
// viene mai modificato: resta riutilizzabile per ripristini successivi.
// Solo Admin: è un'operazione di scrittura sui dati della stagione attiva.
const RESTORE_KEYED_BY_ID = ['matchResults', 'calendarEvents', 'trainingSessions'];
const RESTORE_KEYED_BY_DATE = ['evaluations', 'calendarResponses'];
const RESTORE_CATEGORIES = [...RESTORE_KEYED_BY_ID, ...RESTORE_KEYED_BY_DATE, 'awards', 'inventory', 'multe'];

if (req.query?.action === 'season-restore' && req.method === 'POST') {
  if (!session.isAuthenticated || String(session.role).toLowerCase() !== 'admin') {
    return res.status(403).json({ success: false, message: 'Permesso negato: solo Admin può ripristinare da un archivio' });
  }
  if (!annataId || !isValidId(annataId)) {
    return res.status(400).json({ success: false, message: 'annataId non valido' });
  }
  const label = String((req.body && req.body.label) || '').trim();
  if (!label) {
    return res.status(400).json({ success: false, message: 'Etichetta archivio mancante' });
  }
  const requestedCategories = Array.isArray(req.body && req.body.categories) ? req.body.categories : [];
  const categories = requestedCategories.filter(c => RESTORE_CATEGORIES.includes(c));
  if (categories.length === 0) {
    return res.status(400).json({ success: false, message: 'Nessuna categoria valida selezionata' });
  }
  try {
    const prefix = `annate:${annataId}`;
    const archive = (await kv.get(`${prefix}:archive`)) || {};
    const entry = archive[label];
    if (!entry) {
      return res.status(404).json({ success: false, message: `Archivio "${label}" non trovato` });
    }
    const archData = entry.data || {};
    const summary = {};

    // A. Categorie keyed-by-id: copia l'elemento solo se l'id non esiste già
    for (const cat of categories) {
      if (!RESTORE_KEYED_BY_ID.includes(cat)) continue;
      const current = (await kv.get(`${prefix}:${cat}`)) || {};
      const fromArchive = archData[cat] || {};
      let added = 0, skipped = 0;
      for (const [id, val] of Object.entries(fromArchive)) {
        if (Object.prototype.hasOwnProperty.call(current, id)) { skipped++; continue; }
        current[id] = val;
        added++;
      }
      await kv.set(`${prefix}:${cat}`, current);
      summary[cat] = { added, skipped };
    }

    // B. Categorie keyed-by-data → poi per atleta: merge a livello di singolo
    // atleta dentro ogni data, mai sovrascrive un valore già presente.
    for (const cat of categories) {
      if (!RESTORE_KEYED_BY_DATE.includes(cat)) continue;
      const current = (await kv.get(`${prefix}:${cat}`)) || {};
      const fromArchive = archData[cat] || {};
      let added = 0, skipped = 0;
      for (const [date, byAthleteArchive] of Object.entries(fromArchive)) {
        if (!byAthleteArchive || typeof byAthleteArchive !== 'object') continue;
        if (!current[date]) current[date] = {};
        for (const [athleteId, val] of Object.entries(byAthleteArchive)) {
          if (Object.prototype.hasOwnProperty.call(current[date], athleteId)) { skipped++; continue; }
          current[date][athleteId] = val;
          added++;
        }
      }
      await kv.set(`${prefix}:${cat}`, current);
      summary[cat] = { added, skipped };
    }

    // C. awards: sempre keyed per data con valore ARRAY di {athleteId, reason, date, ...}.
    // Un elemento è "già presente" se stessa data + stesso athleteId + stesso reason.
    if (categories.includes('awards')) {
      const current = (await kv.get(`${prefix}:awards`)) || {};
      const fromArchive = archData.awards || {};
      let added = 0, skipped = 0;
      for (const [date, itemsArchive] of Object.entries(fromArchive)) {
        const list = Array.isArray(itemsArchive) ? itemsArchive : [itemsArchive];
        if (!Array.isArray(current[date])) current[date] = [];
        for (const item of list) {
          if (!item || typeof item !== 'object') continue;
          const exists = current[date].some(x =>
            x && String(x.athleteId) === String(item.athleteId) && String(x.reason || '') === String(item.reason || '')
          );
          if (exists) { skipped++; continue; }
          current[date].push(item);
          added++;
        }
      }
      await kv.set(`${prefix}:awards`, current);
      summary.awards = { added, skipped };
    }

    // C-bis. multe: keyed per athleteId con valore ARRAY di {id, importo, causale, data}.
    // Un elemento è "già presente" se stesso id (l'id della multa è un UUID generato al client).
    if (categories.includes('multe')) {
      const current = (await kv.get(`${prefix}:multe`)) || {};
      const fromArchive = archData.multe || {};
      let added = 0, skipped = 0;
      for (const [athleteId, itemsArchive] of Object.entries(fromArchive)) {
        const list = Array.isArray(itemsArchive) ? itemsArchive : [];
        if (!Array.isArray(current[athleteId])) current[athleteId] = [];
        for (const item of list) {
          if (!item || typeof item !== 'object') continue;
          const exists = current[athleteId].some(x => x && String(x.id) === String(item.id));
          if (exists) { skipped++; continue; }
          current[athleteId].push(item);
          added++;
        }
      }
      await kv.set(`${prefix}:multe`, current);
      summary.multe = { added, skipped };
    }

    // D. inventory: array su chiave separata society:<sid>:inventory:<annataId>.
    // Un elemento è "già presente" se stesso nome+taglia (case-insensitive, trim).
    if (categories.includes('inventory')) {
      const sid = session.societyId || '_default';
      const invKey = `society:${sid}:inventory:${annataId}`;
      let current = (await kv.get(invKey)) || [];
      if (!Array.isArray(current)) current = [];
      const fromArchive = Array.isArray(archData.inventory) ? archData.inventory : [];
      const norm = (s) => String(s || '').trim().toLowerCase();
      let added = 0, skipped = 0;
      for (const item of fromArchive) {
        if (!item || typeof item !== 'object') continue;
        const exists = current.some(x => norm(x.nome) === norm(item.nome) && norm(x.taglia) === norm(item.taglia));
        if (exists) { skipped++; continue; }
        current.push({ ...item, id: crypto.randomUUID().replace(/-/g, '').slice(0, 16) });
        added++;
      }
      await kv.set(invKey, current);
      summary.inventory = { added, skipped };
    }

    return res.status(200).json({ success: true, summary });
  } catch (e) {
    console.error('[season-restore]', e?.message || e);
    return res.status(500).json({ success: false, message: 'Errore ripristino archivio' });
  }
}

// ── WIPE SEASON: cancellazione mirata di UNA categoria per UNA stagione
// calcistica passata (Ago-Lug), dentro l'annata-squadra attiva. Non tocca
// altre stagioni nella stessa chiave, né altre categorie, né altre annate.
// Solo Admin. La stagione corrente non è mai cancellabile da qui. ─────────
const WIPE_SEASON_CATEGORIES = ['matchResults', 'evaluations'];
if (req.query?.action === 'wipe-season' && req.method === 'POST') {
  if (!session.isAuthenticated || String(session.role).toLowerCase() !== 'admin') {
    return res.status(403).json({ success: false, message: 'Permesso negato: solo Admin può cancellare dati di una stagione' });
  }
  const category = String((req.body && req.body.category) || '').trim();
  if (!WIPE_SEASON_CATEGORIES.includes(category)) {
    return res.status(400).json({ success: false, message: 'Categoria non valida' });
  }
  const seasonKey = String((req.body && req.body.seasonKey) || '').trim();
  if (!isValidSeasonKey(seasonKey)) {
    return res.status(400).json({ success: false, message: 'Stagione non valida' });
  }
  if (seasonKey === currentSeasonKey()) {
    return res.status(400).json({ success: false, message: 'Non puoi cancellare la stagione corrente' });
  }
  if (!annataId || !isValidId(annataId)) {
    return res.status(400).json({ success: false, message: 'Annata non valida' });
  }
  try {
    const key = `annate:${annataId}:${category}`;
    const current = (await kv.get(key)) || {};
    let deletedCount = 0;
    let updated;
    if (category === 'matchResults') {
      updated = {};
      for (const [id, match] of Object.entries(current)) {
        if (seasonOfDate(match?.date) === seasonKey) {
          deletedCount++;
        } else {
          updated[id] = match;
        }
      }
    } else {
      updated = {};
      for (const [dateKey, byAthlete] of Object.entries(current)) {
        if (seasonOfDate(dateKey) === seasonKey) {
          deletedCount += Object.keys(byAthlete || {}).length;
        } else {
          updated[dateKey] = byAthlete;
        }
      }
    }
    await kv.set(key, updated);
    try {
      const logKey = 'audit:wipe-season-log';
      const log = (await kv.get(logKey)) || [];
      log.push({
        date: new Date().toISOString().split('T')[0],
        annataId, category, seasonKey, deletedCount,
        admin: session.username, societyId: session.societyId || null
      });
      await kv.set(logKey, log.slice(-500));
    } catch (e) { /* non bloccante */ }
    return res.status(200).json({ success: true, deletedCount });
  } catch (e) {
    console.error('[wipe-season]', e?.message || e);
    return res.status(500).json({ success: false, message: 'Errore durante la cancellazione' });
  }
}

// ── PASSWORD INDIVIDUAL: cambio sicuro (verifica vecchia lato server) ────────
// Per cambiare serve conoscere la password ATTUALE: il server la verifica e solo
// allora salva la nuova. La password attuale non viene MAI restituita al client
// da questo endpoint. Solo admin autenticato.
if (req.query?.action === 'change-individual-pwd' && req.method === 'POST') {
  if (!session.isAuthenticated || String(session.role).toLowerCase() !== 'admin') {
    return res.status(403).json({ success: false, message: 'Permesso negato' });
  }
  if (!annataId || !isValidId(annataId)) {
    return res.status(400).json({ success: false, message: 'annataId non valido' });
  }
  const oldPassword = String((req.body && req.body.oldPassword) || '');
  const newPassword = String((req.body && req.body.newPassword) || '').trim();
  if (!newPassword) {
    return res.status(400).json({ success: false, message: 'Nuova password mancante' });
  }
  if (newPassword.length < 4) {
    return res.status(400).json({ success: false, message: 'La nuova password deve avere almeno 4 caratteri' });
  }
  // Password attuale: quella salvata, o '1234' di default se mai impostata.
  const current = (await kv.get(`annate:${annataId}:individualPassword`)) || '1234';
  if (oldPassword !== current) {
    return res.status(401).json({ success: false, message: 'Password attuale errata' });
  }
  await kv.set(`annate:${annataId}:individualPassword`, newPassword);
  return res.status(200).json({ success: true });
}

// ── PUSH: send ─────────────────────────────────────────────────────────────
if (req.query?.action === 'push-send' && req.method === 'POST') {
  if (!session.isAuthenticated) {
    return res.status(401).json({ success: false, message: 'Non autorizzato' });
  }
  const { title, body, url, annataId: sendAnnataId } = req.body || {};
  const aid = sendAnnataId || annataId;
  if (!aid) return res.status(400).json({ success: false, message: 'annataId mancante' });
  if (!isValidId(aid)) return res.status(400).json({ success: false, message: 'annataId non valido' });

  // Una notifica con titolo e testo liberi arriva sui telefoni dei genitori:
  // la può inviare solo chi può anche scrivere ciò che la genera (comunicati,
  // sondaggi, eventi, convocazioni). Prima bastava essere loggati, anche con
  // un profilo in sola lettura (direttivo compreso: nell'app principale è in
  // sola visualizzazione dal 2026-11-11).
  if (!canWrite(session.role)) {
    return res.status(403).json({ success: false, message: 'Permesso negato: il tuo profilo non può inviare notifiche' });
  }
  // L'annata può arrivare dal corpo della richiesta, che il controllo generale
  // (basato sull'header X-Annata-Id) non vede: va verificata anche qui.
  if (!(await puoUsareAnnata(kv, session, aid))) {
    return res.status(403).json({ success: false, message: 'Accesso negato: annata non assegnata a questo utente' });
  }

  // ISOLAMENTO SOCIETÀ: si possono inviare push SOLO ai subscriber di un'annata
  // della PROPRIA società. Senza questo controllo un utente di una società poteva
  // inviare notifiche (con titolo/testo/URL liberi) ai genitori di un'altra società
  // — vettore di phishing verso contatti di minori. Il societyId viene dalla
  // sessione (server-side), mai dagli header falsificabili.
  const _pushAnnate = (await kv.get('annate:list')) || [];
  const _pushMeta = _pushAnnate.find(a => String(a.id) === String(aid));
  if (_pushMeta) {
    const annSoc = _pushMeta.societyId || null;
    const userSoc = session.societyId || null;
    if (annSoc !== userSoc) {
      return res.status(403).json({ success: false, message: 'Non puoi inviare notifiche a un\'annata di un\'altra società' });
    }
  }
  // Annata non in annate:list (orfana): nessun dato cross-società da proteggere → consentita.

  const subs = (await kv.get(`push:annata:${aid}:subs`)) || [];
  if (subs.length === 0) return res.status(200).json({ success: true, sent: 0 });
  const { default: webpush } = await import('web-push');
  webpush.setVapidDetails(
    `mailto:${process.env.VAPID_EMAIL || 'admin@gosport.app'}`,
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
  // URL della notifica: accetta SOLO percorsi relativi interni (iniziano con "/"
  // ma non "//", che sarebbe protocol-relative verso un host esterno). Impedisce
  // di far aprire alle famiglie un link esterno arbitrario tramite la notifica.
  const rawUrl = String(url || '/');
  const safeUrl = (/^\/(?!\/)/.test(rawUrl)) ? rawUrl.slice(0, 300) : '/';
  // Titolo e testo: cap di lunghezza (il contenuto è testo, non HTML, quindi non
  // c'è rischio XSS; il limite evita solo payload abnormi).
  const safeTitle = String(title || 'Sport Monitoring').slice(0, 120);
  const safeBody  = String(body || '').slice(0, 300);
  const payload = JSON.stringify({ title: safeTitle, body: safeBody, url: safeUrl });
  const results = await Promise.allSettled(subs.map(s => webpush.sendNotification(s, payload)));
  const valid = subs.filter((_, i) => !(results[i].status === 'rejected' && results[i].reason?.statusCode === 410));
  if (valid.length !== subs.length) await kv.set(`push:annata:${aid}:subs`, valid);
  return res.status(200).json({ success: true, sent: results.filter(r => r.status === 'fulfilled').length });
}

// ── PUSH: cron reminder (chiamato da Vercel Cron ogni mattina) ─────────────
if (req.query?.action === 'cron-remind' && req.method === 'GET') {
  // S7: CRON_SECRET obbligatorio — niente più default hardcoded debole.
  // Se manca l'env var, l'endpoint è disabilitato (fail-closed) invece di
  // accettare un secret prevedibile.
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    console.error('[cron-remind] CRON_SECRET non configurato — endpoint disabilitato');
    return res.status(503).json({ success: false, message: 'Cron non configurato' });
  }
  // S8: il secret si accetta SOLO dall'header Authorization (canale usato da
  // Vercel Cron). Niente più ?token= in query string, che finirebbe nei log
  // di accesso / cronologia URL.
  const authOk = req.headers['authorization'] === `Bearer ${secret}`;
  if (!authOk) {
    return res.status(401).json({ success: false, message: 'Non autorizzato' });
  }
  const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1);
  const tomorrowStr = tomorrow.toISOString().split('T')[0];
  let totalSent = 0;
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    const annateList = (await kv.get('push:annate')) || [];
    const { default: webpush } = await import('web-push');
    webpush.setVapidDetails(
      `mailto:${process.env.VAPID_EMAIL || 'admin@gosport.app'}`,
      process.env.VAPID_PUBLIC_KEY,
      process.env.VAPID_PRIVATE_KEY
    );
    for (const aid of annateList) {
      const subs = (await kv.get(`push:annata:${aid}:subs`)) || [];
      if (!subs.length) continue;
      const ts = (await kv.get(`annate:${aid}:trainingSessions`)) || {};
      const sessionsTomorrow = ts[tomorrowStr] || [];
      if (!sessionsTomorrow.length) continue;
      const session0 = sessionsTomorrow[0];
      const payload = JSON.stringify({
        title: '📅 Promemoria Sport Monitoring',
        body: `Domani: ${session0.title || 'Sessione'}${session0.time ? ' ore ' + session0.time : ''}${session0.location ? ' @ ' + session0.location : ''}`,
        url: '/'
      });
      const results = await Promise.allSettled(subs.map(s => webpush.sendNotification(s, payload)));
      const valid = subs.filter((_, i) => !(results[i].status === 'rejected' && results[i].reason?.statusCode === 410));
      if (valid.length !== subs.length) await kv.set(`push:annata:${aid}:subs`, valid);
      totalSent += results.filter(r => r.status === 'fulfilled').length;
    }
  }
  // ── Email alerts: scadenza visita medica e tessera ──────────────────────
  try {
    const { createTransport } = await import('nodemailer');
    const transporter = createTransport({
      service: 'gmail',
      auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_PASS }
    });
    const todayStr = new Date().toISOString().split('T')[0];
    const today0 = new Date(todayStr + 'T00:00:00Z');

    const allLicenseKeys = await kv.smembers('licenze:index');
    const allAnnate = (await kv.get('annate:list')) || [];
    let emailsSent = 0;

    for (const licKey of (allLicenseKeys || [])) {
      const lic = await kv.get(`licenze:${licKey}`);
      if (!lic || !lic.active || lic.plan !== 'platinum' || !lic.emailAlertsEnabled) continue;
      if (lic.expiry < todayStr) continue;

      const settings = (await kv.get(`society:${lic.societyId}:alertSettings`)) || { visitaDays: 60, tesseraDays: 15 };
      const societyAnnate = allAnnate.filter(a => a.societyId === lic.societyId);

      const visitaAlert = new Date(today0); visitaAlert.setUTCDate(visitaAlert.getUTCDate() + Number(settings.visitaDays || 60));
      const tesseraAlert = new Date(today0); tesseraAlert.setUTCDate(tesseraAlert.getUTCDate() + Number(settings.tesseraDays || 15));
      const visitaAlertStr  = visitaAlert.toISOString().split('T')[0];
      const tesseraAlertStr = tesseraAlert.toISOString().split('T')[0];

      for (const annata of societyAnnate) {
        const athletes = (await kv.get(`annate:${annata.id}:athletes`)) || [];
        for (const athlete of athletes) {
          if (athlete.isGuest) continue;

          const fmtDate = iso => new Date(iso + 'T00:00:00').toLocaleDateString('it-IT', { day:'2-digit', month:'long', year:'numeric' });
          const visitaDue  = athlete.scadenzaVisita === visitaAlertStr;
          const tesseraDue = athlete.scadenzaTessera === tesseraAlertStr;

          // ── Email (richiede almeno un indirizzo) ────────────────────────
          const emails = [];
          if (athlete.email) emails.push(athlete.email);
          if (athlete.parents?.parent1?.email) emails.push(athlete.parents.parent1.email);
          if (athlete.parents?.parent2?.email && athlete.parents.parent2.email !== athlete.parents?.parent1?.email) emails.push(athlete.parents.parent2.email);
          if (!emails.length) continue;

          if (visitaDue) {
            try {
              await transporter.sendMail({
                from: `"Sport Monitoring" <${process.env.GMAIL_USER}>`,
                to: emails.join(','),
                subject: `⚕️ Scadenza Visita Medica — ${athlete.name}`,
                html: emailTemplate({ athleteName: athlete.name, societyName: lic.societyName, tipo: 'Visita Medica', scadenza: fmtDate(athlete.scadenzaVisita), giorni: settings.visitaDays || 60 })
              });
              emailsSent++;
            } catch(e) { console.error('[cron-email] Errore visita:', e.message); }
          }
          if (tesseraDue) {
            try {
              await transporter.sendMail({
                from: `"Sport Monitoring" <${process.env.GMAIL_USER}>`,
                to: emails.join(','),
                subject: `🎫 Scadenza Tessera Sportiva — ${athlete.name}`,
                html: emailTemplate({ athleteName: athlete.name, societyName: lic.societyName, tipo: 'Tessera Sportiva', scadenza: fmtDate(athlete.scadenzaTessera), giorni: settings.tesseraDays || 15 })
              });
              emailsSent++;
            } catch(e) { console.error('[cron-email] Errore tessera:', e.message); }
          }
        }
      }
    }
    totalSent += emailsSent;
  } catch(emailErr) {
    console.error('❌ Errore email alerts:', emailErr.message);
  }

  // ── DEMO GRATUITA: promemoria scadenza + blocco + oblio dopo 30gg di grazia
  // + purge dei pending mai confermati (>48h) ─────────────────────────────
  // NOTA: qui NON possiamo riusare il `transporter` del blocco email-alerts
  // sopra: è dichiarato con `const` dentro quel `try { }` ed esce di scope
  // alla sua chiusura (stesso motivo per cui il blocco R3 sotto ne crea uno
  // suo, `transR3`). Ne creiamo uno dedicato, stesso pattern.
  let demoProcessed = 0;
  try {
    const { createTransport: ctDemo } = await import('nodemailer');
    const transporter = ctDemo({
      service: 'gmail',
      auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_PASS }
    });

    // purgeDemoSociety è definita a livello di modulo (sopra, subito dopo
    // la creazione del client kv) per essere riusabile anche dal reset
    // manuale superadmin — qui il cron la richiama sempre con
    // releaseAntiAbuse di default (false), comportamento invariato.

    const demoKeys = await kv.smembers('licenze:index');
    const nowMs = Date.now();
    for (const licKey of (demoKeys || [])) {
      const lic = await kv.get(`licenze:${licKey}`);
      if (!lic || lic.plan !== 'demo') continue;

      // ── Pending mai confermato (nessun demoExpiresAt): dopo 48h dalla
      // creazione, la società/annata/utente creati da demo-signup restano
      // orfani per sempre se l'utente non conferma mai via email — vanno
      // ripuliti qui (stessa purge, promessa nel commento di demo-signup).
      if (lic.demoStatus === 'pending') {
        const createdMs = lic.createdAt ? new Date(lic.createdAt).getTime() : NaN;
        if (!isNaN(createdMs) && (nowMs - createdMs) >= 48 * 60 * 60 * 1000) {
          try {
            await purgeDemoSociety(lic, licKey);
            demoProcessed++;
          } catch (e) { console.error('[cron-remind] errore purge pending demo (licKey=' + licKey + ', societyId=' + (lic?.societyId || '?') + ', societyName=' + (lic?.societyName || '?') + '):', e?.message || e); }
        }
        continue;
      }

      if (!lic.demoExpiresAt) continue;

      const expiresMs = new Date(lic.demoExpiresAt).getTime();
      const msLeft = expiresMs - nowMs;
      const daysLeft = Math.ceil(msLeft / (24 * 60 * 60 * 1000));

      // Promemoria 7gg / 2gg (solo se ancora attiva) — soglie dimezzate rispetto
      // alle originali 15gg/3gg quando la demo è passata da 90 a 15 giorni totali:
      // con la durata breve, la soglia a metà prova cade a 7gg residui.
      if (lic.demoStatus === 'active') {
        if (daysLeft <= 7 && daysLeft > 2 && !lic.demoReminder7Sent) {
          await transporter.sendMail({
            from: process.env.GMAIL_USER, to: lic.email,
            subject: '⏳ La tua prova gratuita sta per scadere',
            html: `<p>Ciao,</p><p>La tua prova gratuita di Sport Monitoring per <strong>${lic.societyName}</strong> scade tra ${daysLeft} giorni. Contattaci per continuare a usarla senza interruzioni.</p>`
          });
          lic.demoReminder7Sent = true;
          await kv.set(`licenze:${licKey}`, lic);
          demoProcessed++;
        } else if (daysLeft <= 2 && daysLeft >= 0 && !lic.demoReminder2Sent) {
          await transporter.sendMail({
            from: process.env.GMAIL_USER, to: lic.email,
            subject: '🚨 Ultimi giorni di prova gratuita',
            html: `<p>Ciao,</p><p>La tua prova gratuita per <strong>${lic.societyName}</strong> scade tra ${daysLeft} giorni. Contattaci subito per non perdere i tuoi dati.</p>`
          });
          lic.demoReminder2Sent = true;
          await kv.set(`licenze:${licKey}`, lic);
          demoProcessed++;
        }
      }

      // Scadenza: passa a 'expired' (blocco login gestito in auth/login.js)
      if (lic.demoStatus === 'active' && msLeft <= 0) {
        lic.demoStatus = 'expired';
        await kv.set(`licenze:${licKey}`, lic);
        demoProcessed++;
      }

      // Fine periodo di grazia (30gg dopo la scadenza): purge completo
      const graceMs = expiresMs + 30 * 24 * 60 * 60 * 1000;
      if (lic.demoStatus === 'expired' && nowMs >= graceMs) {
        try {
          await purgeDemoSociety(lic, licKey);
          demoProcessed++;
        } catch (e) { console.error('[cron-remind] errore purge expired demo (licKey=' + licKey + ', societyId=' + (lic?.societyId || '?') + ', societyName=' + (lic?.societyName || '?') + '):', e?.message || e); }
      }
    }
  } catch (e) {
    console.error('[cron-remind] errore ciclo vita demo:', e?.message || e);
  }

  // ── R3: gestione link certificato medico (dato sanitario minore) ─────────
  // Il genitore carica il link Drive del certificato (athleteDocs[id].certificato).
  // Per limitare l'esposizione: dopo 60gg dall'upload il LINK viene RIMOSSO
  // (resta uploadedAt/nota → "consegnato il [data], link rimosso"). Qualche
  // giorno prima parte un promemoria alla società per scaricarlo in tempo.
  try {
    const REMOVE_DAYS = 60;          // dopo quanti giorni si azzera il link
    const REMIND_DAYS_BEFORE = 7;    // promemoria N giorni prima della rimozione
    const nowMs = Date.now();
    const DAY = 24 * 60 * 60 * 1000;

    const { createTransport: ctR3 } = await import('nodemailer');
    const transR3 = ctR3({ service: 'gmail', auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_PASS } });

    const licKeysR3 = await kv.smembers('licenze:index');
    const annateR3 = (await kv.get('annate:list')) || [];

    for (const licKey of (licKeysR3 || [])) {
      const lic = await kv.get(`licenze:${licKey}`);
      if (!lic || !lic.active) continue;
      const socAnnate = annateR3.filter(a => a.societyId === lic.societyId);
      const inScadenza = []; // certificati il cui link sta per essere rimosso

      for (const annata of socAnnate) {
        const docsKey = `annate:${annata.id}:athleteDocs`;
        const allDocs = await kv.get(docsKey);
        if (!allDocs || typeof allDocs !== 'object') continue;
        let dirty = false;

        for (const aid of Object.keys(allDocs)) {
          const cert = allDocs[aid] && allDocs[aid].certificato;
          if (!cert || !cert.url || !cert.uploadedAt) continue;
          const ageMs = nowMs - new Date(cert.uploadedAt).getTime();
          if (isNaN(ageMs)) continue;
          const ageDays = ageMs / DAY;

          if (ageDays >= REMOVE_DAYS) {
            // Rimuove SOLO il link, conserva la prova di consegna.
            cert.url = '';
            cert.linkRemovedAt = new Date().toISOString();
            dirty = true;
          } else if (ageDays >= (REMOVE_DAYS - REMIND_DAYS_BEFORE) && !cert.remindSent) {
            // Promemoria una sola volta (flag remindSent).
            const giorniRimasti = Math.max(1, Math.ceil(REMOVE_DAYS - ageDays));
            inScadenza.push({ aid, giorni: giorniRimasti });
            cert.remindSent = true;
            dirty = true;
          }
        }
        if (dirty) { try { await kv.set(docsKey, allDocs); } catch(e) { console.error('[cron-r3] save athleteDocs:', e.message); } }
      }

      // Un solo promemoria raggruppato per società (se ci sono certificati in scadenza).
      if (inScadenza.length && lic.email) {
        try {
          await transR3.sendMail({
            from: `"Sport Monitoring" <${process.env.GMAIL_USER}>`,
            to: lic.email,
            subject: `📄 Certificati medici da scaricare (${inScadenza.length})`,
            html: `<!DOCTYPE html><html><body style="font-family:sans-serif;background:#f1f5f9;padding:24px;">
<div style="max-width:480px;margin:0 auto;background:#fff;border-radius:12px;padding:28px;box-shadow:0 2px 8px rgba(0,0,0,0.08);">
  <div style="text-align:center;margin-bottom:16px;"><span style="font-size:2rem;">⚽</span>
  <h2 style="margin:8px 0 4px;color:#0f172a;font-size:1.15rem;">Sport Monitoring</h2>
  <div style="color:#64748b;font-size:0.85rem;">${lic.societyName || ''}</div></div>
  <hr style="border:none;border-top:1px solid #e2e8f0;margin:14px 0;">
  <p style="color:#1e293b;">Ci sono <strong>${inScadenza.length} certificati medici</strong> il cui link di download verrà <strong>rimosso a breve</strong> (per tutela dei dati sanitari dei minori).</p>
  <p style="color:#374151;font-size:0.9rem;">Accedi all'app e <strong>scarica i certificati</strong> ancora disponibili prima della rimozione del link.</p>
  <div style="background:#fff7ed;border:1.5px solid #fed7aa;border-radius:10px;padding:12px 16px;margin:16px 0;color:#92400e;font-size:0.85rem;">Dopo la rimozione resterà solo la data di consegna; per un nuovo download dovrai richiedere il link al genitore.</div>
  <hr style="border:none;border-top:1px solid #e2e8f0;margin:16px 0;">
  <p style="color:#94a3b8;font-size:0.72rem;text-align:center;">Messaggio automatico da Sport Monitoring. Non rispondere.</p>
</div></body></html>`
          });
        } catch(e) { console.error('[cron-r3] email promemoria:', e.message); }
      }
    }
  } catch(r3Err) {
    console.error('❌ Errore R3 certificati:', r3Err.message);
  }

  // ── R2: auto-oblio atleti archiviati (GDPR art. 17 — limitazione conservazione)
  // Un atleta archiviato (archived:true + archivedAt) viene CANCELLATO in modo
  // completo dopo RETENTION_DAYS dall'archiviazione. I backup giornalieri si
  // auto-smaltiscono con la rotazione già attiva → entro pochi giorni il dato
  // sparisce anche da lì. Viene registrata una riga di log SENZA dati personali.
  try {
    const RETENTION_DAYS = 365;        // 12 mesi: copre la stagione + margine
    const nowMsRet = Date.now();
    const DAY_RET = 24 * 60 * 60 * 1000;
    const annateRet = (await kv.get('annate:list')) || [];

    for (const annata of annateRet) {
      const prefix = `annate:${annata.id}`;
      const athletesRet = (await kv.get(`${prefix}:athletes`)) || [];
      const daCancellare = athletesRet.filter(a =>
        a && a.archived && a.archivedAt &&
        !isNaN(new Date(a.archivedAt).getTime()) &&
        (nowMsRet - new Date(a.archivedAt).getTime()) >= RETENTION_DAYS * DAY_RET
      );
      let purged = 0;
      for (const a of daCancellare) {
        try {
          if (await purgeAthlete(prefix, a.id)) purged++;
        } catch(e) { console.error('[cron-retention] purge:', e.message); }
      }
      if (purged) {
        await logRetentionPurge(annata.id, purged);
        console.log(`🗑️ [retention] annata ${annata.id}: ${purged} atleti cancellati (>${RETENTION_DAYS}gg in archivio)`);
      }
    }
  } catch(retErr) {
    console.error('❌ Errore R2 retention:', retErr.message);
  }

  // ── CAMBIO STAGIONE: retention archivi (preavviso 15gg + cancellazione 365gg)
  // Ogni archivio di stagione (annate:<id>:archive[<label>]) vive 1 anno dalla
  // sua data di archiviazione. A 15 giorni dalla scadenza manda UNA push di
  // preavviso (flag preavvisoInviato); a scadenza cancella l'archivio, manda una
  // push di conferma e registra il log GDPR (senza dati personali). Entrambe le
  // notifiche citano stagione + annata + cosa contiene → autoesplicative.
  try {
    if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
      const ARCH_RETENTION_DAYS = 365;
      const PREAVVISO_DAYS = 15;
      const DAY_ARCH = 24 * 60 * 60 * 1000;
      const nowMsArch = Date.now();
      const annateListArch = (await kv.get('annate:list')) || [];
      const { default: webpushA } = await import('web-push');
      webpushA.setVapidDetails(
        `mailto:${process.env.VAPID_EMAIL || 'admin@gosport.app'}`,
        process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY
      );

      const sendArchPush = async (aid, title, body) => {
        const subs = (await kv.get(`push:annata:${aid}:subs`)) || [];
        if (!subs.length) return 0;
        const payload = JSON.stringify({ title, body, url: '/' });
        const r = await Promise.allSettled(subs.map(s => webpushA.sendNotification(s, payload)));
        const valid = subs.filter((_, i) => !(r[i].status === 'rejected' && r[i].reason?.statusCode === 410));
        if (valid.length !== subs.length) await kv.set(`push:annata:${aid}:subs`, valid);
        return r.filter(x => x.status === 'fulfilled').length;
      };

      for (const annata of annateListArch) {
        const aid = annata.id;
        const nomeAnnata = annata.nome || annata.label || annata.name || `annata ${aid}`;
        const archive = (await kv.get(`annate:${aid}:archive`)) || {};
        let dirty = false;

        for (const label of Object.keys(archive)) {
          const entry = archive[label];
          const archMs = entry && entry.archivedAt ? new Date(entry.archivedAt).getTime() : NaN;
          if (isNaN(archMs)) continue;
          const ageMs = nowMsArch - archMs;
          const expireMs = ARCH_RETENTION_DAYS * DAY_ARCH;

          // 1) SCADUTO → cancella + push conferma + log GDPR
          if (ageMs >= expireMs) {
            delete archive[label];
            dirty = true;
            totalSent += await sendArchPush(aid,
              '🗂️ Archivio stagione eliminato',
              `La stagione ${label} (${nomeAnnata}) è stata cancellata automaticamente: era in archivio da oltre 1 anno (conservazione GDPR scaduta). Rimossi: risultati partite, presenze, hall of fame e calendario.`
            );
            await logRetentionPurge(aid, 1, { kind: 'season', label });
            console.log(`🗑️ [retention-archivio] annata ${aid}: archivio "${label}" cancellato (>${ARCH_RETENTION_DAYS}gg)`);
            continue;
          }

          // 2) IN SCADENZA tra <=15gg → push preavviso UNA volta sola
          const giorniRimasti = Math.ceil((expireMs - ageMs) / DAY_ARCH);
          if (giorniRimasti <= PREAVVISO_DAYS && !entry.preavvisoInviato) {
            totalSent += await sendArchPush(aid,
              '⏳ Archivio stagione in scadenza',
              `La stagione ${label} (${nomeAnnata}) sarà cancellata tra ${giorniRimasti} ${giorniRimasti === 1 ? 'giorno' : 'giorni'}. Contiene risultati partite, presenze, hall of fame e calendario. Se vuoi conservarla, aprila in "Stagioni passate" e scarica il backup prima di quella data.`
            );
            entry.preavvisoInviato = true;
            dirty = true;
            console.log(`⏳ [retention-archivio] annata ${aid}: preavviso archivio "${label}" (${giorniRimasti}gg)`);
          }
        }

        if (dirty) await kv.set(`annate:${aid}:archive`, archive);
      }
    }
  } catch(archErr) {
    console.error('❌ Errore retention archivi stagione:', archErr.message);
  }

  // ── Sollecito nell'ULTIMO GIORNO UTILE per segnalare l'assenza (partite) ──
  // Il genitore non può più cambiare la risposta quando mancano meno di 72 ore
  // all'evento. Il client (isWithin72Hours) misura le 72 ore dalla MEZZANOTTE
  // UTC del giorno dell'evento, senza l'ora: la scadenza è quindi
  //   giorno evento 00:00 UTC − 72h   (domenica → giovedì 00:00 UTC).
  // Il cron gira ogni giorno alle 6:00 UTC: si manda quando alla scadenza
  // mancano tra 0 e 24 ore, cioè la mattina dell'ultimo giorno utile (per una
  // partita di domenica: mercoledì). Una sola volta per partita.
  //
  // PRIMA: l'avviso partiva tra 72 e 48 ore prima della gara e diceva
  // "segnala subito eventuali assenze", ma a quel punto il genitore era già
  // bloccato.
  //
  // A chi va:
  //  - dispositivi legati a un atleta (iscritti dal link del genitore): solo se
  //    almeno uno dei loro atleti NON ha ancora una risposta per quella data;
  //  - dispositivi non legati (staff, bacheca, iscrizioni vecchie): testo
  //    generico come prima, perché non si sa chi siano.
  // Il testo non contiene nomi: l'athleteId lo dichiara il telefono senza login.
  try {
    if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
      const MATCH_TYPES = ['Partita', 'Campionato', 'Torneo', 'Finale', 'Semifinale'];
      const nowMs = Date.now();
      const H24 = 24 * 60 * 60 * 1000, H72 = 72 * 60 * 60 * 1000;
      const { default: wp } = await import('web-push');
      wp.setVapidDetails(`mailto:${process.env.VAPID_EMAIL || 'admin@gosport.app'}`, process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);

      const annateList2 = (await kv.get('push:annate')) || [];
      for (const aid of annateList2) {
        const subs = (await kv.get(`push:annata:${aid}:subs`)) || [];
        if (!subs.length) continue;
        const events = (await kv.get(`annate:${aid}:calendarEvents`)) || {};
        let responses = null; // letto solo se serve
        const gone = new Set(); // endpoint scaduti (410)
        for (const [dateStr, ev] of Object.entries(events)) {
          if (!ev || !MATCH_TYPES.includes(ev.type)) continue;
          if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) continue;
          const deadlineMs = Date.parse(dateStr + 'T00:00:00Z') - H72;
          const delta = deadlineMs - nowMs;
          if (!(delta > 0 && delta <= H24)) continue;
          if (!responses) responses = (await kv.get(`annate:${aid}:calendarResponses`)) || {};
          const dayResp = responses[dateStr] || {};
          const giorno = new Date(dateStr + 'T12:00:00Z').toLocaleDateString('it-IT', { weekday:'long', day:'numeric', month:'long', timeZone:'Europe/Rome' });
          const evento = `${ev.type}${ev.note ? ' ' + ev.note : ''} di ${giorno}`.slice(0, 160);
          const payloadMirato = JSON.stringify({
            title: '⏰ Manca la tua risposta',
            body: `${evento}: oggi è l'ultimo giorno per segnalare un'assenza. Da domani non sarà più possibile.`,
            url: '/calendario.html'
          });
          const payloadGenerico = JSON.stringify({
            title: '⏰ Ultimo giorno per le assenze',
            body: `${evento}: oggi è l'ultimo giorno per segnalare un'assenza.`,
            url: '/calendario.html'
          });
          const targets = [];
          for (const s of subs) {
            if (gone.has(s.endpoint)) continue;
            const ids = Array.isArray(s.athleteIds) ? s.athleteIds : [];
            if (!ids.length) { targets.push([s, payloadGenerico]); continue; }
            if (ids.some(id => !dayResp[id])) targets.push([s, payloadMirato]);
          }
          const r = await Promise.allSettled(targets.map(([s, p]) => wp.sendNotification(s, p)));
          r.forEach((x, i) => { if (x.status === 'rejected' && x.reason?.statusCode === 410) gone.add(targets[i][0].endpoint); });
          totalSent += r.filter(x => x.status === 'fulfilled').length;
        }
        if (gone.size) {
          // Si rilegge la lista: nel frattempo può essersi iscritto qualcuno.
          const fresh = (await kv.get(`push:annata:${aid}:subs`)) || [];
          await kv.set(`push:annata:${aid}:subs`, fresh.filter(s => !gone.has(s.endpoint)));
        }
      }
    }
  } catch(matchErr) {
    console.error('❌ Errore sollecito assenze partita:', matchErr.message);
  }

  return res.status(200).json({ success: true, totalSent, demoProcessed });
}

// ── PRESENCE-REMIND: promemoria settimanale "segnala le assenze" ───────────
// Chiamato dai cron del LUNEDÌ (slot=morning 07:00 UTC, slot=evening 18:00 UTC).
// Manda una push a tutta l'annata SOLO se ci sono eventi nella settimana
// corrente (lun-dom). Mattina = gentile, sera = insistente. Spinge i genitori
// a segnalare le assenze prima che il coach prepari le convocazioni.
if (req.query?.action === 'cron-presence-remind' && req.method === 'GET') {
  const secret = process.env.CRON_SECRET;
  if (!secret) return res.status(503).json({ success: false, message: 'Cron non configurato' });
  if (req.headers['authorization'] !== `Bearer ${secret}`) {
    return res.status(401).json({ success: false, message: 'Non autorizzato' });
  }

  const slot = req.query.slot === 'evening' ? 'evening' : 'morning';

  // Finestra settimana corrente (lun-dom) in date ISO YYYY-MM-DD.
  const now = new Date();
  const dow = now.getUTCDay();            // 0=dom..6=sab
  const daysSinceMon = (dow + 6) % 7;     // lun=0
  const monday = new Date(now); monday.setUTCDate(now.getUTCDate() - daysSinceMon);
  const weekDates = new Set();
  for (let i = 0; i < 7; i++) {
    const d = new Date(monday); d.setUTCDate(monday.getUTCDate() + i);
    weekDates.add(d.toISOString().split('T')[0]);
  }

  let totalSent = 0, annateNotified = 0;
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    const { default: webpush } = await import('web-push');
    webpush.setVapidDetails(
      `mailto:${process.env.VAPID_EMAIL || 'admin@gosport.app'}`,
      process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY
    );

    const payload = JSON.stringify(slot === 'evening'
      ? { title: '⚠️ ULTIMO PROMEMORIA della settimana', body: 'Hai segnalato le assenze? Gli allenatori stanno preparando le convocazioni.', url: '/calendario.html' }
      : { title: '📅 Nuova settimana!', body: 'Controlla gli impegni e segnala eventuali assenze ad allenamenti e partite.', url: '/calendario.html' }
    );

    const annateList = (await kv.get('push:annate')) || [];
    for (const aid of annateList) {
      const subs = (await kv.get(`push:annata:${aid}:subs`)) || [];
      if (!subs.length) continue;
      // SOLO se ci sono eventi in questa settimana per l'annata.
      const events = (await kv.get(`annate:${aid}:calendarEvents`)) || {};
      const hasEventThisWeek = Object.keys(events).some(dateStr => weekDates.has(dateStr));
      if (!hasEventThisWeek) continue;

      const results = await Promise.allSettled(subs.map(s => webpush.sendNotification(s, payload)));
      const valid = subs.filter((_, i) => !(results[i].status === 'rejected' && results[i].reason?.statusCode === 410));
      if (valid.length !== subs.length) await kv.set(`push:annata:${aid}:subs`, valid);
      totalSent += results.filter(r => r.status === 'fulfilled').length;
      annateNotified++;
    }
  }
  console.log(`✅ cron-presence-remind (${slot}): ${totalSent} push a ${annateNotified} annate`);
  return res.status(200).json({ success: true, slot, totalSent, annateNotified });
}

function emailTemplate({ athleteName, societyName, tipo, scadenza, giorni }) {
  return `<!DOCTYPE html><html><body style="font-family:sans-serif;background:#f1f5f9;padding:24px;">
<div style="max-width:480px;margin:0 auto;background:#fff;border-radius:12px;padding:28px;box-shadow:0 2px 8px rgba(0,0,0,0.08);">
  <div style="text-align:center;margin-bottom:20px;">
    <span style="font-size:2.2rem;">⚽</span>
    <h2 style="margin:8px 0 4px;color:#0f172a;font-size:1.2rem;">Sport Monitoring</h2>
    <div style="color:#64748b;font-size:0.85rem;">${societyName}</div>
  </div>
  <hr style="border:none;border-top:1px solid #e2e8f0;margin:16px 0;">
  <p style="color:#1e293b;font-size:1rem;">Gentile genitore / atleta,</p>
  <p style="color:#374151;">ti informiamo che la <strong>${tipo}</strong> di <strong>${athleteName}</strong> è in scadenza tra <strong>${giorni} giorni</strong>.</p>
  <div style="background:#fff7ed;border:1.5px solid #fed7aa;border-radius:10px;padding:14px 18px;margin:20px 0;text-align:center;">
    <div style="font-size:0.8rem;color:#92400e;text-transform:uppercase;letter-spacing:0.05em;">Data scadenza</div>
    <div style="font-size:1.3rem;font-weight:700;color:#c2410c;margin-top:4px;">${scadenza}</div>
  </div>
  <p style="color:#475569;font-size:0.88rem;">Ti preghiamo di procedere al rinnovo prima della data indicata per evitare la sospensione dell'attività sportiva.</p>
  <p style="color:#475569;font-size:0.88rem;">Per informazioni contatta la tua società sportiva.</p>
  <hr style="border:none;border-top:1px solid #e2e8f0;margin:20px 0;">
  <p style="color:#94a3b8;font-size:0.75rem;text-align:center;">Questo messaggio è stato inviato automaticamente da Sport Monitoring.<br>Non rispondere a questa email.</p>
</div></body></html>`;
}

// ── BACKUP-STORE: snapshot completo su Vercel Blob (privato) ─────────────
// Chiamato dalla GitHub Action notturna. Sostituisce il vecchio backup che
// committava i .json nel repo (dati di minori in git → rischio GDPR).
// Lo snapshot completo viene gzippato e caricato su Blob come
// backups/YYYY-MM-DD.json.gz, poi si ruotano i blob più vecchi di RETENTION
// giorni. Protetto da BACKUP_SECRET (header o query). Auth Blob via OIDC.
if (req.query?.action === 'backup-store') {
  if (req.method !== 'POST' && req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const tok = req.headers['x-backup-token'] || req.query.token;
  if (!process.env.BACKUP_SECRET || tok !== process.env.BACKUP_SECRET) {
    return res.status(401).json({ error: 'Non autorizzato' });
  }

  const scanAll = async (pattern) => {
    const keys = []; let cursor = 0;
    do {
      const [next, batch] = await kv.scan(cursor, { match: pattern, count: 200 });
      cursor = parseInt(next, 10); keys.push(...batch);
    } while (cursor !== 0);
    return keys;
  };
  const mgetAll = async (keys) => {
    const out = {};
    for (let i = 0; i < keys.length; i += 50) {
      const batch = keys.slice(i, i + 50);
      const values = await kv.mget(...batch);
      batch.forEach((k, idx) => { if (values[idx] !== null) out[k] = values[idx]; });
    }
    return out;
  };

  try {
    // Export completo (escludendo chiavi volatili), come il backup superadmin.
    const allKeys = (await scanAll('*')).filter(k =>
      !k.startsWith('rl:') && !k.startsWith('session:') && !k.startsWith('ratelimit:')
    );
    const exportData = await mgetAll(allKeys);
    const dateStr = new Date().toISOString();
    const payload = JSON.stringify({
      exportedAt: dateStr, scope: 'completo',
      keysCount: Object.keys(exportData).length, data: exportData
    });

    // Comprimi (gzip): lo snapshot non compresso è ~8MB, gzip lo riduce molto.
    const gz = gzipSync(Buffer.from(payload, 'utf8'));

    const { put, list, del } = await import('@vercel/blob');
    const RETENTION_DAYS = 14;
    const fileName = `backups/${dateStr.slice(0, 10)}.json.gz`;

    // La RISERVATEZZA dipende dallo STORE (creato come Private): qualunque blob
    // al suo interno richiede comunque un token per essere letto, anche se
    // put() viene chiamato con access:'public'. Il parametro `access` è solo
    // un'etichetta richiesta dal SDK e varia tra versioni (le più vecchie
    // accettano solo 'public'). Proviamo 'private' e, se il SDK lo rifiuta,
    // ricadiamo su 'public' — la protezione resta garantita dallo store Private.
    const putOpts = { contentType: 'application/gzip', addRandomSuffix: false, allowOverwrite: true };
    let blob;
    try {
      blob = await put(fileName, gz, { ...putOpts, access: 'private' });
    } catch (e) {
      if (/access must be/i.test(String(e?.message || ''))) {
        blob = await put(fileName, gz, { ...putOpts, access: 'public' });
      } else {
        throw e;
      }
    }

    // Rotazione: elimina i blob più vecchi di RETENTION_DAYS.
    let removed = 0;
    try {
      const cutoff = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
      const { blobs } = await list({ prefix: 'backups/' });
      const toDelete = blobs
        .filter(b => new Date(b.uploadedAt).getTime() < cutoff)
        .map(b => b.url);
      if (toDelete.length) { await del(toDelete); removed = toDelete.length; }
    } catch (e) { console.warn('[backup-store] rotazione fallita:', e.message); }

    console.log(`✅ backup-store: ${fileName} (${gz.length} byte gz, ${Object.keys(exportData).length} chiavi), rimossi ${removed} vecchi`);
    return res.status(200).json({
      success: true, file: fileName, bytesGz: gz.length,
      keysCount: Object.keys(exportData).length, rotated: removed, url: blob.url
    });
  } catch (e) {
    console.error('❌ backup-store error:', e);
    return res.status(500).json({ error: 'Backup fallito', detail: e.message });
  }
}

// ── BACKUP dati (admin per società, superadmin per tutto Redis) ──────────
if (req.query?.action === 'backup') {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  // Verifica la chiave superadmin SOLO se l'header è presente: così un backup
  // legittimo via sessione admin o token backup (che non mandano x-sa-key) non
  // consuma il rate-limit superadmin. Confronto timing-safe + rate-limit dentro l'helper.
  let isSuperAdmin = false;
  if ((req.headers['x-sa-key'] || '').trim()) {
    const sa = await verifySuperAdmin(req, kv);
    if (sa.blocked) return res.status(429).json({ error: `Troppi tentativi. Riprova tra ${sa.retryAfterMin} min.` });
    isSuperAdmin = sa.ok;
  }

  const isAdminSession = session.isAuthenticated && session.role === 'admin';
  const backupToken = req.headers['x-backup-token'] || req.query.token;
  const isValidToken = process.env.BACKUP_SECRET && backupToken === process.env.BACKUP_SECRET;

  if (!isSuperAdmin && !isAdminSession && !isValidToken) {
    return res.status(401).json({ error: 'Non autorizzato' });
  }

  async function scanKeys(pattern) {
    const keys = [];
    let cursor = 0;
    do {
      const [next, batch] = await kv.scan(cursor, { match: pattern, count: 200 });
      cursor = parseInt(next, 10);
      keys.push(...batch);
    } while (cursor !== 0);
    return keys;
  }

  async function mgetBatched(keys) {
    const out = {};
    for (let i = 0; i < keys.length; i += 50) {
      const batch = keys.slice(i, i + 50);
      const values = await kv.mget(...batch);
      batch.forEach((k, idx) => { if (values[idx] !== null) out[k] = values[idx]; });
    }
    return out;
  }

  let exportData = {};
  let scope;

  if (isSuperAdmin || isValidToken) {
    // Export completo
    const allKeys = (await scanKeys('*')).filter(k =>
      !k.startsWith('rl:') && !k.startsWith('session:') && !k.startsWith('ratelimit:')
    );
    exportData = await mgetBatched(allKeys);
    scope = 'completo';
  } else {
    // Export per società
    const sid = session.societyId;
    if (!sid) return res.status(400).json({ error: 'societyId mancante' });
    scope = sid;

    const allAnnate = (await kv.get('annate:list')) || [];
    const societyAnnate = allAnnate.filter(a => a.societyId === sid);
    exportData['annate:list'] = societyAnnate;

    for (const ann of societyAnnate) {
      const annKeys = await scanKeys(`annate:${ann.id}:*`);
      Object.assign(exportData, await mgetBatched(annKeys));
      const pushVal = await kv.get(`push:annata:${ann.id}:subs`);
      if (pushVal) exportData[`push:annata:${ann.id}:subs`] = pushVal;
    }

    const socKeys = await scanKeys(`society:${sid}:*`);
    Object.assign(exportData, await mgetBatched(socKeys));

    const licKey = await kv.get(`licenze_society:${sid}`);
    if (licKey) {
      exportData[`licenze_society:${sid}`] = licKey;
      const licData = await kv.get(`licenze:${licKey}`);
      if (licData) exportData[`licenze:${licKey}`] = licData;
    }

    // Account della società: solo i suoi (un record senza società non è di nessuno).
    const allUsers = (await kv.get('auth:users')) || [];
    const socUsers = allUsers.filter(u => u.societyId === sid);
    exportData['auth:users'] = socUsers;
    const uKeys = socUsers.map(u => `auth:user:${(u.username||'').toLowerCase()}`).filter(Boolean);
    if (uKeys.length) Object.assign(exportData, await mgetBatched(uKeys));
  }

  const dateStr = new Date().toISOString();
  if (!isValidToken) {
    res.setHeader('Content-Disposition',
      `attachment; filename="gosport-backup-${scope}-${dateStr.slice(0,10)}.json"`);
  }
  return res.status(200).json({
    exportedAt: dateStr, scope, keysCount: Object.keys(exportData).length, data: exportData
  });
}

// ── RESTORE dati (solo superadmin) ───────────────────────────────────────
if (req.query?.action === 'restore') {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const sa = await verifySuperAdmin(req, kv);
  if (sa.blocked) return res.status(429).json({ error: `Troppi tentativi. Riprova tra ${sa.retryAfterMin} min.` });
  if (!sa.ok) return res.status(401).json({ error: 'Non autorizzato — solo superadmin' });

  const { data, confirmToken } = req.body || {};
  if (confirmToken !== 'RESTORE_CONFIRMED') {
    return res.status(400).json({ error: 'Token di conferma mancante' });
  }
  if (!data || typeof data !== 'object') {
    return res.status(400).json({ error: 'Payload data non valido' });
  }

  const keys = Object.keys(data);
  if (keys.length === 0) return res.status(400).json({ error: 'Nessuna chiave da ripristinare' });

  let keysRestored = 0;
  const errors = [];
  for (let i = 0; i < keys.length; i += 50) {
    const batch = keys.slice(i, i + 50);
    try {
      await Promise.all(batch.map(k => kv.set(k, data[k])));
      keysRestored += batch.length;
    } catch(e) {
      errors.push(`batch ${i}-${i+50}: ${e.message}`);
    }
  }
  return res.status(200).json({ success: true, keysRestored, errors });
}

// ── RESET-DEMO: purge manuale di una licenza demo (solo superadmin) ──────
// Serve per demo di test/errore create per sbaglio: a differenza del purge
// automatico del cron (che NON libera mai l'anti-abuso, di proposito — una
// demo scaduta naturalmente non deve permettere una seconda demo gratis),
// questo endpoint libera esplicitamente email/telefono così la stessa
// persona può registrarsi di nuovo subito. Da usare con cautela: cancella
// per sempre annate/atleti/utenti della società, azione irreversibile.
if (req.query?.action === 'reset-demo') {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const sa = await verifySuperAdmin(req, kv);
  if (sa.blocked) return res.status(429).json({ error: `Troppi tentativi. Riprova tra ${sa.retryAfterMin} min.` });
  if (!sa.ok) return res.status(401).json({ error: 'Non autorizzato — solo superadmin' });

  const { licenseKey } = req.body || {};
  if (!licenseKey) return res.status(400).json({ success: false, message: 'licenseKey obbligatorio' });

  const lic = await kv.get(`licenze:${licenseKey}`);
  if (!lic) return res.status(404).json({ success: false, message: 'Licenza non trovata' });
  if (lic.plan !== 'demo') return res.status(403).json({ success: false, message: 'Solo licenze demo' });
  if (lic.demoStatus === 'purged') return res.status(409).json({ success: false, message: 'Licenza già purgata in precedenza' });

  await purgeDemoSociety(lic, licenseKey, true);

  return res.status(200).json({ success: true, message: 'Demo resettata: dati cancellati, email/telefono liberati per una nuova registrazione' });
}

// ── MONITORING: Redis INFO + Vercel usage (solo superadmin) ──────────────
if (req.query?.action === 'monitoring') {
  const sa = await verifySuperAdmin(req, kv);
  if (sa.blocked) return res.status(429).json({ error: `Troppi tentativi. Riprova tra ${sa.retryAfterMin} min.` });
  if (!sa.ok) return res.status(401).json({ error: 'Non autorizzato' });

  const out = { redis: null, vercel: null, errors: [] };

  // ── Redis: INFO + scan locale (scanKeys ridefinita localmente) ──────────
  async function monScanKeys(pattern) {
    const keys = [];
    let cursor = 0;
    do {
      const [next, batch] = await kv.scan(cursor, { match: pattern, count: 200 });
      cursor = parseInt(next, 10);
      keys.push(...batch);
    } while (cursor !== 0);
    return keys;
  }

  try {
    const kvUrl   = (process.env.KV_REST_API_URL || process.env.UPSTASH_KV_REST_API_URL || '').replace(/\/$/, '');
    const kvToken = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_KV_REST_API_TOKEN;
    const hdr = { Authorization: `Bearer ${kvToken}` };

    const [infoRes, dbsizeRes] = await Promise.all([
      fetch(`${kvUrl}/info`, { headers: hdr }),
      fetch(`${kvUrl}/dbsize`, { headers: hdr })
    ]);
    const infoJson   = await infoRes.json();
    const dbsizeJson = await dbsizeRes.json();

    const info = {};
    if (typeof infoJson.result === 'string') {
      infoJson.result.split('\r\n').forEach(line => {
        if (line && !line.startsWith('#')) {
          const idx = line.indexOf(':');
          if (idx > 0) info[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
        }
      });
    }

    const appKeys = (await monScanKeys('*')).filter(k =>
      !k.startsWith('rl:') && !k.startsWith('session:') && !k.startsWith('ratelimit:')
    );
    const maxmem = parseInt(info.maxmemory || 0) || 268435456;
    out.redis = {
      keys_total: dbsizeJson.result || 0,
      keys_app: appKeys.length,
      used_memory: parseInt(info.used_memory || 0),
      used_memory_human: info.used_memory_human || '—',
      maxmemory: maxmem,
      total_commands_processed: parseInt(info.total_commands_processed || 0),
      instantaneous_ops_per_sec: parseFloat(info.instantaneous_ops_per_sec || 0),
      keyspace_hits: parseInt(info.keyspace_hits || 0),
      keyspace_misses: parseInt(info.keyspace_misses || 0),
      connected_clients: parseInt(info.connected_clients || 0),
      uptime_in_seconds: parseInt(info.uptime_in_seconds || 0),
      redis_version: info.redis_version || '—'
    };
  } catch(e) { out.errors.push('Redis: ' + e.message); }

  // ── Vercel: deployments + prova Storage API per comandi Redis mensili ────
  const vToken = process.env.VERCEL_TOKEN;
  if (vToken) {
    try {
      const teamId = process.env.VERCEL_TEAM_ID || 'team_N703yzP0O3hsuLT1plfZhJ1S';
      const hdrV = { Authorization: `Bearer ${vToken}` };
      const since30 = Date.now() - 30 * 24 * 60 * 60 * 1000;

      const [rDeps, rStores] = await Promise.all([
        fetch(`https://api.vercel.com/v6/deployments?teamId=${teamId}&since=${since30}&limit=100`, { headers: hdrV }),
        fetch(`https://api.vercel.com/v1/storage/stores?teamId=${teamId}`, { headers: hdrV })
      ]);
      const [dataDeps, dataStores] = await Promise.all([rDeps.json(), rStores.json()]);

      const deps = dataDeps.deployments || [];
      const ok   = deps.filter(d => d.state === 'READY').length;
      const fail = deps.filter(d => d.state === 'ERROR').length;
      const last = deps[0] || null;

      // Cerca il KV store Upstash nella lista storage
      const stores = dataStores.stores || dataStores.data || [];
      const kvHost = (process.env.KV_REST_API_URL || process.env.UPSTASH_KV_REST_API_URL || '')
        .replace('https://', '').split('/')[0];
      const kvStore = stores.find(s => (s.dsn||s.url||'').includes(kvHost) || s.type === 'upstash-redis') || stores[0] || null;

      out.vercel = {
        total30: deps.length,
        ok30: ok,
        fail30: fail,
        lastDeploy: last ? { date: last.created, state: last.state, commit: last.meta?.githubCommitMessage?.split('\n')[0] || '' } : null,
        kvStore: kvStore ? {
          name: kvStore.name || kvStore.storeName || '—',
          commandsUsed: kvStore.commandsUsed || kvStore.monthly_request_count || kvStore.requestCount || null,
          commandsLimit: kvStore.commandsLimit || kvStore.max_monthly_request_count || 500000,
          storageUsed: kvStore.storageUsed || kvStore.used_memory || kvStore.dataSize || null,
          storageLimit: kvStore.storageLimit || kvStore.max_data_size || 268435456
        } : null,
        stores_raw_keys: stores.length ? Object.keys(stores[0]) : []
      };
    } catch(e) { out.errors.push('Vercel: ' + e.message); }
  } else {
    out.vercel = { _missing: true };
  }

  return res.status(200).json(out);
}

// ── SUPERADMIN: banner config ────────────────────────────────────────────
if (req.query?.action === 'superadmin-config') {
  const sa = await verifySuperAdmin(req, kv);
  if (sa.reason === 'not-set') return res.status(403).json({ success: false, message: 'ENV_NOT_SET' });
  if (sa.blocked) return res.status(429).json({ success: false, message: `Troppi tentativi. Riprova tra ${sa.retryAfterMin} min.` });
  if (!sa.ok) return res.status(403).json({ success: false, message: 'WRONG_KEY' });
  if (req.method === 'GET') {
    const cfg = (await kv.get('global:superadminBanners')) || {};
    return res.status(200).json({ success: true, superadminBanners: cfg });
  }
  if (req.method === 'POST') {
    await kv.set('global:superadminBanners', req.body);
    return res.status(200).json({ success: true });
  }
}

// ── Alert settings per società (usato da pannello admin) ────────────────
if (req.query?.action === 'alert-settings') {
  // GET: lettura (anche senza sessione) → usa l'header. POST (scrittura): la società
  // è SEMPRE quella della sessione, così un utente non può scrivere su un'altra società.
  const sid = resolveSocietyId(req, session);
  if (!sid) return res.status(400).json({ success: false, message: 'societyId obbligatorio' });
  if (req.method === 'GET') {
    const s = (await kv.get(`society:${sid}:alertSettings`)) || { visitaDays: 60, tesseraDays: 15 };
    return res.status(200).json({ success: true, settings: s });
  }
  if (req.method === 'POST') {
    if (!session.isAuthenticated) return res.status(401).json({ success: false });
    // Le soglie di alert sono il pannello "Alert", marcato .admin-only nel menu.
    // Prima bastava essere autenticati: qualunque utente poteva riscrivere le
    // soglie di preavviso di tutta la societa (e, portandole a 1 giorno, far
    // sparire di fatto i promemoria su certificati e tessere). Il bottone
    // nascosto lato client non impediva la chiamata all'endpoint.
    if (normalizzaRuolo(session.role) !== 'admin') {
      return res.status(403).json({ success: false, message: 'Riservato agli amministratori' });
    }
    const { visitaDays, tesseraDays } = req.body;
    await kv.set(`society:${sid}:alertSettings`, {
      visitaDays: Math.max(1, Math.min(365, parseInt(visitaDays) || 60)),
      tesseraDays: Math.max(1, Math.min(365, parseInt(tesseraDays) || 15))
    });
    return res.status(200).json({ success: true });
  }
}

// ── Impianti: campi e spogliatoi (solo Platinum — ruoli direttivo/dirigente/staff/admin + ruoli interni dashboard) ──
function canImpianti(role) {
  // Prima non normalizzava affatto: accettava solo la forma con underscore,
  // quindi 'societal1' o 'DIRIGENTE_L1' venivano rifiutati. La lista e scritta
  // normalizzata perche il confronto ora avviene su valori normalizzati.
  return ['admin','direttivo','dirigente','staff','societal1','societal3','dirigentel1'].includes(normalizzaRuolo(role));
}

// Isolamento società: per un utente autenticato la società è SEMPRE quella della
// sessione (server-side), mai l'header X-Society-Id che il client può falsificare.
// Impedisce che un utente di una società legga/scriva config impianti/alert di un'altra.
//
// Il `&& session.societyId` che stava nella prima riga apriva un varco: l'utente
// autenticato SENZA società ricadeva sul ramo header e sceglieva da sé su quale
// società operare. Ora il ramo header vale solo per chi non ha proprio sessione,
// e resta perché serve a una lettura legittima: il GET di alert-settings
// (public/script.js:2109) manda solo X-Society-Id e leggerebbe 400. Espone due
// numeri di configurazione (giorni di preavviso), non dati personali; la
// scrittura richiede già la sessione ed è quindi vincolata alla propria società.
function resolveSocietyId(req, session) {
  if (session.isAuthenticated) return String(session.societyId || '').trim();
  return String(req.headers['x-society-id'] || '').trim();
}

if (req.query?.action === 'impianti-annate-config') {
  if (!session.isAuthenticated || !canImpianti(session.role))
    return res.status(401).json({ success: false, message: 'Non autorizzato' });
  const sid = resolveSocietyId(req, session);
  if (!sid) return res.status(400).json({ success: false, message: 'societyId mancante' });
  if (req.method === 'GET') {
    const cfg = (await kv.get(`society:${sid}:impianti:annate-config`)) || [];
    return res.status(200).json({ success: true, config: cfg });
  }
  if (req.method === 'POST') {
    const { config } = req.body || {};
    await kv.set(`society:${sid}:impianti:annate-config`, Array.isArray(config) ? config : []);
    return res.status(200).json({ success: true });
  }
}

if (req.query?.action === 'impianti-annate') {
  if (!session.isAuthenticated || !canImpianti(session.role))
    return res.status(401).json({ success: false, message: 'Non autorizzato' });
  const sid = resolveSocietyId(req, session);
  if (!sid) return res.status(400).json({ success: false, message: 'societyId mancante' });
  const allAnnate = (await kv.get('annate:list')) || [];
  const societyAnnate = allAnnate.filter(a => a.societyId === sid);
  const withCounts = await Promise.all(societyAnnate.map(async a => {
    const athletes = (await kv.get(`annate:${a.id}:athletes`)) || [];
    return { id: a.id, name: a.name || a.id, atletiCount: athletes.filter(x => !x.isGuest).length };
  }));
  return res.status(200).json({ success: true, annate: withCounts });
}

if (req.query?.action === 'impianti-config') {
  if (!session.isAuthenticated || !canImpianti(session.role))
    return res.status(401).json({ success: false, message: 'Non autorizzato' });
  const sid = resolveSocietyId(req, session);
  if (!sid) return res.status(400).json({ success: false, message: 'societyId mancante' });
  if (req.method === 'GET') {
    const config = (await kv.get(`society:${sid}:impianti:config`)) || { campi: [], spogliatoi: 0 };
    return res.status(200).json({ success: true, config });
  }
  if (req.method === 'POST') {
    const { campi, spogliatoi } = req.body || {};
    await kv.set(`society:${sid}:impianti:config`, {
      campi: Array.isArray(campi) ? campi : [],
      spogliatoi: Math.max(0, parseInt(spogliatoi) || 0)
    });
    return res.status(200).json({ success: true });
  }
}

if (req.query?.action === 'impianti-slots') {
  if (!session.isAuthenticated || !canImpianti(session.role))
    return res.status(401).json({ success: false, message: 'Non autorizzato' });
  const sid = resolveSocietyId(req, session);
  if (!sid) return res.status(400).json({ success: false, message: 'societyId mancante' });
  if (req.method === 'GET') {
    const slots = (await kv.get(`society:${sid}:impianti:slots`)) || [];
    return res.status(200).json({ success: true, slots });
  }
  if (req.method === 'POST') {
    const { slot, deleteId, replaceAll } = req.body || {};
    let slots = (await kv.get(`society:${sid}:impianti:slots`)) || [];
    if (Array.isArray(replaceAll)) {
      slots = replaceAll;
    } else if (deleteId) {
      slots = slots.filter(s => s.id !== deleteId);
    } else if (slot && slot.id) {
      const idx = slots.findIndex(s => s.id === slot.id);
      if (idx >= 0) slots[idx] = slot; else slots.push(slot);
    }
    await kv.set(`society:${sid}:impianti:slots`, slots);
    return res.status(200).json({ success: true, slots });
  }
}

if (req.query?.action === 'impianti-eventi') {
  if (!session.isAuthenticated || !canImpianti(session.role))
    return res.status(401).json({ success: false, message: 'Non autorizzato' });
  const sid = resolveSocietyId(req, session);
  if (!sid) return res.status(400).json({ success: false, message: 'societyId mancante' });
  if (req.method === 'GET') {
    const eventi = (await kv.get(`society:${sid}:impianti:eventi`)) || [];
    return res.status(200).json({ success: true, eventi });
  }
  if (req.method === 'POST') {
    const { evento, deleteId } = req.body || {};
    let eventi = (await kv.get(`society:${sid}:impianti:eventi`)) || [];
    if (deleteId) {
      eventi = eventi.filter(e => e.id !== deleteId);
    } else if (evento && evento.id) {
      const idx = eventi.findIndex(e => e.id === evento.id);
      if (idx >= 0) eventi[idx] = evento; else eventi.push(evento);
    }
    await kv.set(`society:${sid}:impianti:eventi`, eventi);
    return res.status(200).json({ success: true, eventi });
  }
}

// ── IMPIANTI: TORNEI (gestore tornei — eliminazione diretta, girone, ecc.) ───
// Un torneo è un oggetto { id, nome, formato, squadre[], partite[], config }.
// Tabellone e classifica si calcolano lato client in modo deterministico; qui
// si fa solo storage (upsert/delete) come per gli eventi. Stesso file (12/12).
if (req.query?.action === 'impianti-tornei') {
  if (!session.isAuthenticated || !canImpianti(session.role))
    return res.status(401).json({ success: false, message: 'Non autorizzato' });
  const sid = resolveSocietyId(req, session);
  if (!sid) return res.status(400).json({ success: false, message: 'societyId mancante' });
  if (req.method === 'GET') {
    const tornei = (await kv.get(`society:${sid}:impianti:tornei`)) || [];
    return res.status(200).json({ success: true, tornei });
  }
  if (req.method === 'POST') {
    const { torneo, deleteId } = req.body || {};
    let tornei = (await kv.get(`society:${sid}:impianti:tornei`)) || [];
    if (deleteId) {
      tornei = tornei.filter(t => t.id !== deleteId);
    } else if (torneo && torneo.id) {
      const idx = tornei.findIndex(t => t.id === torneo.id);
      if (idx >= 0) tornei[idx] = torneo; else tornei.push(torneo);
    }
    await kv.set(`society:${sid}:impianti:tornei`, tornei);
    return res.status(200).json({ success: true, tornei });
  }
}

// ── AI Chat (Gemini) ─────────────────────────────────────────────────────
if (req.query?.action === 'ai-chat') {
  if (!session.isAuthenticated || !canImpianti(session.role))
    return res.status(401).json({ success: false, message: 'Non autorizzato' });
  if (req.method !== 'POST')
    return res.status(405).json({ success: false, message: 'Method not allowed' });

  const { messages, context } = req.body || {};
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return res.status(500).json({ success: false, message: 'API key non configurata' });

  const GIORNI_NOMI_CHAT = ['Dom','Lun','Mar','Mer','Gio','Ven','Sab'];
  const systemPrompt = `Sei un assistente esperto di pianificazione allenamenti per la piattaforma Sport Monitoring.
Rispondi SEMPRE in italiano, in modo diretto e pratico. Puoi fare domande di chiarimento, proporre varianti e ragionare insieme all'utente.

DATI IMPIANTO CORRENTI:
${context ? JSON.stringify(context, null, 2) : 'Nessun dato disponibile'}

GIORNI: 0=Dom 1=Lun 2=Mar 3=Mer 4=Gio 5=Ven 6=Sab

REGOLE DI PIANIFICAZIONE (applica sempre):
- Mai 3 giorni consecutivi per la stessa squadra
- Squadre "grandi" (nate 2009-2011) si allenano preferibilmente sul campo grande A11
- Squadre "medi/piccoli" (nate 2012+) possono usare anche il campo piccolo A7
- Squadre con "coppiaCon" devono condividere gli stessi giorni
- Distribuisci il carico uniformemente nei giorni disponibili

COME PROPORRE UNA PIANIFICAZIONE:
Quando l'utente ti chiede di generare o modificare una pianificazione, ragiona ad alta voce spiegando le scelte, poi IN FONDO alla risposta includi ESATTAMENTE questo blocco (tutte squadre, anche quelle non modificate):
[PROPOSTA: {"NomeSquadra":[giorno,...],"AltraSquadra":[giorno,...]}]
Usa i numeri per i giorni (1=Lun, 2=Mar, 3=Mer, 4=Gio, 5=Ven, 6=Sab, 0=Dom).
Se non sei sicuro dei dati di una squadra, chiedi all'utente prima di proporre.
Se la richiesta è solo informativa (analisi, domanda), NON includere il blocco PROPOSTA.`;

  const geminiMessages = (messages || []).map(m => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }]
  }));

  const CHAT_MODELS = [
    { id: 'gemini-2.5-flash',    thinking: true  },
    { id: 'gemini-1.5-flash',    thinking: false },
    { id: 'gemini-1.5-flash-8b', thinking: false },
  ];
  let lastErr = 'Nessun modello disponibile';
  for (const { id, thinking } of CHAT_MODELS) {
    try {
      const genCfg = { temperature: 0.7, maxOutputTokens: 1024 };
      if (thinking) genCfg.thinkingConfig = { thinkingBudget: 0 };
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${id}:generateContent?key=${apiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            system_instruction: { parts: [{ text: systemPrompt }] },
            contents: geminiMessages,
            generationConfig: genCfg
          })
        }
      );
      const data = await resp.json();
      if (!resp.ok) { lastErr = data.error?.message || `Errore ${id}`; continue; }
      const text = data.candidates?.[0]?.content?.parts?.[0]?.text || '(nessuna risposta)';
      return res.status(200).json({ success: true, reply: text, model: id });
    } catch(e) { lastErr = e.message; }
  }
  return res.status(500).json({ success: false, message: lastErr });
}

if (req.query?.action === 'ai-optimize') {
  if (!session.isAuthenticated || !canImpianti(session.role))
    return res.status(401).json({ success: false, message: 'Non autorizzato' });
  if (req.method !== 'POST')
    return res.status(405).json({ success: false, message: 'Method not allowed' });

  const { giorni, oraInizio, oraFine, annateConfig, campi, spogliatoi } = req.body || {};
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return res.status(500).json({ success: false, message: 'API key non configurata' });

  const toMin = t => { const [h,m]=(t||'0:0').split(':').map(Number); return h*60+m; };
  const toTime = m => `${String(Math.floor(m/60)).padStart(2,'0')}:${String(m%60).padStart(2,'0')}`;
  const GIORNI_NOMI = ['Dom','Lun','Mar','Mer','Gio','Ven','Sab'];
  const CAMPO_MAX   = { a11:55, a9:35, a7:25, a5:15 };
  const midMin = Math.floor((toMin(oraInizio) + toMin(oraFine)) / 2);

  const campiDesc = (campi||[]).map(c =>
    `"${c.nome}" tipo:${c.tipo} porzioni:${c.porzioni||1} capienza:${CAMPO_MAX[c.tipo]||50}atleti`
  ).join(' | ');

  const annateDesc = (annateConfig||[]).map(a =>
    `Nome:"${a.nome}" Atleti:${a.atletiCount||a.atleti||0} Campo:${a.campoTipo||a.campo} CampoAlt:${a.campoTipoAlt||'—'} Durata:${a.durata}min GiorniPref:[${(a.giorniPref||[]).map(d=>GIORNI_NOMI[d]||d).join(',')}] Fascia:${a.fascia||'libera'} CoppiaCon:"${a.coppiaCon||''}" Doccia:${a.doccia!==false}`
  ).join('\n');

  // Prompt compatto: chiede solo l'assegnazione giorni per squadra (~50 token output)
  // Il frontend userà quei giorni con l'algoritmo esistente → zero conflitti garantiti
  const squadreCompact = (annateConfig||[]).map(a => {
    const pref = (a.giorniPref||giorni).filter(d => giorni.includes(d));
    return `${a.nome}:${pref.length||giorni.length}gg,pref:[${pref.map(d=>GIORNI_NOMI[d]).join(',')}]${a.coppiaCon?`,coppia:${a.coppiaCon}`:''}`;
  }).join(' | ');

  const prompt = `Pianifica i giorni di allenamento settimanali per squadre di calcio italiane.
Giorni disponibili: ${(giorni||[]).map(d=>`${GIORNI_NOMI[d]}=${d}`).join(',')}
Squadre (nome:giorni_richiesti,preferenze): ${squadreCompact}
VINCOLI: 1) MAI 3 giorni consecutivi. 2) Rispetta le preferenze. 3) Squadre "coppia" condividano gli stessi giorni. 4) Distribuisci il carico uniformemente.
OBBLIGATORIO: ogni squadra deve ricevere ESATTAMENTE il numero di giorni indicato (Ngg = N giorni nel JSON). Non uno di meno.
Rispondi SOLO con JSON compatto su una riga: {"NomeSquadra":[giorno,...],...}
Esempio: {"U2010":[1,3,5],"U2011":[2,4,6]}`;

  const extractJSON = raw => {
    try { return JSON.parse(raw); } catch(_) {}
    const md = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (md) { try { return JSON.parse(md[1].trim()); } catch(_) {} }
    const s = raw.indexOf('{'), e2 = raw.lastIndexOf('}');
    if (s >= 0 && e2 > s) return JSON.parse(raw.slice(s, e2 + 1));
    throw new Error('Nessun JSON trovato nella risposta');
  };

  try {
    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.1, maxOutputTokens: 512, thinkingConfig: { thinkingBudget: 0 } }
        })
      }
    );
    const data = await resp.json();
    if (!resp.ok)
      return res.status(500).json({ success: false, message: `Gemini: ${data.error?.message || resp.status}` });
    const raw = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
    let parsed;
    try { parsed = extractJSON(raw); } catch(e) {
      return res.status(500).json({ success: false, message: `JSON parse: ${e.message}`, debug_raw: raw.substring(0,300) });
    }
    if (typeof parsed !== 'object' || Array.isArray(parsed) || !Object.keys(parsed).length)
      return res.status(500).json({ success: false, message: 'AI non ha restituito assegnazioni valide' });

    // Valida e integra: se l'AI ha assegnato meno giorni del necessario, supplementa
    const dayLoad = {};
    giorni.forEach(d => { dayLoad[d] = 0; });
    Object.values(parsed).forEach(days => (days||[]).forEach(d => { if (dayLoad[d] !== undefined) dayLoad[d]++; }));

    const supplemented = [];
    const validated = {};
    for (const ac of (annateConfig||[])) {
      const pref = (ac.giorniPref||giorni).filter(d => giorni.includes(d));
      const required = pref.length || giorni.length;
      let assigned = [...new Set((parsed[ac.nome]||[]).filter(d => giorni.includes(d)))];
      if (assigned.length < required) {
        supplemented.push(ac.nome);
        const usedDays = new Set(assigned);
        const prefSet = new Set(pref);
        const candidates = [...giorni]
          .filter(d => !usedDays.has(d))
          .sort((a, b) => {
            const ap = prefSet.has(a) ? 0 : 1, bp = prefSet.has(b) ? 0 : 1;
            return ap !== bp ? ap - bp : dayLoad[a] - dayLoad[b];
          });
        while (assigned.length < required && candidates.length > 0) {
          const d = candidates.shift();
          assigned.push(d);
          dayLoad[d]++;
        }
      }
      validated[ac.nome] = assigned;
    }

    return res.status(200).json({ success: true, dayAssignments: validated, supplemented });
  } catch(e) {
    return res.status(500).json({ success: false, message: `Gemini: ${e.message}` });
  }
}

// ── Senza annataId: dati globali / bacheca pubblica ──────────────────────
if (!annataId) {
if (req.method === 'GET') {
// Banner e comunicati sono per società (api/_bacheca.js): l'utente loggato
// vede quelli della sua sessione, la bacheca pubblica quelli del ?sid= del link.
// I banner del superadmin restano unici per tutte le società.
const _bSid0 = bachecaSocietyId(req, session, null);
const globalPosts = await leggiPostSocieta(kv, _bSid0);
const teamName = await resolveTeamName(_bSid0);
const bachecaConfig = await leggiBachecaConfig(kv, _bSid0);
const superadminBanners = (await kv.get('global:superadminBanners')) || {};
const postImages = await leggiImmaginiPost(kv, _bSid0, globalPosts);
return res.status(200).json({
success: true, globalPosts, postImages, posts: [], teamName, bachecaConfig, superadminBanners
});
}

if (req.method === 'POST' && req.body && req.body.bachecaConfig !== undefined) {
if (!session.isAuthenticated || !canWrite(session.role)) {
return res.status(401).json({ success: false, message: 'Non autorizzato' });
}
// Società SOLO dalla sessione: ognuno salva i banner della propria.
await salvaBachecaConfig(kv, bachecaSocietyId(req, session, null), req.body.bachecaConfig);
return res.status(200).json({ success: true });
}

return res.status(400).json({ success: false, message: 'Header X-Annata-Id obbligatorio' });
}

const isParentMode = req.query?.parentMode === '1' && req.method === 'GET';
// FIX v1.5.21: POST con solo calendarResponses o athleteDocs è permessa anche ai genitori non autenticati
// Estensione sondaggi: stesso trattamento per surveyResponses (validato più sotto prima del kv.set).
const isCalendarResponsePost = req.method === 'POST' &&
  req.body && (req.body.calendarResponses !== undefined || req.body.athleteDocs !== undefined
    || req.body.surveyResponses !== undefined) &&
  Object.keys(req.body).length === 1;

if (!session.isAuthenticated && !isParentMode && !isCalendarResponsePost) {
return res.status(401).json({ success: false, message: 'Accesso non autorizzato. Effettua il login.' });
}

// Firma link genitore: per gli accessi SENZA login (parentMode / POST genitore)
// verifichiamo la firma HMAC dell'annata. Transizione morbida: i link vecchi
// senza firma passano; una firma presente e SBAGLIATA viene rifiutata, così non
// si può fabbricare un link per un'annata a caso. Gli utenti autenticati (coach)
// non sono soggetti al check (hanno già l'isolamento società via sessione).
if (!session.isAuthenticated && (isParentMode || isCalendarResponsePost)) {
  const _psig = req.headers['x-parent-sig'] || req.query?.psig || '';
  if (!parentSigOk(annataId, _psig)) {
    return res.status(403).json({ success: false, message: 'Link non valido o scaduto' });
  }
}

// ── Isolamento multi-società ────────────────────────────────────────────────
// Un utente autenticato può accedere solo alle annate della PROPRIA società.
// Impedisce di leggere/scrivere dati di un'altra società cambiando X-Annata-Id.
// I genitori (parentMode / calendarResponse) non hanno sessione → saltano il check.
if (session.isAuthenticated) {
const annateList = (await kv.get('annate:list')) || [];
const annataMeta = annateList.find(a => String(a.id) === annataId);
if (annataMeta) {
const annataSoc = annataMeta.societyId || null;
const userSoc = session.societyId || null;
if (annataSoc !== userSoc) {
console.warn(`⛔ Accesso annata negato: user=${session.username} soc=${userSoc} → annata=${annataId} soc=${annataSoc}`);
return res.status(403).json({ success: false, message: 'Accesso negato: annata di un\'altra società' });
}
}
// Annata non presente in annate:list (orfana): consentita — nessun dato cross-società da proteggere.
}

const prefix = `annate:${annataId}`;

// Nome squadra isolato per società: societyId dalla sessione (coach) o
// dall'annata (genitori senza sessione). Risolto una volta, usato nei GET.
let _tnSocietyId = session.societyId || null;
if (!_tnSocietyId) {
  try {
    const _al = (await kv.get('annate:list')) || [];
    const _am = _al.find(a => String(a.id) === annataId);
    _tnSocietyId = _am ? (_am.societyId || null) : null;
  } catch (e) { /* niente */ }
}
const resolvedTeamName = await resolveTeamName(_tnSocietyId);
// Società di cui servire banner e comunicati (api/_bacheca.js): quella della
// sessione, oppure quella dell'annata per i genitori senza login.
const _bSid = bachecaSocietyId(req, session, _tnSocietyId);

// ── PostImages lazy ───────────────────────────────────────────────────────
if (req.method === 'GET' && req.query && req.query.action === 'postImages') {
const [ps, gps] = await Promise.all([
kv.get(`${prefix}:posts`),
leggiPostSocieta(kv, _bSid)
]);
const postImages = await leggiImmaginiPost(kv, _bSid, gps);
await Promise.all(
(ps || []).map(async p => { if (p?.id) { const img = await kv.get(`${prefix}:postImg_${p.id}`); if (img) postImages[p.id] = img; } })
);
return res.status(200).json({ success: true, postImages });
}

// ── Risposta ridotta per genitori ────────────────────────────────────────
if (isParentMode) {
const [calendarEvents, calendarResponses, convSettings, athletes, posts, globalPosts, documents, materiale, bachecaConfig, superadminBanners, convBg, convBg2, athleteDocs, surveys, surveyResponses] = await Promise.all([
kv.get(`${prefix}:calendarEvents`),
kv.get(`${prefix}:calendarResponses`),
kv.get(`${prefix}:convSettings`),
kv.get(`${prefix}:athletes`),
kv.get(`${prefix}:posts`),
leggiPostSocieta(kv, _bSid),
kv.get(`${prefix}:documents`),
kv.get(`${prefix}:materiale`),
leggiBachecaConfig(kv, _bSid),
kv.get('global:superadminBanners'),
kv.get(`${prefix}:convBg`),
kv.get(`${prefix}:convBg2`),
kv.get(`${prefix}:athleteDocs`),  // ← documenti caricati dai genitori
kv.get(`${prefix}:surveys`),
kv.get(`${prefix}:surveyResponses`)
]);

return res.status(200).json({
calendarEvents: calendarEvents || {},
calendarResponses: calendarResponses || {},
teamName: resolvedTeamName,
convSettings: convSettings || {},
convBg:  convBg  || null,
convBg2: convBg2 || null,
athletes: (athletes || []).map(a => ({
id: a.id,
name: a.name,
ruolo: a.ruolo || a.role || ''
})),
posts: posts || [],
globalPosts: globalPosts || [],
documents: (documents || []).filter(d => (d.visibility || []).includes('pubblica')),
materiale: materiale || { items: [], assignments: {} },
bachecaConfig: bachecaConfig || {},
superadminBanners: superadminBanners || {},
athleteDocs: athleteDocs || {},  // ← incluso nella risposta
surveys: surveys || {},
surveyResponses: surveyResponses || {}
});
}

// ── Gare ─────────────────────────────────────────────────────────────────
// Solo staff con login: la tab Gare di calendario.html non si apre in modalità
// genitore (showGareTab esce se c'è athleteId). La società viene SOLO dalla
// sessione. Prima si prendeva ?societyId= / body.societyId con precedenza sulla
// sessione: un utente con permesso di scrittura poteva sovrascrivere gare e
// squadre di un'altra società, e con parentMode=1 chiunque poteva leggerle.
if (req.query && req.query.action === 'gare') {
if (!session.isAuthenticated) {
return res.status(401).json({ success: false, message: 'Non autorizzato' });
}
const sid = session.societyId || null;

if (!sid || !isValidId(sid)) {
return res.status(400).json({ success: false, message: 'societyId non valido' });
}

const gareKey = `gare:${sid}:gare`;
const squadreKey = `gare:${sid}:squadre`;

if (req.method === 'GET') {
const [gare, squadre] = await Promise.all([kv.get(gareKey), kv.get(squadreKey)]);
return res.status(200).json({ success: true, gare: gare || [], squadre: squadre || [] });
}

if (req.method === 'POST') {
if (!canWrite(session.role)) {
return res.status(403).json({ success: false, message: 'Permesso negato' });
}
const body = req.body || {};
const saves = [];
if (body.gare !== undefined) saves.push(kv.set(gareKey, body.gare));
if (body.squadre !== undefined) saves.push(kv.set(squadreKey, body.squadre));
if (saves.length) await Promise.all(saves);
return res.status(200).json({ success: true });
}
}

// ── GET dati principali ───────────────────────────────────────────────────
if (req.method === 'GET') {
const t0 = Date.now();

const [
athletes, evaluations, gpsData, awards, trainingSessions,
formationData, matchResults, calendarEvents, calendarResponses,
materiale, pagamenti, pagVoci, pagLabels, convocazioni, convSettings,
convBg, convBg2, posts, globalPosts, individualPassword,
ratingSheets, documents, athleteDocs, bachecaConfig, superadminBanners,
tacticalBoards, multe, surveys, surveyResponses, circuitTimes, formazioniSalvate
] = await Promise.all([
kv.get(`${prefix}:athletes`),
kv.get(`${prefix}:evaluations`),
kv.get(`${prefix}:gpsData`),
kv.get(`${prefix}:awards`),
kv.get(`${prefix}:trainingSessions`),
kv.get(`${prefix}:formationData`),
kv.get(`${prefix}:matchResults`),
kv.get(`${prefix}:calendarEvents`),
kv.get(`${prefix}:calendarResponses`),
kv.get(`${prefix}:materiale`),
kv.get(`${prefix}:pagamenti`),
kv.get(`${prefix}:pagVoci`),
kv.get(`${prefix}:pagLabels`),
kv.get(`${prefix}:convocazioni`),
kv.get(`${prefix}:convSettings`),
kv.get(`${prefix}:convBg`),
kv.get(`${prefix}:convBg2`),
kv.get(`${prefix}:posts`),
leggiPostSocieta(kv, _bSid),
kv.get(`${prefix}:individualPassword`),
kv.get(`${prefix}:ratingSheets`),
kv.get(`${prefix}:documents`),
kv.get(`${prefix}:athleteDocs`),
leggiBachecaConfig(kv, _bSid),
kv.get('global:superadminBanners'),
kv.get(`${prefix}:tacticalBoards`),
kv.get(`${prefix}:multe`),
kv.get(`${prefix}:surveys`),
kv.get(`${prefix}:surveyResponses`),
kv.get(`${prefix}:circuitTimes`),
kv.get(`${prefix}:formazioniSalvate`)
]);

const data = {
athletes: athletes || [],
evaluations: evaluations || {},
gpsData: gpsData || {},
awards: awards || {},
trainingSessions: trainingSessions || {},
formationData: formationData || { starters: [], bench: [], tokens: [] },
// Formazioni salvate (fino a 3 per sport). Vive sotto `${prefix}`, quindi e'
// isolata per annata come tutto il resto: il 2013 non vede quelle del 2012.
formazioniSalvate: Array.isArray(formazioniSalvate) ? formazioniSalvate : [],
tacticalBoards: tacticalBoards || [],
matchResults: matchResults || {},
calendarEvents: calendarEvents || {},
calendarResponses: calendarResponses || {},
materiale: materiale || { items: [], assignments: {} },
pagamenti: pagamenti || {},
pagVoci: pagVoci || null,
pagLabels: pagLabels || null,
convocazioni: convocazioni || [],
convSettings: convSettings || {},
convBg: convBg || null,
convBg2: convBg2 || null,
posts: posts || [],
globalPosts: globalPosts || [],
postImages: {},
teamName: resolvedTeamName,
individualPassword: individualPassword || '1234',
ratingSheets: ratingSheets || {},
documents: documents || [],
athleteDocs: athleteDocs || {},
bachecaConfig: bachecaConfig || {},
superadminBanners: superadminBanners || {},
multe: multe || {},
surveys: surveys || {},
surveyResponses: surveyResponses || {},
circuitTimes: circuitTimes || {}
};

console.log(`GET /api/data - annata=${annataId} user=${session.username} role=${session.role} atleti=${Array.isArray(data.athletes) ? data.athletes.length : 0} tempo=${Date.now() - t0}ms`);

const acceptEncoding = req.headers['accept-encoding'] || '';
if (acceptEncoding.includes('gzip')) {
const compressed = gzipSync(Buffer.from(JSON.stringify(data), 'utf8'));
res.setHeader('Content-Encoding', 'gzip');
res.setHeader('Content-Type', 'application/json');
res.setHeader('Vary', 'Accept-Encoding');
return res.status(200).end(compressed);
}

return res.status(200).json(data);
}

// ── POST salvataggio ──────────────────────────────────────────────────────
if (req.method === 'POST') {
const body = req.body || {};

// Banner sponsor della società. Arriva anche con annataId (l'interceptor lo
// aggiunge sempre), per questo è gestito qui prima del resto.
// Prima bastava essere loggati e si scriveva in una chiave unica per TUTTE le
// società: qualunque utente cambiava i banner visti dai genitori delle altre.
// Ora serve il permesso di scrittura e si salva solo nella propria società
// (presa dalla sessione, mai dal client).
if (body.bachecaConfig !== undefined) {
if (!session.isAuthenticated || !canWrite(session.role)) {
return res.status(401).json({ success: false, message: 'Non autorizzato' });
}
await salvaBachecaConfig(kv, _bSid, body.bachecaConfig);
return res.status(200).json({ success: true });
}

// FIX v1.5.21: calendarResponses può essere salvato da genitori (anche non autenticati)
// Il check isCalendarResponsePost è già stato fatto sopra
if (body.calendarResponses !== undefined && Object.keys(body).length === 1) {
if (session.isAuthenticated) {
  await kv.set(`${prefix}:calendarResponses`, body.calendarResponses);
  return res.status(200).json({ success: true });
}
// Genitore senza login: il client rimanda l'oggetto INTERO letto all'apertura.
// Sostituirlo così com'è permetteva a chiunque conoscesse l'annataId di
// cancellare tutte le risposte, e a due genitori in contemporanea di
// cancellarsi a vicenda. Si fonde per data+atleta e un record vince solo se
// più recente di quello salvato: una copia vecchia non riporta indietro le
// risposte date nel frattempo da altri. "Più recente" = history più lunga
// (ogni modifica del genitore aggiunge una voce), a parità lastModified:
// così un telefono con l'orologio indietro non vede la risposta scartata.
const incoming = body.calendarResponses;
if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
  return res.status(400).json({ success: false, message: 'calendarResponses non valido' });
}
const merged = (await kv.get(`${prefix}:calendarResponses`)) || {};
const _ts = r => (r && typeof r === 'object') ? (Date.parse(r.lastModified) || 0) : 0;
const _hl = r => (r && typeof r === 'object' && Array.isArray(r.history)) ? r.history.length : 0;
const _stripMarkup = o => {
  for (const k of Object.keys(o)) {
    if (typeof o[k] === 'string') o[k] = o[k].replace(/[<>"'`]/g, '');
    else if (o[k] && typeof o[k] === 'object') _stripMarkup(o[k]);
  }
};
for (const date of Object.keys(incoming)) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
  const day = incoming[date];
  if (!day || typeof day !== 'object' || Array.isArray(day)) continue;
  for (const aid of Object.keys(day)) {
    if (aid.length > 64) continue;
    const rec = day[aid];
    if (rec === null || rec === undefined) continue;
    if (typeof rec !== 'string' && typeof rec !== 'object') continue;
    if (JSON.stringify(rec).length > 20000) continue;
    // Le pagine staff mostrano status/note/by in innerHTML: da un anonimo si
    // accettano solo i due stati usati dall'app e testo senza markup.
    const _st = typeof rec === 'string' ? rec : rec.status;
    if (_st !== 'Presente' && _st !== 'Assente') continue;
    if (typeof rec === 'object') _stripMarkup(rec);
    const cur = merged[date] && merged[date][aid];
    const newer = !cur
      || (typeof cur === 'string' && typeof rec === 'object')
      || _hl(rec) > _hl(cur)
      || (_hl(rec) === _hl(cur) && _ts(rec) > _ts(cur));
    if (!newer) continue;
    if (!merged[date] || typeof merged[date] !== 'object') merged[date] = {};
    merged[date][aid] = rec;
  }
}
await kv.set(`${prefix}:calendarResponses`, merged);
return res.status(200).json({ success: true });
}

// Sondaggi: il genitore scrive SOLO surveyResponses (mai surveys), stesso
// schema di calendarResponses sopra. Validiamo ogni risposta prima di salvarla:
// un body malformato o un sondaggio già chiuso non deve scrivere silenziosamente.
if (body.surveyResponses !== undefined && Object.keys(body).length === 1) {
  const existingSurveys = (await kv.get(`${prefix}:surveys`)) || {};
  const incoming = body.surveyResponses || {};
  const validated = {};
  for (const surveyId of Object.keys(incoming)) {
    const perAthlete = incoming[surveyId] || {};
    const validAthleteEntries = {};
    for (const athleteId of Object.keys(perAthlete)) {
      const entry = perAthlete[athleteId];
      if (entry && isValidSurveyResponse(existingSurveys, surveyId, entry.choices)) {
        validAthleteEntries[athleteId] = {
          choices: entry.choices,
          respondedAt: Date.now()
        };
      }
    }
    if (Object.keys(validAthleteEntries).length > 0) {
      validated[surveyId] = validAthleteEntries;
    }
  }
  if (Object.keys(validated).length === 0) {
    return res.status(400).json({ success: false, message: 'Risposta sondaggio non valida o sondaggio chiuso' });
  }
  // Merge con le risposte esistenti (altri sondaggi/atleti non toccati da questa richiesta)
  const existingResponses = (await kv.get(`${prefix}:surveyResponses`)) || {};
  for (const surveyId of Object.keys(validated)) {
    existingResponses[surveyId] = Object.assign({}, existingResponses[surveyId] || {}, validated[surveyId]);
  }
  await kv.set(`${prefix}:surveyResponses`, existingResponses);
  return res.status(200).json({ success: true });
}

// athleteDocs: documenti caricati dai genitori (link Google Drive)
// Accessibile senza canWrite — il genitore carica il proprio documento
if (body.athleteDocs !== undefined && Object.keys(body).length === 1) {
// Le regole (un solo atleta esistente per richiesta, tipi ammessi, pulizia di
// url e testi per chi non ha login) stanno in ./_athlete-docs.js.
const _docAnonimo = !session.isAuthenticated;
let _docAthletes = [];
if (_docAnonimo) {
  // Il genitore non ha login: limite per IP, così il solo link dell'annata non
  // basta a svuotare o riscrivere i documenti di tutta la squadra in un colpo.
  const _docIp = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'noip';
  const _docRlKey = `ratelimit:athletedocs:${_docIp}`;
  const _docN = await kv.incr(_docRlKey);
  if (_docN === 1) await kv.expire(_docRlKey, 3600);
  if (_docN > 30) {
    return res.status(429).json({ success: false, message: 'Troppe modifiche ai documenti. Riprova tra un\'ora.' });
  }
  _docAthletes = (await kv.get(`${prefix}:athletes`)) || [];
}
// Merge sui docs esistenti (non sovrascrive tutto); un valore null elimina.
const existing = await kv.get(`${prefix}:athleteDocs`) || {};
const _docEsito = applicaAthleteDocs(existing, body.athleteDocs, { anonimo: _docAnonimo, athletes: _docAthletes });
if (!_docEsito.ok) {
  return res.status(_docEsito.status).json({ success: false, message: _docEsito.message });
}
await kv.set(`${prefix}:athleteDocs`, existing);
return res.status(200).json({ success: true });
}

// ── Copia singolo atleta/staff in un'altra annata (solo admin, stessa società) ──
if (body._action === 'copy-athlete') {
  if (String(session.role || '').toLowerCase() !== 'admin')
    return res.status(403).json({ success: false, message: 'Solo admin può copiare atleti' });
  const destId = String(body.destAnnataId || '').replace(/[^a-z0-9_-]/gi, '').slice(0, 40);
  if (!destId) return res.status(400).json({ success: false, message: 'annata destinazione mancante' });
  if (destId === annataId) return res.status(400).json({ success: false, message: 'Annata sorgente e destinazione coincidono' });
  // Verifica che l'annata di destinazione appartenga alla STESSA società
  const al2 = (await kv.get('annate:list')) || [];
  const destMeta = al2.find(a => String(a.id) === destId);
  if (destMeta && destMeta.societyId !== session.societyId)
    return res.status(403).json({ success: false, message: 'Annata di un\'altra società' });
  const athleteId = String(body.athleteId || '');
  if (!athleteId) return res.status(400).json({ success: false, message: 'athleteId mancante' });
  // Legge atleta dalla sorgente
  const srcAthletes = (await kv.get(`${prefix}:athletes`)) || [];
  const src = srcAthletes.find(a => String(a.id) === athleteId);
  if (!src) return res.status(404).json({ success: false, message: 'Atleta non trovato' });
  // Legge atleti della destinazione
  const destPrefix = `annate:${destId}`;
  let destAthletes = (await kv.get(`${destPrefix}:athletes`)) || [];
  if (!Array.isArray(destAthletes)) destAthletes = [];
  // Skip se esiste già (stesso nome+cognome, case-insensitive)
  const srcName = String(src.name || '').trim().toLowerCase();
  const already = destAthletes.some(a => String(a.name || '').trim().toLowerCase() === srcName);
  if (already) return res.status(200).json({ success: true, skipped: true, message: 'Atleta già presente nell\'annata di destinazione' });
  // Copia con nuovo id, azzera campi specifici dell'annata corrente
  const copy = { ...src, id: crypto.randomUUID().replace(/-/g,'').slice(0,16), infortunato: false, dataRientro: null, archived: false, archivedAt: null };
  destAthletes.push(copy);
  await kv.set(`${destPrefix}:athletes`, destAthletes);
  return res.status(200).json({ success: true, skipped: false });
}

if (!canWrite(session.role)) {
return res.status(403).json({ success: false, message: 'Permesso negato' });
}

// Patch dei Risultati fuori misura: si rifiuta l'INTERA richiesta prima di
// scrivere qualunque chiave, altrimenti atleti/valutazioni verrebbero salvati
// e i Risultati no, lasciando l'annata a meta' fra due stati.
if (body.matchResultsPatch !== undefined && body.matchResults === undefined
    && (patchTroppoGrande(body.matchResultsPatch) || patchOltreLimiti(body.matchResultsPatch))) {
  const _msg = 'Modifiche ai Risultati troppo grandi per un solo salvataggio: ricarica la pagina e riprova.';
  return res.status(413).json({ success: false, error: _msg, message: _msg });
}
// L'archivio Risultati per la patch si legge QUI, prima di scrivere qualunque
// chiave: se non è un oggetto (array/stringa) si rifiuta tutto senza toccarlo,
// invece di applicare la patch a un valore che JSON perderebbe in silenzio.
let _curMatchResults;
if (body.matchResultsPatch && typeof body.matchResultsPatch === 'object' && body.matchResults === undefined) {
  const _letto = await kv.get(`${prefix}:matchResults`);
  if (_letto != null && (typeof _letto !== 'object' || Array.isArray(_letto))) {
    console.error(`[POST] matchResults non oggetto annata=${annataId} tipo=${Array.isArray(_letto) ? 'array' : typeof _letto}`);
    const _msg = "Archivio Risultati in formato non valido: contatta l'amministratore.";
    return res.status(500).json({ success: false, error: _msg, message: _msg });
  }
  _curMatchResults = _letto || {};
}

// ── Limite demo: max atleti/dirigenti/allenatori (schede rosa) per società con plan 'demo' ──
if (body.athletes !== undefined && session.societyId) {
  const licKey = await kv.get(`licenze_society:${session.societyId}`);
  const lic = licKey ? await kv.get(`licenze:${licKey}`) : null;
  if (lic && lic.plan === 'demo' && lic.demoLimits) {
    const list = body.athletes || [];
    const nonGuestCount = list.filter(a => !a.isGuest && !a.isStaff).length;
    if (nonGuestCount > lic.demoLimits.maxAtleti) {
      return res.status(403).json({
        success: false,
        message: `Hai raggiunto il limite di ${lic.demoLimits.maxAtleti} atleti della prova gratuita. Contattaci per passare a un piano a pagamento.`
      });
    }
    // Le schede "Staff" (isStaff:true) sono membri della rosa senza credenziali
    // proprie (diverse dagli account utente con login, già limitati in
    // api/auth/manage.js) — stessa convenzione già usata lato client
    // (script.js) per distinguere dirigente da allenatore: sottostringa
    // "dirigente" nel campo role, case-insensitive.
    const isDirigenteStaff = a => a.isStaff && String(a.role || '').toLowerCase().includes('dirigente');
    const dirigentiCount = list.filter(isDirigenteStaff).length;
    if (dirigentiCount > lic.demoLimits.maxDirigenti) {
      return res.status(403).json({
        success: false,
        message: `Hai raggiunto il limite di ${lic.demoLimits.maxDirigenti} dirigente della prova gratuita. Contattaci per passare a un piano a pagamento.`
      });
    }
    const allenatoriCount = list.filter(a => a.isStaff && !isDirigenteStaff(a)).length;
    if (allenatoriCount > lic.demoLimits.maxCoach) {
      return res.status(403).json({
        success: false,
        message: `Hai raggiunto il limite di ${lic.demoLimits.maxCoach} allenatore della prova gratuita. Contattaci per passare a un piano a pagamento.`
      });
    }
  }
}

if (body.athletes !== undefined) await kv.set(`${prefix}:athletes`, body.athletes);
if (body.evaluations !== undefined) await kv.set(`${prefix}:evaluations`, body.evaluations);
// Il client salva le valutazioni come DIFFERENZA (evaluationsPatch) e non piu'
// come archivio intero: un dispositivo con dati vecchi cancellava le presenze
// salvate nel frattempo da un altro. body.evaluations resta per il reset annata,
// il ripristino backup e i client non ancora aggiornati.
let mergedEvaluations;
if (body.evaluationsPatch && typeof body.evaluationsPatch === 'object' && body.evaluations === undefined) {
  const cur = (await kv.get(`${prefix}:evaluations`)) || {};
  applyEvalPatch(cur, body.evaluationsPatch);
  await kv.set(`${prefix}:evaluations`, cur);
  mergedEvaluations = cur;
}
if (body.gpsData !== undefined) await kv.set(`${prefix}:gpsData`, body.gpsData);
if (body.awards !== undefined) await kv.set(`${prefix}:awards`, body.awards);
if (body.trainingSessions !== undefined) await kv.set(`${prefix}:trainingSessions`, body.trainingSessions);
if (body.formationData !== undefined) await kv.set(`${prefix}:formationData`, body.formationData);
if (body.formazioniSalvate !== undefined) await kv.set(`${prefix}:formazioniSalvate`, body.formazioniSalvate);
if (body.tacticalBoards !== undefined) await kv.set(`${prefix}:tacticalBoards`, body.tacticalBoards);
if (body.matchResults !== undefined) await kv.set(`${prefix}:matchResults`, body.matchResults);
// Come le valutazioni: il client manda i Risultati come DIFFERENZA per
// partita e per campo. Un PC aperto da ore riscriveva tutto matchResults e
// cancellava la gara salvata nel frattempo dal telefono (?action=match-gara).
// body.matchResults resta per ripristino backup, cambio stagione e client vecchi
// (se arrivano entrambi vince l'archivio intero e la patch si ignora).
let mergedMatchResults;
if (_curMatchResults) {
  const cur = _curMatchResults; // letto e controllato prima delle scritture
  applyMatchPatch(cur, body.matchResultsPatch);
  await kv.set(`${prefix}:matchResults`, cur);
  mergedMatchResults = cur;
}
if (body.calendarEvents !== undefined) await kv.set(`${prefix}:calendarEvents`, body.calendarEvents);
if (body.calendarResponses !== undefined) await kv.set(`${prefix}:calendarResponses`, body.calendarResponses);
if (body.materiale !== undefined) await kv.set(`${prefix}:materiale`, body.materiale);
// Password Individual: solo admin. Il POST generico chiede solo canWrite, quindi
// senza questo vincolo un Coach L1 la cambiava mandando {individualPassword:'0000'},
// scavalcando l'endpoint dedicato change-individual-pwd che invece pretende admin
// + password attuale verificata lato server. Non si può però eliminare la riga: il
// ripristino da backup (public/index.html:3690) rimanda il payload intero del GET,
// che include individualPassword (riga 3347), e l'admin deve poterlo ripristinare.
const _isAdmin = String(session.role || '').toLowerCase() === 'admin';
if (_isAdmin && body.individualPassword !== undefined) await kv.set(`${prefix}:individualPassword`, body.individualPassword);
if (body.pagamenti !== undefined) await kv.set(`${prefix}:pagamenti`, body.pagamenti);
if (body.pagVoci !== undefined) await kv.set(`${prefix}:pagVoci`, body.pagVoci);
if (body.pagLabels !== undefined) await kv.set(`${prefix}:pagLabels`, body.pagLabels);
if (body.multe !== undefined) await kv.set(`${prefix}:multe`, body.multe);
if (body.ratingSheets !== undefined) await kv.set(`${prefix}:ratingSheets`, body.ratingSheets);
if (body.documents !== undefined) await kv.set(`${prefix}:documents`, body.documents);
if (body.athleteDocs !== undefined) await kv.set(`${prefix}:athleteDocs`, body.athleteDocs);

// Log scaricamento documento (aggiorna solo il campo downloadLog)
if (body.athleteDocDownload !== undefined) {
  const { athleteId, docKey, user } = body.athleteDocDownload;
  if (athleteId && docKey) {
    const existing = await kv.get(`${prefix}:athleteDocs`) || {};
    if (existing[athleteId] && existing[athleteId][docKey]) {
      existing[athleteId][docKey].downloadLog = { user: user || 'coach', at: new Date().toISOString() };
      await kv.set(`${prefix}:athleteDocs`, existing);
    }
  }
}
if (body.convocazioni !== undefined) await kv.set(`${prefix}:convocazioni`, body.convocazioni);
if (body.convSettings !== undefined) await kv.set(`${prefix}:convSettings`, body.convSettings);

if (body.convBg !== undefined) { if (body.convBg) await kv.set(`${prefix}:convBg`, body.convBg); else await kv.del(`${prefix}:convBg`); }
if (body.convBg2 !== undefined) { if (body.convBg2) await kv.set(`${prefix}:convBg2`, body.convBg2); else await kv.del(`${prefix}:convBg2`); }

if (body.posts !== undefined) await kv.set(`${prefix}:posts`, body.posts);
if (body.surveys !== undefined) await kv.set(`${prefix}:surveys`, body.surveys);
// Scrittura staff di surveyResponses: solo per eliminare un sondaggio (rimuove
// anche le sue risposte in un'unica richiesta insieme a body.surveys). Diverso
// dal ramo genitore (riga ~3396): qui siamo già dentro canWrite(), nessun
// vincolo di "una sola chiave" perché la richiesta è autenticata staff.
if (body.surveyResponses !== undefined) await kv.set(`${prefix}:surveyResponses`, body.surveyResponses);
if (body.circuitTimes !== undefined) await kv.set(`${prefix}:circuitTimes`, body.circuitTimes);

// Comunicati "di società" (visibili a tutte le annate della società) e loro
// immagini: salvati nella società della sessione, mai in una chiave comune.
// Tra gli id si contano anche i comunicati che arrivano in questa stessa
// richiesta, così l'immagine di un comunicato nuovo finisce al posto giusto.
if (Object.keys(body).some(k => k.startsWith('postImg_'))) {
const societyPostIds = new Set([
...(await leggiPostSocieta(kv, _bSid)),
...(Array.isArray(body.globalPosts) ? body.globalPosts : [])
].filter(p => p && p.id).map(p => String(p.id)));
for (const key of Object.keys(body)) {
if (key.startsWith('postImg_')) {
const postId = key.replace('postImg_', '');
if (societyPostIds.has(postId)) await salvaImmaginePost(kv, _bSid, postId, body[key]);
else await kv.set(`${prefix}:${key}`, body[key]);
}
}
}

if (body.globalPosts !== undefined) await salvaPostSocieta(kv, _bSid, body.globalPosts);

console.log(`POST /api/data - annata=${annataId} user=${session.username} role=${session.role}`);
// Le versioni fuse tornano al client, che le adotta come nuova base delle patch
const out = { success: true };
if (mergedEvaluations) out.evaluations = mergedEvaluations;
if (mergedMatchResults) out.matchResults = mergedMatchResults;
return res.status(200).json(out);
}

return res.status(405).json({ success: false, message: 'Metodo non consentito' });

} catch (error) {
console.error('Errore in /api/data:', error);
return res.status(500).json({ success: false, message: 'Errore del server' });
}
}
