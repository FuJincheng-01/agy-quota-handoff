const validPercent = value => Number.isFinite(value) && value >= 0 && value <= 100;

export function settingsFor(input) {
  const { enabled, group, fiveHourThreshold, weeklyThreshold, minimumFiveHour, minimumWeekly, pollSeconds } = input;
  if (typeof enabled !== 'boolean' || !['gemini', '3p'].includes(group)
    || ![fiveHourThreshold, weeklyThreshold, minimumFiveHour, minimumWeekly].every(validPercent)
    || fiveHourThreshold <= 0 || minimumFiveHour <= fiveHourThreshold || minimumWeekly <= weeklyThreshold
    || !Number.isInteger(pollSeconds) || pollSeconds < 20 || pollSeconds > 300) {
    throw new Error('invalid_settings');
  }
  return input;
}

export function liveQuota(response, group) {
  const buckets = (response?.response?.groups ?? []).flatMap(row => row.buckets ?? []);
  const remaining = suffix => {
    const value = buckets.find(bucket => bucket.bucketId === `${group}-${suffix}`)?.remainingFraction;
    return validPercent(value * 100) && typeof value === 'number' ? Math.round(value * 1000) / 10 : null;
  };
  return { fiveHour: remaining('5h'), weekly: remaining('weekly') };
}

export function accountQuota(snapshot, group) {
  if (snapshot?.status !== 'available' || !Array.isArray(snapshot.data?.models)) return null;
  const remaining = suffix => {
    const model = snapshot.data.models.find(row => row.name === `${group}-${suffix}`);
    if (model?.summary_exhausted) return 0;
    return validPercent(model?.percentage) ? model.percentage : null;
  };
  return { fiveHour: remaining('5h'), weekly: remaining('weekly') };
}

export function lowQuota(quota, settings) {
  return (quota.fiveHour !== null && quota.fiveHour <= settings.fiveHourThreshold)
    || (quota.weekly !== null && quota.weekly <= settings.weeklyThreshold);
}

export function chooseAccount(accounts, currentId, lastUsed, now, settings) {
  return accounts.filter(({ id, quota, disabled }) => id !== currentId && !disabled
      && quota?.fiveHour >= settings.minimumFiveHour
      && quota?.weekly >= settings.minimumWeekly
      && now - (lastUsed[id] ?? 0) >= 10 * 60_000)
    .sort((a, b) => (lastUsed[a.id] ?? 0) - (lastUsed[b.id] ?? 0)
      || a.last_used - b.last_used || a.id.localeCompare(b.id))[0];
}

export function assessProgress(job, current, evidence, final = false) {
  if (evidence?.output && current && current.userIndex === job.userIndex && !job.rescueSent) {
    return 'continued';
  }
  if (job.rescueAccepted && current && current.userIndex > job.userIndex && evidence?.output
    && evidence.outputIndex > current.userIndex) {
    return 'resumed';
  }
  if (current && current.userIndex !== job.userIndex && !job.rescueSent) return 'new_user_turn';
  if (!final) return 'pending';
  return current?.running ? 'running_unverified' : 'continuation_unverified';
}
