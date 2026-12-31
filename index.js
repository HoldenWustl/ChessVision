"use strict";

const puppeteer = require("puppeteer-extra");
const StealthPlugin = require("puppeteer-extra-plugin-stealth");
puppeteer.use(StealthPlugin());
const { spawn } = require("child_process");
const path = require("path");
const { Chess } = require("chess.js");

const ENGINE_PATH = path.join(__dirname, "engine", "lc0.exe");
const MAIA_NET_PATH = path.resolve(__dirname, "engine", "1500.pb");
const PROFILE_DIR = path.join(__dirname, "profile");
const FALLBACK_PROFILE_DIR = path.join(__dirname, "profile-fallback");

const START_FEN_PIECES = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR";
const BOOK_MAX_PLY = 8;

// ------------------------------------------------------------------ utils

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function gauss() {
  let u = 0;
  let v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

const smooth = (t) => t * t * t * (t * (t * 6 - 15) + 10);

function parseClockMs(text) {
  if (!text) return null;
  const parts = text.trim().split(":");
  if (parts.length === 1) {
    const s = Number(parts[0]);
    return Number.isFinite(s) ? s * 1000 : null;
  }
  const m = Number(parts[0]);
  const s = Number(parts[1]);
  return Number.isFinite(m) && Number.isFinite(s) ? (m * 60 + s) * 1000 : null;
}

const FILES = "abcdefgh";
const algToNum = (a) => `${FILES.indexOf(a[0]) + 1}${a[1]}`;
const numToAlg = (n) => `${FILES[Number(n[0]) - 1]}${n[1]}`;

const centerOf = (box) => ({
  x: box.x + box.width / 2 + (Math.random() * 8 - 4),
  y: box.y + box.height / 2 + (Math.random() * 8 - 4),
});

// ------------------------------------------------------------------ mouse

const mouse = { x: 400, y: 400 };
let viewport = { w: 1280, h: 800 };
let mouseChain = Promise.resolve();

function withMouse(fn) {
  const run = mouseChain.then(fn, fn);
  mouseChain = run.catch(() => {});
  return run;
}

function buildPath(x0, y0, x1, y1) {
  const dist = Math.hypot(x1 - x0, y1 - y0);
  const steps = clamp(Math.round(dist / 7), 12, 55);
  const bow = (Math.random() - 0.5) * 0.22;
  const nx = -(y1 - y0);
  const ny = x1 - x0;
  const cx = x0 + (x1 - x0) * (0.45 + Math.random() * 0.1) + nx * bow;
  const cy = y0 + (y1 - y0) * (0.45 + Math.random() * 0.1) + ny * bow;

  const pts = [];
  for (let i = 1; i <= steps; i++) {
    const t = smooth(i / steps);
    pts.push({
      x: (1 - t) ** 2 * x0 + 2 * (1 - t) * t * cx + t * t * x1,
      y: (1 - t) ** 2 * y0 + 2 * (1 - t) * t * cy + t * t * y1,
    });
  }

  if (Math.random() < 0.55) {
    const f = 0.04 + Math.random() * 0.08;
    const ex = x1 + (x1 - x0) * f;
    const ey = y1 + (y1 - y0) * f;
    for (let i = 1; i <= 3; i++) pts.push({ x: x1 + ((ex - x1) * i) / 3, y: y1 + ((ey - y1) * i) / 3 });
    for (let i = 1; i <= 3; i++) pts.push({ x: ex + ((x1 - ex) * i) / 3, y: ey + ((y1 - ey) * i) / 3 });
  }
  return pts;
}

async function glide(page, x1, y1) {
  const tx = clamp(x1, 1, viewport.w - 2);
  const ty = clamp(y1, 1, viewport.h - 2);
  for (const p of buildPath(mouse.x, mouse.y, tx, ty)) {
    await page.mouse.move(
      clamp(p.x + gauss() * 0.7, 0, viewport.w - 1),
      clamp(p.y + gauss() * 0.7, 0, viewport.h - 1)
    );
    await delay(4 + Math.random() * 7);
  }
  mouse.x = tx;
  mouse.y = ty;
}

async function refreshViewport(page) {
  try {
    const v = await page.evaluate(() => [window.innerWidth, window.innerHeight]);
    viewport = { w: v[0], h: v[1] };
  } catch {}
}

async function clickAt(page, pt) {
  await glide(page, pt.x, pt.y);
  await delay(60 + Math.random() * 130);
  await page.mouse.down();
  await delay(18 + Math.random() * 45);
  await page.mouse.up();
}

async function clickButtonByText(page, source) {
  const pt = await page
    .evaluate((src) => {
      const rx = new RegExp(src, "i");
      const btn = [...document.querySelectorAll("button, [role=button], .ui-button")].find(
        (b) => rx.test((b.textContent || "").trim()) && b.offsetParent && b.getBoundingClientRect().width > 0
      );
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, source)
    .catch(() => null);
  if (!pt) return false;
  await withMouse(() => clickAt(page, pt));
  return true;
}

// ------------------------------------------------------------------ board

async function readPieces(page) {
  const pieces = await page.$$eval(".piece", (nodes) =>
    nodes.map((n) => {
      const classes = Array.from(n.classList);
      return {
        pieceClass: classes.find((c) => /^[wb][prnbqk]$/.test(c)) || null,
        squareNum: (classes.find((c) => c.startsWith("square-")) || "").split("-")[1] || null,
      };
    })
  );
  return pieces.filter((p) => p.pieceClass && p.squareNum);
}

function piecesToFenField(pieces) {
  const board = Array.from({ length: 8 }, () => Array(8).fill("."));
  for (const p of pieces) {
    const file = Number(p.squareNum[0]);
    const rank = Number(p.squareNum[1]);
    if (!(file >= 1 && file <= 8 && rank >= 1 && rank <= 8)) continue;
    const type = p.pieceClass[1];
    board[8 - rank][file - 1] = p.pieceClass[0] === "w" ? type.toUpperCase() : type;
  }
  return board
    .map((row) => {
      let out = "";
      let empty = 0;
      for (const cell of row) {
        if (cell === ".") {
          empty++;
        } else {
          if (empty) {
            out += empty;
            empty = 0;
          }
          out += cell;
        }
      }
      if (empty) out += empty;
      return out;
    })
    .join("/");
}

function rebuildFen(pieces, turn) {
  const field = piecesToFenField(pieces);
  const at = (n) => pieces.find((p) => p.squareNum === n);

  let castling = "";
  const king = turn === "w" ? "e1" : "e8";
  if (at(king)?.pieceClass === `${turn}k`) {
    const rank = king[1];
    const rightRook = `h${rank}`;
    const leftRook = `a${rank}`;
    if (at(rightRook)?.pieceClass === `${turn}r`) castling += turn === "w" ? "K" : "k";
    if (at(leftRook)?.pieceClass === `${turn}r`) castling += turn === "w" ? "Q" : "q";
  }
  if (!castling) castling = "-";

  return `${field} ${turn} ${castling} - 0 1`;
}

// ------------------------------------------------------------------ engine

let engine = null;
let active = null;
let readyResolve = null;
let stdoutBuf = "";
let engineReady = false;

class NoMove extends Error {}
class Cancelled extends Error {}

function onEngineLine(line) {
  if (line === "readyok") {
    if (readyResolve) {
      const r = readyResolve;
      readyResolve = null;
      r();
    }
    return;
  }
  if (!line.startsWith("bestmove")) return;

  const a = active;
  if (!a) return;
  active = null;
  clearTimeout(a.timer);
  const mv = line.split(/\s+/)[1];
  if (a.cancelled) return a.reject(new Cancelled("cancelled"));
  if (!mv || mv === "(none)" || mv === "0000") return a.reject(new NoMove("no legal move"));
  a.resolve(mv);
}

function attachEngine(proc) {
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk) => {
    stdoutBuf += chunk;
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() ?? "";
    for (const raw of lines) {
      const line = raw.trim();
      if (line) onEngineLine(line);
    }
  });
  proc.stderr.on("data", (d) => console.error(`[engine] ${String(d).trim()}`));
  proc.on("error", (e) => console.error("[engine] spawn error:", e.message));
  proc.on("close", (code) => {
    console.error(`[engine] exited (${code})`);
    engine = null;
    engineReady = false;
    if (active) {
      const a = active;
      active = null;
      clearTimeout(a.timer);
      a.reject(new Error("engine died"));
    }
    setTimeout(() => initEngine().catch((e) => console.error("[engine] respawn failed:", e.message)), 2000);
  });
}

