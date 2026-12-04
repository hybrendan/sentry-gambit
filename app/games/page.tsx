import type { Metadata } from "next";
import { PastGamesView } from "./PastGamesView";

export const metadata: Metadata = {
  title: "Past games — Pawn Patrol",
  description: "Import Chess.com games, get deep Stockfish grades, and replay your completed games.",
};

export default function PastGamesPage() {
  return <PastGamesView />;
}
