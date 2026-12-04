"use client";

import { useEffect, useEffectEvent, useState, type FormEvent } from "react";
import { authToken } from "../auth";

type ImportJob = {
  id: string;
  username: string;
  phase: "importing" | "grading" | "complete" | "error";
  imported: number;
  existing: number;
  skipped: number;
  completedGames: number;
  completedMoves: number;
  totalMoves: number;
  gameIds: string[];
  error?: string;
};

type SyncSettings = {
  username: string;
  nextRunAt: number;
  lastRunAt: number | null;
  lastResult: { phase: string; imported: number; completedGames: number; error?: string | null } | null;
};

function identity() {
  const storageKey = "pawn-patrol-player-key";
  let playerKey = window.localStorage.getItem(storageKey);
  if (!playerKey) {
    playerKey = window.crypto.randomUUID();
    window.localStorage.setItem(storageKey, playerKey);
  }
  const token = authToken();
  return { playerKey, headers: token ? { Authorization: `Bearer ${token}` } : undefined };
}

export function ChessComImport({ onImported }: { onImported: () => Promise<void> }) {
  const [username, setUsername] = useState("");
  const [sync, setSync] = useState<SyncSettings | null>(null);
  const [job, setJob] = useState<ImportJob | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const phase = job?.phase;
  const completedGames = job?.completedGames;
  const active = job?.phase === "importing" || job?.phase === "grading";
  const refreshArchive = useEffectEvent(() => { void onImported(); });

  useEffect(() => {
    const controller = new AbortController();
    const { playerKey, headers } = identity();
    void fetch(`/api/import/chesscom?playerKey=${encodeURIComponent(playerKey)}`, { headers, signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) return;
        const data = await response.json();
        if (data.job) setJob((current) => current ?? data.job);
        if (data.sync) {
          setSync(data.sync);
          setUsername((current) => current || data.sync.username);
        }
      }).catch(() => {});
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (phase && phase !== "importing") refreshArchive();
  }, [phase, completedGames]);

  useEffect(() => {
    const { playerKey, headers } = identity();
    const controller = new AbortController();
    let timer: number;
    const poll = async () => {
      try {
        const response = await fetch(`/api/import/chesscom?playerKey=${encodeURIComponent(playerKey)}`, { headers, signal: controller.signal });
        if (!response.ok) throw new Error("Progress is temporarily unavailable. Retrying…");
        const data = await response.json();
        if (controller.signal.aborted) return;
        setSync(data.sync);
        if (!data.job && active) {
          setJob((current) => current ? { ...current, phase: "error", error: "Sync was interrupted. Save & sync again to resume saved games." } : null);
          return;
        }
        setJob(data.job);
        setError("");
      } catch (error) {
        if (!controller.signal.aborted) setError(error instanceof Error ? error.message : "Progress is temporarily unavailable. Retrying…");
      }
      if (!controller.signal.aborted) timer = window.setTimeout(() => void poll(), active ? 2_000 : 30_000);
    };
    timer = window.setTimeout(() => void poll(), active ? 1_000 : 30_000);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [active]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitting(true);
    setError("");
    try {
      const { playerKey, headers } = identity();
      const response = await fetch("/api/import/chesscom", {
        method: "POST", headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ username, playerKey }),
      });
      const data = await response.json();
      if (!response.ok || !data.job) throw new Error(data.error || "Import could not be started.");
      setJob(data.job);
      setSync(data.sync);
    } catch (error) {
      setError(error instanceof Error ? error.message : "Import could not be started.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="chesscom-import" aria-labelledby="chesscom-import-title">
      <div className="chesscom-import-intro">
        <span className="panel-kicker">BRING YOUR GAMES</span>
        <h2 id="chesscom-import-title">Daily Chess.com sync</h2>
        <p>Save your username to import the last 24 hours of standard games every day at midnight UTC. Every imported game gets a deep Stockfish review. No Chess.com login needed.</p>
      </div>
      <form onSubmit={(event) => void submit(event)}>
        <label htmlFor="chesscom-username">Chess.com username</label>
        <div className="chesscom-import-fields">
          <input id="chesscom-username" value={username} onChange={(event) => setUsername(event.target.value)} placeholder="Your username" autoCapitalize="none" spellCheck={false} minLength={2} maxLength={25} pattern="[a-zA-Z0-9_\-]{2,25}" required disabled={active || submitting} />
          <button type="submit" disabled={active || submitting}>{submitting ? "Starting…" : active ? "Working…" : "Save & sync daily"}</button>
        </div>
      </form>
      <div className="chesscom-import-status" role="status">
        {sync && <p>Daily sync is on for <strong>{sync.username}</strong>. Next import: {new Date(sync.nextRunAt).toLocaleString()} (your local time). The first sync starts immediately.</p>}
        {!job && sync?.lastResult && <p>{sync.lastResult.phase === "error" ? sync.lastResult.error : `Last sync: ${sync.lastResult.imported} imported, ${sync.lastResult.completedGames} deeply graded.`}</p>}
        {job?.phase === "importing" && <p>Fetching {job.username}’s completed games from the last 24 hours…</p>}
        {job?.phase === "grading" && <>
          <p>{job.imported} imported · {job.existing} already saved. Deep grading {job.completedMoves}/{job.totalMoves} moves ({job.completedGames}/{job.gameIds.length} games).</p>
          <progress value={job.completedMoves} max={job.totalMoves || 1} aria-label="Deep grading progress" />
          <p>You can open games below while grading continues. Deep reviews can take several minutes per game.</p>
        </>}
        {job?.phase === "complete" && <p>{job.imported} {job.imported === 1 ? "game" : "games"} imported · {job.existing} already saved · {job.completedGames} deeply graded. Your next daily sync will check the preceding 24 hours for new games.</p>}
        {job && job.phase !== "importing" && job.skipped > 0 && <p>{job.skipped} unsupported or incomplete {job.skipped === 1 ? "game was" : "games were"} skipped.</p>}
        {job?.phase === "error" && <p className="chesscom-import-error">{job.error}</p>}
        {error && <p className="chesscom-import-error">{error}</p>}
      </div>
    </section>
  );
}
