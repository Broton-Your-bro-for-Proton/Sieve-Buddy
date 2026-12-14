// Plans where a rule goes across all filters, verified with the simulator when a sample message is given.
// Shared by the Thunderbird "rule from mail" window and the MCP server.

import { t } from './i18n.js';
import { fixRequire, lintSieve } from './sieve-analyzer.js';
import { lineOf, parseSieve, walkCommands } from './sieve-ast.js';
import { PROTON_DIALECT, newScript } from './sieve-dialect.js';
import { describeActions, firedReason, insertRuleBefore, mergeRuleIntoScript, proposeRule, ruleReached, ruleToSieve } from './sieve-rules.js';
import { simulate } from './sieve-sim.js';
import { catchAllPoint, findSections, generatedAt, generatedLine, generatorOf, resolveSection, ruleLabel, ruleUnits, sectionNote } from './sieve-sections.js';

const GUARD = 'vnd.proton.spam-threshold';

/**
 * Merge options for a section choice: where a new block goes and, for an explicit section, which blocks
 * may be extended. `chosen` reports the section actually used.
 */
function sectionOptions(section, rule, hints) {
  // nothing is merged into code a webmail app generated: it would be lost or contradict the app
  const out = { chosen: null, within: (sieve, line) => !generatedLine(sieve, line) };
  if (section && typeof section === 'object' && section.new) {
    out.heading = String(section.new).replace(/[\r\n]+/g, ' ').trim();
    out.chosen = { title: out.heading, new: true };
    return out;
  }
  if (section === 'end') return out;
  out.place = (sieve) => {
    const r = resolveSection(sieve, section, rule, hints);
    out.chosen = r.section ? { title: r.section.title, line: r.section.line, displaced: r.displaced } : null;
    out.skipped = r.skipped ?? null;
    out.near = r.near ?? null;
    return r.at;
  };
  if (section && section !== 'auto') {
    out.within = (sieve, line) => {
      if (generatedLine(sieve, line)) return false;
      const sections = findSections(sieve);
      const i = sections.findIndex((x) => x.title === section || x.index === section);
      if (i === -1) return true;
      return line >= sections[i].line && line < (sections[i + 1]?.line ?? Infinity);
    };
  }
  return out;
}

function planForScript(script, rule, section, hints, separate = false) {
  const options = sectionOptions(section, rule, hints);
  if (separate) options.within = () => false;
  options.label = ruleLabel(script.sieve, rule);
  let merged = mergeRuleIntoScript(script, rule, options);
  // a new block that went to the end of the file goes before catch-all rules there, with stop when it files
  // the message (otherwise the catch-all's fileinto would win)
  let catchAll = null;
  const atEnd = (section ?? 'auto') === 'auto' && !options.chosen && !options.near && merged.steps.every((s) => s.kind === 'new-block');
  const point = atEnd && catchAllPoint(script.sieve);
  if (point) {
    const stop = Boolean(rule.actions.fileinto) && !rule.actions.stop;
    merged = mergeRuleIntoScript(script, stop ? { ...rule, actions: { ...rule.actions, stop } } : rule, { place: () => point, within: () => false, label: options.label });
    catchAll = { before: catchAllPoint(merged.sieve)?.line ?? point.line, stop };
  }
  const merges = merged.steps.filter((s) => s.kind !== 'new-block' && s.kind !== 'covered').length;
  const covered = merged.steps.filter((s) => s.kind === 'covered').length;
  const sameFolder = rule.actions.fileinto && script.sieve.includes(`fileinto "${rule.actions.fileinto}"`) ? 1 : 0;
  const placed = merged.steps.some((s) => s.kind === 'new-block');
  return {
    targetId: script.id,
    name: script.name,
    before: script.sieve,
    sieve: merged.sieve,
    steps: merged.steps,
    section: placed ? options.chosen : null,
    skipped: placed ? options.skipped : null,
    near: placed && !catchAll ? options.near : null,
    catchAll,
    score: merges * 10 + covered * 5 + sameFolder * 2,
  };
}

const defaultName = (rule) => (rule.actions.fileinto ? `→ ${rule.actions.fileinto}` : t('New rule'));

/** Every if and elsif, nested ones too (a long chain or a wrapper block is still many rules), spam guard excluded. */
const ruleCount = (sieve) => {
  try {
    return [...walkCommands(parseSieve(sieve).commands)].filter(({ command: c }) => ['if', 'elsif'].includes(c.name) && c.test && !sieve.slice(c.test.start, c.test.end).includes(GUARD)).length;
  } catch {
    return 0;
  }
};

