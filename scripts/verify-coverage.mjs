#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { deliveryModes, verifyCoverage } from '../src/review-receipt.ts';

const usage = 'Usage: node scripts/verify-coverage.mjs --base <sha> --tree <treeOrRef> --receipt <json-file> [--mode local-frozen|pr-source|combined-candidate] [--json]';
const args = process.argv.slice(2);

function emit(result, json) {
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(result.status + ' ' + result.mode + ' | Git paths: ' + (result.paths?.length ?? 'unknown')
      + ' | checked: ' + result.checked.length + ' | exempt: ' + result.exempt.length);
    for (const issue of result.issues) {
      console.log('  ' + issue.code + (issue.path !== undefined ? ' ' + JSON.stringify(issue.path) : '') + ': ' + issue.detail);
    }
  }
  process.exitCode = { PASS: 0, FAIL: 1, INCOMPLETE: 2 }[result.status];
}

function issue(status, mode, code, detail) {
  return { status, mode, paths: null, checked: [], exempt: [], missing: [],
    incomplete: [], redundant: [], duplicates: [], issues: [{ code, detail }] };
}

function main() {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log(usage);
    console.log('Run this trusted script with the repository as cwd. PR source mode takes the exact head commit/ref.');
    console.log('PASS checks path evidence, not authorization, test success, review verdict, or merge eligibility.');
    return;
  }
  const options = new Map();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (options.has(arg) || !['--base', '--tree', '--receipt', '--mode', '--json'].includes(arg)) {
      emit(issue('INCOMPLETE', 'local-frozen', 'INVALID_ARGUMENTS', usage), args.includes('--json'));
      return;
    }
    if (arg === '--json') options.set(arg, true);
    else if (!args[i + 1] || args[i + 1].startsWith('--')) {
      emit(issue('INCOMPLETE', 'local-frozen', 'INVALID_ARGUMENTS', usage), args.includes('--json'));
      return;
    } else options.set(arg, args[++i]);
  }
  const mode = options.get('--mode') ?? 'local-frozen';
  const json = options.has('--json');
  if (!deliveryModes.includes(mode) || !['--base', '--tree', '--receipt'].every(key => options.has(key))) {
    emit(issue('INCOMPLETE', mode, 'INVALID_ARGUMENTS', usage), json);
    return;
  }
  let raw;
  try {
    raw = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(options.get('--receipt')));
  } catch {
    emit(issue('INCOMPLETE', mode, 'RECEIPT_UNREADABLE', 'could not read the UTF-8 receipt file'), json);
    return;
  }
  let receipt;
  try {
    receipt = JSON.parse(raw);
  } catch {
    emit(issue('INCOMPLETE', mode, 'RECEIPT_JSON_UNPARSEABLE', 'could not parse the receipt as complete JSON'), json);
    return;
  }
  emit(verifyCoverage({ base: options.get('--base'), tree: options.get('--tree'), receipt, mode }), json);
}

main();
