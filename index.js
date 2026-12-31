// ChessVision | Chessplay.ai bot exhibition client. Node 20+, chess.js 1.4, Puppeteer 24.
// npm start, node index.js --check, node index.js --test
// F5 in the game tab confirms bot-only play or pauses it. Keep your side at the bottom.
// Optional board metadata: data-player-color="white|black", data-moves="e2e4 e7e5",
// data-game-id. Continuous New Game on Chessplay.ai only. Explicit human games blocked.
"use strict";
const { Chess } = require("chess.js");
const value = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
function policy(lines) {
  const prefix = "info string maia-policy ";
  const line = lines.find((x) => x.startsWith(prefix));
  if (!line) throw Error("Missing Maia-3 policy");
  const p = JSON.parse(line.slice(prefix.length));
  const values = Object.values(p);
  if (
    values.some((x) => !Number.isFinite(x) || x < 0) ||
    Math.abs(values.reduce((a, b) => a + b, 0) - 1) > 0.001
  )
    throw Error("Invalid Maia-3 policy");
  return p;
}
function scores(lines, variations = {}) {
  const out = {};
  for (const line of lines) {
    const m = line.match(/score (cp|mate) (-?\d+) .*?\bpv (\S+)/);
    if (m)
      variations[m[3]] = line
        .split(/\bpv /)
        .at(-1)
        .trim()
        .split(/\s+/)
        .slice(0, 4);
    if (m)
      out[m[3]] =
        m[1] === "cp" ? +m[2] : Math.sign(+m[2]) * (100000 - Math.abs(+m[2]));
  }
  return out;
}
function pressure(g, color) {
  const king = g.findPiece({ type: "k", color: color === "w" ? "b" : "w" })[0];
  let count = 0;
  for (const f of "abcdefgh")
    for (const r of "12345678") {
      if (
        Math.abs(f.charCodeAt(0) - king.charCodeAt(0)) <= 1 &&
        Math.abs(+r - king[1]) <= 1 &&
        g.isAttacked(f + r, color)
      )
        count++;
    }
  return count;
}
// If Stockfish expects the offer to be accepted, check whether the
// attacking side is still down material after the next short sequence.
function invested(fen, line) {
  if (!line || line.length < 2) return 0;
  const pos = new Chess(fen);
  let net = 0;
  for (const [i, uci] of line.entries()) {
    const m = pos.move(uci);
    net +=
      (i % 2 ? -1 : 1) *
      ((value[m.captured] || 0) + (m.promotion ? value[m.promotion] - 1 : 0));
  }
  return Math.max(0, -net);
}
// Look at a predicted acceptance and the next attacking move. Do not count
// a new loss on ply four as evidence for the original sacrifice.
function compensation(g, m, line, before, openingPhase) {
  if (!line || line.length < 3 || line[0] !== m.lan) return null;
  const pos = new Chess(m.after);
  const takes = pos.move(line[1]);
  if (!takes.captured) return null;
  const follow = pos.move(line[2]);
  const net =
    value[takes.captured] -
    (value[m.captured] || 0) -
    (value[follow.captured] || 0);
  if (net <= 0 || m.promotion || follow.promotion) return null;
  const check = /[+#]/.test(follow.san);
  const threat = pressure(pos, m.color) > before;
  const developed =
    openingPhase &&
    ["n", "b"].includes(follow.piece) &&
    follow.from[1] === (m.color === "w" ? "1" : "8") &&
    ["3", "4", "5", "6"].includes(follow.to[1]);
  const tempo =
    openingPhase &&
    follow.piece === "p" &&
    ["c", "d", "e"].includes(follow.to[0]) &&
    pos.attackers(takes.to, m.color).includes(follow.to);
  if (!check && !threat && !developed && !tempo) return null;
  if (!check && !threat && net > 1) return null;
  return {
    material: net,
    reason: check
      ? "follow-up check"
      : threat
        ? "king pressure"
        : tempo
          ? "central pawn tempo"
          : "development",
    reply: takes.san,
    follow: follow.san,
  };
}
function features(g, m, before) {
  const next = new Chess(m.after);
  const gain = pressure(next, m.color) - before;
  // Discount normal trades when the capturing piece can be taken back.
  // This is an immediate material heuristic, not proof of a sacrifice.
  const offer = next.moves({ verbose: true }).some((r) => {
    if (
      !r.captured ||
      (r.to !== m.to && !(r.isEnPassant() && r.to[0] === m.to[0]))
    )
      return false;
    const cost = value[r.captured] - (value[m.captured] || 0);
    if (cost <= 0) return false;
    const recapture = new Chess(r.after)
      .moves({ verbose: true })
      .some((t) => t.to === r.to && t.captured);
    return cost > (recapture ? value[r.promotion || r.piece] : 0);
  });
  return { gain, offer, check: m.san.includes("+") };
}
// A bounded chess personality, not a learned psychological model.
// All evaluations are compared from this player's perspective on its own turns.
// Preview state during analysis. Only commit it when the board confirms our move.
const unit = (x) => Math.max(0, Math.min(1, x));
function startGame(last = {}, now = Date.now()) {
  return {
    confidence: 0.5 + 0.55 * ((last.confidence ?? 0.5) - 0.5),
    frustration: 0.32 * (last.frustration || 0),
    commitment: 0,
    wing: null,
    risk: 0.5,
    fatigue: last.fatigue || 0,
    stamp: last.stamp ?? now,
    expected: null,
  };
}
function outlook(state, best, now = Date.now()) {
  const score = Math.max(-600, Math.min(600, best));
  const delta =
    state.expected === null ? 0 : Math.tanh((score - state.expected) / 180);
  const confidence = unit(
    0.79 * state.confidence +
      0.21 * (0.5 + 0.42 * Math.tanh(score / 240)) +
      0.14 * delta,
  );
  const frustration = unit(0.78 * state.frustration - 0.29 * delta);
  const risk = unit(
    0.5 +
      0.42 * (confidence - 0.5) +
      0.27 * frustration -
      0.34 * Math.tanh(score / 260),
  );
  const fatigue =
    state.fatigue * Math.exp(-Math.max(0, now - state.stamp - 30000) / 600000);
  return { ...state, confidence, frustration, risk, fatigue, stamp: now };
}
function commit(state, pick, now = Date.now()) {
  const m = pick.mind || state;
  const attacking = pick.gain > 0 || pick.check;
  const chain = attacking && pick.wing === m.wing;
  const commitment = unit(
    (attacking ? (chain ? 0.78 : 0.18) : 0.59) * m.commitment +
      (attacking ? 0.32 : 0),
  );
  return {
    ...m,
    wing: attacking ? pick.wing : commitment > 0.08 ? m.wing : null,
    commitment,
    frustration: unit(
      m.frustration + 0.18 * unit(((pick.loss || 0) - 20) / 90),
    ),
    fatigue: unit(
      m.fatigue +
        (pick.forced ? 0.001 : 0.006 + 0.006 * (pick.uncertainty || 0)),
    ),
    stamp: now,
    expected: Number.isFinite(pick.score)
      ? Math.max(-600, Math.min(600, pick.score))
      : null,
  };
}
function personality(m, { check, offer, gain, wing, loss, move }) {
  const continues = wing === m.wing && (gain > 0 || check || offer);
  const plan = continues ? 0.58 * m.commitment : 0;
  const bold = (m.confidence - 0.5) * 0.65 * (gain > 0 || check ? 1 : 0);
  const urgency = m.frustration * (check ? 0.27 : move.captured ? 0.12 : 0);
  const appetite =
    (m.risk - 0.5) *
    ((offer && (check || gain > 0) ? 1.15 : 0) + (0.56 * loss) / 110);
  return plan + bold + urgency + appetite;
}
function tension(m, seconds) {
  const pressure = Number.isFinite(seconds) ? unit(1 - seconds / 45) : 0;
  return Math.round(
    100 *
      unit(0.12 + 0.46 * m.frustration + 0.26 * m.commitment + 0.32 * pressure),
  );
}
function summary(m) {
  return ["confidence", "frustration", "commitment", "risk", "fatigue"]
    .map((k) => k + " " + Math.round(m[k] * 100))
    .join(" | ");
}
function choose(
  g,
  p,
  cp,
  rng = Math.random,
  variations = {},
  state = startGame(),
  difficulty = {},
) {
  const legal = g.moves({ verbose: true });
  if (!legal.length) throw Error("No legal moves");
  const best = Math.max(...legal.map((m) => cp[m.lan] ?? -Infinity));
  if (!Number.isFinite(best)) throw Error("Missing engine scores");
  const mind = outlook(state, best);
  const before = pressure(g, g.turn());
  const moves = g.history({ verbose: true }),
    previous = moves.at(-2);
  const development = moves.length < 18;
  const rows = legal
    .filter(
      (m) =>
        best - cp[m.lan] <= 110 &&
        (p[m.lan] > 0 || cp[m.lan] === best || m.san.endsWith("#")),
    )
    .map((m) => {
      const move = m.lan,
        loss = best - cp[move],
        prior = p[move] || 0;
      const { gain, offer, check } = features(g, m, before);
      const idea =
        loss <= 60
          ? compensation(g, m, variations[move], before, development)
          : null;
      const gambit =
        development &&
        offer &&
        m.piece === "p" &&
        !m.captured &&
        opening(moves, move) > 0 &&
        ["f2f4", "b2b4", "d2d4", "c2c3", "c7c5", "b7b5", "e7e5"].includes(move);
      const investment =
        loss <= 60 && (idea || (offer && (gain > 0 || check)))
          ? invested(g.fen(), variations[move])
          : 0;
      const mobility =
        development &&
        ["n", "b"].includes(m.piece) &&
        m.from[1] === (m.color === "w" ? "1" : "8");
      const attack =
        0.38 * Math.max(-1, gain) +
        0.32 * check +
        (mobility ? 0.24 : 0) +
        (previous?.san.includes("+") && gain > 0 ? 0.18 : 0) -
        (development &&
        previous?.to === m.from &&
        !check &&
        !m.captured &&
        !g.inCheck()
          ? 0.27
          : 0);
      const supported =
        loss <= 60 && (!!idea || (offer && (gain > 0 || check || gambit)));
      const reason = supported
        ? idea?.reason || (gambit ? "opening gambit" : "direct attack")
        : null;

      // Only reward an offer with compensation and an attacking idea.
      const bonus =
        attack +
        opening(moves, move) +
        (supported
          ? idea && !(gain > 0 || check)
            ? investment >= 2
              ? 1.04
              : 0.84
            : investment >= 2
              ? 1.32
              : investment > 0
                ? 1.1
                : 0.68
          : 0);
      const wing =
        m.to[0] <= "c" ? "queenside" : m.to[0] >= "f" ? "kingside" : "center";
      const tilt = personality(mind, {
        check,
        offer: supported,
        gain,
        wing,
        loss,
        move: m,
      });
      // Fatigue broadens the distribution only within the existing quality filter.
      const weight =
        loss <= 110 && prior > 0
          ? prior ** (power * (1 - 0.2 * mind.fatigue)) *
            Math.exp(
              GAMBIT * bonus +
                tilt -
                loss / 125 +
                (supported ? difficulty[move]?.bonus || 0 : 0),
            )
          : 0;
      return {
        move,
        prior,
        wing,
        defense: difficulty[move],
        score: cp[move],
        loss,
        offer: offer || !!idea,
        reason,
        idea,
        gain,
        investment,
        check,
        weight,
        mate: m.san.endsWith("#"),
      };
    })
    .filter((x) => Number.isFinite(x.loss));
  const total = rows.reduce((s, x) => s + x.weight, 0);
  let roll = rng() * total;
  const pick =
    rows.find((x) => x.mate) ||
    rows.find((x) => x.weight > 0 && (roll -= x.weight) < 0) ||
    rows.find((x) => x.loss === 0);
  const uncertainty = total
    ? 1 - Math.max(...rows.map((x) => x.weight)) / total
    : 0;
  const rival = rows
    .filter((x) => x.move !== pick.move && x.weight > 0)
    .sort((a, b) => b.weight - a.weight)[0];
  const conflict =
    !!rival && rival.weight >= pick.weight * 0.6 && rival.loss <= 50;
  return {
    ...pick,
    mind,
    uncertainty,
    conflict,
    other: rival?.move,
    book: opening(moves, pick.move) > 0,
    candidates: rows
      .filter((x) => x.reason && x.weight > 0)
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 2)
      .map((x) => x.move),
    fallback: !total && !pick.mate,
  };
}
function pace(g, pick) {
  const last = g.history({ verbose: true }).at(-1);
  if (g.moves().length === 1) return 450;
  const quick =
    last?.captured &&
    last.to === pick.move.slice(2, 4) &&
    pick.uncertainty < 0.25;
  if (quick) return 650;
  if (pick.book && !pick.conflict) return 720;
  if (pick.mate) return 500;
  return Math.round(
    850 +
      2100 * pick.uncertainty +
      (pick.conflict ? 950 : 0) +
      (pick.investment >= 2 ? 450 : 0) +
      (pick.offer ? 900 : 0) +
      (g.inCheck() ? 350 : 0),
  );
}
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const fs = require("node:fs"),
  path = require("node:path");
