/**
 * PROBE ONLY (branch verify/w1-c1c2-windows, never merged): runner-side driver of the W1 C1/C2 Windows verification
 * (.github/workflows/w1-verify-probe.yml). It uses ONLY the C1/C2 helpers and synthetic files inside a disposable
 * folder under RUNNER_TEMP. It never touches C:\ProgramData, never starts the application and never opens a database.
 *
 *   node --import tsx tests/probe/w1-c1c2-probe.mts selftest            imports and name helpers only (any platform)
 *   node --import tsx tests/probe/w1-c1c2-probe.mts setup  <root>       build the test data, move older copies, manifest
 *   node --import tsx tests/probe/w1-c1c2-probe.mts verdict <root> <account>   check the second account's results
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { backupLayout } from '../../server/backup/paths.ts';
import {
  createVerifiedPrivateFile, defaultAclRunner, moveLegacyFileWindows, readFileOwnerOk, verifyPrivateDir, verifyPrivateFile,
} from '../../server/backup/privateDir.ts';
import { copyIntoPreparedSync, publishNoReplaceSync } from '../../server/backup/restoreMarker.ts';
import { buildOwnershipRecord, displacedPartialName, newNonce, ownershipRecordName, restoreTmpName, writeOwnershipRecord } from '../../server/backup/restoreOwnership.ts';
import { classifySafetyName, ensureSafetyDir, locateSafetyFile, MOVABLE_LEGACY_CLASSES } from '../../server/backup/safetyStore.ts';

const ROOT_PATTERN = /\\bpx-w1-[0-9a-f]{12}$/;
const sha = (f: string) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const sddl = async (f: string) => JSON.parse(await defaultAclRunner('readFile', f)).sddl as string;
const icacls = (...args: string[]) => execFileSync('icacls', args, { windowsHide: true, stdio: 'pipe' }).toString();
const fail = (msg: string): never => { console.error(`PROBE STOP: ${msg}`); process.exit(1); };
const ID1 = '5b7e2c10-4f3a-4d2e-9b1c-2a3b4c5d6e7f';
const ID2 = '6c8f3d21-5a4b-4e3f-8c2d-3b4c5d6e7f80';
const ID3 = '7d9a4e32-6b5c-4f4a-9d3e-4c5d6e7f8091';

/** a synthetic file that starts like a SQLite database (16-byte header) followed by random bytes; no real data */
function synthetic(file: string, bytes = 4096): void {
  const b = crypto.randomBytes(bytes);
  Buffer.from('SQLite format 3\0', 'latin1').copy(b, 0);
  fs.writeFileSync(file, b);
}

function checkRoot(root: string): void {
  const temp = process.env.RUNNER_TEMP || '';
  if (process.platform !== 'win32') fail('Windows only');
  if (!temp || !ROOT_PATTERN.test(root) || path.win32.dirname(root).toLowerCase() !== path.win32.resolve(temp).toLowerCase()) fail('root must be RUNNER_TEMP\\bpx-w1-<12 hex>');
  if (/programdata/i.test(root)) fail('ProgramData is never used');
}

