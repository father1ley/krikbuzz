// Innings summary: three highlights computed from data; the model may only write the sentence around them.
export function highlights(state) {
  const bats = Object.values(state.batters).sort((a, b) => b.runs - a.runs || a.balls - b.balls);
  const bowls = Object.values(state.bowlers).sort((a, b) => b.wickets - a.wickets || a.runs - b.runs);
  const [over, runs] = Object.entries(state.overRuns).sort((a, b) => b[1] - a[1])[0];
  return [
    `${bats[0].name} top-scored with ${bats[0].runs} off ${bats[0].balls}.`,
    `${bowls[0].name} returned ${bowls[0].wickets}/${bowls[0].runs}.`,
    `Over ${over} was the biggest, worth ${runs}.`,
  ];
}

export function createSummariser({ db, engine, llm, publish }) {
  return async function summarise(matchId, game, innings) {
    const state = engine.fold(matchId, game, innings);
    const points = highlights(state);
    const headline = `${state.battingTeam} finished ${state.runs}/${state.wickets} in ${state.overs} overs.`;
    let text = headline, source = 'template';
    const draft = await llm.complete(
      'Write a 2 sentence cricket innings summary using only the facts given. Do not add any number, name or claim.',
      JSON.stringify({ headline, points }), { maxTokens: 120, timeoutMs: 5000 });
    const allowed = new Set(`${headline} ${points.join(' ')}`.match(/\d+(\.\d+)?/g));
    if (draft && draft.length < 400 && (draft.match(/\d+(\.\d+)?/g) ?? []).every((n) => allowed.has(n))) { text = draft; source = 'ai'; }
    const summary = { game, innings, team: state.battingTeam, text, highlights: points, source };
    db.q('INSERT OR REPLACE INTO summaries(match_id, game, innings, data) VALUES(?,?,?,?)').run(matchId, game, innings, JSON.stringify(summary));
    publish(matchId, { type: 'summary', matchId, ...summary });
  };
}
