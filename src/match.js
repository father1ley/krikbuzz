// Match engine: the simulator, over locking and prediction scoring.
// It keeps no state in memory: every step is derived from stored balls inside one
// transaction, so restarts and multiple instances cannot fork the sequence.
import { TEAMS, BUCKETS, foldInnings, inningsOver, battingTeam, pointsFor, oversText, runRate } from './scoring.js';

export class HttpError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; }
}

const OUTCOMES = [ // [weight, outcome]
  [30, { runsBat: 0 }], [33, { runsBat: 1 }], [9, { runsBat: 2 }], [1, { runsBat: 3 }],
  [11, { runsBat: 4 }], [6, { runsBat: 6 }], [5, { wicket: true }],
  [4, { extraType: 'wide' }], [1, { extraType: 'noball' }],
];
const TOTAL = OUTCOMES.reduce((a, [w]) => a + w, 0);

function draw(random) {
  let x = random() * TOTAL;
  for (const [weight, outcome] of OUTCOMES) if ((x -= weight) < 0) return outcome;
  return OUTCOMES[0][1];
}

export function createMatchEngine(db, { overs = 5, random = Math.random } = {}) {
  const fold = (matchId, game, innings) => foldInnings(db.inningsBalls(matchId, game, innings), { game, innings });
  const targetFor = (matchId, game, innings) => (innings === 2 ? fold(matchId, game, 1).runs + 1 : null);

  /** Where the match stands, derived from the last stored ball. */
  function position(matchId) {
    const last = db.lastBall(matchId);
    if (!last) return { last: null, game: 1, innings: 1, state: fold(matchId, 1, 1), target: null, ended: false };
    const { game, innings } = last;
    const state = fold(matchId, game, innings);
    const target = targetFor(matchId, game, innings);
    return { last, game, innings, state, target, ended: inningsOver(state, overs, target) };
  }

  /** The one over fans may predict now: the next one that has not started. */
  function nextOver(pos) {
    const { game, innings, state, ended, last } = pos;
    if (!last) return { game: 1, innings: 1, over: 1 };
    if (!ended && state.currentOver < overs) return { game, innings, over: state.currentOver + 1 };
    return innings === 1 ? { game, innings: 2, over: 1 } : { game: game + 1, innings: 1, over: 1 };
  }

  function scorePredictions(matchId, game, innings, over, runs) {
    const open = db.q(`SELECT id, bucket FROM predictions WHERE match_id=? AND game=? AND innings=? AND over_no=? AND status='open'`)
      .all(matchId, game, innings, over);
    const set = db.q(`UPDATE predictions SET points=?, status='scored' WHERE id=?`);
    for (const p of open) set.run(pointsFor(p.bucket, runs), p.id);
    return open.length;
  }

  function result(game, state, target) {
    const chasing = TEAMS[battingTeam(game, 2)].name;
    const defending = TEAMS[battingTeam(game, 1)].name;
    const margin = target - 1 - state.runs;
    if (state.runs >= target) return `${chasing} won by ${10 - state.wickets} wickets`;
    return margin === 0 ? 'Match tied' : `${defending} won by ${margin} runs`;
  }

  function snapshot(pos) {
    const { game, innings, state, target, ended } = pos;
    const bat = (n) => (n ? state.batters[n] ?? { name: n, runs: 0, balls: 0, fours: 0, sixes: 0, out: null } : null);
    const bowlerName = pos.last?.bowler;
    const bowler = bowlerName ? state.bowlers[bowlerName] : null;
    const ballsLeft = overs * 6 - state.legal;
    return {
      game, innings, maxOvers: overs, battingTeam: state.battingTeam, bowlingTeam: state.bowlingTeam,
      runs: state.runs, wickets: state.wickets, overs: state.overs, runRate: state.runRate,
      target, need: target ? Math.max(0, target - state.runs) : null, ballsLeft: target ? ballsLeft : null,
      requiredRate: target && !ended ? runRate(Math.max(0, target - state.runs), ballsLeft) : null,
      thisOver: state.thisOver, striker: bat(state.striker), nonStriker: bat(state.nonStriker),
      bowler: bowler && { ...bowler, overs: oversText(bowler.legal) },
      inningsEnded: ended, result: ended && innings === 2 ? result(game, state, target) : null,
    };
  }

  /** Bowl one delivery: store it, and score the over if it just finished. */
  function bowl(matchId, forced) {
    return db.tx(() => {
      let pos = position(matchId);
      if (pos.ended) {
        const game = pos.innings === 2 ? pos.game + 1 : pos.game;
        const innings = pos.innings === 2 ? 1 : 2;
        pos = { last: null, game, innings, state: fold(matchId, game, innings), target: targetFor(matchId, game, innings), ended: false };
      }
      const { game, innings, state, target } = pos;
      const over = Math.floor(state.legal / 6) + 1;
      const o = forced ?? draw(random);
      const bowling = TEAMS[1 - battingTeam(game, innings)];
      const extraType = o.extraType ?? null;
      const seq = (db.q('SELECT MAX(seq) AS s FROM balls WHERE match_id=?').get(matchId).s ?? 0) + 1;
      const ball = {
        type: 'ball', matchId, seq, game, innings, over,
        ball: (state.legal % 6) + 1,
        batter: state.striker, nonStriker: state.nonStriker,
        bowler: bowling.players[6 + ((over - 1) % 5)],
        runsBat: o.wicket || extraType === 'wide' ? 0 : extraType === 'noball' ? (random() < 0.5 ? 1 : 0) : o.runsBat,
        extras: extraType ? 1 : 0,
        extraType,
        legal: !extraType,
        wicket: o.wicket ? { kind: ['bowled', 'caught', 'lbw'][Math.floor(random() * 3)], playerOut: state.striker } : null,
        ts: Date.now(),
      };
      db.q('INSERT INTO balls(match_id, seq, game, innings, over_no, data) VALUES(?,?,?,?,?,?)')
        .run(matchId, seq, game, innings, over, JSON.stringify(ball));

      const after = fold(matchId, game, innings);
      const ended = inningsOver(after, overs, target);
      const overDone = ended || (ball.legal && after.legal % 6 === 0);
      let scored = 0;
      if (overDone) scored = scorePredictions(matchId, game, innings, over, after.overRuns[over]);
      if (ended) { // overs that will now never be bowled
        db.q(`UPDATE predictions SET points=0, status='void' WHERE match_id=? AND game=? AND innings=? AND status='open'`)
          .run(matchId, game, innings);
      }

      const now = { last: ball, game, innings, state: after, target, ended };
      const message = { ...ball, score: snapshot(now), nextOver: nextOver(now) };
      db.q('UPDATE balls SET data=? WHERE match_id=? AND seq=?').run(JSON.stringify(message), matchId, seq);
      return { ball: message, overDone, scored, inningsEnded: ended };
    });
  }

  function predict(matchId, userId, { innings, over, bucket } = {}) {
    if (!BUCKETS.includes(bucket)) throw new HttpError(400, `bucket must be one of ${BUCKETS.join(', ')}`);
    if (!Number.isInteger(innings) || !Number.isInteger(over)) throw new HttpError(400, 'innings and over must be integers');
    return db.tx(() => {
      const open = nextOver(position(matchId));
      if (innings !== open.innings || over !== open.over) {
        throw new HttpError(409, `Predictions for that over are closed. Open now: innings ${open.innings}, over ${open.over}`, { nextOver: open });
      }
      try {
        db.q('INSERT INTO predictions(match_id, user_id, game, innings, over_no, bucket, created) VALUES(?,?,?,?,?,?,?)')
          .run(matchId, userId, open.game, innings, over, bucket, Date.now());
      } catch (err) {
        if (String(err.message).includes('UNIQUE')) throw new HttpError(409, 'You already predicted this over');
        throw err;
      }
      return { ...open, bucket };
    });
  }

  const leaderboard = (matchId) => db.q(`
      SELECT u.id AS userId, u.name, COALESCE(SUM(p.points),0) AS points,
             SUM(p.points = 10) AS exact, COUNT(*) AS predictions
      FROM predictions p JOIN users u ON u.id = p.user_id
      WHERE p.match_id=? GROUP BY u.id ORDER BY points DESC, exact DESC, u.id LIMIT 50`)
    .all(matchId).map((r, i) => ({ rank: i + 1, ...r, exact: r.exact ?? 0 }));

  function scorecard(matchId) {
    const pos = position(matchId);
    const innings = [];
    for (let i = 1; i <= pos.innings; i++) {
      const s = i === pos.innings ? pos.state : fold(matchId, pos.game, i);
      innings.push({
        innings: i, team: s.battingTeam, runs: s.runs, wickets: s.wickets, overs: s.overs, runRate: s.runRate, extras: s.extras,
        batting: Object.values(s.batters),
        bowling: Object.values(s.bowlers).map((b) => ({ ...b, overs: oversText(b.legal) })),
        overRuns: s.overRuns,
      });
    }
    return { game: pos.game, innings };
  }

  return { overs, position, snapshot, nextOver, bowl, predict, leaderboard, scorecard, fold };
}
