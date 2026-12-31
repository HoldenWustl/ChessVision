# ChessVision Gambit 3

Windows x64 · Node 20 or newer with npm · Python x64 3.11–3.13 (3.12 recommended)

## First launch

Use PowerShell in the extracted folder. Run each line after the previous one succeeds.

```powershell
npm ci
npm run setup
npm start
```

Installation needs the internet and room for Chromium, CPU PyTorch, Stockfish and the Maia-3 checkpoint. Setup creates a private .venv and verifies the model download. This is a full client. No previous ZIP, Lc0 or old Maia weights are needed. By default it uses Stockfish 17.1 Lite from npm. To use your own native build, put stockfish.exe and its required files in engine before launching. Leave engine/maia3-5m.pt in place.

Type the startup password at the hidden terminal prompt. No characters appear. The password is local to this app, never entered on the website. The private archive contains a salted verifier in .local-gate.json. Keep that file private. Git ignores it. After cloning the source, use npm run set-password to create your own local verifier. The same command changes an existing password after checking it. This is a convenience lock for an editable local project. It cannot authenticate a server session or protect the code from someone who controls your machine.

Open a fresh bot match in the launched tab and keep your side on the bottom. Press F5 in that tab to play or pause. The client infers color from data-player-color or the flipped board class. It waits for the site's game-over New Game button and a fresh board. Pausing cannot undo a click or a move already being dragged. Ctrl+C ends the process. Restart with npm start. For a midgame start the page must supply complete UCI history via data-moves or the supported move list.

## What changed

- The chess model is CSSLab Maia-3 5M, with history enabled. maia_bridge.py asks for the legal move distribution directly. The model does not supply Stockfish's tactical evaluations.
- Gambit uses Maia probabilities, opening lines, development, nearby king pressure, material offers, up to four plies of predicted compensation and Stockfish scores. It filters losses above 110 centipawns and applies extra sacrifice rewards within 60. The five evolving states are confidence, frustration, commitment, risk and fatigue. They persist in memory, with partial reset between games.
- With 35 seconds or more and enough time left for analysis, up to two plausible offers get another look. Maia-3 predicts likely opposing replies with the rating roles swapped. Stockfish evaluates the replies. More weight goes to offers whose strong defenses have little predicted probability. A strong defense is within 50 centipawns of the best shallow reply. This heuristic is one reply deep. It does not predict a real player's win rate.
- Clock-aware delays, ordinary piece drags, F5, promotions, checks for stale boards, the status badge and continuous play are retained. There is no stealth mode or artificial idle input. The website handles all cursor rendering. The client only uses ordinary browser inputs to play moves. Waiting does not generate pointer activity. Tension in the terminal reflects frustration, commitment and clock pressure.
- The top-level browser is limited to HTTPS chessplay.ai and www.chessplay.ai on the default port. Redirects to other origins are blocked. This may prevent separate sign-in sites. Third-party resources inside the site are not globally blocked. The game controller rejects explicit human match labels and otherwise relies on the operator's bot-only site guarantee. Host checks do not establish who is playing.

## Checks and settings

npm test runs local logic checks. npm run check loads both engines and samples an opening without launching the browser. npm run examples checks several chess positions. These diagnostics do not start a match.

Optional PowerShell settings for the current window, before npm start:

```powershell
$env:SELF_ELO = "1500"
$env:OPP_ELO = "1500"
$env:CV_TIMINGS = "1"
$env:CV_MIND = "1"
npm start
```

The ratings condition the model. They do not guarantee a playing strength. SF_DEPTH defaults to 7 and accepts 3–12. MAIA_POWER defaults to 1.12 and accepts 0.5–2. Higher values concentrate weight on common moves. Both timing and personality rules are hand-designed. The app does not learn new network weights as it plays.

If downloads fail, rerun the failed setup step. If board detection fails, confirm the site still uses wc-chess-board and .piece with square-XY classes. A fresh match is the most reliable start. A site redesign may require updated selectors.

Upstream sources
- https://github.com/CSSLab/maia3/tree/1e13597c42d4858b7cfd7cfdae01e297263364b2
- https://huggingface.co/UofTCSSLab/Maia3-5M
- https://www.npmjs.com/package/stockfish/v/17.1.0

