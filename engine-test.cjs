const { Chess } = require("chess.js"),
  { startEngines } = require("./index");
(async () => {
  const e = await startEngines();
  try {
    for (const seq of [
      "e4",
      "e4 e5",
      "e4 e5 Nf3 Nc6 Bc4 Bc5",
      "d4 Nf6 c4 c5 d5",
      "e4 e5 Nf3 d6 d4 Bg4 dxe5 Bxf3 Qxf3 dxe5 Bc4 Nf6 Qb3 Qe7 Nc3 c6 Bg5 b5 Nxb5 cxb5 Bxb5+ Nbd7 O-O-O Rd8 Rxd7 Rxd7 Rd1 Qe6 Bxd7+ Nxd7",
    ]) {
      const g = new Chess();
      seq.split(" ").forEach((m) => g.move(m));
      const r = await e.think(g);
      console.log(
        seq.slice(0, 22),
        r.move,
        r.prior,
        r.reason,
        r.defense,
        r.candidates,
        r.timings,
      );
      if (!g.moves({ verbose: true }).some((x) => x.lan === r.move))
        throw Error("illegal");
    }
  } finally {
    e.close();
  }
})();
