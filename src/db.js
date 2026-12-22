import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

/**
 * A volume that was created but never mounted fails silently: the directory is
 * writable, the bot works, and every redeploy quietly wipes the log. Detect it
 * at startup instead of discovering it weeks later.
 *
 * Only checked on Railway (where the mount is required) so local runs, which
 * legitimately write to an ordinary directory, stay quiet.
 */
function warnIfNotOnAVolume(dir) {
  const onRailway = Object.keys(process.env).some((key) => key.startsWith('RAILWAY_'));
  if (!onRailway) return;

  let mounts;
  try {
    mounts = fs.readFileSync('/proc/mounts', 'utf8');
  } catch {
    return; // Not a Linux container — nothing to check against.
  }

  // Fields are space-separated with spaces escaped as \040; the mount point is
  // the second field.
  const isMountPoint = mounts
    .split('\n')
    .some((line) => line.split(' ')[1]?.replace(/\\040/g, ' ') === dir);

  if (!isMountPoint) {
    console.warn(
      `[db] WARNING: ${dir} is not a mounted volume. The database is on the container's ` +
        'ephemeral disk and WILL BE ERASED on the next redeploy. Attach a Railway volume ' +
        `with its mount path set to exactly ${dir}, then redeploy.`,
    );
  } else {
    console.log(`[db] ${dir} is a mounted volume — data survives redeploys`);
  }
}

/**
 * Opens (and migrates) the SQLite file. On Railway DB_PATH points inside the
 * mounted volume (/data), so the file survives redeploys; anywhere else on the
 * container filesystem it would be wiped on every deploy.
 */
export function openDb(dbPath) {
  const dir = path.dirname(path.resolve(dbPath));
  fs.mkdirSync(dir, { recursive: true });
  warnIfNotOnAVolume(dir);

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');

  db.exec(`
    CREATE TABLE IF NOT EXISTS food_log (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id    TEXT NOT NULL,
      ts         INTEGER NOT NULL,
      source     TEXT NOT NULL,
      raw_input  TEXT,
      items_json TEXT NOT NULL,
      kcal       REAL NOT NULL,
      protein_g  REAL NOT NULL,
      carbs_g    REAL NOT NULL,
      fat_g      REAL NOT NULL,
      estimated  INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_food_log_chat_ts ON food_log (chat_id, ts);

    -- Small key/value store for per-user settings, e.g. the size references
    -- used to judge portions from photos. Separate table so food_log's shape
    -- is untouched.
    -- Pain and weight check-ins; the newest value for a day wins.
    CREATE TABLE IF NOT EXISTS checkin (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT NOT NULL,
      ts      INTEGER NOT NULL,
      kind    TEXT NOT NULL,
      value   REAL NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT
    );
  `);

  // Added after launch: older databases get the column, existing rows read 0.
  const columns = db.prepare('PRAGMA table_info(food_log)').all();
  if (!columns.some((column) => column.name === 'caffeine_mg')) {
    db.exec('ALTER TABLE food_log ADD COLUMN caffeine_mg REAL NOT NULL DEFAULT 0');
  }

  return db;
}