async function initEngine() {
  if (engine) return;
  const proc = spawn(ENGINE_PATH);
  engine = proc;
  attachEngine(proc);

  const ready = new Promise((res) => {
    readyResolve = res;
  });

  proc.stdin.write("uci\n");
  proc.stdin.write("setoption name Backend value blas\n");
  proc.stdin.write("setoption name Threads value 2\n");
  proc.stdin.write(`setoption name WeightsFile value ${MAIA_NET_PATH}\n`);
  proc.stdin.write("setoption name MultiPV value 1\n");
  proc.stdin.write("ucinewgame\n");
  proc.stdin.write("isready\n");

  await Promise.race([
    ready,
    delay(20000).then(() => {
      throw new Error("engine never returned readyok — check WeightsFile path");
    }),
  ]);

  proc.stdin.write("position startpos\n");
  proc.stdin.write("go nodes 1\n");
  await delay(120);
  engineReady = true;
  console.log("[engine] ready");
}

function search(fen, nodes, budgetMs) {
  const promise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!active || active.cancelled) return;
      active.cancelled = true;
      engine.stdin.write("stop\n");
      setTimeout(() => {
        if (active && active.cancelled) {
          const a = active;
          active = null;
          clearTimeout(a.timer);
          a.reject(new Error("search hard timeout"));
        }
      }, 1200);
    }, budgetMs);
    active = { resolve, reject, timer, cancelled: false, promise: null };
  });
  if (active) active.promise = promise;
  engine.stdin.write(`position fen ${fen}\n`);
  engine.stdin.write(`go nodes ${nodes}\n`);
  return promise;
}

