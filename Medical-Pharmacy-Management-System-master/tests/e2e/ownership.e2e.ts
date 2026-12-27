/**
 * Phase 1 ownership, through the real desktop app (test build): the data folder is opened only for its registered
 * owner, and nothing in it is created or changed otherwise. Also: the signing secret is kept encrypted (jwt.enc) and
 * an old plain jwt.secret is replaced.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { launch, quit, tempRoot, seedOwner, Instance } from './helpers';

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

  it('existing pharmacy data without an owner record: MIGRATION_REQUIRED, nothing created or changed', async () => {
    const base = tempRoot('own-migrate');
    const dataRoot = path.join(base, 'data');
    fs.mkdirSync(path.join(dataRoot, 'certs'), { recursive: true });
    fs.writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({ version: 1, mode: 'standalone', hostPort: 3747, computerName: 'x' }));
    fs.writeFileSync(path.join(dataRoot, 'certs', 'cert.pem'), 'old certificate');
    fs.writeFileSync(path.join(dataRoot, 'certs', 'key.enc'), 'another account\'s key');
    const before = tree(dataRoot);
    const i = await launch(base, {}, { seedOwner: false });
    open.push(i);
    expect(await blockedState(i)).toBe('MIGRATION_REQUIRED');
    await i.win.waitForTimeout(1500);
    expect(tree(dataRoot)).toEqual(before);
  }, 120_000);

  it('no owner and no data: NOT_REGISTERED, and no data folder is created', async () => {
    const base = tempRoot('own-new');
    const i = await launch(base, {}, { seedOwner: false });
    open.push(i);
    expect(await blockedState(i)).toBe('NOT_REGISTERED');
    expect(fs.existsSync(path.join(base, 'data'))).toBe(false);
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
