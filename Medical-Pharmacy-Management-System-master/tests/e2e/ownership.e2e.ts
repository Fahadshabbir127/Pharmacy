/**
 * Ownership, through the real desktop app (test build): the data folder is opened only for its registered owner.
 * V1: the first launch records the account that started the app as the owner when no owner is recorded yet; an
 * existing owner record (another account's, or a damaged one) is never replaced. Also: the signing secret is kept encrypted (jwt.enc) and
 * an old plain jwt.secret is replaced.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { launch, quit, tempRoot, seedOwner, Instance } from './helpers';
import { currentIdentity } from '../../electron/identity';

const currentUser = async () => (await currentIdentity()).user;

const open: Instance[] = [];
afterEach(async () => { for (const i of open.splice(0)) await quit(i); }, 60_000);

/** every entry under `dir` with its size and modification time */
function tree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const st = fs.lstatSync(p);
      out.push(`${path.relative(dir, p)}|${e.isDirectory() ? 'd' : st.size}|${st.mtimeMs}`);
      if (e.isDirectory()) walk(p);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out.sort();
}

async function blockedState(i: Instance): Promise<string> {
  await i.win.waitForURL(/__app\/blocked\.html#/, { timeout: 30_000 });
  return String(await i.win.textContent('#code'));
}

describe('ownership gate in the desktop app', () => {
  it('another Windows account (another owner recorded): blocked, and the data folder is not touched', async () => {
    const base = tempRoot('own-wrong');
    const dataRoot = path.join(base, 'data');
    await seedOwner(dataRoot, process.platform === 'win32' ? 'S-1-5-21-1111111111-2222222222-3333333333-4242' : 'uid:4242');
    fs.writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({ version: 1, mode: 'standalone', hostPort: 3747, computerName: 'x' }));
    const before = tree(dataRoot);
    const i = await launch(base, {}, { seedOwner: false });
    open.push(i);
    expect(await blockedState(i)).toBe('WRONG_ACCOUNT');
    await i.win.waitForTimeout(1500); // give a (wrong) startup the chance to write something
    expect(tree(dataRoot)).toEqual(before);
  }, 120_000);

  it('V1 first launch, no data folder yet: this account is recorded as the owner and the setup wizard opens', async () => {
    const base = tempRoot('own-new');
    const dataRoot = path.join(base, 'data');
    expect(fs.existsSync(dataRoot)).toBe(false);
    const i = await launch(base, {}, { seedOwner: false });
    open.push(i);
    await i.win.waitForURL('app://braintech/__app/setup.html', { timeout: 60_000 });
    const rec = JSON.parse(fs.readFileSync(path.join(dataRoot, 'owner.json'), 'utf8'));
    expect(rec).toMatchObject({ v: 1, owner: await currentUser(), registeredBy: await currentUser(), operation: 'first-launch-v1' });
    expect(fs.readdirSync(dataRoot).filter((n) => n.startsWith('owner.json.tmp-'))).toEqual([]);
  }, 120_000);

  it('V1: existing pharmacy data without an owner record (an earlier version): this account is recorded, nothing else changes', async () => {
    const base = tempRoot('own-migrate');
    const dataRoot = path.join(base, 'data');
    fs.mkdirSync(path.join(dataRoot, 'data'), { recursive: true });
    fs.writeFileSync(path.join(dataRoot, 'data', 'keep-me.txt'), 'existing pharmacy file');
    fs.writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({ version: 1, computerName: 'x' })); // set up later
    const before = tree(dataRoot);
    const i = await launch(base, {}, { seedOwner: false });
    open.push(i);
    await i.win.waitForURL('app://braintech/__app/setup.html', { timeout: 60_000 });
    expect(JSON.parse(fs.readFileSync(path.join(dataRoot, 'owner.json'), 'utf8')).owner).toBe(await currentUser());
    // everything that was there before is unchanged (only owner.json and the app's own logs were added)
    const now = new Map(tree(dataRoot).map((l) => [l.split('|')[0], l]));
    for (const l of before) expect(now.get(l.split('|')[0])).toBe(l);
    expect(fs.readFileSync(path.join(dataRoot, 'data', 'keep-me.txt'), 'utf8')).toBe('existing pharmacy file');
  }, 120_000);

  it('V1: a damaged owner record is never replaced (RECORD_INVALID, nothing written)', async () => {
    const base = tempRoot('own-bad');
    const dataRoot = path.join(base, 'data');
    fs.mkdirSync(dataRoot, { recursive: true });
    fs.writeFileSync(path.join(dataRoot, 'owner.json'), '{ damaged');
    const before = tree(dataRoot);
    const i = await launch(base, {}, { seedOwner: false });
    open.push(i);
    expect(await blockedState(i)).toBe('RECORD_INVALID');
    expect(tree(dataRoot)).toEqual(before);
  }, 120_000);

  it('the registered owner: the signing secret is stored encrypted, and an old plain jwt.secret is replaced', async () => {
    const base = tempRoot('own-jwt');
    const dataRoot = path.join(base, 'data');
    await seedOwner(dataRoot);
    fs.mkdirSync(path.join(dataRoot, 'data'), { recursive: true });
    const old = 'c'.repeat(128);
    fs.writeFileSync(path.join(dataRoot, 'data', 'jwt.secret'), old);
    fs.writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({ version: 1, mode: 'standalone', hostPort: 3747, computerName: 'x' }));
    const i = await launch(base, {}, { seedOwner: false });
    open.push(i);
    await i.win.waitForURL(/__app\/setup\.html|index\.html/, { timeout: 60_000 });
    const jwtEnc = path.join(dataRoot, 'data', 'jwt.enc');
    const deadline = Date.now() + 30_000;
    while (!fs.existsSync(jwtEnc) && Date.now() < deadline) await i.win.waitForTimeout(300);
    expect(fs.existsSync(jwtEnc)).toBe(true);
    expect(fs.existsSync(path.join(dataRoot, 'data', 'jwt.secret'))).toBe(false);
    expect(fs.readFileSync(jwtEnc, 'utf8')).not.toContain(old);
    const stored = JSON.parse(fs.readFileSync(jwtEnc, 'utf8'));
    expect(stored.v).toBe(1);
    expect(typeof (stored.enc ?? stored.plain)).toBe('string');
  }, 120_000);
});