async function cancelActive() {
  const a = active;
  if (!a || !engine) return;
  a.cancelled = true;
  engine.stdin.write("stop\n");
  await Promise.race([a.promise.catch(() => {}), delay(600)]);
  if (active === a) {
    clearTimeout(a.timer);
    active = null;
  }
}

async function chooseMove(fen) {
  await cancelActive();

  const roll = Math.random();
  const nodes = roll < 0.7 ? 1 : roll < 0.94 ? 8 + Math.floor(Math.random() * 45) : 140;
  const samples = nodes === 1 ? 3 + Math.floor(Math.random() * 4) : 1;
  const budget = 1500 + nodes * 6;

  const tally = new Map();
  for (let i = 0; i < samples; i++) {
    try {
      const mv = await search(fen, nodes, budget);
      tally.set(mv, (tally.get(mv) || 0) + (nodes > 1 ? 2 : 1));
    } catch (e) {
      if (e instanceof NoMove) return null;
      if (!(e instanceof Cancelled)) throw e;
    }
  }
  if (!tally.size) return null;

  let r = Math.random() * [...tally.values()].reduce((a, b) => a + b, 0);
  for (const [mv, w] of tally) if ((r -= w) <= 0) return mv;
  return [...tally.keys()][0];
}

// ------------------------------------------------------------------ book

