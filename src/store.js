import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { catalog } from './catalog.js';

export class BidError extends Error {}
export const OPENING_BALANCE = 1_000_000;

export function openStore(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { timeout: 5000 });
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS lots (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      specs TEXT NOT NULL,
      minimum INTEGER NOT NULL CHECK (minimum > 0),
      ends_at INTEGER NOT NULL,
      image INTEGER NOT NULL,
      leader_id INTEGER REFERENCES bids(id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS bids (
      id INTEGER PRIMARY KEY,
      lot_id TEXT NOT NULL REFERENCES lots(id),
      user_id INTEGER NOT NULL,
      amount INTEGER NOT NULL CHECK (amount > 0),
      placed_at INTEGER NOT NULL,
      request_id TEXT NOT NULL,
      UNIQUE (user_id, request_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS bids_by_lot ON bids(lot_id);
    CREATE INDEX IF NOT EXISTS bids_by_user ON bids(user_id, lot_id);
    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL,
      lot_name TEXT NOT NULL,
      previous_amount INTEGER NOT NULL,
      new_amount INTEGER NOT NULL,
      available_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0
    ) STRICT;
  `);

  function transaction(operation) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  transaction(() => {
    const insert = db.prepare(`
      INSERT INTO lots (id, name, category, specs, minimum, ends_at, image)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING
    `);
    const now = Date.now();
    catalog.forEach((lot, image) => {
      insert.run(lot.id, lot.name, lot.category, lot.specs, lot.minimum, now + lot.hours * 3600000, image);
    });
  });

  const listLots = db.prepare(`
    SELECT l.id, l.name, l.category, l.specs, l.minimum, l.ends_at AS endsAt, l.image,
      leader.amount AS leadingAmount,
      (SELECT count(*) FROM bids WHERE lot_id = l.id) AS bidCount
    FROM lots l LEFT JOIN bids leader ON leader.id = l.leader_id ORDER BY l.image
  `);
  const findLot = db.prepare(`
    SELECT l.*, leader.amount AS leading_amount, leader.user_id AS leader_user_id
    FROM lots l LEFT JOIN bids leader ON leader.id = l.leader_id WHERE l.id = ?
  `);
  const findRequest = db.prepare('SELECT lot_id, amount FROM bids WHERE user_id = ? AND request_id = ?');
  const insertBid = db.prepare('INSERT INTO bids (lot_id, user_id, amount, placed_at, request_id) VALUES (?, ?, ?, ?, ?)');
  const updateLeader = db.prepare('UPDATE lots SET leader_id = ? WHERE id = ?');
  const notify = db.prepare(`
    INSERT INTO notifications (user_id, lot_name, previous_amount, new_amount, available_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  const myBids = db.prepare(`
    WITH recent AS (
      SELECT lot_id, max(id) AS latest, count(*) AS bid_count FROM bids WHERE user_id = ? GROUP BY lot_id
    )
    SELECT l.id AS lotId, l.name, l.category, l.image, mine.amount, mine.placed_at AS placedAt,
      l.ends_at AS endsAt, leader.amount AS leadingAmount,
      leader.user_id = mine.user_id AS leading, recent.bid_count AS bidCount
    FROM recent
    JOIN bids mine ON mine.id = recent.latest
    JOIN lots l ON l.id = recent.lot_id
    JOIN bids leader ON leader.id = l.leader_id
    ORDER BY mine.id DESC
  `);
  const nextNotification = db.prepare('SELECT * FROM notifications WHERE available_at <= ? ORDER BY id LIMIT 1');
  const removeNotification = db.prepare('DELETE FROM notifications WHERE id = ?');
  const postponeNotification = db.prepare('UPDATE notifications SET attempts = attempts + 1, available_at = ? WHERE id = ?');

  function account(userId, now = Date.now()) {
    const bids = myBids.all(userId);
    let reserved = 0;
    let spent = 0;
    for (const bid of bids) {
      if (!bid.leading) continue;
      if (bid.endsAt > now) reserved += bid.leadingAmount;
      else spent += bid.leadingAmount;
    }
    return {
      bids,
      balance: { available: Math.max(0, OPENING_BALANCE - reserved - spent), reserved, spent },
    };
  }

  return {
    listLots: () => listLots.all(),
    account,
    placeBid(userId, { lotId, amount, requestId }) {
      return transaction(() => {
        const previous = findRequest.get(userId, requestId);
        if (previous) {
          if (previous.lot_id !== lotId || previous.amount !== amount) {
            throw new BidError('Номер этой заявки уже использован. Повторите ввод ставки.');
          }
          return;
        }

        const lot = findLot.get(lotId);
        const now = Date.now();
        if (!lot) throw new BidError('Лот не найден.');
        if (now >= lot.ends_at) throw new BidError('Торги по этому лоту завершились.');
        const floor = lot.leading_amount ?? lot.minimum;
        if (amount < floor) {
          throw new BidError(`Минимальная ставка сейчас — ${floor.toLocaleString('ru-RU')} ₽.`);
        }

        const { balance } = account(userId, now);
        const ownReserve = lot.leader_user_id === userId ? lot.leading_amount : 0;
        const available = balance.available + ownReserve;
        if (amount > available) {
          throw new BidError(`Недостаточно средств. Для этого лота доступно ${available.toLocaleString('ru-RU')} ₽.`);
        }

        const bid = insertBid.run(lotId, userId, amount, now, requestId);
        if (lot.leading_amount === null || amount > lot.leading_amount) {
          updateLeader.run(bid.lastInsertRowid, lotId);
          if (lot.leader_user_id !== null && lot.leader_user_id !== userId) {
            notify.run(lot.leader_user_id, lot.name, lot.leading_amount, amount, now);
          }
        }
      });
    },
    nextNotification: () => nextNotification.get(Date.now()),
    removeNotification: (id) => removeNotification.run(id),
    postponeNotification: (id, delay) => postponeNotification.run(Date.now() + delay, id),
    close: () => db.close(),
  };
}