/**
 * @param {object} p
 * @param {Array<{id: string, name: string, sieve: string, enabled?: boolean}>} p.scripts  filters in Proton order
 * @param {{conditions: object[], combine?: string, actions: object}} p.rule
 * @param {'auto'|'new'|string} [p.target='auto']  a filter id, 'auto' (best place) or 'new' (new filter)
 * @param {string} [p.newName]
 * @param {'auto'|'end'|string|{new: string}} [p.section='auto']  section of the target script for a new block:
 *   best match, end of the file, a section title, or a new section with that title
 * @param {string} [p.category]  hint for the automatic section choice (template category)
 * @param {import('./mail.js').SieveMessage} [p.message]  sample mail to verify the result with
 * @param {string[]} [p.labels]
 * @param {object} [p.dialect]  see makeDialect – template for new scripts, simulation semantics, linting
 * @returns {{plan: object, after: object|null, notes: string[], conflicts: object[], errors: object[]}}
 */
export function planRule({ scripts, rule, target = 'auto', newName, section = 'auto', category, message, labels = [], dialect = PROTON_DIALECT }) {
  const hints = { category };
  if (!rule.conditions?.length) throw new Error(t('Specify at least one condition'));
  if (!dialect.proton && rule.actions?.expireDays) throw new Error(t('Automatic deletion (expire) is only available on Proton'));
  if (!dialect.proton && (rule.actions?.seen || rule.actions?.flagged) && !dialect.extensions.has('imap4flags')) {
    throw new Error(t('The server does not offer imap4flags – “mark as read” and “star” will not work'));
  }
  // a disabled filter never runs: the automatic choice must not add the rule there
  const runnable = scripts.filter((s) => s.enabled !== false);
  const ownFilter = () => ({
    targetId: null,
    name: newName?.trim() || defaultName(rule),
    before: '',
    sieve: fixRequire(`${newScript('', dialect)}\n${ruleToSieve(rule)}\n`),
    steps: rule.conditions.map((condition) => ({ condition, kind: 'new-block' })),
  });
  let plan;
  let own = false;
  if (target === 'new' || (target === 'auto' && !runnable.length)) {
    plan = ownFilter();
  } else if (target !== 'auto') {
    const script = scripts.find((s) => s.id === target);
    if (!script) throw new Error(t('Filter {id} not found', { id: target }));
    plan = planForScript(script, rule, section, hints);
  } else {
    const counts = new Map(runnable.map((s) => [s.id, ruleCount(s.sieve)]));
    // nothing fits: the filter with the most rules, or a filter of its own on Proton when the filters there
    // hold one rule each (the layout Proton's own filter editor makes)
    const ranked = runnable.map((s) => planForScript(s, rule, section, hints)).sort((a, b) => b.score - a.score || counts.get(b.targetId) - counts.get(a.targetId));
    own = ranked[0].score === 0 && dialect.proton && section === 'auto' && runnable.length > 1 && [...counts.values()].every((n) => n <= 1);
    plan = own ? ownFilter() : ranked[0];
  }

  const notes = [];
  let after = null;
  if (message) {
    const run = (p) => {
      const all = scripts.map((s) => (s.id === p.targetId ? { ...s, sieve: p.sieve } : s));
      if (!p.targetId) all.push({ id: 'new', name: p.name, sieve: p.sieve, enabled: true });
      return simulate(all, message, { labels, semantics: dialect.proton ? 'proton' : 'rfc' });
    };
    after = run(plan);
    if (!ruleReached(after, rule.actions)) {
      // only the automatic choice may move the rule elsewhere; a section the user picked stays, with the reason
      const fix =
        stopInPlace(plan, rule, after, run, (r) => planForScript(scripts.find((s) => s.id === plan.targetId), r, section, hints, true)) ??
        (section === 'auto' ? placeBeforeBlocker(plan, rule, after, run) : null);
      if (fix) {
        plan = fix.plan;
        after = fix.after;
        notes.push(fix.note);
      } else {
        // the rule's own new block fires too; name a block that already existed
        const base = plan.before || plan.sieve;
        const blocker = after.fired.find((f) => !f.test.includes(GUARD) && (f.scriptId !== (plan.targetId ?? 'new') || lineInBase(plan.sieve, base, f.line)));
        const own = blocker && blocker.scriptId === plan.targetId && lineInBase(plan.sieve, base, blocker.line);
        if (own) {
          const rule = ruleName(base, own, blocker);
          // the way out is the automatic choice, which places the rule before that block
          if (section !== 'auto') plan = { ...plan, blocked: { line: blocker.line, rule } };
          notes.push(t('This message never reaches the rule here: “{rule}” (line {line}) catches it first ({reason}).', { rule, line: blocker.line, reason: firedReason(blocker) }));
        } else {
          notes.push(
            blocker
              ? t('The rule does not apply to this message: filter “{name}” (line {line}) catches it first. Add it there or change the filter order.', { name: blocker.script, line: blocker.line })
              : t('The rule does not apply to this message – check the conditions.'),
          );
        }
      }
    }
  }
  // lines of the rules a section note names, in the text the user sees
  const shown = (list) => list?.map((d) => ({ ...d, line: lineInBase(plan.before || plan.sieve, plan.sieve, d.line) ?? d.line }));
  if (plan.section?.displaced) plan.section = { ...plan.section, displaced: shown(plan.section.displaced) };
  if (plan.skipped) plan.skipped = { ...plan.skipped, displaced: shown(plan.skipped.displaced) };
  // notes about where the rule ended up come first; they describe the final plan, not the first try
  const catchAll =
    plan.catchAll &&
    (plan.catchAll.stop
      ? t('Inserted before the catch-all rule in line {line} and ended with “stop”, so that rule keeps collecting only what no other rule took.', { line: plan.catchAll.before })
      : t('Inserted before the catch-all rule in line {line}, so that rule keeps collecting only what no other rule took.', { line: plan.catchAll.before }));
  const note = sectionNote({ skipped: plan.skipped, section: plan.section, displaced: plan.section?.displaced });
  const near = plan.near && t('Placed after the other rules for “{folder}” (line {line}).', plan.near);
  const app = plan.targetId && generatorOf(plan.before);
  const generated =
    app &&
    (app === 'Nextcloud Mail'
      ? t('The blocks {app} manages stay untouched: the rule goes outside them, where {app} keeps it.', { app })
      : t('{app} manages this script and rewrites it when filters are saved there: a rule added here may be lost then.', { app }));
  notes.unshift(...[generated, own && t('No existing filter fits this rule, so it gets a filter of its own.'), note, near, catchAll].filter(Boolean));
  // another rule files the message too: a second copy, easy to miss (a :copy is one on purpose)
  const others = rule.actions.fileinto && after && ruleReached(after, rule.actions) ? (after.copies ?? []).filter((c) => !c.copy && c.folder !== rule.actions.fileinto).map((c) => c.folder) : [];
  if (others.length) notes.push(t('Another rule also files this message into {folders}: it will be in more than one folder.', { folders: others.map((f) => t('“{s}”', { s: f })).join(', ') }));

  const conflicts = rule.conditions.length === 1 ? proposeRule(scripts, rule).conflicts : [];
  // only errors the change brings in: an existing script may already use what this server lacks
  const lint = (sieve) => (sieve ? lintSieve(sieve, { dialect }).filter((i) => i.severity === 'error') : []);
  const known = lint(plan.before).map((i) => i.message);
  const errors = lint(plan.sieve).filter((i) => {
    const k = known.indexOf(i.message);
    if (k !== -1) known.splice(k, 1);
    return k === -1;
  });
  return { plan, after, notes, conflicts, errors };
}

