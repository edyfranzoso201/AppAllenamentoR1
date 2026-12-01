// [GEMINI-MOD 2026-11-29] Test unitari del parser vocale di Andamento Gara
// Esegui: node scripts/test-gara-voce.mjs
import { createRequire } from 'module';
import assert from 'assert/strict';

const require = createRequire(import.meta.url);
const GV = require('../public/gara/gara-voce.js');

let n = 0;
function t(nome, fn) { fn(); n++; console.log('ok -', nome); }

const inCampo = [
  { id: '1', name: 'Marco Rossi', num: 9 },
  { id: '2', name: 'Luca Bianchi', num: 5 },
  { id: '3', name: 'Andrei Bivol', num: 7 },
  { id: '4', name: 'Davide De Luca', num: 10 }
];
const panchina = [
  { id: '5', name: 'Matteo Conti', num: 14 },
  { id: '6', name: 'Simone Verdi', num: 11 }
];
const convocati = inCampo.concat(panchina);
const opts = { convocati, inCampo, panchina, avversario: 'Olympic Collegno' };

t('gol per cognome', () => {
  const r = GV.interpretaComando('Gol di Rossi', opts);
  assert.equal(r.ok, true);
  assert.equal(r.tipo, 'gol');
  assert.equal(r.playerId, '1');
  assert.equal(r.minTesto, '');
});

t('gol per numero di maglia in cifre', () => {
  const r = GV.interpretaComando('Gol numero 10', opts);
  assert.equal(r.ok, true);
  assert.equal(r.tipo, 'gol');
  assert.equal(r.playerId, '4');
});

t('gol per numero di maglia a parole con minuto', () => {
  const r = GV.interpretaComando('Gol del nove al ventiquattro', opts);
  assert.equal(r.ok, true);
  assert.equal(r.tipo, 'gol');
  assert.equal(r.playerId, '1');
  assert.equal(r.minTesto, '24');
});

t('gol con cognome leggermente storpiato (fuzzy)', () => {
  const r = GV.interpretaComando('rete di Bivo', opts);
  assert.equal(r.ok, true);
  assert.equal(r.tipo, 'gol');
  assert.equal(r.playerId, '3');
});

t('gol avversari generico', () => {
  const r = GV.interpretaComando('Gol avversari al 18', opts);
  assert.equal(r.ok, true);
  assert.equal(r.tipo, 'gol-avv');
  assert.equal(r.minTesto, '18');
});

t('gol avversari con nome squadra avversaria', () => {
  const r = GV.interpretaComando('Ha segnato Olympic Collegno', opts);
  assert.equal(r.ok, true);
  assert.equal(r.tipo, 'gol-avv');
});

t('ammonizione per cognome e minuto con recupero', () => {
  const r = GV.interpretaComando('Ammonito Bianchi al 45 più 2', opts);
  assert.equal(r.ok, true);
  assert.equal(r.tipo, 'ammonizione');
  assert.equal(r.playerId, '2');
  assert.equal(r.minTesto, '45+2');
});

t('ammonizione colloquiale cartellino giallo su panchinaro', () => {
  const r = GV.interpretaComando('Giallo a Conti', opts);
  assert.equal(r.ok, true);
  assert.equal(r.tipo, 'ammonizione');
  assert.equal(r.playerId, '5');
});

t('espulsione rosso diretto', () => {
  const r = GV.interpretaComando('Espulso il 5', opts);
  assert.equal(r.ok, true);
  assert.equal(r.tipo, 'espulsione');
  assert.equal(r.playerId, '2');
});

t('sostituzione esce X entra Y', () => {
  const r = GV.interpretaComando('Cambio esce Rossi entra Conti', opts);
  assert.equal(r.ok, true);
  assert.equal(r.tipo, 'cambio');
  assert.equal(r.playerId, '1');
  assert.equal(r.playerInId, '5');
});

t('sostituzione ordine inverso entra Y esce X', () => {
  const r = GV.interpretaComando("Sostituzione entra Verdi esce Bivol all'intervallo", opts);
  assert.equal(r.ok, true);
  assert.equal(r.tipo, 'cambio');
  assert.equal(r.playerId, '3');
  assert.equal(r.playerInId, '6');
  assert.equal(r.minTesto, 'int');
});

t('sostituzione forma breve con numeri', () => {
  const r = GV.interpretaComando('Cambio 7 per 11', opts);
  assert.equal(r.ok, true);
  assert.equal(r.tipo, 'cambio');
  assert.equal(r.playerId, '3');
  assert.equal(r.playerInId, '6');
});

