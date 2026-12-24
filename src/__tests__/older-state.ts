import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Make a state look like one written before the integrity record existed: no record, and a boot
 * record that does not mention one. Tests that edit the ledger by hand use it.
 */
export async function asOlderState(stateDir: string): Promise<void> {
  await fs.rm(path.join(stateDir, 'integrity.json'), { force: true });
  const bootFile = path.join(stateDir, 'boot.json');
  const boot = JSON.parse(await fs.readFile(bootFile, 'utf-8'));
  delete boot.integrityRecord;
  await fs.writeFile(bootFile, JSON.stringify(boot), 'utf-8');
}
