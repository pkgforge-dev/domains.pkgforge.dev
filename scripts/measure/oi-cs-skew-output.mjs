import { closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const stat = (path) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const same = (got, expected) => got !== undefined && expected !== undefined && got.dev === expected.dev && got.ino === expected.ino;

function requireOwned(path, expected) {
  if (!same(stat(path), expected)) throw new Error(`path changed during the measurement: ${path}`);
}

function outputError(path, error) {
  return new Error(`receipt output ${path}: ${error.message}`, { cause: error });
}

// Keep the temporary file inside a private directory on the target file
// system. The filesystem's atomic no-clobber link is the installation step.
export function reserveReceipt(path) {
  const requested = resolve(path);
  let file = requested;
  let parent;
  let parentId;
  let folder;
  let folderId;
  let temp;
  let tempId;
  let fd;
  let written = false;
  const close = () => {
    if (fd !== undefined) {
      closeSync(fd);
      fd = undefined;
    }
    if (folder === undefined || folderId === undefined) return;
    requireOwned(parent, parentId);
    requireOwned(folder, folderId);
    const entry = stat(temp);
    if (entry !== undefined) {
      if (!same(entry, tempId)) throw new Error(`temporary file changed during the measurement: ${temp}`);
      unlinkSync(temp);
    }
    rmdirSync(folder);
    folder = undefined;
  };
  try {
    mkdirSync(dirname(requested), { recursive: true });
    parent = realpathSync(dirname(requested));
    parentId = stat(parent);
    if (!parentId?.isDirectory()) throw new Error(`parent is not a directory: ${parent}`);
    file = join(parent, basename(requested));
    if (stat(file) !== undefined) throw new Error('destination already exists');
    folder = mkdtempSync(join(parent, '.oi-cs-receipt-'));
    folderId = stat(folder);
    temp = join(folder, 'receipt');
    if (!folderId?.isDirectory()) throw new Error(`temporary directory changed: ${folder}`);
    requireOwned(parent, parentId);
    fd = openSync(temp, 'wx', 0o600);
    tempId = fstatSync(fd, { bigint: true });
  } catch (error) {
    try {
      close();
    } catch (cleanup) {
      throw outputError(file, new AggregateError([error, cleanup], `${error.message}; cleanup: ${cleanup.message}`));
    }
    throw outputError(file, error);
  }
  return {
    file,
    write(result) {
      try {
        if (written || fd === undefined) throw new Error('temporary receipt is no longer writable');
        written = true;
        requireOwned(parent, parentId);
        requireOwned(folder, folderId);
        requireOwned(temp, tempId);
        writeFileSync(fd, `${JSON.stringify(result, null, 1)}\n`);
        fsyncSync(fd);
        requireOwned(parent, parentId);
        requireOwned(folder, folderId);
        requireOwned(temp, tempId);
        linkSync(temp, file);
      } catch (error) {
        if (error.code === 'EEXIST') throw outputError(file, new Error('destination already exists', { cause: error }));
        throw outputError(file, error);
      }
    },
    close() {
      try {
        close();
      } catch (error) {
        throw outputError(file, new Error(`cleanup: ${error.message}`, { cause: error }));
      }
    },
  };
}