const BOOK = {
  "": ["e4", "d4", "Nf3", "c4", "e4", "d4"],
  e4: ["e5", "c5", "e6", "c6", "d5"],
  "e4 e5": ["Nf3", "Bc4", "Nc3"],
  "e4 e5 Nf3": ["Nc6", "Nf6", "d6"],
  "e4 e5 Nf3 Nc6": ["Bb5", "Bc4", "d4"],
  "e4 c5": ["Nf3", "Nc3", "c3", "d4"],
  "e4 c5 Nf3": ["d6", "Nc6", "e6"],
  "e4 c5 Nf3 d6": ["d4", "Bb5+"],
  "e4 e6": ["d4", "Nf3"],
  "e4 c6": ["d4", "Nc3"],
  d4: ["d5", "Nf6", "e6"],
  "d4 d5": ["c4", "Nf3", "Bf4"],
  "d4 d5 c4": ["e6", "c6", "dxc4"],
  "d4 Nf6": ["c4", "Nf3", "Bf4"],
  c4: ["e5", "Nf6", "c5"],
  Nf3: ["d5", "Nf6"],
};

function bookMove(chess) {
  const key = chess.history().join(" ");
  const options = BOOK[key];
  if (!options) return null;
  const legal = chess.moves({ verbose: true });
  const pick = options[Math.floor(Math.random() * options.length)];
  return legal.find((m) => m.san === pick) || null;
}

// ------------------------------------------------------------------ timing

function thinkTimeMs({ timeLeftMs, incMs, legalMoves, numPieces, ply, forced, recapture }) {
  const cap = Math.max(120, timeLeftMs - Math.max(300, incMs * 0.8));
  if (forced || recapture) return 90 + Math.random() * 380;
  if (timeLeftMs < 8000) return 80 + Math.random() * 260;
  if (timeLeftMs < 25000) return 120 + Math.random() * 620;

  const movesLeft = clamp(numPieces, 12, 45);
  let mean = (timeLeftMs / movesLeft + incMs * 0.55) * (ply < 8 ? 0.45 : 0.9);
  if (legalMoves <= 3) mean *= 0.5;

  let t = Math.exp(Math.log(mean) + 0.55 * gauss());
  if (Math.random() < 0.07) t *= 2.5 + Math.random() * 3;
  return clamp(t, 250, cap);
}

const VAL = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

function balanceFor(chess, color) {
  let b = 0;
  for (const row of chess.board()) {
    for (const sq of row) {
      if (!sq) continue;
      b += sq.color === color ? VAL[sq.type] : -VAL[sq.type];
    }
  }
  return b;
}

// ------------------------------------------------------------------ play

async function playMove(page, uci, whiteToMove) {
  return withMouse(async () => {
    const fromSq = algToNum(uci.slice(0, 2));
    const toSq = algToNum(uci.slice(2, 4));

    const fromEl = await page.waitForSelector(`.piece.square-${fromSq}`, { visible: true, timeout: 3000 });
    const fromPt = centerOf(await fromEl.boundingBox());

    await glide(page, fromPt.x, fromPt.y);
    await delay(60 + Math.random() * 170);

    const findTarget = async () => {
      for (let i = 0; i < 4; i++) {
        const el = await page
          .$(`.hint.square-${toSq}, .capture-square.square-${toSq}, .piece.square-${toSq}`)
          .catch(() => null);
        if (el) {
          const b = await el.boundingBox();
          if (b) return centerOf(b);
        }
        await delay(120);
      }
      return null;
    };

    if (Math.random() < 0.75) {
      await page.mouse.down();
      await delay(25 + Math.random() * 70);
      const toPt = await findTarget();
      if (!toPt) {
        await glide(page, fromPt.x, fromPt.y);
        await page.mouse.up();
        throw new Error(`no target square for ${uci}`);
      }
      await glide(page, toPt.x, toPt.y);
      await delay(30 + Math.random() * 90);
      await page.mouse.up();
    } else {
      await page.mouse.down();
      await delay(15 + Math.random() * 30);
      await page.mouse.up();
      await delay(70 + Math.random() * 180);
      const toPt = await findTarget();
      if (!toPt) throw new Error(`no target square for ${uci}`);
      await glide(page, toPt.x, toPt.y);
      await delay(40 + Math.random() * 120);
      await page.mouse.down();
      await delay(20 + Math.random() * 40);
      await page.mouse.up();
    }

    if (uci.length === 5) {
      const color = whiteToMove ? "w" : "b";
      const promo = await page
        .waitForSelector(`.promotion-piece.${color}${uci[4]}`, { visible: true, timeout: 5000 })
        .catch(() => null);
      if (promo) {
        const box = await promo.boundingBox();
        if (box) await withMouse(() => clickAt(page, centerOf(box)));
        else await promo.click();
      }
    }
  });
}

