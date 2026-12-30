import { readFile } from 'node:fs/promises';
import { StealthCoreBrowserError } from '../../errors.js';
import { parsePasskeyFile, type PasskeyFileFormat } from './import.js';
import { openPasskeyStore } from './store.js';

export interface ImportResult {
  format: PasskeyFileFormat;
  added: number;
  updated: number;
  rpIds: string[];
  skipped: Array<{ rpId: string; reason: string }>;
}

/** Read an unencrypted export and save its passkeys. The export file itself is left as it is. */
export async function importPasskeyFile(options: {
  file: string;
  storeDir?: string;
  keyFile?: string;
}): Promise<ImportResult> {
  let text: string;
  try {
    text = await readFile(options.file, 'utf8');
  } catch (e) {
    throw StealthCoreBrowserError.of(
      'PASSKEY_IMPORT_FAILED',
      `could not read ${options.file}`,
      { cause: e },
    );
  }
  const parsed = parsePasskeyFile(text);
  const store = openPasskeyStore({
    ...(options.storeDir === undefined ? {} : { dir: options.storeDir }),
    ...(options.keyFile === undefined ? {} : { keyFile: options.keyFile }),
  });
  const { added, updated } = await store.upsert(parsed.passkeys);
  return {
    format: parsed.format,
    added,
    updated,
    rpIds: [...new Set(parsed.passkeys.map((p) => p.rpId))],
    skipped: parsed.skipped,
  };
}
