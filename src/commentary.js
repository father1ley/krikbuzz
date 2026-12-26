// One line per ball, from ball data only. Runs after the ball is already on the wire.
const NUMBER_WORDS = 'zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|forty|fifty|hundred|century|dozen';

export const facts = (b) => ({
  batter: b.batter, bowler: b.bowler, over: b.over, ball: b.ball,
  runsOffBat: b.runsBat, extra: b.extraType, wicket: b.wicket?.kind ?? null,
  teamRuns: b.score.runs, teamWickets: b.score.wickets,
});

export function template(b) {
  const who = `${b.bowler} to ${b.batter}`;
  const pick = (list) => list[b.seq % list.length];
  if (b.wicket) return `${who}: OUT, ${b.wicket.kind}! ${b.batter} has to go.`;
  if (b.extraType === 'wide') return `${who}: wide, an extra run given away.`;
  if (b.extraType === 'noball') return `${who}: no-ball${b.runsBat ? `, and ${b.batter} adds ${b.runsBat} off the bat` : ''}.`;
  if (b.runsBat === 6) return `${who}: ${pick(['SIX! Launched over the rope.', 'SIX! That is huge.', 'SIX! Clean as you like.'])}`;
  if (b.runsBat === 4) return `${who}: ${pick(['FOUR! Pierces the field.', 'FOUR! Races away.', 'FOUR! Beautifully timed.'])}`;
  if (b.runsBat === 0) return `${who}: ${pick(['dot ball, tight line.', 'no run, straight to the fielder.', 'beaten, no run.'])}`;
  return `${who}: ${b.runsBat} run${b.runsBat > 1 ? 's' : ''}, ${pick(['worked into the gap.', 'good running.', 'pushed away.'])}`;
}

/** Reject model output that states anything the ball data does not. */
export function isGrounded(line, ball, allNames) {
  if (!line || line.length > 160 || line.includes('\n')) return false;
  const data = facts(ball);
  const allowed = new Set(Object.values(data).filter((v) => typeof v === 'number').map(String));
  if (ball.extraType) allowed.add('1');
  if ((line.match(/\d+/g) ?? []).some((n) => !allowed.has(n))) return false;
  const lower = line.toLowerCase();
  // Spelled-out numbers are only allowed for the shot actually played.
  const spoken = { 4: 'four', 6: 'six' }[ball.runsBat];
  if ((lower.match(new RegExp(`\\b(${NUMBER_WORDS})s?\\b`, 'g')) ?? []).some((w) => w !== spoken && w !== 'one')) return false;
  if (!ball.wicket && /\b(out|wicket|bowled|caught|lbw|dismiss\w*)\b/.test(lower)) return false;
  if (!ball.wicket && ball.runsBat < 4 && /\b(boundary|maximum)\b/.test(lower)) return false;
  return !allNames.some((n) => n !== ball.batter && n !== ball.bowler && n.split(' ').some((part) => new RegExp(`\\b${part.toLowerCase()}\\b`).test(lower)));
}

export function createCommentator({ db, llm, names, publish }) {
  let inFlight = 0;
  return async function comment(ball) {
    let text = null, source = 'template';
    if (llm.enabled && inFlight < 3) {
      inFlight++;
      try {
        const line = await llm.complete(
          'You are a cricket commentator. Write ONE short line (max 20 words) about this delivery. Use only facts in the JSON. Do not mention any number, player, record or history that is not there.',
          JSON.stringify(facts(ball)), { maxTokens: 60, timeoutMs: 2500 });
        const clean = line?.replace(/^["']|["']$/g, '');
        if (isGrounded(clean, ball, names)) { text = clean; source = 'ai'; }
      } finally { inFlight--; }
    }
    text ??= template(ball);
    db.q('UPDATE balls SET commentary=? WHERE match_id=? AND seq=?').run(text, ball.matchId, ball.seq);
    publish(ball.matchId, { type: 'commentary', matchId: ball.matchId, forSeq: ball.seq, text, source });
  };
}