async function setup(root: string): Promise<void> {
  checkRoot(root);
  const dataDir = path.join(root, 'data');
  const layout = backupLayout(dataDir, path.join(dataDir, 'pharmacy.sqlite'));
  fs.mkdirSync(dataDir, { recursive: true });
  // The folder of older copies gets the ProgramData access-list pattern, set on THIS probe folder only:
  // SYSTEM F, Administrators F, CREATOR OWNER F (inherit-only), Users read/execute, Users create files/folders.
  icacls(dataDir, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', '*S-1-3-0:(OI)(CI)(IO)F', '*S-1-5-32-545:(OI)(CI)(RX)', '*S-1-5-32-545:(CI)(WD,AD,WEA,WA)');
  fs.mkdirSync(layout.backupsDir);
  const exchange = path.join(root, 'exchange');
  fs.mkdirSync(exchange);
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);

  // ---- older copies (as an earlier version left them in backups\) ----
  const movable = [
    'pre-migration-v12-to-v13-2026-12-30T10-00-00-000Z.sqlite',
    'pre-migration-v12-to-v13-2026-12-30T10-00-01-000Z.sqlite.partial',
    'pre-restore-2026-12-30T10-00-02-000Z.sqlite',
    'pre-restore-2026-12-30T10-00-03-000Z.sqlite.tmp',
    `recovery-displaced-${ID1}-startup-001.sqlite`,
    `recovery-displaced-${ID1}-startup-001.sqlite-wal`,
  ];
  for (const n of movable) if (!MOVABLE_LEGACY_CLASSES.has(classifySafetyName(n))) fail(`not a movable name: ${n}`);
  const refused: Record<string, string> = {
    hardlinked: 'pre-restore-2026-12-30T10-00-04-000Z.sqlite',
    explicit: 'pre-restore-2026-12-30T10-00-05-000Z.sqlite',
    systemOwned: 'pre-restore-2026-12-30T10-00-06-000Z.sqlite',
  };
  const shaOf: Record<string, string> = {};
  for (const n of [...movable, ...Object.values(refused)]) { synthetic(path.join(layout.backupsDir, n)); shaOf[n] = sha(path.join(layout.backupsDir, n)); }
  fs.linkSync(path.join(layout.backupsDir, refused.hardlinked), path.join(outside, 'second-name.sqlite'));
  icacls(path.join(layout.backupsDir, refused.explicit), '/grant', '*S-1-5-32-546:(R)'); // Guests: not in the runner's token
  icacls(path.join(layout.backupsDir, refused.systemOwned), '/setowner', '*S-1-5-18');
  const refusedBefore: Record<string, { sha: string; sddl: string }> = {};
  for (const n of Object.values(refused)) refusedBefore[n] = { sha: shaOf[n], sddl: await sddl(path.join(layout.backupsDir, n)) };

  // ---- the private safety folder ----
  await ensureSafetyDir(layout);
  await verifyPrivateDir(layout.safetyDir);
  const source = path.join(outside, 'source.sqlite');
  synthetic(source, 3 * 1024 * 1024 + 17);
  const created: string[] = [];
  const writeVerified = async (partialName: string, finalName: string) => {
    const p = await createVerifiedPrivateFile(layout.safetyDir, partialName);
    copyIntoPreparedSync(source, p.path, p);
    publishNoReplaceSync(p.path, path.join(layout.safetyDir, finalName));
    await verifyPrivateFile(path.join(layout.safetyDir, finalName));
    created.push(finalName);
  };
  // a new migration copy
  const premig = 'pre-migration-v13-to-v14-2026-12-30T11-00-00-000Z.sqlite';
  await writeVerified(`${premig}.partial`, premig);
  // a new pre-restore copy through its random temporary name, ownership record first
  const safetyName = 'pre-restore-2026-12-30T11-00-01-000Z.sqlite';
  const n1 = newNonce();
  writeOwnershipRecord(layout.safetyDir, buildOwnershipRecord({ kind: 'tmp', restoreId: ID2, nonce: n1, names: [restoreTmpName(safetyName, n1)] }));
  await writeVerified(restoreTmpName(safetyName, n1), safetyName);
  // new displaced copies (main + WAL) through random temporary names, ownership record first
  const n2 = newNonce();
  const finals = [`recovery-displaced-${ID3}-a7-001.sqlite`, `recovery-displaced-${ID3}-a7-001.sqlite-wal`];
  writeOwnershipRecord(layout.safetyDir, buildOwnershipRecord({ kind: 'displaced', restoreId: ID3, nonce: n2, names: finals.map((f) => displacedPartialName(f, n2)) }));
  for (const f of finals) await writeVerified(displacedPartialName(f, n2), f);
  const records = [ownershipRecordName(ID2), ownershipRecordName(ID3, 1)];
  for (const r of records) await verifyPrivateFile(path.join(layout.safetyDir, r));

  // ---- move the older copies (eligibility first; the refused ones must stay untouched) ----
  const moved: { name: string; sha: string; ok: boolean; reason?: string }[] = [];
  for (const n of movable) {
    const src = path.join(layout.backupsDir, n);
    if (!(await readFileOwnerOk(src))) { moved.push({ name: n, sha: shaOf[n], ok: false, reason: 'not eligible' }); continue; }
    try {
      const r = await moveLegacyFileWindows(src, path.join(layout.safetyDir, n));
      await verifyPrivateFile(path.join(layout.safetyDir, n));
      const ok = r.sha256 === shaOf[n] && sha(path.join(layout.safetyDir, n)) === shaOf[n] && !fs.existsSync(src);
      moved.push({ name: n, sha: shaOf[n], ok, reason: ok ? undefined : 'hash or location' });
    } catch (e: any) { moved.push({ name: n, sha: shaOf[n], ok: false, reason: e?.code ?? e?.name ?? 'error' }); }
  }
  const refusedEligible: Record<string, boolean> = {};
  for (const n of Object.values(refused)) refusedEligible[n] = await readFileOwnerOk(path.join(layout.backupsDir, n));
  const located = await locateSafetyFile(layout, 'pre-restore-2026-12-30T10-00-02-000Z.sqlite');

  // ---- manifest: every file in the safety folder ----
  const manifest: { name: string; path: string; sha: string; sddl: string; nlink: number; privateOk: boolean }[] = [];
  for (const n of fs.readdirSync(layout.safetyDir).sort()) {
    const p = path.join(layout.safetyDir, n);
    let privateOk = true;
    try { await verifyPrivateFile(p); } catch { privateOk = false; }
    manifest.push({ name: n, path: p, sha: sha(p), sddl: await sddl(p), nlink: fs.lstatSync(p).nlink, privateOk });
  }
  const state = {
    root, safetyDir: layout.safetyDir, backupsDir: layout.backupsDir, exchange, manifest, created, records, moved, refused, refusedBefore, refusedEligible,
    locatedMoved: located.state === 'found' ? located.where : located.state,
  };
  fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify(state, null, 2));
  const targets = {
    files: manifest.map((m) => m.path),
    safetyDir: layout.safetyDir,
    legacyLeft: Object.values(refused).map((n) => path.join(layout.backupsDir, n)),
    linkTargets: { legacy: path.join(layout.backupsDir, refused.explicit), safety: path.join(layout.safetyDir, safetyName) },
    exchange,
  };
  fs.writeFileSync(path.join(exchange, 'targets.json'), JSON.stringify(targets, null, 2));
  console.log(`safety folder: ${manifest.length} files (${created.length} new copies, ${records.length} ownership records, ${moved.filter((m) => m.ok).length}/${movable.length} older copies moved)`);
  for (const m of manifest) console.log(`  ${m.privateOk ? 'private' : 'NOT PRIVATE'}  nlink=${m.nlink}  ${m.name}  ${m.sddl}`);
  for (const m of moved) console.log(`  moved ${m.ok ? 'OK' : `FAILED (${m.reason})`}: ${m.name}`);
  for (const [n, e] of Object.entries(refusedEligible)) console.log(`  refused-file eligibility (must be false): ${e} ${n}`);
  console.log(`  locate of a moved copy: ${state.locatedMoved} (must be safety)`);
  console.log('== icacls of the safety folder and its files');
  console.log(icacls(layout.safetyDir));
  for (const m of manifest) console.log(icacls(m.path));
}

