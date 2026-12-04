"use client";

import { Chess } from "chess.js";
import { useEffect, useState } from "react";
import { gradeLabel, type ClassifiedMove, type ReviewMove } from "../move-analysis";

const EXPLAINABLE = new Set(["inaccuracy", "mistake", "miss", "blunder"]);
const explanations = new Map<string, string>();
const requests = new Map<string, Promise<string>>();

type Explanation = { key: string; phase: "loading" | "done" | "error"; text?: string };

function replayLine(fen: string, moves: string[]) {
  const board = new Chess(fen);
  const line: string[] = [];
  for (const uci of moves.slice(0, 8)) {
    try {
      const move = board.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
      line.push(move.san);
    } catch {
      break;
    }
  }
  return line;
}

async function explain(key: string) {
  const response = await fetch("/api/move-explanation", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: key,
  });
  const data = await response.json();
  if (!response.ok || typeof data.explanation !== "string" || !data.explanation.trim()) throw new Error("Explanation unavailable");
  if (explanations.size >= 200) explanations.delete(explanations.keys().next().value!);
  explanations.set(key, data.explanation);
  return data.explanation as string;
}

export function ReplayMoveReview({
  ply, move, reviewed, playing = false, pending = false,
}: {
  ply: number;
  move: ReviewMove | undefined;
  reviewed: ClassifiedMove | null | undefined;
  playing?: boolean;
  pending?: boolean;
}) {
  const [explanation, setExplanation] = useState<Explanation | null>(null);
  const [retry, setRetry] = useState(0);
  const evidence = reviewed?.evidence;
  const explainable = Boolean(reviewed && EXPLAINABLE.has(reviewed.grade) && evidence);
  const key = explainable ? JSON.stringify({ grade: reviewed!.grade, ...evidence }) : "";
  const cached = explanations.get(key);
  const current = explanation?.key === key ? explanation : null;

  useEffect(() => {
    if (!key || playing || explanations.has(key)) return;
    let active = true;
    const timer = window.setTimeout(() => {
      setExplanation({ key, phase: "loading" });
      let request = requests.get(key);
      if (!request) {
        request = explain(key);
        requests.set(key, request);
        void request.then(() => requests.delete(key), () => requests.delete(key));
      }
      void request.then(
        (text) => { if (active) setExplanation({ key, phase: "done", text }); },
        () => { if (active) setExplanation({ key, phase: "error" }); },
      );
    }, 400);
    return () => { active = false; window.clearTimeout(timer); };
  }, [key, playing, retry]);

  if (!move || ply === 0) return null;
  if (!reviewed) return <div className="replay-move-review"><p>{pending ? "Grading move…" : "Analysis unavailable."}</p></div>;

  const playedLine = evidence ? replayLine(evidence.fenBefore, evidence.playedLine) : [];
  const bestLine = evidence ? replayLine(evidence.fenBefore, evidence.bestLine) : [];
  const best = bestLine[0];
  const text = cached ?? (current?.phase === "done" ? current.text : null);
  const fallback = playedLine[1]
    ? `${move.san} allows ${playedLine[1]}${playedLine[1].endsWith("#") ? ", checkmate" : ""}. Stockfish prefers ${best}.`
    : `Stockfish prefers ${best} to ${move.san}.`;

  return (
    <section className="replay-move-review" aria-label="Selected move review" aria-live="polite">
      <div className="move-explanation-head">
        <strong>{Math.ceil(ply / 2)}{move.color === "w" ? "." : "…"} {move.san}</strong>
        <span className={`move-grade move-grade--${reviewed.grade}`}>{gradeLabel(reviewed.grade)}</span>
      </div>
      {best && <div className="replay-move-comparison">
        <div><span>Played</span><strong>{move.san}</strong></div>
        <div className="replay-best-move"><span>Best move</span><strong>{best}</strong></div>
      </div>}
      {explainable && (
        text ? <p className="move-explanation-copy">{text}</p>
          : current?.phase === "error" ? <p className="move-explanation-copy">{best && fallback} <button className="replay-explanation-retry" onClick={() => setRetry((value) => value + 1)}>Retry explanation</button></p>
            : !playing && <p className="move-explanation-loading">Explaining this move…</p>
      )}
      {!evidence && <p>Engine lines unavailable.</p>}
      {best && <details className="replay-engine-lines" key={`${ply}-${evidence?.fenBefore}`}>
        <summary>Compare lines</summary>
        <div className="engine-line"><span>Played line</span><code>{playedLine.join(" ")}</code></div>
        <div className="engine-line engine-line--best"><span>Best line</span><code>{bestLine.join(" ")}</code></div>
      </details>}
    </section>
  );
}
