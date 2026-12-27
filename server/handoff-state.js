import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { replaceFile } from './util.js';

function read(file) {
  try { return fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function write(file, content) {
  const temp = file + '.tmp';
  fs.writeFileSync(temp, content, { mode: 0o600, flush: true });
  replaceFile(temp, file);
  if (process.platform !== 'win32') {
    const dir = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  }
}

export function handoffState(file, membership) {
  const local = () => {
    const contents = read(file);
    return contents === null ? null : JSON.parse(contents);
  };
  if (!membership) return { load: local, save: state => write(file, JSON.stringify(state)), verifyTransfer() {} };

  const { group, key } = membership;
  const shared = path.join(path.dirname(file), 'handoff-' + group + '.enc');
  const label = Buffer.from('app-ai/handoff/state/v1');
  const scope = Buffer.from(group);
  const secret = hkdfSync('sha256', Buffer.from(key, 'hex'), scope, label, 32);
  function loadShared() {
    const contents = read(shared);
    if (contents === null) return null;
    const { version, iv, tag, data } = JSON.parse(contents);
    if (version !== 1 || !/^[a-f0-9]{24}$/.test(iv) || !/^[a-f0-9]{32}$/.test(tag))
      throw Error('Invalid shared Handoff state.');
    const decipher = createDecipheriv('aes-256-gcm', secret, Buffer.from(iv, 'hex'));
    decipher.setAAD(scope);
    decipher.setAuthTag(Buffer.from(tag, 'hex'));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]));
  }
  function save(state) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', secret, iv);
    cipher.setAAD(scope);
    const data = Buffer.concat([cipher.update(JSON.stringify(state)), cipher.final()]);
    write(shared, JSON.stringify({ version: 1, iv: iv.toString('hex'), tag: cipher.getAuthTag().toString('hex'), data: data.toString('base64') }));
  }
  return {
    load({ epoch }) {
      const state = loadShared();
      if (state) return state;
      // The settled owner of an existing standalone or legacy inbox brings its
      // local identity at enrollment. Later owners only use the shared revision.
      if (epoch > 1) throw Error('The saved inbox revision is missing its Handoff state.');
      const legacy = local();
      if (legacy) save(legacy);
      return legacy;
    },
    save,
    verifyTransfer({ from }) {
      if (!loadShared() && from !== null) throw Error('The saved inbox revision is missing its Handoff state.');
    },
  };
}