/** What to call the block on `line` of `text` in a note: its folder, else why it fired. */
function ruleName(text, line, fired) {
  try {
    const command = parseSieve(text).commands.find((c) => lineOf(text, c.start) === line);
    const folder = command?.block && describeActions(command.block)?.fileinto;
    if (folder) return folder;
  } catch {
    // falls back to the reason below
  }
  return firedReason(fired);
}

/**
 * Line of the top-level command starting on `line` of `text`, looked up by its code in `base` (the script
 * before the change, where lines may differ). null when it is new or was changed.
 */
function lineInBase(text, base, line) {
  try {
    const command = parseSieve(text).commands.find((c) => lineOf(text, c.start) === line);
    if (!command) return null;
    const at = base.indexOf(text.slice(command.start, command.end));
    return at === -1 ? null : lineOf(base, at);
  } catch {
    return null;
  }
}

/**
 * When a later block moves the mail elsewhere, the rule stays in its section as its own block ending with
 * `stop` (a stop cannot be added to an existing list it would have joined).
 */
function stopInPlace(plan, rule, after, run, replan) {
  if (!plan.targetId || rule.actions.stop) return null;
  // a separate block may already be enough (the list it would have joined sits before the other block)
  if (plan.steps.some((s) => s.kind !== 'new-block')) {
    const separate = replan(rule);
    const result = run(separate);
    if (ruleReached(result, rule.actions)) {
      return { plan: separate, after: result, note: t('Added as a separate block: in the existing list, a later block would move the mail elsewhere.') };
    }
  }
  const candidate = replan({ ...rule, actions: { ...rule.actions, stop: true } });
  const result = run(candidate);
  if (!ruleReached(result, rule.actions)) return null;
  const base = plan.before;
  const ownLine = candidate.steps.find((s) => s.kind === 'new-block')?.line ?? 0;
  const later = after.fired.find((f) => f.scriptId === plan.targetId && !f.test.includes(GUARD) && lineInBase(plan.sieve, base, f.line) && lineInBase(plan.sieve, candidate.sieve, f.line) > ownLine);
  const note = later
    ? t('Ended with “stop”: “{rule}” (line {line}) would otherwise move this message afterward ({reason}).', {
        rule: ruleName(base, lineInBase(plan.sieve, base, later.line), later),
        line: lineInBase(plan.sieve, candidate.sieve, later.line) ?? later.line,
        reason: firedReason(later),
      })
    : t('Ended with “stop” – otherwise a later block would move the message elsewhere afterward.');
  return { plan: candidate, after: result, note };
}