t('nota testuale', () => {
  const r = GV.interpretaComando('Nota: rigore parato al 30', opts);
  assert.equal(r.ok, true);
  assert.equal(r.tipo, 'nota');
  assert.equal(r.minTesto, '30');
});

t('omonimia cognome segnala avviso ma seleziona un candidato', () => {
  const r = GV.interpretaComando('Gol Rossi', {
    convocati: [
      { id: '1', name: 'Marco Rossi', num: 9 },
      { id: '9', name: 'Andrea Rossi', num: 8 }
    ],
    inCampo: [
      { id: '1', name: 'Marco Rossi', num: 9 },
      { id: '9', name: 'Andrea Rossi', num: 8 }
    ],
    panchina: []
  });
  assert.equal(r.ok, true);
  assert.equal(r.avvisi.length > 0, true);
  assert.equal(r.candidatiEsce.length, 2);
});

t('frase non valida restituisce ok=false con avviso', () => {
  const r = GV.interpretaComando('Buongiorno mister', opts);
  assert.equal(r.ok, false);
  assert.equal(r.avvisi.length > 0, true);
});

t('minuto ordinale complesso (ventiquattresimo e diciassettesimo)', () => {
  const r1 = GV.interpretaComando('Gol Rossi al ventiquattresimo', opts);
  assert.equal(r1.ok, true);
  assert.equal(r1.minTesto, '24');
  const r2 = GV.interpretaComando('Ammonito Bianchi al diciassettesimo', opts);
  assert.equal(r2.ok, true);
  assert.equal(r2.minTesto, '17');
});

t('sostituisci X con Y e doppio giallo', () => {
  const r1 = GV.interpretaComando('Sostituisci Rossi con Conti', opts);
  assert.equal(r1.ok, true);
  assert.equal(r1.tipo, 'cambio');
  assert.equal(r1.playerId, '1');
  assert.equal(r1.playerInId, '5');
  const r2 = GV.interpretaComando('Doppio giallo a Bianchi', opts);
  assert.equal(r2.ok, true);
  assert.equal(r2.tipo, 'espulsione');
  assert.equal(r2.playerId, '2');
});

// Cognomi uguali alle parole del cartellino: prima "Gol Rosso" diventava
// un'espulsione e il giocatore Rosso/Giallo non si trovava mai.
const colori = { convocati: [
  { id: 'r', name: 'Marco Rosso', num: 9 }, { id: 'g', name: 'Simone Giallo', num: 11 },
  { id: 'b', name: 'Luca Bianchi', num: 5 }], avversario: 'Moncalieri' };
colori.inCampo = colori.convocati.slice(0, 1).concat(colori.convocati.slice(2));
colori.panchina = [colori.convocati[1]];

t('cognome Rosso: gol, ammonizione ed espulsione', () => {
  let r = GV.interpretaComando('Gol Rosso', colori);
  assert.equal(r.tipo, 'gol'); assert.equal(r.playerId, 'r');
  r = GV.interpretaComando('Ammonito Rosso', colori);
  assert.equal(r.tipo, 'ammonizione'); assert.equal(r.playerId, 'r');
  r = GV.interpretaComando('Cartellino rosso a Rosso', colori);
  assert.equal(r.tipo, 'espulsione'); assert.equal(r.playerId, 'r');
});

t('colore da solo resta un cartellino', () => {
  let r = GV.interpretaComando('Rosso Bianchi', colori);
  assert.equal(r.tipo, 'espulsione'); assert.equal(r.playerId, 'b');
  r = GV.interpretaComando('Giallo a Bianchi', colori);
  assert.equal(r.tipo, 'ammonizione'); assert.equal(r.playerId, 'b');
});

t('cognome Giallo entra nel cambio', () => {
  const r = GV.interpretaComando('Cambio esce Bianchi entra Giallo', colori);
  assert.equal(r.ok, true); assert.equal(r.playerId, 'b'); assert.equal(r.playerInId, 'g');
});

t('nel gol l assist non diventa il marcatore', () => {
  const r = GV.interpretaComando('Gol di Rossi, assist di Bianchi', opts);
  assert.equal(r.tipo, 'gol'); assert.equal(r.playerId, '1');
});

console.log('\nTotale test superati:', n);
// [/GEMINI-MOD]
