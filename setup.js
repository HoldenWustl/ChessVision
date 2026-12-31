"use strict";
const fs = require("node:fs"),
  path = require("node:path"),
  { spawnSync } = require("node:child_process");
process.chdir(__dirname);
const windows = process.platform === "win32";
const exe = path.resolve(
  windows ? ".venv/Scripts/python.exe" : ".venv/bin/python",
);
function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit" });
  if (result.error || result.status !== 0)
    throw Error(
      "Setup failed at " + command + " " + args[0] + ". See output above.",
    );
}
if (!fs.existsSync(exe)) {
  const choices = windows
    ? [["py", "-3.12"], ["py", "-3.11"], ["py", "-3.13"], ["python"]]
    : [["python3"], ["python"]];
  const python = choices.find(
    ([cmd, ...args]) =>
      spawnSync(cmd, [
        ...args,
        "-c",
        'import sys, struct;sys.exit(0 if (3,11)<=sys.version_info[:2]<=(3,13) and struct.calcsize("P")==8 else 1)',
      ]).status === 0,
  );
  if (!python)
    throw Error(
      "Install 64-bit Python 3.12 and reopen PowerShell, then npm run setup.",
    );
  run(python[0], [...python.slice(1), "-m", "venv", ".venv"]);
}
run(exe, ["-m", "pip", "install", "--upgrade", "pip"]);
run(exe, [
  "-m",
  "pip",
  "install",
  "torch==2.7.1",
  "--index-url",
  "https://download.pytorch.org/whl/cpu",
]);
run(exe, [
  "-m",
  "pip",
  "install",
  "maia3 @ https://codeload.github.com/CSSLab/maia3/zip/1e13597c42d4858b7cfd7cfdae01e297263364b2",
]);
run(exe, ["maia_bridge.py", "--download"]);
run(process.execPath, ["index.js", "--test"]);
run(process.execPath, ["index.js", "--check"]);