export function createQueries(db) {
  const insert = db.prepare(`
    INSERT INTO food_log (chat_id, ts, source, raw_input, items_json, kcal, protein_g, carbs_g, fat_g, estimated, caffeine_mg)
    VALUES (@chat_id, @ts, @source, @raw_input, @items_json, @kcal, @protein_g, @carbs_g, @fat_g, @estimated, @caffeine_mg)
  `);

  const sumRange = db.prepare(`
    SELECT
      COUNT(*)                      AS meals,
      COALESCE(SUM(kcal), 0)        AS kcal,
      COALESCE(SUM(protein_g), 0)   AS protein_g,
      COALESCE(SUM(carbs_g), 0)     AS carbs_g,
      COALESCE(SUM(fat_g), 0)       AS fat_g,
      COALESCE(SUM(caffeine_mg), 0) AS caffeine_mg,
      COALESCE(SUM(estimated), 0)   AS estimated_count
    FROM food_log
    WHERE chat_id = ? AND ts >= ? AND ts < ?
  `);

  const listRange = db.prepare(`
    SELECT * FROM food_log
    WHERE chat_id = ? AND ts >= ? AND ts < ?
    ORDER BY ts ASC, id ASC
  `);

  const latest = db.prepare(`
    SELECT * FROM food_log WHERE chat_id = ? ORDER BY ts DESC, id DESC LIMIT 1
  `);

  const byId = db.prepare('SELECT * FROM food_log WHERE id = ? AND chat_id = ?');

  const recent = db.prepare(`
    SELECT * FROM food_log WHERE chat_id = ? ORDER BY ts DESC, id DESC LIMIT ?
  `);

  const deleteById = db.prepare('DELETE FROM food_log WHERE id = ?');

  // Corrections rewrite the numbers in place. ts and source are deliberately
  // left alone: an edit changes the estimate, not when the meal happened or
  // how it was originally captured.
  const updateById = db.prepare(`
    UPDATE food_log
    SET raw_input = @raw_input, items_json = @items_json, kcal = @kcal,
        protein_g = @protein_g, carbs_g = @carbs_g, fat_g = @fat_g, estimated = @estimated,
        caffeine_mg = @caffeine_mg
    WHERE id = @id
  `);

  const setTime = db.prepare('UPDATE food_log SET ts = ? WHERE id = ? AND chat_id = ?');

  const addCheckin = db.prepare('INSERT INTO checkin (chat_id, ts, kind, value) VALUES (?, ?, ?, ?)');
  const checkinRange = db.prepare(
    'SELECT kind, value FROM checkin WHERE chat_id = ? AND ts >= ? AND ts < ? ORDER BY ts ASC, id ASC',
  );

  const readSetting = db.prepare('SELECT value FROM settings WHERE key = ?');
  const writeSetting = db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);
  const clearSetting = db.prepare('DELETE FROM settings WHERE key = ?');

  return {
    getSetting(key) {
      return readSetting.get(key)?.value ?? null;
    },

    setSetting(key, value) {
      if (value == null) clearSetting.run(key);
      else writeSetting.run(key, value);
    },

    /** Persist one analysed meal. Returns the new row id. */
    addEntry({ chatId, ts, source, rawInput, result }) {
      const info = insert.run({
        chat_id: String(chatId),
        ts,
        source,
        raw_input: rawInput ?? null,
        items_json: JSON.stringify(result.items ?? []),
        kcal: result.kcal,
        protein_g: result.protein_g,
        carbs_g: result.carbs_g,
        fat_g: result.fat_g,
        estimated: result.estimated ? 1 : 0,
        caffeine_mg: result.caffeine_mg ?? 0,
      });
      return Number(info.lastInsertRowid);
    },

    /** Totals over a UTC ts range. DB only — never costs an API call. */
    totalsForRange(chatId, start, end) {
      const row = sumRange.get(String(chatId), start, end);
      return {
        meals: row.meals,
        kcal: row.kcal,
        protein_g: row.protein_g,
        carbs_g: row.carbs_g,
        fat_g: row.fat_g,
        caffeine_mg: row.caffeine_mg,
        estimatedCount: row.estimated_count,
      };
    },

    /** Today's rows, oldest first — used to show ids alongside /today. */
    entriesForRange(chatId, start, end) {
      return listRange.all(String(chatId), start, end);
    },

    /** Newest-first window over the log, for repeat detection. */
    recentRows(chatId, limit) {
      return recent.all(String(chatId), limit);
    },

    /** One row by id, scoped to the chat. Returns undefined when absent. */
    getEntry(chatId, id) {
      return byId.get(id, String(chatId));
    },

    /** Replace an entry's numbers after a correction. */
    updateEntry({ id, rawInput, result }) {
      updateById.run({
        id,
        raw_input: rawInput ?? null,
        items_json: JSON.stringify(result.items ?? []),
        kcal: result.kcal,
        protein_g: result.protein_g,
        carbs_g: result.carbs_g,
        fat_g: result.fat_g,
        estimated: result.estimated ? 1 : 0,
        caffeine_mg: result.caffeine_mg ?? 0,
      });
    },

    addCheckins(chatId, ts, entries) {
      for (const { kind, value } of entries) addCheckin.run(String(chatId), ts, kind, value);
    },

    /** { pain_achilles: 3, weight_lb: 178 } for a range; the latest value wins. */
    checkinsForRange(chatId, start, end) {
      return Object.fromEntries(
        checkinRange.all(String(chatId), start, end).map((row) => [row.kind, row.value]),
      );
    },

    /** Move an entry to when it was actually eaten. */
    setEntryTime(chatId, id, ts) {
      setTime.run(ts, id, String(chatId));
    },

    /** Delete one entry by id, scoped to the chat. Returns the row, or null. */
    deleteEntry(chatId, id) {
      const row = byId.get(id, String(chatId));
      if (!row) return null;
      deleteById.run(row.id);
      return row;
    },

    /** Delete the most recent entry. Returns the deleted row, or null. */
    deleteLatest(chatId) {
      const row = latest.get(String(chatId));
      if (!row) return null;
      deleteById.run(row.id);
      return row;
    },
  };
}
