import { evidenceOf, kinds, reviewTiers, subjectOf, tiers, valuesOf } from './facts.js';
import { reconcileVersions, versionsAgree } from './versions.js';

const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const kindOrder = Object.keys(kinds);
const rank = (tier) => tiers.indexOf(tier);
const sourceOrder = (a, b) => order(a.file, b.file) || a.line - b.line || order(a.detector, b.detector);

// Fields whose values can agree without being equal. `20` and `20.11.1` name the same runtime, and
// the more specific one is kept.
const reconcilers = { 'runtime-version': { version: { pick: reconcileVersions, agree: versionsAgree } } };

/** The distinct sources behind some facts, in a stable order. */
export function evidence(facts) {
  const seen = new Map();
  for (const item of facts.map(evidenceOf)) seen.set(JSON.stringify([item.detector, item.file, item.line]), item);
  return [...seen.values()].sort(sourceOrder);
}

/**
 * Merges facts by trust tier.
 *
 * - Facts with the same kind and subject describe one thing and join up.
 * - The highest tier present wins. Lower facts are kept under `overridden`.
 * - Facts in the winning tier that agree share one result with all of their evidence.
 * - Runtime versions agree when one continues the other, or satisfies its range. The most specific is kept.
 * - Facts in the winning tier that disagree leave the field open and raise a DETECT_CONFLICT decision.
 *
 * The result depends only on the set of facts, never on their order.
 */
export function mergeFacts(facts) {
  const groups = new Map();
  for (const item of facts) {
    const subject = subjectOf(item);
    const key = JSON.stringify([kindOrder.indexOf(item.kind), ...kinds[item.kind].subject.map((name) => subject[name] ?? null)]);
    if (!groups.has(key)) groups.set(key, { kind: item.kind, subject, facts: [] });
    groups.get(key).facts.push(item);
  }

  const merged = [];
  const decisions = [];
  for (const group of groups.values()) {
    const top = Math.min(...group.facts.map(({ tier }) => rank(tier)));
    const winners = group.facts.filter(({ tier }) => rank(tier) === top);
    const chosen = {};
    const conflicts = [];
    for (const name of kinds[group.kind].values) {
      const distinct = new Set(winners.filter((item) => name in item).map((item) => JSON.stringify(item[name])));
      const values = [...distinct].map((text) => JSON.parse(text));
      const settled = distinct.size > 1 ? reconcilers[group.kind]?.[name]?.pick(values) : undefined;
      if (distinct.size === 1) [chosen[name]] = values;
      else if (settled !== undefined) chosen[name] = settled;
      else if (distinct.size > 1) conflicts.push(name);
    }
    const tier = tiers[top];
    const head = { kind: group.kind, ...group.subject };
    merged.push({
      ...head, ...chosen, tier, ...(reviewTiers.includes(tier) ? { review: true } : {}),
      ...(conflicts.length ? { conflicts } : {}),
      evidence: evidence(winners),
      overridden: group.facts.filter((item) => rank(item.tier) > top)
        .map((item) => {
          const values = valuesOf(item);
          const agrees = Object.entries(values).every(([name, value]) => !(name in chosen) || chosen[name] === value ||
            Boolean(reconcilers[group.kind]?.[name]?.agree(chosen[name], value)));
          return { tier: item.tier, detector: item.detector, source: item.source, agrees, ...values };
        })
        .sort((a, b) => rank(a.tier) - rank(b.tier) ||
          sourceOrder({ ...a.source, detector: a.detector }, { ...b.source, detector: b.detector })),
    });
    if (!conflicts.length) continue;
    const candidates = new Map();
    for (const item of winners) {
      const values = Object.fromEntries(conflicts.filter((name) => name in item).map((name) => [name, item[name]]));
      if (!Object.keys(values).length) continue;
      const key = JSON.stringify(conflicts.map((name) => values[name] ?? null));
      if (!candidates.has(key)) candidates.set(key, { values, facts: [] });
      candidates.get(key).facts.push(item);
    }
    const label = Object.values(group.subject).join(' ');
    decisions.push({
      code: 'DETECT_CONFLICT', ...head, tier, fields: conflicts,
      message: `Two ${tier} sources disagree about the ${conflicts.join(' and ')} of ${group.kind} "${label}". Choose one.`,
      candidates: [...candidates.entries()].sort(([a], [b]) => order(a, b))
        .map(([, candidate]) => ({ ...candidate.values, evidence: evidence(candidate.facts) })),
    });
  }
  const position = ({ kind, ...rest }) => JSON.stringify([String(kindOrder.indexOf(kind)).padStart(2, '0'),
    ...kinds[kind].subject.map((name) => String(rest[name] ?? ''))]);
  const byPosition = (a, b) => order(position(a), position(b));
  return { facts: merged.sort(byPosition), decisions: decisions.sort(byPosition) };
}
