// [GEMINI-MOD 2026-11-29] Modulo vocale gratuito per Andamento Gara (Web Speech API + parser locale)
// Funzioni pure per interpretare comandi vocali in italiano (Gol, Ammonizione,
// Espulsione, Sostituzione, Nota) e associare atleti/numeri di maglia della rosa
// senza chiamate AI esterne. Testabile in Node.js (scripts/test-gara-voce.mjs).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.GaraVoce = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var NUMERI_BASE = {
    zero: 0, uno: 1, una: 1, un: 1, due: 2, du: 2, tre: 3, quattro: 4, quattr: 4,
    cinque: 5, cinqu: 5, sei: 6, sette: 7, sett: 7, otto: 8, ott: 8, nove: 9, nov: 9,
    dieci: 10, undici: 11, undic: 11, dodici: 12, dodic: 12, tredici: 13, tredic: 13,
    quattordici: 14, quattordic: 14, quindici: 15, quindic: 15, sedici: 16, sedic: 16,
    diciassette: 17, diciassett: 17, diciotto: 18, diciott: 18, diciannove: 19, diciannov: 19,
    venti: 20, trenta: 30, quaranta: 40, cinquanta: 50, sessanta: 60, settanta: 70, ottanta: 80, novanta: 90,
    primo: 1, secondo: 2, terzo: 3, quarto: 4, quinto: 5,
    sesto: 6, settimo: 7, ottavo: 8, nono: 9, decimo: 10
  };

  var DECINE = [
    ['novant', 90], ['ottant', 80], ['settant', 70], ['sessant', 60],
    ['cinquant', 50], ['quarant', 40], ['trent', 30], ['vent', 20]
  ];

  var STOPWORDS = new Set([
    'il', 'lo', 'la', 'i', 'gli', 'le', 'un', 'uno', 'una',
    'di', 'del', 'dello', 'della', 'dei', 'degli', 'delle',
    'a', 'al', 'allo', 'alla', 'ai', 'agli', 'alle',
    'da', 'dal', 'per', 'con', 'su', 'in', 'nel', 'nella',
    'gol', 'goal', 'rete', 'segna', 'segnato', 'marcato', 'marcatore', 'nostro',
    // 'giallo' e 'rosso' NON stanno qui: sono anche cognomi (Rosso e' comune in
    // Piemonte) e da stopword quel giocatore non si troverebbe mai. Quando
    // indicano il cartellino li toglie togliInnesco() prima di cercare l'atleta.
    'ammonizione', 'ammonito', 'ammonita', 'ammonire', 'cartellino',
    'espulsione', 'espulso', 'espulsa', 'espellere',
    'sostituzione', 'sostituisci', 'sostituire', 'cambio', 'cambia', 'esce', 'entra', 'fuori', 'dentro', 'togli', 'leva', 'metti',
    'numero', 'maglia', 'giocatore', 'atleta', 'minuto', 'ha', 'e'
  ]);

  function normalizzaTesto(s) {
    return String(s || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[’'`]/g, ' ')
      .replace(/[^a-z0-9+\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function parolaANumero(tok) {
    var t = normalizzaTesto(tok).replace(/(esimo|esima)$/, '');
    if (!t) return null;
    if (/^\d+$/.test(t)) return Number(t);
    if (Object.prototype.hasOwnProperty.call(NUMERI_BASE, t)) return NUMERI_BASE[t];
    for (var i = 0; i < DECINE.length; i++) {
      var pref = DECINE[i][0];
      var val = DECINE[i][1];
      if (t.indexOf(pref) === 0) {
        var resto = t.slice(pref.length).replace(/^[iaeo]/, '');
        if (!resto) return val;
        if (Object.prototype.hasOwnProperty.call(NUMERI_BASE, resto) && NUMERI_BASE[resto] < 10) {
          return val + NUMERI_BASE[resto];
        }
        // Gestione composti tipo "ventitre" -> pref "vent", resto "itre" -> tolta 'i' -> "tre"
        var resto2 = t.slice(pref.length + 1);
        if (Object.prototype.hasOwnProperty.call(NUMERI_BASE, resto2) && NUMERI_BASE[resto2] < 10) {
          return val + NUMERI_BASE[resto2];
        }
      }
    }
    return null;
  }

  function levenshtein(a, b) {
    var m = a.length, n = b.length;
    if (!m) return n;
    if (!n) return m;
    var prev = new Array(n + 1);
    var curr = new Array(n + 1);
    for (var j = 0; j <= n; j++) prev[j] = j;
    for (var i = 1; i <= m; i++) {
      curr[0] = i;
      for (var k = 1; k <= n; k++) {
        var cost = a[i - 1] === b[k - 1] ? 0 : 1;
        curr[k] = Math.min(prev[k] + 1, curr[k - 1] + 1, prev[k - 1] + cost);
      }
      var tmp = prev; prev = curr; curr = tmp;
    }
    return prev[n];
  }

  function similarita(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    var maxLen = Math.max(a.length, b.length);
    return maxLen ? (maxLen - levenshtein(a, b)) / maxLen : 0;
  }

  // Estrae un eventuale riferimento esplicito al minuto e restituisce il testo
  // ripulito (cosi' "al 23" non viene scambiato per la maglia numero 23).
  function estraiMinuto(norm) {
    if (!norm) return { minTesto: '', resto: norm };

    var mInt = norm.match(/\b(?:all\s+)?intervallo(?:\s+(\d+))?\b/);
    if (mInt) {
      return {
        minTesto: mInt[1] ? 'int ' + mInt[1] : 'int',
        resto: norm.replace(mInt[0], ' ').replace(/\s+/g, ' ').trim()
      };
    }

    // Es. "al 45 piu 2", "minuto 45+2", "45+2"
    var mRec = norm.match(/\b(?:(?:al\s+)?minuto\s+|al\s+)?(\d{1,3})\s*(?:\+|piu)\s*(\d{1,2})\b/);
    if (mRec) {
      return {
        minTesto: mRec[1] + '+' + mRec[2],
        resto: norm.replace(mRec[0], ' ').replace(/\s+/g, ' ').trim()
      };
    }

    // Es. "al 23", "al 23esimo", "minuto 18", "al minuto ventiquattro"
    var mMin = norm.match(/\b(?:(?:al\s+)?minuto|al)\s+([a-z0-9]+)\b/);
    if (mMin) {
      var val = parolaANumero(mMin[1]);
      if (val !== null && val >= 0 && val <= 150) {
        return {
          minTesto: String(val),
          resto: norm.replace(mMin[0], ' ').replace(/\s+/g, ' ').trim()
        };
      }
    }

    return { minTesto: '', resto: norm };
  }

  function rilevaTipo(norm, avversarioNorm) {
    if (!norm) return '';

    // 1. Nota esplicita
    if (/^(?:nota|appunto|ricorda)\b/.test(norm)) return 'nota';

    // 2. Gol avversario (prima del gol nostro!)
    if (/\b(?:gol|goal|rete|segna|ha segnato|marcato)\b/.test(norm)) {
      if (/\b(?:avversari[oa]?|loro|subit[oa]|ospit[ei]|contrar[io])\b/.test(norm)) {
        return 'gol-avv';
      }
      if (avversarioNorm && avversarioNorm.length >= 3 && norm.indexOf(avversarioNorm) !== -1) {
        return 'gol-avv';
      }
    }

    // 3. Sostituzione / cambio
    var haEsce = /\b(?:esce|uscito|uscita|fuori|togli|leva)\b/.test(norm);
    var haEntra = /\b(?:entra|entrato|entrata|dentro|metti)\b/.test(norm);
    if (/\b(?:sostituzion[ei]|sostituisc[ia]|sostituire|cambio|cambia)\b/.test(norm) || (haEsce && haEntra)) {
      return 'cambio';
    }

    // 4. Espulsione / 5. Ammonizione con parole inequivocabili
    if (RE_ESPULSIONE.test(norm)) return 'espulsione';
    if (RE_AMMONIZIONE.test(norm)) return 'ammonizione';

    // 6. Gol nostro (prima di "rosso"/"giallo" da soli: "Gol Rosso" e' un gol)
    if (/\b(?:gol|goal|rete|segna|ha segnato|marcato)\b/.test(norm)) {
      return 'gol';
    }

    // 7. "Rosso Bianchi" / "Giallo al 7": colore da solo
    if (/\brosso\b/.test(norm)) return 'espulsione';
    if (/\bgiallo\b/.test(norm)) return 'ammonizione';

    return '';
  }

  var RE_ESPULSIONE = /\b(?:espulsion[ei]|espuls[oa]|espellere|cartellino rosso|doppio giallo)\b/;
  var RE_AMMONIZIONE = /\b(?:ammonizion[ei]|ammonit[oa]|ammonire|cartellino giallo)\b/;

  // Toglie la parola che ha deciso il tipo, cosi' non viene presa per un
  // cognome: "Ammonito Rosso" -> "Rosso", "Rosso Bianchi" -> "Bianchi".
  // Nel gol taglia anche l'assist: "Gol di Menegon, assist di Conti" e' di Menegon.
  function togliInnesco(norm, tipo) {
    var s = norm;
    if (tipo === 'espulsione') {
      s = RE_ESPULSIONE.test(s) ? s.replace(RE_ESPULSIONE, ' ') : s.replace(/\brosso\b/, ' ');
    } else if (tipo === 'ammonizione') {
      s = RE_AMMONIZIONE.test(s) ? s.replace(RE_AMMONIZIONE, ' ') : s.replace(/\bgiallo\b/, ' ');
    } else if (tipo === 'gol') {
      s = s.replace(/\b(?:assist|passaggio|servito|su passaggio)\b.*$/, ' ');
    }
    return s.replace(/\s+/g, ' ').trim();
  }

  function preparaAtleti(lista) {
    return (lista || []).map(function (p) {
      var nomeNorm = normalizzaTesto(p.name || '');
      var tokens = nomeNorm ? nomeNorm.split(' ').filter(Boolean) : [];
      var num = p.num != null && String(p.num).trim() !== '' ? Number(p.num) : null;
      return {
        raw: p,
        id: String(p.id),
        name: String(p.name || ''),
        num: Number.isFinite(num) ? num : null,
        nomeNorm: nomeNorm,
        tokens: tokens
      };
    });
  }

  function estraiNumeriMaglia(segmentoNorm) {
    var numeri = [];
    var mEsplicito = segmentoNorm.match(/\b(?:numero|maglia|n|il|la)\s+([a-z0-9]+)\b/g) || [];
    mEsplicito.forEach(function (pezzo) {
      var tok = pezzo.split(/\s+/).pop();
      var v = parolaANumero(tok);
      if (v !== null && v > 0 && v <= 99) numeri.push(v);
    });
    var tokens = segmentoNorm.split(' ').filter(Boolean);
    tokens.forEach(function (tok) {
      if (STOPWORDS.has(tok)) return;
      var v = parolaANumero(tok);
      if (v !== null && v > 0 && v <= 99 && numeri.indexOf(v) === -1) numeri.push(v);
    });
    return numeri;
  }

  // Calcola il punteggio di compatibilita' di un giocatore rispetto a un testo.
  function valutaAtleta(atleta, segNorm, tokensUtili, numeriTrovati) {
    if (atleta.num !== null && numeriTrovati.indexOf(atleta.num) !== -1) {
      return { atleta: atleta, score: 1.0, modo: 'numero' };
    }
    if (!tokensUtili.length || !atleta.tokens.length) {
      return { atleta: atleta, score: 0, modo: '' };
    }

    // Match esatto nome completo dentro la frase
    if (atleta.nomeNorm && segNorm.indexOf(atleta.nomeNorm) !== -1) {
      return { atleta: atleta, score: 1.0, modo: 'nome-completo' };
    }

    var best = 0;
    var exactTokens = 0;
    for (var i = 0; i < atleta.tokens.length; i++) {
      var pt = atleta.tokens[i];
      if (pt.length < 2) continue;
      for (var j = 0; j < tokensUtili.length; j++) {
        var ut = tokensUtili[j];
        if (ut.length < 2) continue;
        if (pt === ut) {
          exactTokens++;
          // Leggero bonus se il token corrisponde all'ultimo token (tipicamente il cognome)
          var s = i === atleta.tokens.length - 1 ? 0.96 : 0.90;
          if (s > best) best = s;
        } else if (pt.length >= 3 && ut.length >= 3) {
          var sim = similarita(pt, ut);
          // Prefisso condiviso (es. troncamenti)
          if (pt.indexOf(ut) === 0 || ut.indexOf(pt) === 0) {
            sim = Math.max(sim, 0.85);
          }
          if (sim > best) best = sim;
        }
      }
    }

    if (exactTokens >= 2) best = Math.max(best, 0.99);
    return { atleta: atleta, score: best, modo: best >= 0.9 ? 'esatto' : 'fuzzy' };
  }

  function cercaMigliorAtleta(segmentoNorm, listaAtleti, escludiId) {
    var candidati = preparaAtleti(listaAtleti).filter(function (a) {
      return !escludiId || a.id !== String(escludiId);
    });
    if (!candidati.length || !segmentoNorm) {
      return { match: null, ambiguo: false, opzioni: [] };
    }

    var numeriTrovati = estraiNumeriMaglia(segmentoNorm);
    var tokensUtili = segmentoNorm.split(' ').filter(function (t) {
      return t && !STOPWORDS.has(t) && !/^\d+$/.test(t);
    });

    var valutati = candidati.map(function (a) {
      return valutaAtleta(a, segmentoNorm, tokensUtili, numeriTrovati);
    }).filter(function (r) {
      return r.score >= 0.72;
    }).sort(function (a, b) {
      return b.score - a.score;
    });

    if (!valutati.length) {
      return { match: null, ambiguo: false, opzioni: [] };
    }

    var top = valutati[0];
    var pari = valutati.filter(function (r) {
      return Math.abs(r.score - top.score) <= 0.03;
    });

    return {
      match: top.atleta.raw,
      score: top.score,
      ambiguo: pari.length > 1,
      opzioni: pari.slice(0, 4).map(function (r) { return r.atleta.raw; })
    };
  }

  function estraiSegmentiCambio(norm) {
    var esceIdx = norm.search(/\b(?:esce|uscito|uscita|fuori|togli|leva)\b/);
    var entraIdx = norm.search(/\b(?:entra|entrato|entrata|dentro|metti)\b/);

    if (esceIdx !== -1 && entraIdx !== -1) {
      if (esceIdx < entraIdx) {
        return {
          segEsce: norm.slice(esceIdx, entraIdx).trim(),
          segEntra: norm.slice(entraIdx).trim()
        };
      }
      return {
        segEntra: norm.slice(entraIdx, esceIdx).trim(),
        segEsce: norm.slice(esceIdx).trim()
      };
    }

    // Forme brevi: "cambio Rossi per Bianchi", "sostituzione 7 al posto di 14", "cambia Rossi con Bianchi"
    var pulita = norm.replace(/\b(?:sostituzion[ei]|sostituisc[ia]|sostituire|cambio|cambia)\b/g, ' ').replace(/\s+/g, ' ').trim();
    var mSep = pulita.match(/^(.+?)\s+(?:per|con|al posto di|->)\s+(.+)$/);
    if (mSep) {
      return { segEsce: mSep[1].trim(), segEntra: mSep[2].trim() };
    }

    // Solo due parole o numeri: "cambio Rossi Bianchi" / "cambio 7 14"
    var parti = pulita.split(' ').filter(function (t) { return t && !STOPWORDS.has(t); });
    if (parti.length === 2) {
      return { segEsce: parti[0], segEntra: parti[1] };
    }

    if (esceIdx !== -1) return { segEsce: norm.slice(esceIdx).trim(), segEntra: '' };
    if (entraIdx !== -1) return { segEsce: '', segEntra: norm.slice(entraIdx).trim() };
    return { segEsce: pulita, segEntra: pulita };
  }

  // Interpreta una frase trascritta in italiano e restituisce un oggetto strutturato
  // pronto per pre-compilare #evPannello in public/gara/index.html.
  function interpretaComando(testo, opts) {
    opts = opts || {};
    var orig = String(testo || '').trim();
    var norm = normalizzaTesto(orig);
    var avvNorm = normalizzaTesto(opts.avversario || '');

    var estMin = estraiMinuto(norm);
    var minTesto = estMin.minTesto;
    var resto = estMin.resto;
    var tipo = rilevaTipo(resto, avvNorm);

    var res = {
      ok: false,
      tipo: tipo,
      playerId: '',
      playerName: '',
      playerInId: '',
      playerInName: '',
      minTesto: minTesto,
      nota: '',
      testoOriginale: orig,
      avvisi: [],
      candidatiEsce: [],
      candidatiEntra: []
    };

    if (!tipo) {
      res.avvisi.push('Evento non riconosciuto: pronuncia "gol", "ammonizione", "espulsione" o "cambio".');
      return res;
    }

    if (tipo === 'gol-avv') {
      res.ok = true;
      return res;
    }

    if (tipo === 'nota') {
      res.nota = orig.replace(/^(?:nota|appunto|ricorda)\s*[:,-]?\s*/i, '').trim();
      res.ok = !!res.nota;
      if (!res.ok) res.avvisi.push('Testo della nota mancante.');
      return res;
    }

    var convocati = opts.convocati || [];
    var inCampo = (opts.inCampo && opts.inCampo.length) ? opts.inCampo : convocati;
    var panchina = (opts.panchina && opts.panchina.length) ? opts.panchina : convocati;

    if (tipo === 'cambio') {
      var segs = estraiSegmentiCambio(resto);
      var rEsce = cercaMigliorAtleta(segs.segEsce, inCampo, '');
      if (!rEsce.match && inCampo !== convocati) {
        rEsce = cercaMigliorAtleta(segs.segEsce, convocati, '');
      }
      if (rEsce.match) {
        res.playerId = String(rEsce.match.id);
        res.playerName = String(rEsce.match.name || '');
        if (rEsce.ambiguo) {
          res.candidatiEsce = rEsce.opzioni;
          res.avvisi.push('Possibile omonimia su chi esce: verifica il nome selezionato.');
        }
      } else {
        res.avvisi.push('Atleta in uscita non riconosciuto.');
      }

      var rEntra = cercaMigliorAtleta(segs.segEntra, panchina, res.playerId);
      if (!rEntra.match && panchina !== convocati) {
        rEntra = cercaMigliorAtleta(segs.segEntra, convocati, res.playerId);
      }
      if (rEntra.match) {
        res.playerInId = String(rEntra.match.id);
        res.playerInName = String(rEntra.match.name || '');
        if (rEntra.ambiguo) {
          res.candidatiEntra = rEntra.opzioni;
          res.avvisi.push('Possibile omonimia su chi entra: verifica il nome selezionato.');
        }
      } else {
        res.avvisi.push('Atleta in entrata non riconosciuto.');
      }

      res.ok = !!(res.playerId && res.playerInId && res.playerId !== res.playerInId);
      return res;
    }

    // Gol, Ammonizione, Espulsione
    var pool = (tipo === 'gol') ? inCampo : convocati;
    var restoGioc = togliInnesco(resto, tipo);
    var rGioc = cercaMigliorAtleta(restoGioc, pool, '');
    if (!rGioc.match && pool !== convocati) {
      rGioc = cercaMigliorAtleta(restoGioc, convocati, '');
    }
    if (rGioc.match) {
      res.playerId = String(rGioc.match.id);
      res.playerName = String(rGioc.match.name || '');
      res.ok = true;
      if (rGioc.ambiguo) {
        res.candidatiEsce = rGioc.opzioni;
        res.avvisi.push('Possibile omonimia: verifica l\'atleta selezionato.');
      }
    } else {
      res.avvisi.push('Atleta non riconosciuto nella lista convocati.');
    }

    return res;
  }

  function ottieniSpeechCtor() {
    if (typeof window === 'undefined') return null;
    return window.SpeechRecognition || window.webkitSpeechRecognition || null;
  }

  function supportato() {
    return !!ottieniSpeechCtor();
  }

  function messaggioErroreSpeech(code) {
    switch (code) {
      case 'not-allowed':
      case 'service-not-allowed':
        return 'Permesso microfono negato dal browser.';
      case 'no-speech':
        return 'Nessuna voce rilevata: riprova avvicinandoti al microfono.';
      case 'audio-capture':
        return 'Nessun microfono disponibile su questo dispositivo.';
      case 'network':
        return 'Riconoscimento vocale non disponibile senza connessione dati.';
      case 'aborted':
        return '';
      default:
        return 'Errore riconoscimento vocale (' + (code || 'sconosciuto') + ').';
    }
  }

  // Crea un controller leggero attorno alla Web Speech API nativa (gratis, no backend).
  function creaRiconoscimento(handlers) {
    handlers = handlers || {};
    var Ctor = ottieniSpeechCtor();
    if (!Ctor) return null;
    var rec = new Ctor();
    rec.lang = handlers.lang || 'it-IT';
    rec.interimResults = true;
    rec.continuous = false;
    rec.maxAlternatives = 3;

    var concluso = false;

    rec.onstart = function () {
      concluso = false;
      if (handlers.onStart) handlers.onStart();
    };
    rec.onresult = function (ev) {
      var interim = '';
      var finale = '';
      var alternative = [];
      for (var i = ev.resultIndex; i < ev.results.length; i++) {
        var r = ev.results[i];
        if (r.isFinal) {
          finale += r[0].transcript + ' ';
          for (var a = 0; a < r.length; a++) {
            if (r[a] && r[a].transcript) alternative.push(r[a].transcript.trim());
          }
        } else {
          interim += r[0].transcript + ' ';
        }
      }
      if (interim.trim() && handlers.onInterim) handlers.onInterim(interim.trim());
      if (finale.trim() && !concluso) {
        concluso = true;
        if (handlers.onResult) handlers.onResult(finale.trim(), alternative);
      }
    };
    rec.onerror = function (ev) {
      var msg = messaggioErroreSpeech(ev && ev.error);
      if (msg && handlers.onError) handlers.onError(msg, ev && ev.error);
    };
    rec.onend = function () {
      if (handlers.onEnd) handlers.onEnd();
    };

    return {
      start: function () { rec.start(); },
      stop: function () { try { rec.stop(); } catch (e) {} },
      abort: function () { try { rec.abort(); } catch (e) {} }
    };
  }

  return {
    normalizzaTesto: normalizzaTesto,
    parolaANumero: parolaANumero,
    estraiMinuto: estraiMinuto,
    interpretaComando: interpretaComando,
    supportato: supportato,
    creaRiconoscimento: creaRiconoscimento
  };
});
// [/GEMINI-MOD]
