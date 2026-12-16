import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export async function writeUploadFile(
  filePath: string,
  data: Buffer,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });

  const tempPath = `${filePath}.tmp`;

  await writeFile(tempPath, data);
  await rename(tempPath, filePath);
}
