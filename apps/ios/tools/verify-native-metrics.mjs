// The operator runs ios-metrics on the native Mac. A disposable runner checks the
// read-only report against its own checkout without publishing paths or app data.
import { createHash } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const toolSha256 = sha256(await readFile(new URL('ios-metrics.mjs', import.meta.url)));
const budgetBytes = await readFile(new URL('ios-metrics-budgets.json', import.meta.url));
const budgetsSha256 = sha256(budgetBytes);
const budgets = JSON.parse(budgetBytes);
const scenarioNames = Object.keys(budgets.scenarios);
const runs = 5;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function fields(value, names, where) {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name)),
  `Unexpected fields in ${where}`);
}

function timestamp(value) {
  check(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|\+00:00)$/.test(value),
    'Expected a UTC timestamp');
  return Date.parse(value);
}

function verifyRun(report, env) {
  fields(report, ['version', 'iosSha', 'macSha', 'runId', 'attempt', 'toolSha256', 'budgetsSha256',
    'simulator', 'runtime', 'rttMs', 'runs', 'startedAt', 'finishedAt', 'exitCode', 'scenarios'], 'report');
  check(report.version === 1, 'Unknown report version');
  for (const [name, expected] of [['iosSha', env.GITHUB_SHA], ['macSha', env.GITHUB_SHA]]) {
    check(typeof expected === 'string' && /^[a-f0-9]{40}$/.test(expected) && report[name] === expected,
      `Unexpected source for ${name}`);
  }
  for (const [name, expected] of [['runId', env.GITHUB_RUN_ID], ['attempt', env.GITHUB_RUN_ATTEMPT]]) {
    check(typeof expected === 'string' && /^[1-9]\d*$/.test(expected) && report[name] === expected,
      `Unexpected GitHub ${name}`);
  }
  check(report.toolSha256 === toolSha256 && report.budgetsSha256 === budgetsSha256, 'Metric tool or budgets changed');
  check(report.simulator === 'iPhone 17 Pro' && report.runtime === 'iOS 27.0', 'Unexpected simulator');
  check(report.rttMs === 300 && report.rttMs === budgets.rttMs && report.runs === runs, 'Wrong RTT or run count');
  check(timestamp(report.startedAt) < timestamp(report.finishedAt), 'Invalid measurement interval');
  check(Number.isInteger(report.exitCode) && report.exitCode >= 0 && report.exitCode <= 255, 'Invalid exit code');
  check(scenarioNames.length === 7 && scenarioNames.includes('send.firstToken'), 'Unexpected budget set');
  fields(report.scenarios, scenarioNames, 'scenarios');
}

// Match ios-metrics.mjs, including its rounding of even-sized sets after failed samples.
function median(values) {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b), middle = sorted.length >> 1;
  const value = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  return Math.round(value * 10) / 10;
}

const duration = value => Number.isFinite(value) && value >= 0;

function verifyScenario(name, scenario) {
  fields(scenario, ['samples', 'medianMs', 'appMedianMs', 'failures'], name);
  const { samples } = scenario;
  check(Array.isArray(samples) && samples.length === runs, `Expected five samples for ${name}`);
  const inApp = name !== 'send.firstToken';
  for (const sample of samples) {
    fields(sample, name === 'launch.warm' ? ['ms', 'appMs', 'fromPhone'] : ['ms', 'appMs'], `${name} sample`);
    check(sample.ms === null || duration(sample.ms), `Invalid screen timing for ${name}`);
    if (name === 'launch.warm') {
      check(sample.ms === null ? sample.fromPhone === null : sample.fromPhone === true,
        'Warm launch must draw cached rows before Mac replies');
    }
    check(inApp && sample.ms !== null ? duration(sample.appMs) : sample.appMs === null,
      `Wrong timing mode for ${name}`);
  }
  const valid = samples.filter(sample => sample.ms !== null);
  const failures = runs - valid.length;
  check(scenario.failures === failures, `Incorrect failure count for ${name}`);
  const screen = median(valid.map(sample => sample.ms));
  const app = inApp ? median(valid.map(sample => sample.appMs)) : null;
  check(scenario.medianMs === screen && scenario.appMedianMs === app, `Incorrect medians for ${name}`);
  const limit = budgets.scenarios[name].medianMs;
  check(duration(limit) && limit > 0, `Invalid budget for ${name}`);
  const passed = failures === 0 && (app ?? screen) <= limit;
  const result = failures ? `${failures} failed` : passed ? 'Pass' : 'Over budget';
  return { passed, row: `| ${name} | ${app ?? '—'} | ${screen ?? '—'} | ${limit} | ${result} |` };
}

export function verifyNativeMetrics(bytes, env) {
  let report;
  try {
    report = JSON.parse(bytes);
  } catch {
    throw new Error('Invalid native metrics JSON');
  }
  verifyRun(report, env);
  const checks = scenarioNames.map(name => verifyScenario(name, report.scenarios[name]));
  const passed = report.exitCode === 0 && checks.every(check => check.passed);
  const summary = [
    `## Native Simulator speed budgets — ${passed ? 'Passed' : 'Failed'}`,
    '',
    `iPhone 17 Pro on iOS 27.0 · 300 ms RTT · ${runs} samples per scenario · Native exit code ${report.exitCode}`,
    'The first six scenarios use in-app time. Send to first token uses on-screen time.',
    '',
    '| Scenario | In-app median (ms) | Screen median (ms) | Budget (ms) | Result |',
    '| --- | ---: | ---: | ---: | --- |',
    ...checks.map(check => check.row),
    '',
    `Run ${report.runId}, attempt ${report.attempt} · ${report.startedAt} to ${report.finishedAt}`,
    '',
    `- iOS \`${report.iosSha}\``,
    `- Mac \`${report.macSha}\``,
    `- Tool SHA-256 \`${toolSha256}\``,
    `- Budgets SHA-256 \`${budgetsSha256}\``,
    `- Report SHA-256 \`${sha256(bytes)}\``,
    '',
  ].join('\n');
  return { passed, summary };
}

if (import.meta.main) {
  try {
    check(process.argv.length === 3, 'Usage: node tools/verify-native-metrics.mjs <native-metrics.json>');
    const { passed, summary } = verifyNativeMetrics(await readFile(process.argv[2]), process.env);
    await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
    console.log(summary);
    if (!passed) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
