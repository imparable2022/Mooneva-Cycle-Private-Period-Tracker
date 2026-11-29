// The pinned Aloud companion uses eight seconds for every native TalkBack step.
// Long, real speech on the month picker can exceed that without losing focus.
// Patch only the exact pinned source, before the companion APK is built.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.argv[2];
assert.ok(root, 'Usage: patch-talkback-timeout.mjs <aloud-checkout>');
const file = join(root, 'src/android/talkback-companion/AloudBridge.java');
const source = readFileSync(file, 'utf8');
const before = 'if (now - started >= 8000) { finish("step-timeout"); return; }';
const after = 'if (now - started >= 18000) { finish("step-timeout"); return; }';
assert.equal(source.split(before).length - 1, 1, 'Pinned Aloud bridge has changed: refusing unverified patch');
writeFileSync(file, source.replace(before, after));
console.log('TalkBack native step timeout changed from 8 to 18 seconds (Aloud test build only)');

// Host must outlive the companion's 18-second observation deadline.
// Keep its real failure status instead of losing the response to execFileSync timeout.
const host = join(root, 'src/android/talkback-interaction.mjs');
const hostSource = readFileSync(host, 'utf8');
const hostBefore = 'const output = runAdb(args, { timeout: 15000 });';
const hostAfter = 'const output = runAdb(args, { timeout: 30000 });';
assert.equal(hostSource.split(hostBefore).length - 1, 1, 'Pinned Aloud interaction transport changed');
writeFileSync(host, hostSource.replace(hostBefore, hostAfter));
console.log('TalkBack interaction transport timeout aligned to 30 seconds');
