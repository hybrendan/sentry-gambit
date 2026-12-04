import assert from "node:assert/strict";
import test from "node:test";
import { Chess } from "chess.js";
import { ServerStockfish } from "../stockfish.mjs";
import { classifyServerMove } from "../move-grading.mjs";
import { hasInvalidBookGrade } from "../app/analysis-quality.mjs";
import { isOpeningPosition } from "../app/opening-book.mjs";

test("flags a forced-mate blunder even when the resulting position is in the opening book", async () => {
  const board = new Chess();
  board.move("f3");
  board.move("e5");
  const fenBefore = board.fen();
  const move = board.move("g4");
  assert.equal(isOpeningPosition(board.fen()), true);
  const engine = new ServerStockfish();
  try {
    const review = await engine.reviewMove(fenBefore, "g2g4");
    const analysis = classifyServerMove(review, fenBefore, move, null, board.fen());
    assert.equal(analysis.grade, "blunder");
    assert.ok(analysis.expectedPointsLoss > 0.28);
    assert.deepEqual(analysis.evidence.playedLine.slice(0, 2), ["g2g4", "d8h4"]);
    assert.equal(hasInvalidBookGrade({ ...analysis, grade: "book", expectedPointsLoss: null }), true);
  } finally {
    engine.reset();
  }
});
