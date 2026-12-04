import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const STOCKFISH_SCRIPT = require.resolve("stockfish/bin/stockfish-18-lite-single.js");

function expectedPointsFromStockfish(tokens) {
  const scoreIndex = tokens.indexOf("score");
  if (scoreIndex < 0) return null;
  const score = Number(tokens[scoreIndex + 2]);
  if (tokens[scoreIndex + 1] === "mate") return score > 0 ? 1 : 0;
  if (tokens[scoreIndex + 1] === "cp") return 1 / (1 + Math.exp(-score / 272));
  return null;
}

function parseStockfishLine(message) {
  if (!message.startsWith("info ") || !message.includes(" score ") || !message.includes(" pv "))
    return null;
  const tokens = message.trim().split(/\s+/);
  if (tokens.includes("lowerbound") || tokens.includes("upperbound")) return null;
  const pvIndex = tokens.indexOf("pv");
  const expectedPoints = expectedPointsFromStockfish(tokens);
  const pv = tokens.slice(pvIndex + 1);
  if (expectedPoints === null || !pv.length) return null;
  const multipvIndex = tokens.indexOf("multipv");
  return {
    multipv: multipvIndex >= 0 ? Number(tokens[multipvIndex + 1]) : 1,
    line: { move: pv[0], expectedPoints, pv, depth: Number(tokens[tokens.indexOf("depth") + 1]) || 0 },
  };
}

export class ServerStockfish {
  constructor({ depth = 12, timeMs = null, hashMb = 32 } = {}) {
    this.depth = depth;
    this.timeMs = timeMs;
    this.hashMb = hashMb;
    this.child = null;
    this.ready = null;
    this.listeners = new Set();
    this.queue = Promise.resolve();
    this.output = "";
  }

  emit(line) {
    for (const listener of this.listeners) listener(line);
  }

  reset() {
    const child = this.child;
    this.child = null;
    this.ready = null;
    this.output = "";
    if (child && !child.killed) child.kill();
  }

  start() {
    if (this.child) return;
    const child = spawn(process.execPath, [STOCKFISH_SCRIPT], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      this.output += chunk;
      const lines = this.output.split(/\r?\n/);
      this.output = lines.pop() ?? "";
      for (const line of lines) this.emit(line);
    });
    child.stderr.on("data", (chunk) => console.warn(`Stockfish: ${chunk}`));
    child.on("exit", () => {
      if (this.child === child) {
        this.child = null;
        this.ready = null;
      }
    });
    this.ready = (async () => {
      await this.waitFor("uci", (line) => line === "uciok");
      this.send(`setoption name Hash value ${this.hashMb}`);
      await this.waitFor("isready", (line) => line === "readyok");
    })();
  }

  send(command) {
    if (!this.child || !this.child.stdin.writable) throw new Error("Stockfish is unavailable.");
    this.child.stdin.write(`${command}\n`);
  }

  waitFor(command, predicate) {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.listeners.delete(listener);
        reject(new Error("Stockfish timed out."));
      }, 20_000);
      const listener = (line) => {
        if (!predicate(line)) return;
        clearTimeout(timeout);
        this.listeners.delete(listener);
        resolve(line);
      };
      this.listeners.add(listener);
      try {
        this.send(command);
      } catch (error) {
        clearTimeout(timeout);
        this.listeners.delete(listener);
        reject(error);
      }
    });
  }

  async searchNow(fen, multipv, searchMove) {
    this.start();
    try {
      await this.ready;
      this.send(`setoption name MultiPV value ${multipv}`);
      await this.waitFor("isready", (line) => line === "readyok");
      this.send(`position fen ${fen}`);
      return await new Promise((resolve, reject) => {
        const lines = new Map();
        const timeout = setTimeout(() => {
          this.listeners.delete(listener);
          this.send("stop");
          reject(new Error("Stockfish timed out."));
        }, 20_000);
        const listener = (line) => {
          const parsed = parseStockfishLine(line);
          if (parsed) lines.set(parsed.multipv, parsed.line);
          if (!line.startsWith("bestmove ")) return;
          clearTimeout(timeout);
          this.listeners.delete(listener);
          const result = [...lines.entries()]
            .sort(([a], [b]) => a - b)
            .map(([, value]) => value);
          if (result.length) resolve(result);
          else reject(new Error("Stockfish returned no evaluation."));
        };
        this.listeners.add(listener);
        const restriction = searchMove ? ` searchmoves ${searchMove}` : "";
        this.send(`go depth ${this.depth}${this.timeMs ? ` movetime ${this.timeMs}` : ""}${restriction}`);
      });
    } catch (error) {
      this.reset();
      throw error;
    }
  }

  search(fen, multipv, searchMove) {
    const run = this.queue.then(() => this.searchNow(fen, multipv, searchMove));
    this.queue = run.catch(() => {});
    return run;
  }

  async reviewMove(fen, playedMove) {
    const top = await this.search(fen, 2);
    const played =
      top.find((line) => line.move === playedMove) ??
      (await this.search(fen, 1, playedMove))[0];
    return {
      best: top[0],
      second: top[1] ?? null,
      played,
      loss: Math.max(0, top[0].expectedPoints - played.expectedPoints),
    };
  }
}


