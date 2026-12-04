import { Chess } from "chess.js";
import { isOpeningPosition } from "./app/opening-book.mjs";

const PIECE_VALUE = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

function materialBalance(board, color) {
  let balance = 0;
  for (const rank of [1, 2, 3, 4, 5, 6, 7, 8]) {
    for (const file of ["a", "b", "c", "d", "e", "f", "g", "h"]) {
      const piece = board.get(`${file}${rank}`);
      if (piece) balance += (piece.color === color ? 1 : -1) * PIECE_VALUE[piece.type];
    }
  }
  return balance;
}

function applyUci(board, move) {
  return board.move({
    from: move.slice(0, 2),
    to: move.slice(2, 4),
    promotion: move[4] || "q",
  });
}

function detectsSacrifice(fen, playedMove, pv, mover) {
  const board = new Chess(fen);
  const before = materialBalance(board, mover);
  const line = pv[0] === playedMove ? pv : [playedMove, ...pv];
  try {
    if (!applyUci(board, line[0]) || line.length < 2) return false;
    applyUci(board, line[1]);
    if (before - materialBalance(board, mover) < 1.75) return false;
    if (line.length >= 3) applyUci(board, line[2]);
    return before - materialBalance(board, mover) >= 1.75;
  } catch {
    return false;
  }
}

export function classifyServerMove(review, fenBefore, move, previousReview, fenAfter) {
  const playedMove = `${move.from}${move.to}${move.promotion ?? ""}`;
  const secondExpectedPoints = review.second?.expectedPoints ?? review.best.expectedPoints;
  const criticalGap = review.best.expectedPoints - secondExpectedPoints;
  const loss = review.loss;
  const evidence = {
    fenBefore,
    playedMove,
    playedLine: review.played.pv.slice(0, 16),
    bestLine: review.best.pv.slice(0, 16),
    bestExpectedPoints: review.best.expectedPoints,
    playedExpectedPoints: review.played.expectedPoints,
  };
  const isBest = review.best.move === playedMove;
  const sacrifice = detectsSacrifice(fenBefore, playedMove, review.played.pv, move.color);
  let grade;
  if (
    isBest &&
    loss <= 0.02 &&
    sacrifice &&
    review.played.expectedPoints >= 0.45 &&
    criticalGap >= 0.04
  ) {
    grade = "brilliant";
  } else {
    const changesOutcome =
      (review.best.expectedPoints >= 0.72 && secondExpectedPoints < 0.55) ||
      (review.best.expectedPoints >= 0.45 && secondExpectedPoints < 0.25);
    const opponentCreatedOpportunity = previousReview?.loss >= 0.1;
    if (loss <= 0.02 && (criticalGap >= 0.12 || changesOutcome)) grade = "great";
    else if (
      opponentCreatedOpportunity &&
      review.best.expectedPoints >= 0.7 &&
      review.played.expectedPoints < 0.58 &&
      loss >= 0.1
    ) grade = "miss";
    else if (isBest) grade = "best";
    else if (loss <= 0.02) grade = "excellent";
    else if (loss <= 0.05) grade = "good";
    else if (loss <= 0.12) grade = "inaccuracy";
    else if (loss <= 0.28 || review.played.expectedPoints >= 0.65) grade = "mistake";
    else grade = "blunder";
  }
  const book = loss <= 0.05 && isOpeningPosition(fenAfter);
  return {
    grade: book ? "book" : grade,
    expectedPointsLoss: book ? null : loss,
    positionExpectedPoints:
      move.color === "w"
        ? review.played.expectedPoints
        : 1 - review.played.expectedPoints,
    evidence,
  };
}

