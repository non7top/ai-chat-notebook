import fs from 'node:fs';
import path from 'node:path';
import * as db from './db.ts';

const MAX_FILES = 10;
const MAX_BYTES = 20 * 1024 * 1024;

const MIME: Record<string, string> = {
  avif: 'image/avif',
  bmp: 'image/bmp',
  heic: 'image/heic',
  heif: 'image/heif',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  tiff: 'image/tiff',
  webp: 'image/webp',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
};

export interface Attachment {
  name: string;
  mime: string;
  /** base64 */
  data: string;
}

/** Each ref is an archive image id, or a path Windows can open (/mnt/c/... is translated). */
export function loadAttachments(refs: string[]): Attachment[] {
  if (refs.length > MAX_FILES) throw new Error(`At most ${MAX_FILES} files`);
  return refs.map((ref) => {
    let file = ref;
    let mime: string | undefined;
    if (/^[0-9a-f]{64}$/.test(ref)) {
      const image = db.getImageFile(ref);
      if (!image) throw new Error(`No archive image ${ref}`);
      ({ path: file, mime } = image);
    } else {
      const drive = process.platform === 'win32' ? /^\/mnt\/([a-z])\/(.*)$/.exec(ref) : null;
      if (drive) file = `${drive[1].toUpperCase()}:\\${drive[2].replaceAll('/', '\\')}`;
      if (!path.isAbsolute(file)) throw new Error(`Not an absolute path: ${ref}`);
    }
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) throw new Error(`No such file: ${ref}`);
    if (stat.size > MAX_BYTES) throw new Error(`Larger than 20 MB: ${ref}`);
    const name = path.basename(file);
    mime ??= MIME[path.extname(name).slice(1).toLowerCase()] ?? 'application/octet-stream';
    return { name, mime, data: fs.readFileSync(file).toString('base64') };
  });
}
