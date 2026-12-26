// A folder that the user of a client shares with a Glint server
// (sandom-glint docs/specification.md, "Shared folders"): the answer to
// each Folder request from a FileSystemDirectoryHandle, such as the one
// that showDirectoryPicker() gives. The path stays inside the folder, and
// a folder shared for reading refuses each change.
//
//   const { status, data } = await answerFolderRequest(handle, writable, request);
//
// `request` is { operation, path, offset, length, data, to }: the fields of
// the Folder request. `status` is a FOLDER_STATUS value and `data` the
// bytes of the answer.

export const FOLDER_OPERATION = Object.freeze({
  list: 0, read: 1, write: 2, createDirectory: 3, rename: 4, delete: 5, setLength: 6,
});

export const FOLDER_STATUS = Object.freeze({
  done: 0, notFound: 1, exists: 2, notAllowed: 3, invalidPath: 4, notShared: 5, failed: 6,
});

// The most bytes of a read or a write.
export const FOLDER_DATA_LIMIT = 1048576;

// The names of `path`, or null for an invalid path. The empty path is the
// folder itself.
export function folderPathNames(path) {
  if (path === "") return [];
  const names = path.split("/");
  const valid = names.every((name) => name !== "" && name !== "." && name !== ".." && !name.includes("\\") && !name.includes("\0"));
  return valid ? names : null;
}

// The name that a Folder shared message gives for `handle`: at most 255
// bytes of UTF-8.
export function folderShareName(handle) {
  const encoder = new TextEncoder();
  let name = handle.name || "/";
  while (encoder.encode(name).length > 255) name = [...name].slice(0, -1).join("");
  return name;
}

class FolderStatus extends Error {
  constructor(status) {
    super(`folder status ${status}`);
    this.status = status;
  }
}

// The status of a failed operation of the File System Access API.
function statusOf(error) {
  if (error instanceof FolderStatus) return error.status;
  switch (error?.name) {
    case "NotFoundError":
    case "TypeMismatchError":
      return FOLDER_STATUS.notFound;
    case "NotAllowedError":
    case "SecurityError":
    case "NoModificationAllowedError":
      return FOLDER_STATUS.notAllowed;
    default:
      return FOLDER_STATUS.failed;
  }
}

// The directory of `names` below `root`.
async function directoryOf(root, names) {
  let directory = root;
  for (const name of names) directory = await directory.getDirectoryHandle(name);
  return directory;
}

// The entry `name` of `directory`, or null.
async function entryOf(directory, name) {
  for await (const [entryName, entry] of directory.entries()) {
    if (entryName === name) return entry;
  }
  return null;
}

// The entries of a listing: kind (u8), size (2 × u32), modification time
// (f64), name length (u32) and name of each child.
async function listing(directory) {
  const encoder = new TextEncoder();
  const parts = [];
  for await (const [name, entry] of directory.entries()) {
    const file = entry.kind === "file" ? await entry.getFile() : null;
    const bytes = encoder.encode(name);
    const record = new Uint8Array(21 + bytes.length);
    const view = new DataView(record.buffer);
    const size = file?.size ?? 0;
    record[0] = file === null ? 1 : 0;
    view.setUint32(1, size % 2 ** 32, true);
    view.setUint32(5, Math.floor(size / 2 ** 32), true);
    view.setFloat64(9, file?.lastModified ?? 0, true);
    view.setUint32(17, bytes.length, true);
    record.set(bytes, 21);
    parts.push(record);
  }
  const data = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    data.set(part, at);
    at += part.length;
  }
  return data;
}

// The entries of the data of a listing: { directory, size, modified, name }.
export function readFolderListing(data) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const entries = [];
  for (let at = 0; at < data.length;) {
    if (at + 21 > data.length) throw new RangeError(`A folder listing entry at ${at} runs past the data`);
    const length = view.getUint32(at + 17, true);
    if (at + 21 + length > data.length) throw new RangeError(`A folder listing name at ${at} runs past the data`);
    entries.push({
      directory: data[at] === 1,
      size: view.getUint32(at + 1, true) + view.getUint32(at + 5, true) * 2 ** 32,
      modified: view.getFloat64(at + 9, true),
      name: decoder.decode(data.subarray(at + 21, at + 21 + length)),
    });
    at += 21 + length;
  }
  return entries;
}

async function run(root, writable, { operation, path, offset = 0, length = 0, data = new Uint8Array(), to = "" }) {
  const names = folderPathNames(path);
  if (names === null) throw new FolderStatus(FOLDER_STATUS.invalidPath);
  if (operation >= FOLDER_OPERATION.write && !writable) throw new FolderStatus(FOLDER_STATUS.notAllowed);
  if (operation === FOLDER_OPERATION.list) return listing(await directoryOf(root, names));
  if (names.length === 0) throw new FolderStatus(FOLDER_STATUS.invalidPath);
  const parent = await directoryOf(root, names.slice(0, -1));
  const name = names.at(-1);
  switch (operation) {
    case FOLDER_OPERATION.read: {
      const file = await (await parent.getFileHandle(name)).getFile();
      const end = Math.min(offset + Math.min(length, FOLDER_DATA_LIMIT), file.size);
      return new Uint8Array(await file.slice(offset, Math.max(offset, end)).arrayBuffer());
    }
    case FOLDER_OPERATION.write: {
      const writer = await (await parent.getFileHandle(name, { create: true })).createWritable({ keepExistingData: true });
      await writer.write({ type: "write", position: offset, data });
      await writer.close();
      return new Uint8Array();
    }
    case FOLDER_OPERATION.createDirectory:
      if (await entryOf(parent, name) !== null) throw new FolderStatus(FOLDER_STATUS.exists);
      await parent.getDirectoryHandle(name, { create: true });
      return new Uint8Array();
    case FOLDER_OPERATION.rename: {
      const target = folderPathNames(to);
      if (target === null || target.length === 0) throw new FolderStatus(FOLDER_STATUS.invalidPath);
      const entry = await entryOf(parent, name);
      if (entry === null) throw new FolderStatus(FOLDER_STATUS.notFound);
      const destination = await directoryOf(root, target.slice(0, -1));
      if (await entryOf(destination, target.at(-1)) !== null) throw new FolderStatus(FOLDER_STATUS.exists);
      if (typeof entry.move !== "function") throw new FolderStatus(FOLDER_STATUS.failed);
      await entry.move(destination, target.at(-1));
      return new Uint8Array();
    }
    case FOLDER_OPERATION.delete:
      if (await entryOf(parent, name) === null) throw new FolderStatus(FOLDER_STATUS.notFound);
      await parent.removeEntry(name);
      return new Uint8Array();
    case FOLDER_OPERATION.setLength: {
      const writer = await (await parent.getFileHandle(name)).createWritable({ keepExistingData: true });
      await writer.truncate(offset);
      await writer.close();
      return new Uint8Array();
    }
    default:
      throw new FolderStatus(FOLDER_STATUS.failed);
  }
}

// The answer to one Folder request from the folder `root`: { status, data }.
export async function answerFolderRequest(root, writable, request) {
  try {
    return { status: FOLDER_STATUS.done, data: await run(root, writable, request) };
  } catch (error) {
    return { status: statusOf(error), data: new Uint8Array() };
  }
}