/**
 * When an earlier block of the same filter catches the mail (stop, or a later fileinto that wins),
 * try the rule as a new block right before that block – first as is, then with `stop`.
 */
function placeBeforeBlocker(plan, rule, after, run) {
  const scriptId = plan.targetId ?? 'new';
  const base = plan.before || plan.sieve;
  // blocker lines refer to the planned text; insert into the original one, so map them back by code
  const blockers = after.fired
    .filter((f) => f.scriptId === scriptId && !f.test.includes(GUARD))
    .map((f) => ({ ...f, line: lineInBase(plan.sieve, base, f.line) }))
    .filter((f) => f.line);
  const sections = findSections(base);
  const units = ruleUnits(base);
  const label = ruleLabel(base, rule);
  for (const blocker of blockers) {
    // the first rule of a section: the new block goes above its heading, not under it
    // (only a plain heading: one over require or the spam guard stays above them)
    const heading = sections.find((s) => s.rules[0]?.line === blocker.line && s.setupEnd === s.headerEnd);
    // above the comment that names the blocker, and before a block a webmail app generated
    const unit = units.find((u) => u.type === 'rule' && u.line === blocker.line);
    const labelStart = unit && base.slice(unit.start, unit.ruleStart).includes('\n') ? unit.start : undefined;
    // a generated block that holds require stays first: then the rule goes inside it, the script stays valid
    const range = unit && generatedAt(base, unit.ruleStart);
    const at = (range && !/^[ \t]*require\b/m.test(base.slice(range.start, unit.ruleStart)) ? range.start : undefined) ?? heading?.start ?? labelStart;
    for (const stop of [false, true]) {
      try {
        const sieve = insertRuleBefore(base, blocker.line, rule, { stop, at, label });
        const candidate = { ...plan, section: null, skipped: null, catchAll: null, near: null, sieve, steps: rule.conditions.map((condition) => ({ condition, kind: 'new-block', line: at === undefined ? blocker.line : lineOf(base, at) })) };
        const result = run(candidate);
        if (ruleReached(result, rule.actions)) {
          // lines in notes refer to the text the user sees, after the insertion
          const values = { rule: ruleName(base, blocker.line, blocker), line: lineInBase(base, sieve, blocker.line) ?? blocker.line, reason: firedReason(blocker) };
          const note = stop
            ? t('Placed before “{rule}” (line {line}) and ended with “stop”: that rule would otherwise move this message ({reason}).', values)
            : t('Placed before “{rule}” (line {line}): that rule would otherwise catch this message first ({reason}).', values);
          return { plan: candidate, after: result, note };
        }
      } catch {
        // the blocker is nested, not a top-level block
      }
    }
  }
  return null;
}
