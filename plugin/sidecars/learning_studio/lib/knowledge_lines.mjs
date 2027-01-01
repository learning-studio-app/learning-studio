/**
 * @fileoverview The words for the core's teaching lines (UX §8.9 of the app's
 * spec, kept the same here) and for its screens. The core decides which line;
 * this only fills in the blanks.
 */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DECLARED = { FLUENCY_NEW: 'was new to you:', FLUENCY_SOME: 'you\'d only met', FLUENCY_WORKING: 'you use' };
const LEVELS = {
  FLUENCY_SOME: 'knows the basics', FLUENCY_WORKING: 'uses it well', FLUENCY_FLUENT: 'deep',
};

/** "14 Feb", on the learner's day. */
export function dayWords(at, offsetMinutes) {
  const d = new Date(at + offsetMinutes * 60_000);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

export function timeWords(days) {
  if (days < 14) return days === 1 ? '1 day' : `${days} days`;
  return `${Math.floor(days / 7)} weeks`;
}

/** The text of a line. `names` gives the topic, subject and lesson it speaks of. */
export function lineText(line, { topic = '', area = '', lesson = '' }) {
  // Under a day away is not mentioned.
  const time = line.days ? timeWords(line.days) : null;
  const { date = '', minutes, count, of } = line;
  const declared = DECLARED[line.declared] || 'you could teach';
  const after = time ? ` after ${time}` : '';
  switch (line.id) {
    case 'F1': return `This lesson leans on ${area}. Where are you with it?`;
    case 'F2': return 'Thanks. I\'ll take it from the start.';
    case 'F3': return 'Thanks. I\'ll offer each check first, and the explanation is there whenever you want it.';
    case 'A1': return `Welcome back. It's been ${time}. ${lesson} builds on ${topic}, which you last used on ${date}. ${minutes} minutes on it first will make the lesson easier.`;
    case 'A2': return `${lesson} builds on ${topic}, which you haven't used since ${date}.`;
    case 'O1': return `This lesson builds on ${topic}, which you haven't used for ${time || 'a while'}. Want ${minutes} minutes on it first?`;
    case 'O2': return `${topic} has caught you more than once. It comes back in this lesson, so I'll slow down there.`;
    case 'O3': return `You know ${area}, so I'll offer each check first.`;
    case 'S1': return 'You know this area, so try the check first?';
    case 'S2': return 'You have this. The explanation is folded below if you want it.';
    case 'S3': return `One more on ${topic} before we move on; it's still settling.`;
    case 'S4': return `Quick one first: this step builds on ${topic}, which hasn't come up for ${time || 'a while'}.`;
    case 'V1': return `Still there${after}. On we go.`;
    case 'V2': return 'It had faded a little and came back quickly. Here is the short version, then on we go.';
    case 'V3': return `This one has gone for now, which is normal${after}. I've put a ${minutes}-minute refresher on your list.`;
    case 'V4': return 'This didn\'t settle the first time round: right on the day, not since. I\'ve put a refresher on your list.';
    case 'W1': return `${topic} has gone wrong on ${count} days, the last on ${date}. I've put a refresher on your list.`;
    case 'C1': return `Before I show it: what makes you sure? I'm asking because ${count} of ${of} sure answers in ${area} were wrong.`;
    case 'C2': return `Not this time. In ${area}, ${count} of ${of} sure answers were wrong, so it's worth a second look before you commit here.`;
    case 'C3': return `Right. You marked it unsure, and ${count} of ${of} unsure answers in ${area} were right. You know more here than you're marking.`;
    case 'M1': return `You told me ${declared} ${area}. So far ${count} of ${of} answers here were right without help, so I'll explain in full for now. That changes as soon as the answers do.`;
    case 'M2': return `You told me ${declared} ${area}. ${count} of ${of} answers were right without help, so I'll stop over-explaining and offer checks first.`;
    case 'H1': return 'this has helped before';
    case 'NPlan': return 'When will you come back to this? Picking a time now makes it easier to do.';
    case 'NOne': return `There's a lot waiting. If you do one thing, do this one, because ${lesson} needs it.`;
    default: return '';
  }
}

/** What "Shown so far" rests on, and what the next level still takes. */
export function shownReason(area) {
  const has = (area.reasons || []).find((r) => r.text.endsWith('unaided answers right'))?.text;
  const next = area.nextLevel;
  let missing;
  if (next) {
    const count = (n, one, many) => (n > 0 ? `${n} ${n === 1 ? one : many}` : null);
    const parts = [
      count(next.answers, 'more answer', 'more answers'),
      count(next.topics, 'more topic', 'more topics'),
      count(next.recalls, 'more right on a later day', 'more right on later days'),
      count(next.right, 'more right in a row', 'more right in a row'),
    ].filter(Boolean);
    const name = LEVELS[next.level] ? `For "${LEVELS[next.level]}"` : 'For a first reading';
    if (parts.length) missing = `${name}: ${parts.join(', ')}`;
  }
  return [has, missing].filter(Boolean).join(' · ') || null;
}
