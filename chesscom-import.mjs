import { createHash, randomUUID } from "node:crypto";
import { Chess } from "chess.js";
import { hasInvalidBookGrade } from "./app/analysis-quality.mjs";

const API = "https://api.chess.com/pub/player/";
let requestQueue = Promise.resolve();

function importError(status, message) {
  return Object.assign(new Error(message), { status });
}

function chessComJson(path) {
  const run = requestQueue.then(async () => {
    const response = await fetch(`${API}${path}`, {
      headers: { "User-Agent": "PawnPatrol/1.0 (https://github.com/brendanhsentry/sentry-gambit)" },
      signal: AbortSignal.timeout(60_000),
    });
    if (response.status === 404) throw importError(404, "Chess.com username not found.");
    if (response.status === 429) throw importError(429, "Chess.com is busy. Please try importing again in a minute.");
    if (!response.ok) throw importError(502, "Chess.com is unavailable. Please try again later.");
    return response.json();
  });
  requestQueue = run.catch(() => {});
  return run;
}

function parseGame(raw, username, owner) {
  if (raw.rules !== "chess" || typeof raw.pgn !== "string" || raw.pgn.length > 250_000) return null;
  if (!/^https:\/\/www\.chess\.com\/(?:game\/(?:live|daily)|live\/game|daily\/game)\/\d+\/?$/.test(raw.url ?? "")) return null;
  const color = raw.white?.username?.toLowerCase() === username
    ? "w" : raw.black?.username?.toLowerCase() === username ? "b" : null;
  if (!color) return null;
  const chess = new Chess();
  try {
    chess.loadPgn(raw.pgn);
  } catch {
    return null;
  }
  const headers = chess.getHeaders();
  const moves = chess.history({ verbose: true });
  if (!moves.length || moves.length > 1_000 || moves[0].before !== new Chess().fen()) return null;
  const result = { "1-0": "White wins", "0-1": "Black wins", "1/2-1/2": "Draw" }[headers.Result];
  const finishedAt = Number(raw.end_time) * 1_000;
  if (!result || !Number.isFinite(finishedAt) || finishedAt <= 0) return null;
  const start = Date.parse(`${(headers.UTCDate ?? "").replaceAll(".", "-")}T${headers.UTCTime ?? "00:00:00"}Z`);
  const startedAt = Number(raw.start_time) * 1_000 || (Number.isFinite(start) ? start : finishedAt);
  const initialTimeMs = /^\d+(?:\+\d+)?$/.test(raw.time_control ?? "")
    ? Number(raw.time_control.split("+")[0]) * 1_000 : 0;
  const clock = { w: initialTimeMs, b: initialTimeMs };
  const comments = new Map(chess.getComments().map(({ fen, comment }) => [fen, comment]));
  const history = moves.map((move) => {
    const clockMatch = comments.get(move.after)?.match(/\[%clk (\d+):(\d+):(\d+(?:\.\d+)?)\]/);
    if (clockMatch) clock[move.color] = (Number(clockMatch[1]) * 3_600 + Number(clockMatch[2]) * 60 + Number(clockMatch[3])) * 1_000;
    return {
      from: move.from, to: move.to, san: move.san, color: move.color,
      ...(move.promotion ? { promotion: move.promotion } : {}),
      fenAfter: move.after, playedAt: finishedAt,
    };
  });
  return {
    id: createHash("sha256").update(`chess.com:${owner}:${raw.url}`).digest("hex"),
    room: "Chess.com", sourceUrl: raw.url, players: { w: raw.white.username, b: raw.black.username },
    result: `${result} · Chess.com`, startedAt: Math.min(startedAt, finishedAt), finishedAt,
    finalFen: chess.fen(), clock, initialTimeMs, history, playerColor: color,
  };
}