function engine(file, args = []) {
  const proc = file.endsWith(".js")
    ? spawn(process.execPath, [file])
    : spawn(file, args);
  let pending, dead;
  function fail(e) {
    dead = e;
    pending?.finish(e);
  }
  proc.on("error", fail);
  proc.stdin.on("error", fail);
  proc.stderr.pipe(process.stderr);
  proc.on("exit", (code) => fail(Error(file + " exited " + code)));
  createInterface({ input: proc.stdout }).on("line", (line) => {
    if (!pending) return;
    pending.lines.push(line);
    if (line.startsWith(pending.until)) pending.finish();
  });
  async function ask(cmd, until) {
    if (dead) throw dead;
    if (pending) throw Error("Overlapping UCI commands");
    return new Promise((resolve, reject) => {
      const lines = [];
      const timer = setTimeout(
        () => fail(Error(file + " timed out waiting for " + until)),
        until === "bestmove" ? 30000 : 180000,
      );
      pending = {
        lines,
        until,
        finish(err) {
          clearTimeout(timer);
          pending = null;
          err ? reject(err) : resolve(lines);
        },
      };
      proc.stdin.write(cmd + "\n");
    });
  }
  return {
    async init(options) {
      const hello = await ask("uci", "uciok");
      const commands = Object.entries(options).map(([name, v]) => {
        if (!hello.some((l) => l.startsWith("option name " + name + " ")))
          throw Error(file + " lacks " + name);
        return "setoption name " + name + " value " + v;
      });
      await ask([...commands, "ucinewgame", "isready"].join("\n"), "readyok");
    },
    run: (position, go) => ask(position + "\n" + go, "bestmove"),
    stop: () => proc.kill(),
  };
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function setting(name, base, min, max) {
  const x = Number(process.env[name] ?? base);
  if (!Number.isFinite(x) || x < min || x > max)
    throw Error(name + " must be " + min + " to " + max);
  return x;
}
const GAMBIT = 1.45;
const power = setting("MAIA_POWER", 1.12, 0.5, 2);
const depth = Math.floor(setting("SF_DEPTH", 7, 3, 12));
function opening(moves, move) {
  if (moves.length > 8) return 0;
  const line = moves.map((m) => m.lan).join(" ");
  const prefs = {
    "": ["e2e4"],
    e2e4: ["c7c5", "e7e5"],
    d2d4: ["g8f6"],
    "e2e4 e7e5": ["f2f4", "g1f3"],
    "e2e4 c7c5": ["g1f3", "d2d4"],
    "e2e4 c7c5 d2d4 c5d4": ["c2c3"],
    "d2d4 g8f6 c2c4 c7c5 d4d5": ["b7b5"],
    "e2e4 e7e5 f2f4 e5f4": ["g1f3", "f1c4"],
    "e2e4 e7e5 g1f3 b8c6 f1c4 f8c5 b2b4 f8b4": ["c2c3"],
    "e2e4 e7e5 g1f3": ["b8c6"],
    "e2e4 e7e5 g1f3 b8c6": ["f1c4"],
    "e2e4 e7e5 g1f3 b8c6 f1c4 f8c5": ["b2b4"],
  };
  return prefs[line]?.includes(move) ? 0.55 : 0;
}
async function startEngines() {
  const local = (name) => path.join(__dirname, "engine", name);
  const windows = process.platform === "win32";
  const py = path.join(
    __dirname,
    windows ? ".venv/Scripts/python.exe" : ".venv/bin/python",
  );
  const native = local(windows ? "stockfish.exe" : "stockfish");
  const stock = fs.existsSync(native)
    ? native
    : path.join(
        __dirname,
        "node_modules/stockfish/src/stockfish-17.1-lite-single-03e3232.js",
      );
  for (const file of [py, stock, local("maia3-5m.pt")])
    if (!fs.existsSync(file))
      throw Error("Missing " + file + " — run npm ci and npm run setup first.");
  const maia = engine(py, ["-u", path.join(__dirname, "maia_bridge.py")]),
    sf = engine(stock);
  const close = () => {
    maia.stop();
    sf.stop();
  };
  try {
    await Promise.all([
      maia.init({
        SelfElo: Math.round(setting("SELF_ELO", 1500, 400, 3000)),
        OppoElo: Math.round(setting("OPP_ELO", 1500, 400, 3000)),
      }),
      sf.init({ MultiPV: 256 }),
    ]);
    async function think(g, seconds = Infinity, state = startGame()) {
      const legal = g.moves({ verbose: true });
      if (!legal.length) throw Error("No legal move");
      if (legal.length === 1)
        return { move: legal[0].lan, uncertainty: 0, forced: true };
      const history = g.history({ verbose: true }).map((x) => x.lan);
      const pos =
        "position startpos" +
        (history.length ? " moves " + history.join(" ") : "");
      const d = seconds < 10 ? 3 : seconds < 40 ? Math.min(5, depth) : depth;
      const t0 = Date.now();
      let maiaMs, sfMs;
      const [lines, ratings] = await Promise.all([
        maia.run(pos, "go nodes 1").then((x) => {
          maiaMs = Date.now() - t0;
          return x;
        }),
        sf.run(pos, "go depth " + d).then((x) => {
          sfMs = Date.now() - t0;
          return x;
        }),
      ]);
      const p = policy(lines),
        variations = {},
        cp = scores(ratings, variations);
      if (!legal.some((m) => p[m.lan] > 0))
        throw Error("Missing Maia-3 legal probabilities.");
      if (!legal.every((m) => Number.isFinite(cp[m.lan])))
        throw Error("Incomplete Stockfish MultiPV");
      const defense = {};
      const first = choose(g, p, cp, Math.random, variations, state);
      if (
        seconds >= 35 &&
        !first.mate &&
        Math.max(...Object.values(cp)) < 90000
      ) {
        for (const move of first.candidates) {
          if (Date.now() - t0 > Math.min(1500, seconds * 10)) break;
          const replyPos = pos + (history.length ? " " : " moves ") + move;
          const [response, evals] = await Promise.all([
            maia.run(replyPos, "go replies"),
            sf.run(replyPos, "go depth " + Math.min(6, d)),
          ]);
          if (response.includes("bestmove 0000")) continue;
          const model = defenseModel(policy(response), scores(evals));
          if (model) defense[move] = model;
        }
      }
      return {
        ...(Object.keys(defense).length
          ? choose(g, p, cp, Math.random, variations, state, defense)
          : first),
        timings: {
          maiaMs,
          sfMs,
          selectionMs: Date.now() - t0 - Math.max(maiaMs, sfMs),
        },
        count: legal.length,
        depth: d,
      };
    }
    return { think, close };
  } catch (e) {
    close();
    throw e;
  }
}
// Measure likely difficulty, not a forced win. The opponent sees the
// position after an offer with Elo roles swapped. Compare its Maia mass
// on all sound replies against Stockfish's reply scores.
function defenseModel(priors, cp) {
  const best = Math.max(...Object.values(cp));
  let good = 0,
    coverage = 0,
    cost = 0;
  for (const [move, p] of Object.entries(priors)) {
    if (!Number.isFinite(cp[move])) continue;
    const gap = best - cp[move];
    coverage += p;
    if (gap <= 50) good += p;
    cost += p * Math.min(200, gap);
  }
  if (coverage < 0.99) return null;
  return {
    sound: good,
    expectedLoss: cost,
    bonus: Math.min(0.72, (1 - good) * 0.45 + cost / 400),
  };
}
function clock(str) {
  if (!str || !/^\d+(?::\d+){0,2}(?:\.\d+)?$/.test(str.trim())) return Infinity;
  return str
    .trim()
    .split(":")
    .reduce((n, s) => n * 60 + Number(s), 0);
}
function targetMs(g, pick, seconds) {
  // Budget is total time, including engine latency. No artificial wait in a scramble.
  if (seconds <= 5) return 0;
  return Math.round(Math.min(pace(g, pick), seconds * 24));
}
function originOK(raw) {
  try {
    const u = new URL(raw);
    return (
      u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      !u.port &&
      ["chessplay.ai", "www.chessplay.ai"].includes(u.hostname)
    );
  } catch {
    return false;
  }
}
async function lockSite(page) {
  await page.setRequestInterception(true);
  page.on("request", (request) => {
    if (request.isInterceptResolutionHandled()) return;
    const denied =
      request.isNavigationRequest() &&
      request.frame() === page.mainFrame() &&
      !originOK(request.url());
    const op = denied ? request.abort("blockedbyclient") : request.continue();
    op.catch(() => {});
  });
  page.on("popup", (p) => void p.close().catch(() => {}));
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame() && !originOK(frame.url()))
      void page.close().catch(() => {});
  });
}
function placement(fen) {
  return fen.split(" ")[0];
}
function reply(g, board) {
  return g.moves({ verbose: true }).find((m) => placement(m.after) === board);
}
// Runs in the main frame. Pin the DOM node, URL, seat and available match ID.
function readBoard(pin = false) {
  if (
    !["https://chessplay.ai", "https://www.chessplay.ai"].includes(
      location.origin,
    )
  )
    throw Error("Outside chessplay.ai");
  const visible = (n) =>
    n &&
    n.getClientRects().length &&
    getComputedStyle(n).visibility !== "hidden";
  const boards = Array.from(document.querySelectorAll("wc-chess-board")).filter(
    visible,
  );
  if (boards.length !== 1) return null;
  const b = boards[0],
    flipped = b.classList.contains("flipped"),
    id = b.closest("[data-game-id]")?.dataset.gameId || "";
  if (
    !pin &&
    (window.__cvGame?.element !== b ||
      window.__cvGame.url !== location.href ||
      window.__cvGame.id !== id ||
      window.__cvGame.flipped !== flipped)
  )
    throw Error("Board, game or orientation changed. Stopping.");
  if (
    document.querySelector(
      '[data-opponent-type="human"],[data-match-type="human"]',
    )
  )
    throw Error("Human match blocked");
  const rows = Array.from({ length: 8 }, () => Array(8).fill("1"));
  let kings = 0;
  for (const el of b.querySelectorAll(".piece")) {
    const cls = [...el.classList],
      pc = cls.find((c) => /^[wb][pnbrqk]$/.test(c)),
      sq = cls.find((c) => /^square-[1-8][1-8]$/.test(c));
    if (!pc || !sq) return null;
    const i = 8 - Number(sq.at(-1)),
      j = Number(sq.at(-2)) - 1;
    if (rows[i][j] !== "1") return null;
    rows[i][j] = pc[0] === "w" ? pc[1].toUpperCase() : pc[1];
    if (pc[1] === "k") kings++;
  }
  if (kings !== 2) return null;
  const explicit = b
    .closest("[data-player-color]")
    ?.dataset.playerColor?.toLowerCase();
  const side =
    { white: "w", black: "b", w: "w", b: "b" }[explicit] ||
    (flipped ? "b" : "w");
  if (pin) window.__cvGame = { element: b, url: location.href, id, flipped };
  const rect = b.getBoundingClientRect();
  return {
    board: rows
      .map((row) => row.join("").replace(/1+/g, (s) => String(s.length)))
      .join("/"),
    side,
    flipped,
    id,
    history: pin
      ? b.closest("[data-moves]")?.dataset.moves ||
        Array.from(
          document.querySelectorAll("[data-move-list] [data-uci]"),
          (el) => el.dataset.uci,
        ).join(" ")
      : null,
    time: document
      .querySelector(".clock-component.clock-bottom .clock-time-monospace")
      ?.textContent?.trim(),
    over: !![
      ...document.querySelectorAll(
        '[data-cy="game-over-modal-new-game-button"],[data-game-over="true"]',
      ),
    ].some(visible),
    x: rect.x,
    y: rect.y,
    w: rect.width,
    h: rect.height,
  };
}
function center(s, square) {
  let col = square.charCodeAt(0) - 97,
    row = 8 - Number(square[1]);
  if (s.flipped) {
    col = 7 - col;
    row = 7 - row;
  }
  return [s.x + ((col + 0.5) * s.w) / 8, s.y + ((row + 0.5) * s.h) / 8];
}
async function drag(page, s, move, valid) {
  if (!originOK(page.url()) || !valid()) return false;
  const start = center(s, move.slice(0, 2)),
    end = center(s, move.slice(2, 4));
  await page.mouse.move(...start, { steps: 8 });
  const now = await page.evaluate(readBoard);
  if (
    !now ||
    now.over ||
    now.board !== s.board ||
    now.x !== s.x ||
    now.y !== s.y ||
    now.w !== s.w ||
    now.h !== s.h
  )
    throw Error("Board changed before drag");
  if (
    !valid() ||
    !originOK(page.url()) ||
    now.side !== s.side ||
    !(await page.evaluate(() => window.__cvActive))
  )
    return false;
  await page.mouse.down();
  try {
    if (!originOK(page.url())) throw Error("Invalid origin");
    await page.mouse.move(...end, { steps: 12 });
  } finally {
    await page.mouse.up();
  }
  if (move.length === 5) {
    const selector = ".promotion-piece." + s.side + move[4];
    const button = await page
      .waitForSelector(selector, { visible: true, timeout: 1600 })
      .catch(() => null);
    if (button) {
      await page.evaluate(readBoard);
      if (originOK(page.url())) await button.click();
    }
  }
}
function restore(first) {
  const g = new Chess();
  if (first.history?.trim()) {
    for (const uci of first.history.trim().split(/[ ,]+/)) g.move(uci);
    if (placement(g.fen()) !== first.board)
      throw Error("Move history does not match the board.");
  } else if (placement(g.fen()) !== first.board) {
    const opening = reply(g, first.board);
    if (!opening)
      throw Error(
        "Midgame start needs the site's move list. Start a fresh bot game.",
      );
    g.move(opening.lan);
  }
  return g;
}
async function play(page, engines, control, first) {
  const g = restore(first),
    side = first.side;
  if (g.isGameOver()) return true;
  let mind = startGame(control.memory);
  let pending = null,
    unknownSince = 0;
  console.log(
    "ChessVision •",
    side === "w" ? "White" : "Black",
    "• Gambit",
    "• Maia power",
    power,
  );
  while (!page.isClosed()) {
    if (!originOK(page.url())) throw Error("Left Chessplay.ai");
    if (!control.active) {
      await sleep(100);
      unknownSince = 0;
      if (pending) pending.at = Date.now();
      continue;
    }
    const turn = control.version;
    const valid = () => control.active && control.version === turn;

    const s = await page.evaluate(readBoard);
    if (s?.over) {
      if (pending && s.board === placement(pending.move.after))
        control.memory = commit(mind, pending.pick);
      return true;
    }
    if (s && s.side !== side) throw Error("Seat or bot match changed.");
    if (!s) {
      if (await page.evaluate(nextBot, false)) return true;
      unknownSince ||= Date.now();
      if (Date.now() - unknownSince > 4000) throw Error("Board unavailable");
      await sleep(100);
      continue;
    }
    const current = placement(g.fen());
    const changed = !!pending || s.board !== current;
    if (pending) {
      // Commit only after the website displays the resulting position, or a legal fast reply.
      const after = placement(pending.move.after);
      const immediate =
        s.board !== current && s.board !== after
          ? reply(new Chess(pending.move.after), s.board)
          : null;
      if (s.board === after || immediate) {
        if (process.env.CV_TIMINGS === "1")
          console.log("Board acknowledgment (ms)", Date.now() - pending.at);
        g.move(pending.move.lan);
        mind = commit(mind, pending.pick);
        control.memory = mind;
        if (process.env.CV_MIND !== "0")
          console.log(
            "Gambit | " +
              summary(mind) +
              " | tension " +
              tension(mind, clock(s.time)),
          );
        pending = null;
        if (immediate) g.move(immediate.lan);
      } else if (Date.now() - pending.at > 5000)
        throw Error("Website did not confirm the move. No retry sent.");
      else {
        await sleep(100);
        continue;
      }
    } else if (s.board !== current) {
      const m = reply(g, s.board);
      if (!m) {
        unknownSince ||= Date.now();
        if (Date.now() - unknownSince > 2500)
          throw Error(
            "Cannot reconstruct history. Start from the initial position.",
          );
        await sleep(120);
        continue;
      }
      g.move(m.lan);
      console.log("Opponent:", m.san);
    }
    unknownSince = 0;
    if (changed && g.isGameOver()) {
      g.header(
        "Result",
        g.isCheckmate() ? (g.turn() === "w" ? "0-1" : "1-0") : "1/2-1/2",
      );
      console.log("Game complete.", g.pgn());
      return true;
    }
    if (g.turn() !== side) {
      await sleep(130);
      continue;
    }
    const begin = Date.now(),
      seconds = clock(s.time);
    if (seconds === 0) return console.log("Clock expired.");
    const pick = await engines.think(g, seconds, mind);
    const m = g.moves({ verbose: true }).find((m) => m.lan === pick.move);
    if (!m) throw Error("Illegal engine move");
    const ms = targetMs(g, pick, seconds);
    if (!valid()) continue;
    while (valid() && Date.now() - begin < ms) await sleep(50);
    if (!valid()) continue;
    const fresh = await page.evaluate(readBoard);
    if (fresh?.over) return true;
    if (
      !fresh ||
      fresh.over ||
      fresh.board !== s.board ||
      clock(fresh.time) === 0
    )
      return console.log("Position changed. Stopping.");
    console.log(
      "ChessVision:",
      m.san,
      pick.forced
        ? "forced"
        : "Maia " +
            (100 * pick.prior).toFixed(2) +
            "% • " +
            pick.loss +
            " cp gap" +
            (pick.reason
              ? " • " +
                pick.reason +
                (pick.idea
                  ? " (" + pick.idea.reply + " " + pick.idea.follow + ")"
                  : "")
              : pick.offer
                ? " • possible offer"
                : "") +
            (pick.fallback ? " • fallback" : ""),
      Date.now() - begin + " ms",
    );
    if (pick.defense)
      console.log(
        "Maia-3 estimated sound defense mass:",
        Math.round(100 * pick.defense.sound) + "%",
      );
    const dragStart = Date.now();
    if (!valid() || (await drag(page, fresh, pick.move, valid)) === false)
      continue;
    pending = { move: m, pick, at: Date.now() };
    if (process.env.CV_TIMINGS === "1")
      console.log("Timing (ms)", {
        ...pick.timings,
        plannedTotal: ms,
        beforeDrag: dragStart - begin,
        drag: pending.at - dragStart,
      });
    await sleep(120);
  }
}
function shortcut() {
  if (
    window !== top ||
    !["https://chessplay.ai", "https://www.chessplay.ai"].includes(
      location.origin,
    )
  )
    return;
  window.__cvActive = false;
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "F5" || e.ctrlKey || e.altKey || e.shiftKey || e.metaKey)
        return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.repeat) return;
      window.__cvActive = !window.__cvActive;

      window.cvToggle(window.__cvActive);
    },
    true,
  );
}
function status(text, active) {
  window.__cvActive = active;
  let badge = document.getElementById("cv-gambit-state");
  if (!badge) {
    badge = document.createElement("div");
    badge.id = "cv-gambit-state";
    badge.style.cssText =
      "position:fixed;top:8px;left:8px;pointer-events:none;z-index:2147483647;color:white;border-radius:7px;padding:7px 12px;font:600 13px system-ui";
    document.documentElement.append(badge);
  }
  badge.style.background = active ? "#156446" : "#343942";
  badge.textContent = "Gambit · " + text + " · F5";
}
// Only use the Chessplay.ai game-over action, once per completed game.
function nextBot(click = true) {
  if (
    !["https://www.chessplay.ai", "https://chessplay.ai"].includes(
      location.origin,
    ) ||
    !window.__cvActive
  )
    return false;
  if (
    document.querySelector(
      '[data-opponent-type="human"],[data-match-type="human"]',
    )
  )
    return false;
  const button = [
    ...document.querySelectorAll(
      '[data-cy="game-over-modal-new-game-button"],[data-cy="new-bot-game"]',
    ),
  ].find(
    (b) =>
      b.getClientRects().length &&
      getComputedStyle(b).visibility !== "hidden" &&
      !b.disabled &&
      b.getAttribute("aria-disabled") !== "true",
  );
  if (!button || button.dataset.nextOpponent === "human") return false;
  if (click) button.click();
  return true;
}
async function controls(page, engines, target) {
  const c = { active: false, version: 0 };
  const display = async (msg) => {
    console.log(msg);
    await page.evaluate(status, msg, c.active).catch(() => {});
  };
  function set(active) {
    c.active = active;
    c.version++;
  }
  await page.exposeFunction("cvToggle", (active) => {
    if (!originOK(page.url())) return;
    set(!!active);
    void display(c.active ? "On" : "Paused");
  });
  await page.evaluateOnNewDocument(shortcut);
  if (!originOK(target)) throw Error("Invalid target.");
  await page.goto(target, { waitUntil: "domcontentloaded", timeout: 60000 });
  if (!originOK(page.url())) throw Error("Off-site redirect blocked.");
  console.log(
    "Open a bot game. F5 in this tab confirms bot play. F5 again pauses or resumes.",
  );
  await display("Off");
  while (!page.isClosed()) {
    if (!c.active) {
      await sleep(120);
      continue;
    }
    try {
      let first = await page.evaluate(readBoard, true);
      if (!first && !(await page.evaluate(nextBot, false)))
        throw Error("Open the game tab and press F5.");
      while (!page.isClosed()) {
        if (first && !first.over) {
          await display(first.side === "w" ? "Playing White" : "Playing Black");
          const done = await play(page, engines, c, first);
          if (!done) break;
        }
        // Allow a delayed modal and an animated/disabled button. Freeze between
        // games on F5, including while waiting for a replacement board.
        if (c.active) await display("Game over");
        const earliest = Date.now() + 900;
        let clicked = false;
        const initial = placement(new Chess().fen());
        let candidate = "";
        while (!page.isClosed()) {
          await sleep(150);
          if (!c.active || Date.now() < earliest) continue;
          if (!originOK(page.url())) throw Error("Left Chessplay.ai.");
          if (!clicked) {
            if (!(await page.evaluate(nextBot))) continue;
            clicked = true;
            if (c.active) await display("Waiting for next game");
            continue;
          }
          const state = await page.evaluate(readBoard, true).catch((err) => {
            if (/context was destroyed|Cannot find context/.test(err.message))
              return null;
            throw err;
          });
          if (!state || state.over || !c.active) {
            candidate = "";
            continue;
          }
          if (state.board !== initial && !reply(new Chess(), state.board))
            continue;
          const key = [state.id, state.side, state.board].join(":");
          if (candidate !== key) {
            candidate = key;
            continue;
          }
          first = state;
          break;
        }
      }
    } catch (e) {
      if (!page.isClosed()) console.warn(e.message);
    }
    set(false);
    if (!page.isClosed()) await display("Off");
  }
}
async function main() {
  if (process.argv.includes("--test")) {
    const assert = require("node:assert/strict");
    assert.equal(
      policy(['info string maia-policy {"e2e4":0.7,"d2d4":0.3}']).e2e4,
      0.7,
    );
    assert.equal(
      defenseModel({ a: 0.25, b: 0.75 }, { a: 100, b: -50 }).sound,
      0.25,
    );
    for (const bad of [
      "http://chessplay.ai",
      "https://www.chessplay.ai.bad.test",
      "https://chessplay.ai@bad.test",
      "https://bad.test@chessplay.ai",
      "https://chessplay.ai:8443",
      "file:///tmp/x",
      "blob:https://chessplay.ai/game",
      "https://sub.chessplay.ai",
    ])
      assert.equal(originOK(bad), false);
    assert.equal(
      invested("4kb1r/p2n1ppp/4q3/4p1B1/4P3/1Q6/PPP2PPP/2KR4 w k - 0 16", [
        "b3b8",
        "d7b8",
        "d1d8",
      ]),
      9,
    );
    const base = startGame({}, 0);
    assert.ok(tension(base, 5) > tension(base, 100));
    assert.ok(tension({ ...base, frustration: 1 }, 60) > tension(base, 60));
    assert.ok(tension({ ...base, commitment: 1 }, 60) > tension(base, 60));
    const attack = {
      gain: 1,
      wing: "kingside",
      score: 20,
      loss: 0,
      uncertainty: 0.6,
    };
    const first = commit(base, attack, 10),
      second = commit(first, attack, 20);
    assert.ok(second.commitment > first.commitment);
    assert.ok(second.fatigue > first.fatigue);
    assert.ok(outlook(second, 20, 1000000).fatigue < second.fatigue);
    assert.ok(
      outlook(second, 200, 30).confidence >
        outlook(second, -200, 30).confidence,
    );
    assert.ok(outlook(second, -200, 30).risk > outlook(second, 200, 30).risk);
    assert.ok(
      commit(base, { ...attack, loss: 100 }, 10).frustration >
        first.frustration,
    );
    assert.equal(startGame(second).commitment, 0);
    assert.equal(startGame(second).fatigue, second.fatigue);
    const detail = { ...attack, check: false, offer: false, move: {} };
    assert.ok(
      personality(second, detail) >
        personality(second, { ...detail, wing: "queenside" }),
    );
    assert.equal(clock("1:02.5"), 62.5);
    assert.equal(clock("0:00"), 0);
    assert.equal(clock("1:00:00"), 3600);
    assert.equal(originOK("https://www.chessplay.ai/play"), true);
    assert.equal(originOK("https://chessplay.ai.example.com"), false);
    const g = new Chess();
    assert.equal(
      reply(g, new Chess().move("e4").after.split(" ")[0]).lan,
      "e2e4",
    );
    const opera = new Chess(
      "4kb1r/p2n1ppp/4q3/4p1B1/4P3/1Q6/PPP2PPP/2KR4 w k - 0 16",
    );
    const pick = choose(
      opera,
      { b3b8: 0.03, b3b7: 0.97 },
      { b3b8: 99998, b3b7: 708 },
    );
    assert.equal(pick.move, "b3b8");
    assert.ok(pick.offer);
    assert.equal(targetMs(opera, pick, 3), 0);
    const kg = new Chess();
    kg.move("e4");
    kg.move("e5");
    const line = ["f2f4", "e5f4", "g1f3", "g7g5"];
    const opts = (loss) =>
      choose(kg, { f2f4: 1 }, { f2f4: -loss, g1f3: 0 }, () => 0, {
        f2f4: line,
      });
    assert.equal(opts(35).idea.reason, "development");
    assert.equal(opts(61).reason, null);
    assert.equal(opts(111).move, "g1f3");
    const ev = new Chess();
    for (const san of ["e4", "e5", "Nf3", "Nc6", "Bc4", "Bc5"]) ev.move(san);
    const evans = choose(ev, { b2b4: 1 }, { b2b4: -20 }, () => 0, {
      b2b4: ["b2b4", "c5b4", "c2c3", "b4a5"],
    });
    assert.equal(evans.idea.reason, "central pawn tempo");
    console.log(
      "Local checks passed. Use node index.js --check to test your engine files.",
    );
    return;
  }
  const args = process.argv.slice(2);
  if (args.length > 1 || args.some((x) => x !== "--check"))
    throw Error("Use npm start without arguments, npm run check, or npm test.");
  if (!args.includes("--check")) await require("./gate").unlock();
  const engines = await startEngines();
  let browser;
  try {
    const test = await engines.think(new Chess());
    console.log(
      "Both engines ready • sample opening:",
      test.move,
      "• legal moves:",
      test.count,
    );
    if (process.argv.includes("--check")) return;
    const target = "https://www.chessplay.ai/play";
    const puppeteer = require("puppeteer");
    browser = await puppeteer.launch({
      headless: false,
      defaultViewport: null,
    });
    const [page] = await browser.pages();
    await lockSite(page);
    await controls(page, engines, target);
  } finally {
    engines.close();
    if (browser) await browser.close();
  }
}
module.exports = {
  defenseModel,
  lockSite,
  originOK,
  compensation,

  startGame,
  outlook,
  commit,
  personality,
  invested,
  controls,
  restore,
  nextBot,
  policy,
  scores,
  choose,
  pace,
  play,
  readBoard,
  clock,
  center,
  reply,
  drag,
  startEngines,
};
if (require.main === module)
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
