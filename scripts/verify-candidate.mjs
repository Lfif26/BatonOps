#!/usr/bin/env node
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { resolve } from 'node:path';
import { candidateError, verifyCandidate } from '../src/candidate-verifier.ts';

const usage = 'Usage: node scripts/verify-candidate.mjs [--repo PATH] (--policy-base FULL_SHA | --policy-file TRUSTED_FILE) --policy-sha256 DIGEST --authority TRUSTED_JSON --authority-sha256 DIGEST --receipt JSON [--json]';
const args = process.argv.slice(2);
const maxBytes = 4 * 1024 * 1024;

function emit(result) {
  if (args.includes('--json')) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(result.status + ' (read-only; no merge authority) | ' + result.reasonCodes.join(', '));
    if (result.policy) console.log('Policy: ' + result.policy.revision + ' sha256:' + result.policy.sha256);
    if (result.matchedContracts.length) console.log('Protected contracts: ' + result.matchedContracts.map(hit => hit.id).join(', '));
    if (result.needsUserApproval) console.log('User approval is required for the reserved action.');
  }
  process.exitCode = { ADMIT: 0, BLOCK: 1, INCOMPLETE: 2 }[result.status];
}

function readBounded(path) {
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd);
    const { size } = stat;
    if (!stat.isFile() || size < 1 || size > maxBytes) throw new Error('expected bounded regular file');
    const bytes = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) break;
      offset += count;
    }
    if (offset !== size) throw new Error('file size changed while reading');
    return bytes.subarray(0, size);
  } finally {
    closeSync(fd);
  }
}

function main() {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log(usage);
    console.log('Run from independently trusted verifier code. --repo is a trusted host clone with pre-observed origin tracking refs.');
    console.log('Pass expected digests from trusted host records, never from the candidate. --policy-file refers to an independently verified policy, not a candidate checkout.');
    console.log('--authority pins the exact repo/ref/B/H/C/T, policy, active authorization, revocations, actor records and test receipt digest.');
    console.log('ADMIT is a Stage 1 read-only observation, never merge authorization. Nothing is fetched, checked out or executed from the candidate.');
    return;
  }
  const keys = ['--repo', '--policy-base', '--policy-file', '--policy-sha256', '--authority', '--authority-sha256', '--receipt', '--json'];
  const options = new Map();
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (!keys.includes(key) || options.has(key)) return emit(candidateError('INVALID_ARGUMENTS'));
    if (key === '--json') options.set(key, true);
    else if (!args[i + 1] || args[i + 1].startsWith('--')) return emit(candidateError('INVALID_ARGUMENTS'));
    else options.set(key, args[++i]);
  }
  if (options.has('--policy-base') === options.has('--policy-file') ||
      !['--policy-sha256', '--authority', '--authority-sha256', '--receipt'].every(key => options.has(key))) {
    return emit(candidateError('INVALID_ARGUMENTS'));
  }
  let policy;
  try {
    policy = {
      sha256: options.get('--policy-sha256'),
      ...(options.has('--policy-base')
        ? { commitSha: options.get('--policy-base') }
        : { bytes: readBounded(options.get('--policy-file')) }),
    };
  } catch { return emit(candidateError('POLICY_UNAVAILABLE')); }
  let authorityBytes;
  let receiptBytes;
  try { authorityBytes = readBounded(options.get('--authority')); } catch { return emit(candidateError('AUTHORITY_UNAVAILABLE')); }
  try { receiptBytes = readBounded(options.get('--receipt')); } catch { return emit(candidateError('RECEIPT_UNAVAILABLE')); }
  emit(verifyCandidate({
    cwd: resolve(options.get('--repo') ?? process.cwd()), policy, authorityBytes,
    authoritySha256: options.get('--authority-sha256'), receiptBytes,
  }));
}

main();
