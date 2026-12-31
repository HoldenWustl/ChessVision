"use strict";
const crypto = require("node:crypto");
const fs = require("node:fs"),
  path = require("node:path");
const file = path.join(__dirname, ".local-gate.json");
function check(secret) {
  const { salt, digest } = JSON.parse(fs.readFileSync(file, "utf8"));
  return crypto.timingSafeEqual(
    crypto.scryptSync(secret, salt, 32),
    Buffer.from(digest, "hex"),
  );
}
async function prompt(label) {
  const input = process.stdin;
  if (!input.isTTY || !input.setRawMode)
    throw Error("Run npm start in an interactive terminal.");
  process.stdout.write(label);
  const accepted = await new Promise((resolve) => {
    let text = "";
    const old = input.isRaw;
    function end(ok) {
      input.off("data", read);
      input.setRawMode(!!old);
      input.pause();
      text = "";
      process.stdout.write("\n");
      resolve(ok);
    }
    function read(buf) {
      for (const c of buf.toString("utf8")) {
        if (c === "\r" || c === "\n") return end(text);
        if (c === "\x03" || c === "\x04") return end(null);
        if (c === "\x7f" || c === "\b") text = text.slice(0, -1);
        else if (c >= " " && text.length < 200) text += c;
      }
    }
    input.setRawMode(true);
    input.on("data", read);
    input.resume();
  });
  if (!accepted) throw Error("Password entry cancelled.");
  return accepted;
}
async function unlock() {
  if (!fs.existsSync(file))
    throw Error("Set a local password with npm run set-password first.");
  if (!check(await prompt("Gambit startup password (hidden): ")))
    throw Error("Password rejected. No browser started.");
}
async function configure() {
  if (fs.existsSync(file)) await unlock();
  const password = await prompt("New local password (hidden): ");
  if (password !== (await prompt("Repeat password (hidden): ")))
    throw Error("Passwords differ.");
  const salt = crypto.randomBytes(16).toString("hex");
  const digest = crypto.scryptSync(password, salt, 32).toString("hex");
  fs.writeFileSync(file, JSON.stringify({ salt, digest }), { mode: 0o600 });
  console.log("Saved local password.");
}
if (require.main === module)
  configure().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
module.exports = { unlock, check };