async function fidget(page) {
  const pt = await page
    .evaluate(() => {
      for (let i = 0; i < 4; i++) {
        const x = 120 + Math.random() * (window.innerWidth - 240);
        const y = 120 + Math.random() * (window.innerHeight - 240);
        const el = document.elementFromPoint(x, y);
        if (!el) continue;
        if (el.closest("button, a, input, [role=button], .clock-component, #navigation, .sidebar")) continue;
        return { x, y };
      }
      return null;
    })
    .catch(() => null);
  if (!pt) return;

  await withMouse(async () => {
    await glide(page, pt.x, pt.y);
    await delay(150 + Math.random() * 400);
    if (Math.random() < 0.4) {
      await page.mouse.down();
      await delay(20 + Math.random() * 50);
      await page.mouse.up();
    }
  });
}

// ------------------------------------------------------------------ main

(async () => {
  const url = process.argv[2] || "https://www.chess.com/play/online";

  let browser;
  try {
    browser = await puppeteer.launch({
      headless: false,
      defaultViewport: null,
      channel: "chrome",
      userDataDir: PROFILE_DIR,
      ignoreDefaultArgs: ["--enable-automation"],
      args: [
        "--disable-blink-features=AutomationControlled",
        "--start-maximized",
        "--lang=en-US,en",
        "--no-first-run",
        "--no-default-browser-check",
      ],
    });
  } catch (e) {
    console.warn(`[launch] falling back to bundled Chromium (${e.message})`);
    browser = await puppeteer.launch({
      headless: false,
      defaultViewport: null,
      userDataDir: FALLBACK_PROFILE_DIR,
      ignoreDefaultArgs: ["--enable-automation"],
      args: ["--disable-blink-features=AutomationControlled", "--start-maximized", "--lang=en-US,en"],
    });
  }

  const cleanup = async () => {
    try {
      await cancelActive();
    } catch {}
    try {
      engine?.kill();
    } catch {}
    try {
      await browser.close();
    } catch {}
    process.exit(0);
  };
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);

  const [page] = await browser.pages();
  page.setDefaultTimeout(15000);
  await refreshViewport(page);
  page.on("resize", () => refreshViewport(page));

  console.log("opening", url);
  await page.goto(url, { waitUntil: "networkidle2" });

  const boardReady = async () => {
    await page.waitForSelector("wc-chess-board.board", { timeout: 25000 });
    await page.waitForSelector(".clock-component", { timeout: 25000 });
  };

  try {
    await boardReady();
  } catch {
    console.log("board not detected — open a game in the browser window");
    await page.waitForSelector("wc-chess-board.board", { timeout: 0 });
  }

  await initEngine();
  const chess = new Chess();

  let busy = false;
  let needsSyncRetry = false;
  let syncFailures = 0;
  let myColor = null;
  let lastFidget = Date.now();
  let nextFidget = 4000 + Math.random() * 4000;
  let drawOffered = false;
  let gamesPlayed = 0;
  let lastGameOverHandled = 0;

  async function attachObserver() {
    await page.evaluate(() => {
      const board = document.querySelector("wc-chess-board.board");
      if (!board) return;
      window.__boardChanged = 0;
      let t = null;
      new MutationObserver(() => {
        clearTimeout(t);
        t = setTimeout(() => {
          window.__boardChanged = (window.__boardChanged || 0) + 1;
        }, 30);
      }).observe(board, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
      window.__observerAttached = true;
    });
  }

  await attachObserver();

  page.on("framenavigated", async () => {
    try {
      await boardReady();
      await attachObserver();
      await refreshViewport(page);
    } catch (e) {
      console.log("reattach failed:", e.message);
    }
  });

  async function readTurnState() {
    return page.evaluate(() => {
      const me = document.querySelector(".user-username-component")?.textContent?.trim().toLowerCase();
      const bottom = document.querySelector("#board-layout-player-bottom")?.textContent?.toLowerCase() || "";
      const top = document.querySelector("#board-layout-player-top")?.textContent?.toLowerCase() || "";
      const flipped = !!document.querySelector("wc-chess-board")?.classList.contains("flipped");

      let color = flipped ? "b" : "w";
      if (me && bottom.includes(me)) color = "w";
      else if (me && top.includes(me)) color = "b";

      const bottomTurn = !!document.querySelector(".clock-bottom.clock-player-turn");
      const topTurn = !!document.querySelector(".clock-top.clock-player-turn");
      const bottomClock = document.querySelector(".clock-bottom .clock-time-monospace")?.textContent || null;

      return {
        color,
        clockKnown: bottomTurn || topTurn,
        myTurn: color === "w" ? bottomTurn : topTurn,
        myClock: color === "w" ? bottomClock : document.querySelector(".clock-top .clock-time-monospace")?.textContent || null,
      };
    });
  }

  async function syncOpponentMove(pieces, domField) {
    const highlights = await page.$$eval(".highlight", (nodes) =>
      nodes
        .map((n) => (Array.from(n.classList).find((c) => c.startsWith("square-")) || "").split("-")[1])
        .filter(Boolean)
    );

    if (highlights.length === 2) {
      const [a, b] = highlights.map(numToAlg);
      const matches = chess
        .moves({ verbose: true })
        .filter((m) => (m.from === a && m.to === b) || (m.from === b && m.to === a));
      if (matches.length) {
        let chosen = matches[0];
        if (matches.length > 1) {
          const dest = pieces.find((p) => p.squareNum === algToNum(chosen.to));
          if (dest) chosen = matches.find((m) => m.promotion === dest.pieceClass[1]) || chosen;
        }
        return chosen;
      }
    }

    for (const m of chess.moves({ verbose: true })) {
      const probe = new Chess(chess.fen());
      probe.move(m.san);
      if (probe.fen().split(" ")[0] === domField) return m;
    }
    return null;
  }

  async function handleBoard(page) {
    if (busy) return;
    busy = true;
    try {
      const pieces = await readPieces(page);
      const domField = piecesToFenField(pieces);
      const myField = chess.fen().split(" ")[0];

      if (domField === START_FEN_PIECES && myField !== START_FEN_PIECES) {
        console.log("new game");
        chess.reset();
        engine?.stdin.write("ucinewgame\n");
        drawOffered = false;
        syncFailures = 0;
        needsSyncRetry = false;
        return;
      }

      if (domField !== myField) {
        const move = await syncOpponentMove(pieces, domField);
        if (move) {
          chess.move(move.san);
          console.log(`opponent: ${move.san}`);
          syncFailures = 0;
          needsSyncRetry = false;
        } else {
          syncFailures++;
          if (syncFailures >= 3) {
            const state = await readTurnState().catch(() => null);
            const fen = rebuildFen(pieces, state?.color === "w" ? "b" : "w");
            try {
              chess.load(fen);
              engine?.stdin.write("ucinewgame\n");
              console.log("resynced from board");
              syncFailures = 0;
              needsSyncRetry = false;
            } catch (e) {
              console.error("resync failed:", e.message);
              chess.reset();
            }
          } else {
            needsSyncRetry = true;
          }
          return;
        }
      }

      if (chess.isGameOver()) return;

      const state = await readTurnState().catch(() => null);
      if (!state) return;
      myColor = state.color;

      const actuallyMyTurn = state.clockKnown ? state.myTurn : chess.turn() === myColor;
      if (!actuallyMyTurn || chess.turn() !== myColor) return;

      const timeLeftMs = parseClockMs(state.myClock) ?? 600000;
      const incMs = 0;
      const ply = chess.history().length;
      const legal = chess.moves({ verbose: true });
      const forced = legal.length === 1;

      const history = chess.history({ verbose: true });
      const last = history[ply - 1];
      const recapture = !!last && last.flags.includes("c");

      let uci = null;
      let usedBook = false;

      if (ply <= BOOK_MAX_PLY && !forced) {
        const bm = bookMove(chess);
        if (bm) {
          uci = bm.from + bm.to + (bm.promotion || "");
          usedBook = true;
        }
      }

      if (!uci) {
        const chosen = await chooseMove(chess.fen());
        if (!chosen) return;
        uci = chosen;
      }

      // resign check
      const balance = balanceFor(chess, myColor);
      if (ply > 40 && balance <= -8 && timeLeftMs > 5000 && Math.random() < 0.15) {
        console.log(`resigning (balance ${balance})`);
        if (await clickButtonByText(page, "^resign$")) {
          await delay(1200 + Math.random() * 1800);
          if (await clickButtonByText(page, "^(resign|yes)$")) {
            gamesPlayed++;
            await delay(4000 + Math.random() * 5000);
            return;
          }
        }
      }

      // draw offer
      if (!drawOffered && ply > 55 && Math.abs(balance) <= 1 && pieces.length <= 12 && Math.random() < 0.2) {
        if (await clickButtonByText(page, "draw|½")) drawOffered = true;
      }

      const think = usedBook
        ? 300 + Math.random() * 600
        : thinkTimeMs({
            timeLeftMs,
            incMs,
            legalMoves: legal.length,
            numPieces: pieces.length,
            ply,
            forced,
            recapture: recapture && uci.slice(2, 4) === last?.to,
          });

      await delay(think);

      const whiteToMove = chess.turn() === "w";
      try {
        await playMove(page, uci, whiteToMove);
        chess.move({
          from: uci.slice(0, 2),
          to: uci.slice(2, 4),
          promotion: uci.length === 5 ? uci[4] : undefined,
        });
        needsSyncRetry = false;
        console.log(`played: ${uci}${usedBook ? " (book)" : ""}`);
      } catch (e) {
        console.log("move failed:", e.message);
        needsSyncRetry = true;
      }
    } catch (e) {
      if (!e.message.includes("Execution context was destroyed")) console.error("board handler:", e.message);
    } finally {
      busy = false;
    }
  }

  async function handleGameOver(page) {
    if (Date.now() - lastGameOverHandled < 15000) return;
    const visible = await page
      .evaluate(() => {
        const b = document.querySelector('[data-cy="game-over-modal-new-game-button"]');
        return !!b && b.offsetParent && b.getBoundingClientRect().height > 0;
      })
      .catch(() => false);
    if (!visible) return;

    lastGameOverHandled = Date.now();
    gamesPlayed++;
    console.log("game over");

    await delay(3000 + Math.random() * 5000);
    const ok =
      (await clickButtonByText(page, "^new game$")) || (await clickButtonByText(page, "^rematch$"));
    if (!ok) {
      const el = await page.$('[data-cy="game-over-modal-new-game-button"]');
      if (el) await withMouse(() => el.click());
    }

    if (gamesPlayed % 8 === 0) {
      const brk = 60000 + Math.random() * 120000;
      console.log(`taking a ${Math.round(brk / 1000)}s break`);
      await delay(brk);
    }
    await delay(2000 + Math.random() * 3000);
  }

  async function tick() {
    try {
      if (!busy) {
        const changed = await page
          .evaluate(() => {
            if ((window.__boardChanged || 0) > 0) {
              window.__boardChanged = 0;
              return true;
            }
            return false;
          })
          .catch(() => false);

        if (changed || needsSyncRetry) {
          await handleBoard(page);
        } else if (!engineReady) {
          // waiting
        } else {
          await handleGameOver(page);
          if (Date.now() - lastFidget > nextFidget) {
            lastFidget = Date.now();
            nextFidget = 5000 + Math.random() * 6000;
            await fidget(page);
          }
        }
      }
    } catch (e) {
      if (!e.message.includes("Execution context was destroyed")) console.error("tick:", e.message);
    }
    setTimeout(tick, 40 + Math.random() * 25);
  }

  console.log("running");
  tick();
})();
