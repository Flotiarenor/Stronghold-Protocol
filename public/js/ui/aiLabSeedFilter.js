// Pure seed filtering for the AI-lab dock. Kept separate from Preact so the same rules can be checked in Node.

export function seedPlayed(it, mode) {
  const p = it?.played;
  if (p && typeof p === 'object') return !!p[mode];
  // Legacy status shape: the old boolean marked full recordings only.
  return mode === 'full' ? !!p : false;
}

export function seedBucketOf(it) {
  if (it?.bucket) return it.bucket;
  const victory = it?.forced?.victory ?? (it?.forcedResult === '胜' ? true : (it?.forcedResult === '负' ? false : null));
  if (victory === true) return 'win';
  const raw = it?.forced?.roundsPassed ?? it?.forcedRounds;
  const rounds = raw != null && Number.isFinite(Number(raw)) ? Number(raw) : null;
  if (rounds == null) return null;
  if (rounds >= 13) return 'ge13';
  if (rounds < 7) return 'lt7';
  if (rounds < 10) return 'lt10';
  return 'lt13';
}

export function seedStageOf(it) {
  return it?.stage ?? it?.stageId ?? null;
}

export function seedStages(items) {
  return [...new Set((items || []).map(seedStageOf).filter(Boolean))].sort();
}

export function seedOptionLabel(it, mode) {
  const victory = it?.forced?.victory ?? (it?.forcedResult === '胜' ? true : (it?.forcedResult === '负' ? false : null));
  const roundsRaw = it?.forced?.roundsPassed ?? it?.forcedRounds;
  const rounds = roundsRaw != null ? roundsRaw : null;
  const stage = seedStageOf(it);
  const result = victory === true ? '胜' : (victory === false ? '负' : '');
  return `${it.seed}${seedPlayed(it, mode) ? '（已打）' : '（未打）'}${result ? ` · 复奏${result}${rounds != null ? ` R${rounds}` : ''}` : ''}${stage ? ` · ${stage}` : ''}`;
}

export function filterSeedItems(items, { mode = 'full', played = 'all', bucket = 'all', stage = 'all' } = {}) {
  return (items || []).filter((it) => {
    const isPlayed = seedPlayed(it, mode);
    if (played === 'played' && !isPlayed) return false;
    if (played === 'unplayed' && isPlayed) return false;
    if (bucket !== 'all' && seedBucketOf(it) !== bucket) return false;
    if (stage !== 'all' && seedStageOf(it) !== stage) return false;
    return true;
  });
}
