// The Studio token lives in the macOS keychain. `security -i` reads the command
// from stdin, so the token never shows in a process listing.
import { spawn } from 'node:child_process';

const SERVICE = 'dor-blyg';

function security(args: string[], input?: string): Promise<{ code: number | null; out: string }> {
  return new Promise((done, fail) => {
    const child = spawn('/usr/bin/security', args, { stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.on('error', fail);
    child.on('close', code => done({ code, out }));
    child.stdin.end(input);
  });
}

export async function readToken(origin: string): Promise<string | null> {
  const { code, out } = await security(['find-generic-password', '-s', SERVICE, '-a', origin, '-w']);
  return code === 0 ? out.trim() || null : null;
}

export async function storeToken(origin: string, token: string): Promise<void> {
  if (!/^[\w.~+/=-]{20,3000}$/.test(token) || /[\s"]/.test(origin)) throw new Error('That is not a Studio token.');
  await security(['-i'], `add-generic-password -U -s ${SERVICE} -a "${origin}" -w ${token}\n`);
  if (await readToken(origin) !== token) throw new Error('The keychain did not keep the token.');
}