export function createChessComImporter({ store, analyzeMove, onFinished = async () => {} }) {
  const jobs = new Map();

  async function run(job, owner, playerKey, userId) {
    try {
      const data = await chessComJson(`${job.username}/games/archives`);
      const archives = Array.isArray(data.archives) ? data.archives : [];
      const months = archives.map((url) => {
        const match = typeof url === "string" && url.match(/\/games\/(\d{4}\/\d{2})$/);
        return match ? match[1] : null;
      }).filter(Boolean).sort().reverse().filter((month) => !job.since || month >= new Date(job.since).toISOString().slice(0, 7).replace("-", "/"));
      const candidates = [];
      const seen = new Set();
      for (const month of months) {
        const archive = await chessComJson(`${job.username}/games/${month}`);
        const games = Array.isArray(archive.games) ? archive.games : [];
        for (const raw of games.sort((a, b) => Number(b.end_time) - Number(a.end_time))) {
          if (job.since && (Number(raw.end_time) * 1_000 < job.since || Number(raw.end_time) * 1_000 > job.startedAt)) continue;
          if (seen.has(raw.url)) continue;
          seen.add(raw.url);
          const game = parseGame(raw, job.username, owner);
          if (!game) { job.skipped += 1; continue; }
          candidates.push(game);
        }
      }
      const saved = [];
      for (const game of candidates) {
        const created = await store.importGame(game, playerKey, userId);
        if (created) job.imported += 1;
        else job.existing += 1;
        const stored = userId ? await store.getGameForUser(game.id, userId) : await store.getGame(game.id, playerKey);
        if (!stored) throw new Error("An imported game could not be saved. Please import again.");
        saved.push(stored);
      }
      job.gameIds = saved.map((game) => game.id);
      job.totalMoves = saved.reduce((sum, game) => sum + game.history.length, 0);
      job.phase = "grading";
      for (const game of saved) {
        const board = new Chess();
        let previousLoss = null;
        job.gradingGameId = game.id;
        for (let index = 0; index < game.history.length; index += 1) {
          const move = game.history[index];
          const fenBefore = board.fen();
          board.move(move);
          let analysis = move.analysis;
          if (analysis?.mode !== "deep" || hasInvalidBookGrade(analysis)) {
            ({ analysis } = await analyzeMove(fenBefore, board.fen(), move, previousLoss, "deep"));
            await store.saveMoveAnalysis(game.id, index + 1, analysis);
          }
          previousLoss = analysis.expectedPointsLoss;
          job.completedMoves += 1;
        }
        job.completedGames += 1;
      }
      job.phase = "complete";
    } catch (error) {
      console.error("Chess.com import failed:", error);
      job.phase = "error";
      job.error = error.status ? error.message : "Import or grading was interrupted. Import again to resume saved games.";
    } finally {
      job.finishedAt = Date.now();
      await Promise.resolve().then(() => onFinished(owner, job)).catch((error) => console.error("Saving Chess.com sync result failed:", error));
    }
  }

  return {
    get(owner, id) {
      const job = jobs.get(owner);
      return job && (!id || job.id === id) ? job : null;
    },
    start({ username, since = Date.now() - 86_400_000, owner, playerKey, userId }) {
      username = typeof username === "string" ? username.trim().toLowerCase() : "";
      if (!/^[a-z0-9_-]{2,25}$/.test(username)) throw importError(400, "Enter a valid Chess.com username (2–25 letters, numbers, underscores or hyphens).");
      const existing = jobs.get(owner);
      if (existing && ["importing", "grading"].includes(existing.phase)) return existing;
      for (const [key, job] of jobs) {
        if (job.finishedAt && Date.now() - job.finishedAt > 3_600_000) jobs.delete(key);
      }
      const active = [...jobs.values()].filter((job) => !job.finishedAt).length;
      if (active >= 4) throw importError(429, "Other imports are running. Please try again shortly.");
      const job = {
        id: randomUUID(), username, since, startedAt: Date.now(), phase: "importing", imported: 0, existing: 0,
        skipped: 0, completedGames: 0, completedMoves: 0, totalMoves: 0, gameIds: [],
      };
      jobs.set(owner, job);
      void run(job, owner, playerKey, userId);
      return job;
    },
  };
}
