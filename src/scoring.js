// Pure cricket rules. Everything on the scoreboard is a fold over stored balls.
export const TEAMS = [
  { name: 'Bengaluru Blazers', short: 'BLZ', players: ['Arjun Rao', 'Kabir Nair', 'Vikram Shetty', 'Rohan Iyer', 'Dev Malhotra', 'Sameer Khan', 'Nikhil Gowda', 'Harsh Bhat', 'Imran Sait', 'Pranav Hegde', 'Yash Kulkarni'] },
  { name: 'Mumbai Monsoons', short: 'MON', players: ['Aditya Sawant', 'Farhan Ali', 'Siddharth Joshi', 'Manav Desai', 'Karan Mehta', 'Tushar Patil', 'Ishaan Shah', 'Ritesh Naik', 'Zubin Mistry', 'Omkar Kadam', 'Jay Rane'] },
];

export const BUCKETS = ['0-5', '6-10', '11+'];
export const bucketFor = (runs) => (runs <= 5 ? '0-5' : runs <= 10 ? '6-10' : '11+');

export function pointsFor(predicted, runs) {
  const distance = Math.abs(BUCKETS.indexOf(predicted) - BUCKETS.indexOf(bucketFor(runs)));
  return distance === 0 ? 10 : distance === 1 ? 3 : 0;
}

export const oversText = (legal) => `${Math.floor(legal / 6)}.${legal % 6}`;
export const runRate = (runs, legal) => (legal ? Math.round((runs * 600) / legal) / 100 : 0);

// Team batting in a given innings of a given game (sides alternate who bats first).
export const battingTeam = (game, innings) => (game - 1 + innings - 1) % 2;

/** Fold the balls of ONE innings (in seq order) into its full state. */
export function foldInnings(balls, { game, innings }) {
  const bat = TEAMS[battingTeam(game, innings)];
  const bowl = TEAMS[1 - battingTeam(game, innings)];
  const batters = {};
  const bowlers = {};
  const batter = (n) => (batters[n] ??= { name: n, runs: 0, balls: 0, fours: 0, sixes: 0, out: null });
  const bowler = (n) => (bowlers[n] ??= { name: n, legal: 0, runs: 0, wickets: 0 });

  let runs = 0, wickets = 0, legal = 0, extras = 0, nextIn = 2;
  let striker = bat.players[0], nonStriker = bat.players[1];
  const overRuns = {};
  let thisOver = [], currentOver = 0;

  for (const b of balls) {
    const total = b.runsBat + b.extras;
    const s = batter(b.batter);
    batter(b.nonStriker);
    const w = bowler(b.bowler);
    runs += total;
    extras += b.extras;
    s.runs += b.runsBat;
    w.runs += total;
    if (b.extraType !== 'wide') s.balls += 1;
    if (b.runsBat === 4) s.fours += 1;
    if (b.runsBat === 6) s.sixes += 1;
    if (b.legal) { legal += 1; w.legal += 1; }
    if (b.over !== currentOver) { currentOver = b.over; thisOver = []; }
    overRuns[b.over] = (overRuns[b.over] ?? 0) + total;
    thisOver.push(b.wicket ? 'W' : b.extraType === 'wide' ? 'wd' : b.extraType === 'noball' ? `${b.runsBat || ''}nb` : String(b.runsBat));

    striker = b.batter;
    nonStriker = b.nonStriker;
    if (b.wicket) {
      wickets += 1;
      w.wickets += 1;
      batter(b.wicket.playerOut).out = `${b.wicket.kind} b ${b.bowler}`;
      striker = bat.players[nextIn] ?? null;
      nextIn += 1;
    } else if (b.runsBat % 2 === 1) {
      [striker, nonStriker] = [nonStriker, striker];
    }
    if (b.legal && legal % 6 === 0) [striker, nonStriker] = [nonStriker, striker];
  }

  return {
    game, innings, battingTeam: bat.name, battingShort: bat.short, bowlingTeam: bowl.name,
    runs, wickets, legal, extras, overs: oversText(legal), runRate: runRate(runs, legal),
    striker, nonStriker, batters, bowlers, overRuns, thisOver, currentOver,
  };
}

export const inningsOver = (state, maxOvers, target) =>
  state.wickets >= 10 || state.legal >= maxOvers * 6 || (target != null && state.runs >= target);
