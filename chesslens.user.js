// ==UserScript==
// @name         ChessLens (Analysis)
// @namespace    chesslens
// @version      1.1.2
// @description  Local Stockfish best-move overlay for chess.com and Lichess analysis/review/study/bot pages. No live PvP assistance.
// @author       ChessLens
// @match        https://www.chess.com/*
// @match        https://chess.com/*
// @match        https://lichess.org/*
// @match        https://www.lichess.org/*
// @run-at       document-idle
// @grant        GM_addStyle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @connect      cdn.jsdelivr.net
// @connect      unpkg.com
// @noframes
// ==/UserScript==

(() => {
  'use strict';

  // ----------------------------- config ------------------------------------
  // Stockfish engine (single-file JS build). Loaded once over HTTPS.
  // Default is a single JS file (no separate .wasm) for maximum compatibility
  // on iPhone Userscripts / Safari. You can swap to a stronger build if desired.
  const ENGINE_URL = 'https://cdn.jsdelivr.net/npm/stockfish.js@10.0.2/stockfish.js';
  // Alternative (stronger, but needs separate .wasm fetch):
  // const ENGINE_URL = 'https://cdn.jsdelivr.net/npm/stockfish@16.0.0/src/stockfish-nnue-16-single.js';

  // Pages where this overlay is allowed to run.
  // Live person-vs-person games are intentionally excluded.
  function isAllowedPage() {
    const host = location.hostname.toLowerCase();
    const path = location.pathname.toLowerCase();
    const params = new URLSearchParams(location.search);

    if (host.endsWith('lichess.org')) {
      // Allow analysis/study/training/practice/broadcast/opening.
      // Block live game pages (plain /<id> URLs) to avoid live PvP assistance.
      if (/^\/(analysis|study|training|practice|broadcast|opening|features)/.test(path)) return true;
      // Allow user game review pages like /@/name/gameId
      if (/^\/@\/.+/.test(path)) return true;
      // Block plain 8/12-char game URLs (live or finished direct game view).
      if (/^\/[a-zA-Z0-9]{8}([\/]|$)/.test(path)) return false;
      if (/^\/[a-zA-Z0-9]{12}([\/]|$)/.test(path)) return false;
      return false;
    }

    if (host.endsWith('chess.com')) {
      // Explicitly blocked: live PvP.
      if (path.startsWith('/game/live')) return false;
      if (path.startsWith('/play/online')) return false;
      if (path.startsWith('/live')) return false;

      // Allowed: analysis, review, computer/bots, puzzles, lessons/practice, daily/correspondence review.
      if (path.startsWith('/analysis')) return true;
      if (path.startsWith('/game/daily')) return true;
      if (path.startsWith('/game/computer')) return true;
      if (path.startsWith('/play/computer')) return true;
      if (path.startsWith('/play/coach')) return true;
      if (path.startsWith('/puzzles')) return true;
      if (path.startsWith('/practice')) return true;
      if (path.startsWith('/lesson')) return true;
      if (path.startsWith('/home')) return false;
      // Game review pages look like /game/live/<id>?... sometimes used for review; block unknown.
      // If it's a /game/ path that isn't daily/computer, block to be safe.
      if (path.startsWith('/game/')) return false;
      // Default: allow analysis-like pages where board appears but not live play.
      // For safety on chess.com, only allow known-good paths.
      return false;
    }
    return false;
  }

  if (!isAllowedPage()) return;

  // ----------------------------- storage -----------------------------------
  const DEFAULTS = { depth: 16, movetime: 1500, showSecondary: false, enabled: true, scale: 1 };
  function loadSettings() {
    try {
      const raw = typeof GM_getValue === 'function' ? GM_getValue('chesslens_settings', null) : localStorage.getItem('chesslens_settings');
      const obj = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : {};
      return {
        depth: clamp(Number(obj.depth ?? DEFAULTS.depth), 8, 24),
        movetime: clamp(Number(obj.movetime ?? DEFAULTS.movetime), 300, 4000),
        showSecondary: !!obj.showSecondary,
        enabled: obj.enabled !== false,
        scale: clamp(Number(obj.scale ?? DEFAULTS.scale), 0.5, 1.6),
      };
    } catch { return { ...DEFAULTS }; }
  }
  function saveSettings(s) {
    try {
      const raw = JSON.stringify(s);
      if (typeof GM_setValue === 'function') GM_setValue('chesslens_settings', raw);
      else localStorage.setItem('chesslens_settings', raw);
    } catch {}
  }
  let settings = loadSettings();

  // ----------------------------- network helper ----------------------------
  function fetchText(url) {
    // Prefer GM_xmlhttpRequest (works in Userscripts/Tampermonkey and can bypass CORS).
    if (typeof GM_xmlhttpRequest === 'function') {
      return new Promise((resolve, reject) => {
        GM_xmlhttpRequest({
          method: 'GET',
          url,
          responseType: 'text',
          onload: (r) => {
            if (r.status >= 200 && r.status < 300 && r.responseText) resolve(r.responseText);
            else reject(new Error('HTTP ' + r.status + ' loading engine'));
          },
          onerror: () => reject(new Error('Network error loading engine')),
          ontimeout: () => reject(new Error('Timeout loading engine')),
        });
      });
    }
    return fetch(url, { cache: 'force-cache' }).then(r => {
      if (!r.ok) throw new Error('HTTP ' + r.status + ' loading engine');
      return r.text();
    });
  }

  // ----------------------------- utils -------------------------------------
  const FILES = 'abcdefgh';
  const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function otherColor(c) { return c === 'w' ? 'b' : 'w'; }
  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function svgEl(name, attrs) {
    const n = document.createElementNS('http://www.w3.org/2000/svg', name);
    for (const k in attrs) n.setAttribute(k, String(attrs[k]));
    return n;
  }

  // --------------------------- board reading -------------------------------
  // Ported from the original ChessLens DOM reader (board pieces + highlights).

  function tag(elm) { return (elm && elm.tagName ? elm.tagName : '').toUpperCase(); }

  function deepQueryBoards(root = document) {
    let list = [...root.querySelectorAll('wc-chess-board, chess-board, cg-board')];
    if (list.length) return list;
    const visit = (node) => {
      for (const e of node.querySelectorAll('*')) {
        if (e.shadowRoot) {
          const inner = e.shadowRoot.querySelectorAll('wc-chess-board, chess-board, cg-board');
          if (inner.length) { list.push(...inner); return; }
          visit(e.shadowRoot);
          if (list.length) return;
        }
      }
    };
    visit(root);
    return list;
  }

  function boardKind(board) { return tag(board) === 'CG-BOARD' ? 'lichess' : 'chesscom'; }

  function findBoard(win = window, root = document) {
    const list = deepQueryBoards(root);
    let best = null, bestArea = 0;
    for (const e of list) {
      const r = e.getBoundingClientRect();
      if (r.width < 140 || r.height < 140) continue;
      const ratio = r.width / r.height;
      if (ratio < 0.78 || ratio > 1.28) continue;
      if (r.bottom <= 0 || r.right <= 0 || r.top >= win.innerHeight || r.left >= win.innerWidth) continue;
      const st = win.getComputedStyle(e);
      if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') continue;
      const area = r.width * r.height;
      if (area > bestArea) { best = e; bestArea = area; }
    }
    return best;
  }

  function pieceRoot(board) { return board.shadowRoot || board; }

  function gridToPlacement(grid) {
    return grid.map(row => {
      let out = '', empty = 0;
      for (const cell of row) {
        if (!cell) empty++;
        else { if (empty) { out += String(empty); empty = 0; } out += cell; }
      }
      if (empty) out += String(empty);
      return out || '8';
    }).join('/');
  }

  function placementToGrid(placement) {
    const grid = Array.from({ length: 8 }, () => Array(8).fill(null));
    const rows = String(placement || '').split('/');
    if (rows.length !== 8) return null;
    for (let r = 0; r < 8; r++) {
      let f = 0;
      for (const ch of rows[r]) {
        if (ch >= '1' && ch <= '8') f += Number(ch);
        else if ('pnbrqkPNBRQK'.includes(ch)) { if (f > 7) return null; grid[r][f++] = ch; }
        else return null;
      }
      if (f !== 8) return null;
    }
    return grid;
  }

  function hasTwoKings(placement) {
    let w = 0, b = 0;
    for (const ch of String(placement || '')) { if (ch === 'K') w++; else if (ch === 'k') b++; }
    return w === 1 && b === 1;
  }

  function placementToMap(placement) {
    const grid = placementToGrid(placement);
    const map = {};
    if (!grid) return map;
    for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) if (grid[r][f]) map[FILES[f] + (8 - r)] = grid[r][f];
    return map;
  }

  function normalizeFen(raw) {
    if (typeof raw !== 'string') return null;
    const parts = raw.trim().split(/\s+/);
    if (parts.length < 2) return null;
    if (parts.length === 2) parts.push('-', '-', '0', '1');
    else if (parts.length === 3) parts.push('-', '0', '1');
    else if (parts.length === 4) parts.push('0', '1');
    else if (parts.length === 5) parts.push('1');
    const fen = parts.slice(0, 6).join(' ');
    return placementToGrid(fen.split(' ')[0]) ? fen : null;
  }

  function flipTurnFen(fen) {
    const parts = normalizeFen(fen)?.split(' ');
    if (!parts) return null;
    parts[1] = parts[1] === 'w' ? 'b' : 'w';
    return parts.join(' ');
  }

  // --- chess.com
  function readChessComPlacement(board) {
    const root = pieceRoot(board);
    const grid = Array.from({ length: 8 }, () => Array(8).fill(null));
    for (const piece of root.querySelectorAll('.piece')) {
      let code = null, file = -1, rank = -1;
      for (const cls of piece.classList) {
        if (/^[wb][pnbrqk]$/.test(cls)) code = cls;
        const m = /^square-([1-8])([1-8])$/.exec(cls);
        if (m) { file = Number(m[1]) - 1; rank = Number(m[2]) - 1; }
      }
      if (!code || file < 0 || rank < 0) continue;
      const type = {p:'p',n:'n',b:'b',r:'r',q:'q',k:'k'}[code[1]];
      grid[7 - rank][file] = code[0] === 'w' ? type.toUpperCase() : type;
    }
    return gridToPlacement(grid);
  }
  function readChessComOrientation(board) {
    if (board.classList.contains('flipped') || board.hasAttribute('flipped')) return 'black';
    if (board.getAttribute('orientation') === 'black') return 'black';
    return 'white';
  }
  function chessComHighlightEls(board) {
    const out = [];
    for (const hl of pieceRoot(board).querySelectorAll('[class*="highlight"][class*="square-"]')) {
      const cl = hl.classList;
      if (cl.contains('hover') || cl.contains('selected') || cl.contains('premove') || cl.contains('check')) continue;
      out.push(hl);
    }
    return out;
  }
  function chessComHighlightSquares(board) {
    const out = [];
    for (const hl of chessComHighlightEls(board)) {
      const m = /square-([1-8])([1-8])/.exec(String(hl.className || ''));
      if (m) out.push(FILES[Number(m[1]) - 1] + m[2]);
    }
    return [...new Set(out)];
  }
  function turnFromChessComHighlights(board) {
    const root = pieceRoot(board);
    for (const hl of chessComHighlightEls(board)) {
      const m = /square-([1-8])([1-8])/.exec(String(hl.className || ''));
      if (!m) continue;
      const sqClass = `square-${m[1]}${m[2]}`;
      const piece = [...root.querySelectorAll('.piece')].find(p => p.classList.contains(sqClass));
      if (!piece) continue;
      const pieceClass = [...piece.classList].find(c => /^[wb][pnbrqk]$/.test(c));
      if (pieceClass) return { turn: pieceClass[0] === 'w' ? 'b' : 'w', source: 'highlight' };
    }
    return null;
  }
  function chessComTurn(board, win = window) {
    try {
      const move = new URLSearchParams(win.location.search).get('move');
      if (move != null && /^\d+$/.test(move)) {
        const ply = Number(move);
        if (ply > 0) return { turn: ply % 2 === 0 ? 'w' : 'b', source: 'url-ply' };
      }
    } catch {}
    let nodes = [...win.document.querySelectorAll('wc-simple-move-list .node')];
    if (!nodes.length) nodes = [...win.document.querySelectorAll('.node.white-move, .node.black-move, .main-line-ply')];
    nodes = nodes.filter(n => n.closest('wc-simple-move-list, .move-list, .play-controller-moveList, [class*="move-list"]') || nodes.length < 6);
    if (nodes.length) {
      let selectedIndex = -1;
      for (let i = nodes.length - 1; i >= 0; i--) {
        const n = nodes[i];
        if (n.classList.contains('selected') || n.querySelector('.selected, [aria-selected="true"], [aria-current="true"]')) { selectedIndex = i; break; }
      }
      if (selectedIndex >= 0) return { turn: selectedIndex % 2 === 0 ? 'b' : 'w', source: 'move-list-selected' };
      const last = nodes[nodes.length - 1];
      const cls = String(last.className || '');
      if (/black-move/.test(cls)) return { turn: 'w', source: 'move-list-last' };
      if (/white-move/.test(cls)) return { turn: 'b', source: 'move-list-last' };
      return { turn: nodes.length % 2 === 0 ? 'w' : 'b', source: 'move-list-count' };
    }
    const lastMove = turnFromChessComHighlights(board);
    if (lastMove) return lastMove;
    return { turn: 'w', source: 'default' };
  }

  // --- lichess
  function readLichessOrientation(board) {
    const wrap = board.closest && board.closest('.cg-wrap');
    if (wrap && wrap.classList.contains('orientation-black')) return 'black';
    return 'white';
  }
  function computedTranslate(elm, win) {
    const tr = win.getComputedStyle(elm).transform;
    if (!tr || tr === 'none') return { x: 0, y: 0 };
    const m2 = /^matrix\(([^)]+)\)$/.exec(tr);
    if (m2) { const p = m2[1].split(',').map(Number); return { x: p[4] || 0, y: p[5] || 0 }; }
    const m3 = /^matrix3d\(([^)]+)\)$/.exec(tr);
    if (m3) { const p = m3[1].split(',').map(Number); return { x: p[12] || 0, y: p[13] || 0 }; }
    return { x: 0, y: 0 };
  }
  function cellToSquare(col, row, orientation) {
    if (col < 0 || col > 7 || row < 0 || row > 7) return null;
    const file = orientation === 'black' ? 7 - col : col;
    const rank = orientation === 'black' ? row + 1 : 8 - row;
    return FILES[file] + rank;
  }
  function squareToCell(sq, orientation) {
    const file = sq.charCodeAt(0) - 97;
    const rank = Number(sq[1]) - 1;
    if (file < 0 || file > 7 || rank < 0 || rank > 7) return null;
    return { col: orientation === 'black' ? 7 - file : file, row: orientation === 'black' ? rank : 7 - rank };
  }
  function lichessSquareOf(elm, board, orientation, win) {
    const r = board.getBoundingClientRect();
    const sq = r.width / 8;
    if (!sq || !Number.isFinite(sq)) return null;
    const { x, y } = computedTranslate(elm, win);
    return cellToSquare(Math.round(x / sq), Math.round(y / sq), orientation);
  }
  function readLichessPlacement(board, win = window) {
    const root = pieceRoot(board);
    if (root.querySelector('piece.anim, piece.dragging')) return null;
    const orientation = readLichessOrientation(board);
    const grid = Array.from({ length: 8 }, () => Array(8).fill(null));
    for (const piece of root.querySelectorAll('piece')) {
      if (piece.classList.contains('ghost') || piece.classList.contains('fading')) continue;
      const classes = [...piece.classList];
      const colorToken = classes.find(c => c === 'white' || c === 'black');
      const roleToken = classes.find(c => ['pawn','knight','bishop','rook','queen','king'].includes(c));
      if (!colorToken || !roleToken) continue;
      const sq = lichessSquareOf(piece, board, orientation, win);
      if (!sq) continue;
      const file = sq.charCodeAt(0) - 97;
      const rank = Number(sq[1]) - 1;
      const type = {pawn:'p',knight:'n',bishop:'b',rook:'r',queen:'q',king:'k'}[roleToken];
      grid[7 - rank][file] = colorToken === 'white' ? type.toUpperCase() : type;
    }
    return gridToPlacement(grid);
  }
  function lastMoveSquares(board, win, orientation) {
    const out = [];
    for (const e of pieceRoot(board).querySelectorAll('square.last-move')) {
      const sq = lichessSquareOf(e, board, orientation, win);
      if (sq) out.push(sq);
    }
    return [...new Set(out)];
  }
  function lichessTurn(board, placement, win = window) {
    const running = win.document.querySelector('.rclock.running, .clock.running');
    if (running) {
      const cls = String(running.className || '');
      if (/\b(white|rclock-white|clock-white)\b/.test(cls)) return { turn: 'w', source: 'clock' };
      if (/\b(black|rclock-black|clock-black)\b/.test(cls)) return { turn: 'b', source: 'clock' };
    }
    const orientation = readLichessOrientation(board);
    const map = placementToMap(placement);
    for (const sq of lastMoveSquares(board, win, orientation)) {
      const p = map[sq];
      if (p) return { turn: p === p.toUpperCase() ? 'b' : 'w', source: 'last-move' };
    }
    // Lichess analysis: when a move list is selected, infer from ply count.
    const moves = [...win.document.querySelectorAll('kwdb, .analyse__moves move, .tview2 move')].filter(m => !m.classList.contains('empty'));
    if (moves.length) {
      // active move is the last .active
      const activeIdx = moves.findIndex(m => m.classList.contains('active') || m.classList.contains('current'));
      const ply = activeIdx >= 0 ? (activeIdx + 1) : moves.length;
      return { turn: ply % 2 === 0 ? 'w' : 'b', source: 'move-list' };
    }
    if (win.document.querySelector('main.puzzle, .puzzle__controls, .puzzle__side')) {
      return { turn: orientation === 'black' ? 'b' : 'w', source: 'puzzle-bottom' };
    }
    return { turn: 'w', source: 'default' };
  }

  function castlingFromPlacement(placement) {
    const map = placementToMap(placement);
    let rights = '';
    if (map.e1 === 'K') { if (map.h1 === 'R') rights += 'K'; if (map.a1 === 'R') rights += 'Q'; }
    if (map.e8 === 'k') { if (map.h8 === 'r') rights += 'k'; if (map.a8 === 'r') rights += 'q'; }
    return rights || '-';
  }
  function enPassantFromSquares(placement, squares) {
    if (!Array.isArray(squares) || squares.length !== 2) return '-';
    const [a,b] = squares;
    if (!a || !b || a[0] !== b[0]) return '-';
    const ra = Number(a[1]), rb = Number(b[1]);
    if (Math.abs(ra - rb) !== 2) return '-';
    const map = placementToMap(placement);
    const pa = map[a], pb = map[b];
    const aPawn = pa && pa.toLowerCase() === 'p' ? pa : null;
    const bPawn = pb && pb.toLowerCase() === 'p' ? pb : null;
    if (!!aPawn === !!bPawn) return '-';
    const landed = aPawn || bPawn;
    const rank = aPawn ? ra : rb;
    const white = landed === 'P';
    if (white ? rank !== 4 : rank !== 5) return '-';
    return a[0] + (white ? 3 : 6);
  }

  function readDomState(board, kind, win = window) {
    let placement = null, orientation = 'white', turnInfo = { turn: 'w', source: 'default' }, epSquares = [];
    if (kind === 'lichess') {
      orientation = readLichessOrientation(board);
      placement = readLichessPlacement(board, win);
      if (!placement || !hasTwoKings(placement)) return null;
      turnInfo = lichessTurn(board, placement, win);
      epSquares = lastMoveSquares(board, win, orientation);
    } else {
      orientation = readChessComOrientation(board);
      placement = readChessComPlacement(board);
      if (!placement || !hasTwoKings(placement)) return null;
      turnInfo = chessComTurn(board, win);
      epSquares = chessComHighlightSquares(board);
    }
    const castling = castlingFromPlacement(placement);
    const ep = enPassantFromSquares(placement, epSquares);
    const fen = `${placement} ${turnInfo.turn} ${castling} ${ep} 0 1`;
    return { fen, placement, orientation, kind, turnSource: turnInfo.source };
  }

  function siteLabel() {
    const host = location.hostname.toLowerCase();
    if (host.endsWith('chess.com')) return 'chess.com';
    if (host.endsWith('lichess.org')) return 'Lichess';
    return host;
  }

  // Lightweight FEN sanity check (Stockfish is the real validator).
  function basicFenOk(fen) {
    const n = normalizeFen(fen);
    if (!n) return false;
    const parts = n.split(' ');
    if (parts.length < 6) return false;
    const grid = placementToGrid(parts[0]);
    if (!grid) return false;
    let wk=0,bk=0; for (const row of grid) for (const c of row) { if(c==='K')wk++; if(c==='k')bk++; }
    return wk===1 && bk===1 && (parts[1]==='w' || parts[1]==='b');
  }

  // ----------------------------- engine ------------------------------------
  // Runs Stockfish in a Web Worker. Uses a CDN build so the userscript stays a single file.

  class Engine {
    constructor() {
      this.worker = null;
      this.ready = false;
      this.readyPromise = null;
      this.listeners = new Set();
      this.queue = [];
      this.current = null; // { resolve, reject, lines, bestmove, id }
      this.reqSeq = 0;
    }
    on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
    emit(msg) { for (const fn of this.listeners) try { fn(msg); } catch {} }

    async ensure() {
      if (this.ready && this.worker) return;
      if (this.readyPromise) return this.readyPromise;
      this.readyPromise = this._boot();
      return this.readyPromise;
    }

    async _boot() {
      this._killWorker();
      const base = ENGINE_URL.replace(/[^/]+$/, '');

      // Fetch engine source so we can run it inside a blob worker (avoids CDN importScripts/CSP issues).
      let engineSource = null;
      try { engineSource = await fetchText(ENGINE_URL); } catch (e) {
        // fallback: we'll try importScripts directly
        engineSource = null;
      }

      const prefix = `
        self.window = self;
        self.Module = self.Module || {};
        self.Module.locateFile = function(path, prefix) {
          if (/\\.wasm$/i.test(path)) return ${JSON.stringify(base)} + path;
          return (prefix || '') + path;
        };
        self.Module.mainScriptUrlOrBlob = ${JSON.stringify(ENGINE_URL)};
      `;
      const workerSource = engineSource
        ? (prefix + "\n" + engineSource)
        : (prefix + "\nimportScripts(" + JSON.stringify(ENGINE_URL) + ");");

      const blob = new Blob([workerSource], { type: 'application/javascript' });
      const url = URL.createObjectURL(blob);
      let w;
      try {
        w = new Worker(url);
      } catch (e) {
        URL.revokeObjectURL(url);
        throw new Error('Could not start Stockfish worker. ' + (e && e.message ? e.message : e) + '. On some sites CSP blocks blob workers.');
      }
      this.worker = w;
      w.onmessage = (e) => this._onMessage(typeof e.data === 'string' ? e.data : '');
      w.onerror = (e) => {
        const msg = (e && e.message) ? e.message : 'Stockfish worker error (CSP/network block)';
        this.emit({ type: 'error', error: msg });
        if (this.current) { const c = this.current; this.current = null; c.reject(new Error(msg)); }
        this.ready = false;
      };
      // UCI handshake
      await this._postAndWaitReady();
      this.ready = true;
      URL.revokeObjectURL(url);
    }

    _post(cmd) { if (this.worker) this.worker.postMessage(cmd); }

    _postAndWaitReady() {
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => { cleanup(); reject(new Error('Stockfish did not answer (timeout).')); }, 15000);
        const on = (line) => {
          if (line === 'uciok') this._post('isready');
          if (line === 'readyok') { cleanup(); resolve(); }
        };
        const cleanup = () => { clearTimeout(t); this._handshakeListener = null; };
        this._handshakeListener = on;
        this._post('uci');
      });
    }

    _onMessage(line) {
      line = String(line || '').trim();
      if (!line) return;
      if (this._handshakeListener) { this._handshakeListener(line); /* don't return; may also be useful */ }
      if (line.startsWith('info ')) {
        const parsed = parseInfo(line);
        if (parsed && this.current) {
          // keep best per multipv
          const mpv = parsed.multipv || 1;
          this.current.linesByMpv.set(mpv, { multipv: mpv, score: parsed.score || null, pv: parsed.pv || [] });
          this.current.depth = parsed.depth || this.current.depth;
          this.current.nodes = parsed.nodes || this.current.nodes;
          this.current.nps = parsed.nps || this.current.nps;
          const lines = [...this.current.linesByMpv.values()].sort((a,b)=>a.multipv-b.multipv).filter(l=>l.pv.length);
          this.emit({ type: 'update', id: this.current.id, lines, depth: this.current.depth, nodes: this.current.nodes, nps: this.current.nps });
        }
        return;
      }
      if (line.startsWith('bestmove ')) {
        const bm = line.split(/\s+/)[1] || null;
        if (this.current) {
          const c = this.current;
          const lines = [...c.linesByMpv.values()].sort((a,b)=>a.multipv-b.multipv).filter(l=>l.pv.length);
          if (bm && bm !== '(none)' && !lines.length) lines.push({ multipv: 1, score: null, pv: [bm] });
          this.current = null;
          c.resolve({ id: c.id, bestmove: bm, lines, depth: c.depth, nodes: c.nodes, nps: c.nps });
        }
        return;
      }
    }

    async analyze(fen, { depth, movetime, multiPv }) {
      await this.ensure();
      // cancel previous
      if (this.current) {
        try { this._post('stop'); } catch {}
        const c = this.current; this.current = null;
        c.reject(new Error('cancelled'));
      }
      const id = ++this.reqSeq;
      return new Promise((resolve, reject) => {
        this.current = { id, resolve, reject, linesByMpv: new Map(), depth: 0, nodes: 0, nps: 0 };
        try {
          this._post('setoption name MultiPV value ' + Math.max(1, Math.min(5, multiPv || 1)));
          this._post('ucinewgame');
          this._post('position fen ' + fen);
          this._post(`go depth ${Math.max(1, depth|0)} movetime ${Math.max(100, movetime|0)}`);
        } catch (e) {
          this.current = null;
          reject(e);
        }
      });
    }

    stop() {
      try { this._post('stop'); } catch {}
      if (this.current) { const c = this.current; this.current = null; c.reject(new Error('cancelled')); }
    }

    _killWorker() {
      try { if (this.worker) this.worker.terminate(); } catch {}
      this.worker = null;
      this.ready = false;
      this.readyPromise = null;
    }
  }

  function parseInfo(line) {
    // example: info depth 14 seldepth 20 multipv 1 score cp 34 nodes 12345 nps 54321 pv e2e4 e7e5
    const out = { depth: 0, multipv: 1, score: null, pv: [], nodes: 0, nps: 0 };
    const parts = line.split(/\s+/);
    for (let i = 1; i < parts.length; i++) {
      const t = parts[i];
      if (t === 'depth') out.depth = Number(parts[++i]) || 0;
      else if (t === 'multipv') out.multipv = Number(parts[++i]) || 1;
      else if (t === 'nodes') out.nodes = Number(parts[++i]) || 0;
      else if (t === 'nps') out.nps = Number(parts[++i]) || 0;
      else if (t === 'score') {
        const kind = parts[++i];
        if (kind === 'cp') out.score = { type: 'cp', value: Number(parts[++i]) || 0 };
        else if (kind === 'mate') out.score = { type: 'mate', value: Number(parts[++i]) || 0 };
      } else if (t === 'pv') {
        out.pv = parts.slice(i + 1).filter(x => /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(x));
        break;
      }
    }
    return out.pv.length || out.depth ? out : null;
  }

  const engine = new Engine();

  // ----------------------------- UI ----------------------------------------
  const HOST_ID = 'chesslens-userscript-host';
  const ARROW_COLORS = ['#4ade80', '#60a5fa', '#fbbf24'];

  function ensureHost() {
    let host = document.getElementById(HOST_ID);
    if (host) return host;
    host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
    document.documentElement.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      :host{all:initial}
      .cl-wrap{position:fixed;top:0;left:0;width:0;height:0;pointer-events:none;font-family:system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#e7ecef}
      .cl-arrows{position:fixed;top:0;left:0;width:0;height:0;pointer-events:none;overflow:visible}
      .cl-panel{position:fixed;top:16px;right:16px;width:290px;background:rgba(28,30,33,.96);border:1px solid rgba(255,255,255,.12);border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,.35);pointer-events:auto;backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);transform-origin:top right;touch-action:none}
      .cl-head{display:flex;align-items:center;gap:8px;padding:10px 10px 8px 12px;cursor:move;user-select:none;border-bottom:1px solid rgba(255,255,255,.08);touch-action:none}
      .cl-dot{width:9px;height:9px;border-radius:50%;background:#9aa3ad;flex:0 0 auto}
      .cl-dot[data-s="ok"]{background:#4ade80;box-shadow:0 0 0 3px rgba(74,222,128,.15)}
      .cl-dot[data-s="work"]{background:#fbbf24;box-shadow:0 0 0 3px rgba(251,191,36,.15)}
      .cl-dot[data-s="err"]{background:#f87171;box-shadow:0 0 0 3px rgba(248,113,113,.15)}
      .cl-brand{font-weight:700;font-size:13px;letter-spacing:.2px}
      .cl-site{font-size:11px;color:#aab3bd;margin-left:2px}
      .cl-sp{flex:1}
      .cl-x{background:transparent;border:0;color:#c7ced6;font-size:16px;cursor:pointer;padding:2px 6px;border-radius:6px}
      .cl-x:hover{background:rgba(255,255,255,.08);color:#fff}
      .cl-body{padding:10px 12px}
      .cl-eval{font-size:28px;font-weight:800;line-height:1.1;min-width:72px}
      .cl-eval[data-t="good"]{color:#7ee28a}
      .cl-eval[data-t="bad"]{color:#ff8f8f}
      .cl-eval[data-t="equal"]{color:#eef2f5}
      .cl-row{display:flex;align-items:flex-start;gap:10px}
      .cl-status{font-size:12px;color:#d6dde3;line-height:1.35}
      .cl-depth{font-size:11px;color:#9aa3ad;margin-top:4px;min-height:14px}
      .cl-lines{margin:10px 0 0;padding-left:18px;font-size:12px;line-height:1.45;color:#dfe6ec;min-height:18px}
      .cl-lines li+li{margin-top:4px;color:#b9c4ce}
      .cl-msg{margin-top:8px;font-size:12px;color:#f6c76e;line-height:1.35}
      .cl-foot{display:flex;gap:6px;padding:0 12px 10px 12px;flex-wrap:wrap}
      .cl-btn{background:#2f353b;color:#eef2f5;border:1px solid rgba(255,255,255,.1);border-radius:8px;padding:6px 9px;font-size:11px;cursor:pointer}
      .cl-btn:hover{background:#3a4249}
      .cl-settings{padding:0 12px 12px 12px;border-top:1px solid rgba(255,255,255,.08);margin-top:2px}
      .cl-field{display:block;margin-top:10px;font-size:12px;color:#d8dfe6}
      .cl-field input[type=range]{width:100%;margin-top:6px}
      .cl-check{display:flex;align-items:center;gap:8px;margin-top:10px;font-size:12px;color:#d8dfe6}
      .cl-hint{margin-top:10px;font-size:11px;color:#9aa3ad;line-height:1.4}
      .cl-pill{position:fixed;right:16px;bottom:16px;background:rgba(28,30,33,.96);color:#eef2f5;border:1px solid rgba(255,255,255,.12);border-radius:999px;padding:8px 12px;font-size:12px;pointer-events:auto;cursor:pointer;box-shadow:0 8px 20px rgba(0,0,0,.3)}
      .cl-pill b{margin-left:8px}
      .cl-hidden{display:none !important}
    `;
    const wrap = el('div', 'cl-wrap');
    wrap.innerHTML = `
      <svg class="cl-arrows" xmlns="http://www.w3.org/2000/svg"></svg>
      <section class="cl-panel" aria-label="ChessLens analysis">
        <header class="cl-head">
          <span class="cl-dot" data-s="idle"></span>
          <span class="cl-brand">ChessLens</span>
          <span class="cl-site"></span>
          <span class="cl-sp"></span>
          <button class="cl-x" data-act="hide" title="Hide (Alt+Shift+L)">×</button>
        </header>
        <div class="cl-body">
          <div class="cl-row">
            <div class="cl-eval" data-t="equal">…</div>
            <div style="flex:1;min-width:0">
              <div class="cl-status">Looking for a board…</div>
              <div class="cl-depth"></div>
            </div>
          </div>
          <ol class="cl-lines"></ol>
          <div class="cl-msg cl-hidden"></div>
        </div>
        <div class="cl-foot">
          <button class="cl-btn" data-act="copy">Copy FEN</button>
          <button class="cl-btn" data-act="pause">Pause</button>
          <button class="cl-btn" data-act="settings">Settings</button>
        </div>
        <div class="cl-settings cl-hidden">
          <label class="cl-field">Depth <b class="cl-depth-val"></b>
            <input type="range" class="cl-depth-range" min="8" max="24" step="1">
          </label>
          <label class="cl-field">Max think time <b class="cl-time-val"></b>
            <input type="range" class="cl-time-range" min="300" max="4000" step="100">
          </label>
          <label class="cl-check"><input type="checkbox" class="cl-secondary-check"><span>Show 2nd/3rd best arrows</span></label>
          <div class="cl-hint">Analysis only (no live PvP). Runs locally in your browser. Alt+Shift+L hides/shows.</div>
        </div>
      </section>
      <button class="cl-pill cl-hidden" data-act="restore"><span>♞ ChessLens</span><b class="cl-pill-eval"></b></button>
    `;
    shadow.appendChild(style);
    shadow.appendChild(wrap);
    host._shadow = shadow;
    host._wrap = wrap;
    return host;
  }

  // --------------------------- page bridge (best-effort) -------------------
  // Tries to read exact FEN from the page's own JS objects (more reliable than DOM).
  let bridgeFen = null;
  let bridgeTs = 0;
  let bridgeOrientation = null;
  function installBridge() {
    // Listen for messages from page world
    window.addEventListener('message', (ev) => {
      const d = ev.data;
      if (!d || d.source !== 'chesslens-page-bridge') return;
      if (typeof d.fen === 'string' && d.fen) { bridgeFen = d.fen; bridgeTs = Date.now(); }
      if (d.orientation === 'white' || d.orientation === 'black') bridgeOrientation = d.orientation;
    });
    // Inject page-world reader
    const s = document.createElement('script');
    s.textContent = `(() => {
      function safeFen(game) {
        try {
          if (!game) return null;
          if (typeof game.getFEN === 'function') return game.getFEN();
          if (typeof game.fen === 'function') return game.fen();
          if (game.fen && typeof game.fen === 'string') return game.fen;
        } catch {}
        return null;
      }
      function findChessComGame() {
        try {
          const board = document.querySelector('wc-chess-board, chess-board');
          if (board && board.game) return board.game;
          // try common globals
          const ge = window.gameEngine || window.GameEngine;
          if (ge && ge.game) return ge.game;
        } catch {}
        return null;
      }
      function findLichessFen() {
        try {
          // Lichess exposes cg/analysis in some pages
          const main = document.querySelector('main.analyse');
          if (main && main.__cg && main.__cg.state) {
            // no FEN directly; skip
          }
          const lishogi = window.lichess;
          if (lishogi && lishogi.analysis && lishogi.analysis.node && lishogi.analysis.node.fen) return lishogi.analysis.node.fen;
          if (lishogi && lishogi.puzzle && lishogi.puzzle.data) {
            // puzzle gives initial fen + moves; not trivial
          }
        } catch {}
        return null;
      }
      function orientation() {
        try {
          const board = document.querySelector('wc-chess-board, chess-board');
          if (board) {
            if (board.game && typeof board.game.getPlayingAs === 'function') {
              const p = board.game.getPlayingAs();
              if (p === 1 || p === 'white') return 'white';
              if (p === 2 || p === 'black') return 'black';
            }
            if (board.classList.contains('flipped')) return 'black';
          }
          const cg = document.querySelector('.cg-wrap');
          if (cg && cg.classList.contains('orientation-black')) return 'black';
        } catch {}
        return null;
      }
      function tick() {
        let fen = null;
        const g = findChessComGame();
        fen = safeFen(g);
        if (!fen) fen = findLichessFen();
        const o = orientation();
        if (fen || o) window.postMessage({ source: 'chesslens-page-bridge', fen: fen || null, orientation: o || null }, '*');
      }
      setInterval(tick, 400);
      tick();
    })();`;
    (document.documentElement || document.head || document.body).appendChild(s);
    s.remove();
  }

  function getBridgeFen(kind) {
    if (!bridgeFen) return null;
    if (Date.now() - bridgeTs > 2600) return null;
    const n = normalizeFen(bridgeFen);
    if (!n) return null;
    if (!basicFenOk(n)) return null;
    return n;
  }

  // ----------------------------- main --------------------------------------
  const state = {
    board: null,
    orientation: 'white',
    fen: null,
    pendingFen: null,
    pendingSince: 0,
    lastAnalyzedFen: null,
    requestId: 0,
    lines: [],
    depth: 0,
    nodes: 0,
    nps: 0,
    status: 'waiting', // waiting|thinking|searching|done|error|paused
    error: '',
    hidden: false,
    panelPos: null,
  };

  const host = ensureHost();
  const shadow = host._shadow;
  const wrap = host._wrap;
  const arrowsSvg = wrap.querySelector('.cl-arrows');
  const panel = wrap.querySelector('.cl-panel');
  const pill = wrap.querySelector('.cl-pill');
  const dot = wrap.querySelector('.cl-dot');
  const siteEl = wrap.querySelector('.cl-site');
  const evalEl = wrap.querySelector('.cl-eval');
  const statusEl = wrap.querySelector('.cl-status');
  const depthEl = wrap.querySelector('.cl-depth');
  const linesEl = wrap.querySelector('.cl-lines');
  const msgEl = wrap.querySelector('.cl-msg');
  const pauseBtn = wrap.querySelector('[data-act="pause"]');
  const settingsBox = wrap.querySelector('.cl-settings');
  const depthRange = wrap.querySelector('.cl-depth-range');
  const depthVal = wrap.querySelector('.cl-depth-val');
  const timeRange = wrap.querySelector('.cl-time-range');
  const timeVal = wrap.querySelector('.cl-time-val');
  const secondaryCheck = wrap.querySelector('.cl-secondary-check');
  const pillEval = wrap.querySelector('.cl-pill-eval');

  siteEl.textContent = siteLabel();
  depthRange.value = String(settings.depth);
  timeRange.value = String(settings.movetime);
  secondaryCheck.checked = settings.showSecondary;
  depthVal.textContent = String(settings.depth);
  timeVal.textContent = (settings.movetime / 1000).toFixed(1) + 's';

  function applyScale() {
    const s = clamp(Number(settings.scale || 1), 0.5, 1.6);
    settings.scale = s;
    panel.style.transform = `scale(${s})`;
    panel.style.transformOrigin = 'top left';
  }
  // Default to slightly smaller UI on phones.
  if (!settings.scale || settings.scale === 1) {
    if (window.innerWidth && window.innerWidth < 520) { settings.scale = 0.82; }
  }
  applyScale();

  function setStatus(s, msg) {
    state.status = s;
    if (msg !== undefined) statusEl.textContent = msg;
    dot.dataset.s = s === 'done' ? 'ok' : (s === 'thinking' || s === 'searching') ? 'work' : s === 'error' ? 'err' : 'idle';
  }

  function formatScore(line, turn) {
    if (!line || !line.score) return '…';
    const s = line.score;
    // score is from side-to-move perspective in UCI; convert to White perspective
    let v;
    if (s.type === 'mate') {
      const m = s.value;
      const whiteM = turn === 'w' ? m : -m;
      return (whiteM > 0 ? '+M' : '-M') + Math.abs(whiteM);
    } else {
      const cp = turn === 'w' ? s.value : -s.value;
      v = cp / 100;
      return (v > 0 ? '+' : '') + v.toFixed(2);
    }
  }
  function scoreTone(line, turn) {
    if (!line || !line.score) return 'equal';
    const s = line.score;
    if (s.type === 'mate') {
      const whiteM = turn === 'w' ? s.value : -s.value;
      return whiteM > 0 ? 'good' : 'bad';
    }
    const cp = turn === 'w' ? s.value : -s.value;
    if (cp >= 60) return 'good';
    if (cp <= -60) return 'bad';
    return 'equal';
  }

  function render() {
    if (state.hidden) { panel.classList.add('cl-hidden'); pill.classList.remove('cl-hidden'); return; }
    panel.classList.remove('cl-hidden'); pill.classList.add('cl-hidden');

    const turn = (state.fen ? state.fen.split(' ')[1] : 'w') || 'w';
    const best = state.lines[0] || null;
    evalEl.textContent = formatScore(best, turn);
    evalEl.dataset.t = scoreTone(best, turn);
    pillEval.textContent = evalEl.textContent;

    if (state.status === 'waiting') statusEl.textContent = state.board ? 'Position not ready…' : 'Looking for a board…';
    else if (state.status === 'thinking') statusEl.textContent = 'Starting engine…';
    else if (state.status === 'searching') statusEl.textContent = best ? ('Best move: ' + uciToNice(best.pv[0])) : 'Analyzing…';
    else if (state.status === 'done') statusEl.textContent = best ? ('Best move: ' + uciToNice(best.pv[0])) : 'No move found';
    else if (state.status === 'error') statusEl.textContent = 'Engine problem';
    else if (state.status === 'paused') statusEl.textContent = 'Paused';

    const parts = [];
    if (state.depth) parts.push('depth ' + state.depth);
    if (state.nps) parts.push(Math.round(state.nps/1000) + 'k n/s');
    if (state.fen) parts.push(turn === 'w' ? 'White to move' : 'Black to move');
    depthEl.textContent = parts.join(' · ');

    linesEl.innerHTML = '';
    const show = state.lines.slice(0, settings.showSecondary ? 3 : 1);
    for (const line of show) {
      const li = document.createElement('li');
      const sc = formatScore(line, turn);
      const pv = (line.pv || []).slice(0, 6).map(uciToNice).join(' ');
      li.textContent = sc + '  ' + pv;
      linesEl.appendChild(li);
    }

    if (state.error) { msgEl.textContent = state.error; msgEl.classList.remove('cl-hidden'); }
    else { msgEl.textContent = ''; msgEl.classList.add('cl-hidden'); }

    pauseBtn.textContent = settings.enabled ? 'Pause' : 'Resume';
  }

  function uciToNice(uci) {
    if (!uci || uci.length < 4) return uci || '';
    const from = uci.slice(0,2), to = uci.slice(2,4), promo = uci.slice(4);
    return from + to + (promo ? promo : '');
  }

  function clearArrows() { while (arrowsSvg.firstChild) arrowsSvg.removeChild(arrowsSvg.firstChild); }

  function drawArrows() {
    clearArrows();
    const board = state.board;
    if (!board || state.hidden || !state.lines.length || !settings.enabled) return;
    const r = board.getBoundingClientRect();
    if (r.width < 20 || r.height < 20) return;
    arrowsSvg.style.left = r.left + 'px';
    arrowsSvg.style.top = r.top + 'px';
    arrowsSvg.style.width = r.width + 'px';
    arrowsSvg.style.height = r.height + 'px';
    arrowsSvg.setAttribute('viewBox', `0 0 ${r.width} ${r.height}`);

    const sq = r.width / 8;
    const defs = svgEl('defs', {});
    arrowsSvg.appendChild(defs);

    const lines = state.lines.slice(0, settings.showSecondary ? 3 : 1);
    lines.forEach((line, idx) => {
      const mv = line.pv && line.pv[0];
      if (!mv || mv.length < 4) return;
      const from = mv.slice(0,2), to = mv.slice(2,4);
      const color = ARROW_COLORS[idx] || ARROW_COLORS[0];
      const opacity = idx === 0 ? 0.92 : 0.55;
      const headW = sq * 0.32;
      const headH = sq * 0.28;
      const strokeW = sq * (idx === 0 ? 0.16 : 0.12);

      const fromCell = squareToCell(from, state.orientation);
      const toCell = squareToCell(to, state.orientation);
      if (!fromCell || !toCell) return;
      const x1 = (fromCell.col + 0.5) * sq;
      const y1 = (fromCell.row + 0.5) * sq;
      const x2 = (toCell.col + 0.5) * sq;
      const y2 = (toCell.row + 0.5) * sq;
      const dx = x2 - x1, dy = y2 - y1;
      const len = Math.hypot(dx, dy) || 1;
      const ux = dx / len, uy = dy / len;
      // shorten so arrowhead sits nicely
      const startPad = sq * 0.18;
      const endPad = sq * 0.22;
      const sx = x1 + ux * startPad;
      const sy = y1 + uy * startPad;
      const ex = x2 - ux * endPad;
      const ey = y2 - uy * endPad;

      const markerId = `cl-m-${idx}-${Math.random().toString(36).slice(2,7)}`;
      const marker = svgEl('marker', { id: markerId, markerWidth: headW, markerHeight: headH, refX: headW*0.7, refY: headH/2, orient: 'auto', markerUnits: 'userSpaceOnUse' });
      const path = svgEl('path', { d: `M 0 0 L ${headW} ${headH/2} L 0 ${headH} z`, fill: color, opacity: String(opacity) });
      marker.appendChild(path);
      defs.appendChild(marker);

      const lineEl = svgEl('line', { x1: sx, y1: sy, x2: ex, y2: ey, stroke: color, 'stroke-width': strokeW, 'stroke-linecap': 'round', opacity: String(opacity), 'marker-end': `url(#${markerId})` });
      arrowsSvg.appendChild(lineEl);

      // small from-dot
      const dotEl = svgEl('circle', { cx: x1, cy: y1, r: sq*0.07, fill: color, opacity: String(opacity * 0.8) });
      arrowsSvg.appendChild(dotEl);
    });
  }

  function pickFen(board) {
    const kind = boardKind(board);
    // 1. bridge (page JS) if fresh
    const bf = getBridgeFen(kind);
    if (bf) {
      const orient = bridgeOrientation || (kind === 'lichess' ? readLichessOrientation(board) : readChessComOrientation(board));
      return { fen: bf, orientation: orient, source: 'bridge' };
    }
    // 2. DOM
    const dom = readDomState(board, kind, window);
    if (!dom) return null;
    let fen = dom.fen;
    // if turn guess produced illegal-looking fen, try flipped
    if (!basicFenOk(fen)) {
      const flipped = flipTurnFen(fen);
      if (flipped && basicFenOk(flipped)) fen = flipped;
    }
    return { fen, orientation: dom.orientation, source: 'dom' };
  }

  async function analyzeCurrent() {
    const fen = state.fen;
    if (!fen || !settings.enabled || state.hidden) return;
    if (!basicFenOk(fen)) { setStatus('waiting', 'Position not ready…'); render(); return; }
    const myId = ++state.requestId;
    setStatus(state.lines.length ? 'searching' : 'thinking');
    render();
    try {
      const res = await engine.analyze(fen, {
        depth: settings.depth,
        movetime: settings.movetime,
        multiPv: settings.showSecondary ? 3 : 1,
      });
      if (myId !== state.requestId) return; // stale
      state.lines = (res.lines || []).filter(l => l.pv && l.pv.length);
      state.depth = res.depth || state.depth;
      state.nodes = res.nodes || 0;
      state.nps = res.nps || 0;
      state.error = '';
      state.lastAnalyzedFen = fen;
      setStatus('done');
      render();
      drawArrows();
    } catch (e) {
      if (myId !== state.requestId) return;
      if (String(e && e.message) === 'cancelled') return;
      state.error = String(e && e.message || e);
      setStatus('error');
      render();
    }
  }

  function scheduleAnalysisIfNeeded() {
    if (!settings.enabled || state.hidden) return;
    if (!state.fen) return;
    if (state.fen === state.lastAnalyzedFen) return;
    // debounce
    if (state.pendingFen !== state.fen) {
      state.pendingFen = state.fen;
      state.pendingSince = Date.now();
      return;
    }
    if (Date.now() - state.pendingSince < 180) return;
    state.pendingFen = null;
    state.lastAnalyzedFen = state.fen; // mark as in-flight
    analyzeCurrent();
  }

  function tick() {
    if (state.hidden) { drawArrows(); return; }
    const board = findBoard(window, document);
    state.board = board;
    if (!board) {
      state.fen = null;
      state.lines = [];
      state.lastAnalyzedFen = null;
      setStatus('waiting');
      render(); clearArrows();
      return;
    }
    const picked = pickFen(board);
    if (picked && picked.fen && basicFenOk(picked.fen)) {
      if (picked.orientation) state.orientation = picked.orientation;
      if (picked.fen !== state.fen) {
        state.fen = picked.fen;
        state.pendingFen = null;
        state.pendingSince = 0;
        // keep old lines until new ones arrive to avoid flicker
      }
      scheduleAnalysisIfNeeded();
    } else {
      // board exists but unreadable this tick
    }
    render();
    drawArrows();
  }

  // ----------------------------- events ------------------------------------
  wrap.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.getAttribute('data-act');
    if (act === 'hide') { state.hidden = true; render(); clearArrows(); }
    else if (act === 'restore') { state.hidden = false; render(); tick(); }
    else if (act === 'pause') {
      settings.enabled = !settings.enabled;
      saveSettings(settings);
      if (!settings.enabled) { engine.stop(); setStatus('paused'); }
      else { state.lastAnalyzedFen = null; setStatus('thinking'); }
      render(); tick();
    } else if (act === 'settings') {
      settingsBox.classList.toggle('cl-hidden');
    } else if (act === 'copy') {
      const text = state.fen || '';
      try { await navigator.clipboard.writeText(text); statusEl.textContent = 'FEN copied.'; }
      catch { statusEl.textContent = 'Copy failed.'; }
    }
  });

  depthRange.addEventListener('input', () => { settings.depth = clamp(Number(depthRange.value)||16,8,24); depthVal.textContent = String(settings.depth); saveSettings(settings); });
  depthRange.addEventListener('change', () => { state.lastAnalyzedFen = null; tick(); });
  timeRange.addEventListener('input', () => { settings.movetime = clamp(Number(timeRange.value)||1500,300,4000); timeVal.textContent = (settings.movetime/1000).toFixed(1)+'s'; saveSettings(settings); });
  timeRange.addEventListener('change', () => { state.lastAnalyzedFen = null; tick(); });
  secondaryCheck.addEventListener('change', () => { settings.showSecondary = !!secondaryCheck.checked; saveSettings(settings); state.lastAnalyzedFen = null; tick(); });

  // drag panel (mouse + touch via pointer events)
  (() => {
    const head = wrap.querySelector('.cl-head');
    let dragging = null;
    head.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      const rect = panel.getBoundingClientRect();
      dragging = { dx: e.clientX - rect.left, dy: e.clientY - rect.top };
      panel.style.right = 'auto';
      panel.style.left = rect.left + 'px';
      panel.style.top = rect.top + 'px';
      panel.style.transformOrigin = 'top left';
      try { head.setPointerCapture(e.pointerId); } catch {}
      e.preventDefault();
    });
    head.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const x = Math.min(window.innerWidth - 60, Math.max(0, e.clientX - dragging.dx));
      const y = Math.min(window.innerHeight - 60, Math.max(0, e.clientY - dragging.dy));
      panel.style.left = x + 'px';
      panel.style.top = y + 'px';
    });
    head.addEventListener('pointerup', () => { dragging = null; });
    head.addEventListener('pointercancel', () => { dragging = null; });
  })();

  // Pinch to scale panel (mobile)
  (() => {
    let pinch = null;
    function dist(t1, t2) {
      const dx = t1.clientX - t2.clientX;
      const dy = t1.clientY - t2.clientY;
      return Math.hypot(dx, dy);
    }
    panel.addEventListener('touchstart', (e) => {
      if (e.touches.length === 2) {
        pinch = { d: dist(e.touches[0], e.touches[1]), scale: Number(settings.scale || 1) };
      }
    }, { passive: true });
    panel.addEventListener('touchmove', (e) => {
      if (!pinch || e.touches.length !== 2) return;
      const d = dist(e.touches[0], e.touches[1]);
      if (!d || !pinch.d) return;
      const next = clamp(pinch.scale * (d / pinch.d), 0.5, 1.6);
      settings.scale = next;
      applyScale();
      e.preventDefault();
    }, { passive: false });
    panel.addEventListener('touchend', (e) => {
      if (pinch && e.touches.length < 2) {
        pinch = null;
        saveSettings(settings);
      }
    }, { passive: true });
    panel.addEventListener('touchcancel', () => { pinch = null; }, { passive: true });
  })();

  window.addEventListener('keydown', (e) => {
    if (e.altKey && e.shiftKey && String(e.key).toLowerCase() === 'l') {
      e.preventDefault();
      state.hidden = !state.hidden;
      render(); drawArrows();
    }
  });

  // redraw arrows on scroll/resize
  window.addEventListener('resize', drawArrows, { passive: true });
  window.addEventListener('scroll', drawArrows, { passive: true });

  // ----------------------------- start -------------------------------------
  installBridge();
  render();
  setStatus('thinking', 'Starting engine…');
  // boot engine lazily but eagerly
  engine.ensure().then(() => {
    setStatus('waiting');
    render();
  }).catch((e) => {
    state.error = String(e && e.message || e) + ' (You can still use Copy FEN; engine needs internet for the CDN build.)';
    setStatus('error');
    render();
  });

  // observe DOM changes (SPA navigation / board replacement)
  const mo = new MutationObserver(() => { /* tick handles it */ });
  mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true });

  setInterval(tick, 350);
  tick();
})();


