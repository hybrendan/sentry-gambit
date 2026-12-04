import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const DEFAULT_DATABASE_PATH = resolve(
  process.env.DATABASE_PATH || "data/pawn-patrol.sqlite",
);

export function openGameStore(databasePath = DEFAULT_DATABASE_PATH) {
  if (databasePath !== ":memory:") mkdirSync(dirname(databasePath), { recursive: true });

  const database = new DatabaseSync(databasePath);
  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;

    CREATE TABLE IF NOT EXISTS games (
      id TEXT PRIMARY KEY,
      room TEXT NOT NULL,
      white_name TEXT,
      black_name TEXT,
      result TEXT,
      status TEXT NOT NULL DEFAULT 'in_progress',
      started_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      finished_at INTEGER,
      final_fen TEXT NOT NULL,
      white_time_ms INTEGER NOT NULL,
      black_time_ms INTEGER NOT NULL,
      initial_time_ms INTEGER NOT NULL DEFAULT 600000,
      game_mode TEXT NOT NULL DEFAULT 'live',
      turn_started_at INTEGER,
      shareable INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS moves (
      game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      ply INTEGER NOT NULL,
      color TEXT NOT NULL,
      san TEXT NOT NULL,
      from_square TEXT NOT NULL,
      to_square TEXT NOT NULL,
      promotion TEXT,
      fen_after TEXT NOT NULL,
      played_at INTEGER NOT NULL,
      PRIMARY KEY (game_id, ply)
    );

    CREATE TABLE IF NOT EXISTS game_players (
      game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      player_key TEXT NOT NULL,
      color TEXT NOT NULL,
      PRIMARY KEY (game_id, player_key)
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      username_lower TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      rating INTEGER NOT NULL DEFAULT 1200,
      rated_games INTEGER NOT NULL DEFAULT 0,
      wins INTEGER NOT NULL DEFAULT 0,
      losses INTEGER NOT NULL DEFAULT 0,
      draws INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chesscom_syncs (
      owner TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      player_key TEXT,
      user_id TEXT,
      next_run_at INTEGER NOT NULL,
      last_run_at INTEGER,
      last_result TEXT
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS games_finished_at_idx
      ON games(status, finished_at DESC);
    CREATE INDEX IF NOT EXISTS game_players_player_idx
      ON game_players(player_key, game_id);
  `);

  const gameColumns = database.prepare("PRAGMA table_info(games)").all();
  if (!gameColumns.some((column) => column.name === "shareable")) {
    database.exec(
      "ALTER TABLE games ADD COLUMN shareable INTEGER NOT NULL DEFAULT 0",
    );
  }
  if (!gameColumns.some((column) => column.name === "bot_key")) {
    database.exec("ALTER TABLE games ADD COLUMN bot_key TEXT");
    database.exec("ALTER TABLE games ADD COLUMN bot_color TEXT");
  }
  if (!gameColumns.some((column) => column.name === "bot_coach")) {
    database.exec("ALTER TABLE games ADD COLUMN bot_coach INTEGER NOT NULL DEFAULT 0");
  }
  if (!gameColumns.some((column) => column.name === "initial_time_ms")) {
    database.exec(
      "ALTER TABLE games ADD COLUMN initial_time_ms INTEGER NOT NULL DEFAULT 600000",
    );
  }
  if (!gameColumns.some((column) => column.name === "game_mode")) {
    database.exec("ALTER TABLE games ADD COLUMN game_mode TEXT NOT NULL DEFAULT 'live'");
  }
  if (!gameColumns.some((column) => column.name === "turn_started_at")) {
    database.exec("ALTER TABLE games ADD COLUMN turn_started_at INTEGER");
  }
  if (!gameColumns.some((column) => column.name === "white_user_id")) {
    database.exec("ALTER TABLE games ADD COLUMN white_user_id TEXT");
    database.exec("ALTER TABLE games ADD COLUMN black_user_id TEXT");
  }

  if (!gameColumns.some((column) => column.name === "source_url")) {
    database.exec("ALTER TABLE games ADD COLUMN source_url TEXT");
  }

  const moveColumns = database.prepare("PRAGMA table_info(moves)").all();
  if (!moveColumns.some((column) => column.name === "analysis")) {
    database.exec("ALTER TABLE moves ADD COLUMN analysis TEXT");
  }

  const statements = {
    insertGame: database.prepare(`
      INSERT OR IGNORE INTO games (
        id, room, started_at, updated_at, final_fen, white_time_ms, black_time_ms,
        initial_time_ms, game_mode, turn_started_at, shareable
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `),
    updatePlayers: database.prepare(`
      UPDATE games SET white_name = ?, black_name = ?, updated_at = ? WHERE id = ?
    `),
    addPlayer: database.prepare(`
      INSERT OR IGNORE INTO game_players (game_id, player_key, color) VALUES (?, ?, ?)
    `),
    setBot: database.prepare(`
      UPDATE games SET bot_key = ?, bot_color = ?, bot_coach = ?, updated_at = ? WHERE id = ?
    `),
    setTurnStartedAt: database.prepare(
      "UPDATE games SET turn_started_at = ?, updated_at = ? WHERE id = ?",
    ),
    insertMove: database.prepare(`
      INSERT OR REPLACE INTO moves (
        game_id, ply, color, san, from_square, to_square, promotion, fen_after, played_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    updatePosition: database.prepare(`
      UPDATE games SET final_fen = ?, white_time_ms = ?, black_time_ms = ?,
        turn_started_at = ?, updated_at = ?
      WHERE id = ?
    `),
    finishGame: database.prepare(`
      UPDATE games SET result = ?, status = 'completed', finished_at = ?, updated_at = ?,
        final_fen = ?, white_time_ms = ?, black_time_ms = ? WHERE id = ?
    `),
    deleteGame: database.prepare("DELETE FROM games WHERE id = ?"),
    deleteMovesFrom: database.prepare(
      "DELETE FROM moves WHERE game_id = ? AND ply >= ?",
    ),
    selectGames: database.prepare(`
      SELECT games.id, games.room, games.white_name, games.black_name, games.result,
        games.started_at, games.finished_at, games.final_fen,
        games.white_time_ms, games.black_time_ms, games.shareable, games.source_url,
        game_players.color AS player_color,
        COUNT(moves.ply) AS ply_count
      FROM games
      JOIN game_players ON game_players.game_id = games.id
        AND game_players.player_key = ?
      LEFT JOIN moves ON moves.game_id = games.id
      WHERE games.status = 'completed'
      GROUP BY games.id ORDER BY games.finished_at DESC LIMIT ?
    `),
    selectGamesForUser: database.prepare(`
      SELECT games.id, games.room, games.white_name, games.black_name, games.result,
        games.started_at, games.finished_at, games.final_fen,
        games.white_time_ms, games.black_time_ms, games.shareable, games.source_url,
        CASE WHEN games.white_user_id = ? THEN 'w' ELSE 'b' END AS player_color,
        COUNT(moves.ply) AS ply_count
      FROM games
      LEFT JOIN moves ON moves.game_id = games.id
      WHERE games.status = 'completed'
        AND (games.white_user_id = ? OR games.black_user_id = ?)
      GROUP BY games.id ORDER BY games.finished_at DESC LIMIT ?
    `),
    selectGame: database.prepare(`
      SELECT id, room, white_name, black_name, result, started_at, finished_at,
        final_fen, white_time_ms, black_time_ms, shareable, source_url,
        game_players.color AS player_color
      FROM games
      JOIN game_players ON game_players.game_id = games.id
      WHERE id = ? AND status = 'completed' AND game_players.player_key = ?
    `),
    selectGameForUser: database.prepare(`
      SELECT id, room, white_name, black_name, result, started_at, finished_at,
        final_fen, white_time_ms, black_time_ms, shareable, source_url,
        CASE WHEN white_user_id = ? THEN 'w' ELSE 'b' END AS player_color
      FROM games
      WHERE id = ? AND status = 'completed'
        AND (white_user_id = ? OR black_user_id = ?)
    `),
    selectSharedGame: database.prepare(`
      SELECT id, room, white_name, black_name, result, started_at, finished_at,
        final_fen, white_time_ms, black_time_ms, shareable, source_url
      FROM games
      WHERE id = ? AND status = 'completed' AND shareable = 1
    `),
    selectMoves: database.prepare(`
      SELECT color, san, from_square, to_square, promotion, fen_after, played_at, analysis
      FROM moves WHERE game_id = ? ORDER BY ply
    `),
    selectMove: database.prepare(`
      SELECT from_square, to_square, promotion, analysis FROM moves WHERE game_id = ? AND ply = ?
    `),
    setMoveAnalysis: database.prepare(
      "UPDATE moves SET analysis = ? WHERE game_id = ? AND ply = ?",
    ),
    selectLiveGame: database.prepare(`
      SELECT id, room, white_name, black_name, white_time_ms, black_time_ms, initial_time_ms, game_mode,
        turn_started_at, updated_at, bot_key, bot_color, bot_coach, white_user_id, black_user_id
      FROM games WHERE room = ? AND status = 'in_progress'
      ORDER BY updated_at DESC LIMIT 1
    `),
    selectPlayerColors: database.prepare(`
      SELECT player_key, color FROM game_players WHERE game_id = ?
    `),
    insertUser: database.prepare(`
      INSERT INTO users (id, username, username_lower, password_hash, created_at)
      VALUES (?, ?, ?, ?, ?)
    `),
    selectUserByName: database.prepare(
      "SELECT * FROM users WHERE username_lower = ?",
    ),
    selectUserById: database.prepare("SELECT * FROM users WHERE id = ?"),
    insertSession: database.prepare(
      "INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)",
    ),
    deleteSession: database.prepare("DELETE FROM sessions WHERE token = ?"),
    selectSessionUser: database.prepare(`
      SELECT users.* FROM sessions JOIN users ON users.id = sessions.user_id
      WHERE sessions.token = ?
    `),
    setWhiteUser: database.prepare(
      "UPDATE games SET white_user_id = ? WHERE id = ?",
    ),
    setBlackUser: database.prepare(
      "UPDATE games SET black_user_id = ? WHERE id = ?",
    ),
    applyRating: database.prepare(`
      UPDATE users SET rating = ?, rated_games = rated_games + 1,
        wins = wins + ?, losses = losses + ?, draws = draws + ? WHERE id = ?
    `),
    selectLeaderboard: database.prepare(`
      SELECT * FROM users WHERE rated_games > 0 ORDER BY rating DESC LIMIT ?
    `),
  };

  function mapSync(row) {
    return row ? { owner: row.owner, username: row.username, playerKey: row.player_key,
      userId: row.user_id, nextRunAt: row.next_run_at, lastRunAt: row.last_run_at,
      lastResult: row.last_result ? JSON.parse(row.last_result) : null } : null;
  }

  function mapUser(row) {
    if (!row) return null;
    return {
      id: row.id,
      username: row.username,
      passwordHash: row.password_hash,
      rating: row.rating,
      ratedGames: row.rated_games,
      wins: row.wins,
      losses: row.losses,
      draws: row.draws,
    };
  }

  function mapMove(move) {
    return {
      from: move.from_square,
      to: move.to_square,
      san: move.san,
      color: move.color,
      ...(move.promotion ? { promotion: move.promotion } : {}),
      fenAfter: move.fen_after,
      playedAt: move.played_at,
      ...(move.analysis ? { analysis: JSON.parse(move.analysis) } : {}),
    };
  }

  function summary(row) {
    return {
      id: row.id,
      room: row.room,
      players: { w: row.white_name, b: row.black_name },
      result: row.result,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      finalFen: row.final_fen,
      clock: { w: row.white_time_ms, b: row.black_time_ms },
      plyCount: Number(row.ply_count ?? 0),
      shareable: Boolean(row.shareable),
      ...(row.source_url ? { sourceUrl: row.source_url } : {}),
      playerColor: row.player_color ?? null,
    };
  }

  return {
    getChessComSync(owner) {
      return mapSync(database.prepare("SELECT * FROM chesscom_syncs WHERE owner = ?").get(owner));
    },
    saveChessComSync(sync) {
      database.prepare(`INSERT INTO chesscom_syncs (owner, username, player_key, user_id, next_run_at, last_run_at)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(owner) DO UPDATE SET username = excluded.username,
        player_key = excluded.player_key, user_id = excluded.user_id, next_run_at = excluded.next_run_at,
        last_run_at = excluded.last_run_at, last_result = NULL`).run(sync.owner, sync.username,
          sync.playerKey, sync.userId, sync.nextRunAt, sync.lastRunAt);
    },
    listDueChessComSyncs(now) {
      return database.prepare("SELECT * FROM chesscom_syncs WHERE next_run_at <= ? ORDER BY next_run_at LIMIT 10").all(now).map(mapSync);
    },
    claimChessComSync(owner, now, nextRunAt) {
      return database.prepare("UPDATE chesscom_syncs SET next_run_at = ?, last_run_at = ?, last_result = NULL WHERE owner = ? AND next_run_at <= ?")
        .run(nextRunAt, now, owner, now).changes > 0;
    },
    completeChessComSync(owner, result) {
      database.prepare("UPDATE chesscom_syncs SET last_result = ? WHERE owner = ?").run(JSON.stringify(result), owner);
    },
    importGame(game, playerKey, userId) {
      database.exec("BEGIN IMMEDIATE");
      try {
        if (database.prepare("SELECT id FROM games WHERE id = ?").get(game.id)) {
          database.exec("COMMIT");
          return false;
        }
        database.prepare(`
          INSERT INTO games (id, room, white_name, black_name, result, status,
            started_at, updated_at, finished_at, final_fen, white_time_ms, black_time_ms,
            initial_time_ms, shareable, source_url, white_user_id, black_user_id)
          VALUES (?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
        `).run(game.id, game.room, game.players.w, game.players.b, game.result,
          game.startedAt, Date.now(), game.finishedAt, game.finalFen, game.clock.w, game.clock.b,
          game.initialTimeMs, game.sourceUrl, game.playerColor === "w" ? userId : null,
          game.playerColor === "b" ? userId : null);
        if (playerKey) statements.addPlayer.run(game.id, playerKey, game.playerColor);
        game.history.forEach((move, index) => statements.insertMove.run(game.id, index + 1,
          move.color, move.san, move.from, move.to, move.promotion ?? null, move.fenAfter, move.playedAt));
        database.exec("COMMIT");
        return true;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
    createGame(game) {
      const now = Date.now();
      statements.insertGame.run(
        game.id,
        game.room,
        now,
        now,
        game.fen,
        game.clock.w,
        game.clock.b,
        game.initialTimeMs ?? game.clock.w,
        game.mode ?? "live",
        game.turnStartedAt ?? null,
      );
    },
    updatePlayers(gameId, players) {
      statements.updatePlayers.run(players.w, players.b, Date.now(), gameId);
    },
    addPlayer(gameId, playerKey, color) {
      statements.addPlayer.run(gameId, playerKey, color);
    },
    setBot(gameId, bot) {
      statements.setBot.run(bot.key, bot.color, bot.coach ? 1 : 0, Date.now(), gameId);
    },
    setTurnStartedAt(gameId, turnStartedAt) {
      statements.setTurnStartedAt.run(turnStartedAt, Date.now(), gameId);
    },
    recordMove(gameId, ply, move, fen, clock, turnStartedAt = null) {
      const now = Date.now();
      database.exec("BEGIN IMMEDIATE");
      try {
        statements.insertMove.run(gameId, ply, move.color, move.san, move.from, move.to, move.promotion ?? null, fen, now);
        statements.updatePosition.run(
          fen,
          clock.w,
          clock.b,
          turnStartedAt,
          now,
          gameId,
        );
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
    undoMoves(gameId, fromPly, fen, clock, turnStartedAt = null) {
      const now = Date.now();
      database.exec("BEGIN IMMEDIATE");
      try {
        statements.deleteMovesFrom.run(gameId, fromPly);
        statements.updatePosition.run(
          fen,
          clock.w,
          clock.b,
          turnStartedAt,
          now,
          gameId,
        );
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
    getMoveAnalysis(gameId, ply) {
      const row = statements.selectMove.get(gameId, ply);
      if (!row) return null;
      return {
        from: row.from_square,
        to: row.to_square,
        promotion: row.promotion ?? null,
        analysis: row.analysis ? JSON.parse(row.analysis) : null,
      };
    },
    saveMoveAnalysis(gameId, ply, analysis) {
      statements.setMoveAnalysis.run(JSON.stringify(analysis), gameId, ply);
    },
    finishGame(gameId, result, fen, clock) {
      const now = Date.now();
      statements.finishGame.run(result, now, now, fen, clock.w, clock.b, gameId);
    },
    deleteGame(gameId) {
      statements.deleteGame.run(gameId);
    },
    listGames(playerKey, limit = 20) {
      const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
      if (!playerKey) return [];
      return statements.selectGames.all(playerKey, safeLimit).map(summary);
    },
    listGamesForUser(userId, limit = 20) {
      const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
      if (!userId) return [];
      return statements.selectGamesForUser
        .all(userId, userId, userId, safeLimit)
        .map(summary);
    },
    getGame(gameId, playerKey) {
      if (!playerKey) return null;
      const row = statements.selectGame.get(gameId, playerKey);
      if (!row) return null;
      return {
        ...summary(row),
        history: statements.selectMoves.all(gameId).map(mapMove),
      };
    },
    getGameForUser(gameId, userId) {
      if (!userId) return null;
      const row = statements.selectGameForUser.get(userId, gameId, userId, userId);
      if (!row) return null;
      return {
        ...summary(row),
        history: statements.selectMoves.all(gameId).map(mapMove),
      };
    },
    getSharedGame(gameId) {
      const row = statements.selectSharedGame.get(gameId);
      if (!row) return null;
      return {
        ...summary(row),
        history: statements.selectMoves.all(gameId).map(mapMove),
      };
    },
    getLiveGame(room, maxAgeMs, correspondenceMaxAgeMs = maxAgeMs) {
      const row = statements.selectLiveGame.get(room);
      if (!row) return null;
      const maxAge =
        row.game_mode === "correspondence"
          ? correspondenceMaxAgeMs
          : maxAgeMs;
      if (Date.now() - row.updated_at > maxAge) return null;
      const playerColors = {};
      for (const player of statements.selectPlayerColors.all(row.id)) {
        playerColors[player.player_key] = player.color;
      }
      return {
        id: row.id,
        room: row.room,
        players: { w: row.white_name, b: row.black_name },
        initialTimeMs: row.initial_time_ms,
        mode: row.game_mode,
        turnStartedAt: row.turn_started_at ?? null,
        clock: { w: row.white_time_ms, b: row.black_time_ms },
        playerColors,
        seatUsers: { w: row.white_user_id, b: row.black_user_id },
        bot: row.bot_key
          ? { key: row.bot_key, color: row.bot_color, coach: Boolean(row.bot_coach) }
          : null,
        history: statements.selectMoves.all(row.id).map(mapMove),
      };
    },
    setSeatUser(gameId, color, userId) {
      const statement =
        color === "w" ? statements.setWhiteUser : statements.setBlackUser;
      statement.run(userId, gameId);
    },
    createUser({ id, username, passwordHash }) {
      try {
        statements.insertUser.run(
          id,
          username,
          username.toLowerCase(),
          passwordHash,
          Date.now(),
        );
      } catch (error) {
        if (String(error?.message).includes("UNIQUE")) return null;
        throw error;
      }
      return mapUser(statements.selectUserById.get(id));
    },
    getUserByUsername(username) {
      return mapUser(statements.selectUserByName.get(username.toLowerCase()));
    },
    getUserById(id) {
      return mapUser(statements.selectUserById.get(id));
    },
    createSession(token, userId) {
      statements.insertSession.run(token, userId, Date.now());
    },
    deleteSession(token) {
      statements.deleteSession.run(token);
    },
    getSessionUser(token) {
      return mapUser(statements.selectSessionUser.get(token));
    },
    recordRatedResult(userId, newRating, outcome) {
      statements.applyRating.run(
        newRating,
        outcome === "win" ? 1 : 0,
        outcome === "loss" ? 1 : 0,
        outcome === "draw" ? 1 : 0,
        userId,
      );
    },
    listLeaderboard(limit = 50) {
      const safeLimit = Math.min(100, Math.max(1, Number(limit) || 50));
      return statements.selectLeaderboard.all(safeLimit).map(mapUser);
    },
    close() {
      database.close();
    },
  };
}