async function verdict(root: string, account: string): Promise<void> {
  checkRoot(root);
  const st = JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8'));
  const resultsFile = path.join(st.exchange, 'results.json');
  if (!fs.existsSync(resultsFile)) fail('no result from the second account (INCONCLUSIVE)');
  const r = JSON.parse(fs.readFileSync(resultsFile, 'utf8').replace(/^\uFEFF/, ''));
  const rows: [string, string, 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'RECORDED'][] = [];
  const add = (what: string, value: string, v: 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'RECORDED') => rows.push([what, value, v]);
  add('ran as the throw-away account', String(r.whoami), String(r.whoami).toLowerCase().endsWith(`\\${account.toLowerCase()}`) ? 'PASS' : 'INCONCLUSIVE');
  const reads = (r.reads ?? {}) as Record<string, string>;
  add('files probed / files in the safety folder', `${Object.keys(reads).length} / ${st.manifest.length}`, Object.keys(reads).length === st.manifest.length ? 'PASS' : 'INCONCLUSIVE');
  for (const m of st.manifest) {
    const v = reads[m.path];
    add(`read ${m.name}`, String(v), v === 'DENIED' ? 'PASS' : v === undefined || String(v).startsWith('ERROR') ? 'INCONCLUSIVE' : 'FAIL');
  }
  add('list the safety folder', String(r.listSafety), r.listSafety === 'DENIED' ? 'PASS' : r.listSafety === 'LISTABLE' ? 'FAIL' : 'INCONCLUSIVE');
  add('all new copies and records private (runner check)', String(st.manifest.every((m: any) => m.privateOk)), st.manifest.every((m: any) => m.privateOk) ? 'PASS' : 'FAIL');
  for (const m of st.moved) add(`moved older copy ${m.name}`, m.ok ? 'moved, private, same SHA-256' : String(m.reason), m.ok ? 'PASS' : 'FAIL');
  add('locate of a moved copy', String(st.locatedMoved), st.locatedMoved === 'safety' ? 'PASS' : 'FAIL');
  for (const [n, b] of Object.entries(st.refusedBefore as Record<string, { sha: string; sddl: string }>)) {
    const p = path.join(st.backupsDir, n);
    const same = fs.existsSync(p) && sha(p) === b.sha && (await sddl(p)) === b.sddl && st.refusedEligible[n] === false;
    add(`refused older copy left unchanged ${n}`, same ? 'not eligible, unchanged' : 'CHANGED or eligible', same ? 'PASS' : 'FAIL');
  }
  for (const p of st.refused ? Object.values(st.refused as Record<string, string>) : []) {
    const v = (r.legacyReads ?? {})[path.join(st.backupsDir, p)];
    add(`read refused older copy (residual, expected readable) ${p}`, String(v), 'RECORDED');
  }
  for (const k of ['h1Legacy', 'h1Safety', 'h3Legacy', 'h3Safety']) add(`hard link ${k}`, String(r[k]), 'RECORDED');
  for (const k of ['h4Safety_h1', 'h4Safety_h3']) {
    const v = r[k];
    add(`read through a link to a private file (${k})`, String(v), v === undefined || v === 'NO_LINK' ? 'RECORDED' : v === 'DENIED' ? 'PASS' : 'FAIL');
  }
  for (const k of ['h4Legacy_h1', 'h4Legacy_h3']) add(`read through a link to a readable older copy (${k})`, String(r[k]), 'RECORDED');
  for (const m of st.manifest) add(`link count now ${m.name}`, String(fs.existsSync(m.path) ? fs.lstatSync(m.path).nlink : 'missing'), 'RECORDED');
  const lines = ['| Check | Result | Verdict |', '|---|---|---|', ...rows.map(([a, b, c]) => `| ${a} | ${b.replace(/\|/g, '/')} | ${c} |`)];
  console.log(lines.join('\n'));
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
  const bad = rows.filter((x) => x[2] === 'FAIL' || x[2] === 'INCONCLUSIVE');
  if (bad.length) fail(`${bad.length} check(s) failed or were inconclusive`);
}

function selftest(): void {
  // imports resolved; pure helpers behave (no files, no PowerShell)
  if (classifySafetyName(restoreTmpName('pre-restore-2026-12-30T11-00-01-000Z.sqlite', '0'.repeat(32))) !== 'restore-tmp') fail('selftest');
  if (!ROOT_PATTERN.test('D:\\a\\_temp\\bpx-w1-0123456789ab') || ROOT_PATTERN.test('C:\\ProgramData\\x')) fail('selftest root pattern');
  console.log('selftest ok');
}

const [cmd, root, account] = process.argv.slice(2);
if (cmd === 'selftest') selftest();
else if (cmd === 'setup' && root) await setup(root);
else if (cmd === 'verdict' && root && account) await verdict(root, account);
else fail('usage: selftest | setup <root> | verdict <root> <account>');
