import { openDB, committed, read } from "../offline/db";

export interface Track {
  slot: "music";
  name: string;
  mimeType: string;
  bytes: ArrayBuffer;
  modified?: number;
}

const fileName = "stint-music-v1";
const maxHeader = 65536;

async function inDatabase(): Promise<Track | undefined> {
  const db = await openDB();
  return read(db.transaction("custom_audio").objectStore("custom_audio").get("music"));
}

async function updateDatabase(track?: Track) {
  const tx = (await openDB()).transaction("custom_audio","readwrite");
  if (track) tx.objectStore("custom_audio").put(track);
  else tx.objectStore("custom_audio").delete("music");
  await committed(tx);
}

/** A single OPFS file keeps the filename, content type and bytes atomic.
 * The fixed slot never derives a filesystem path from an uploaded name. */
async function inFile(): Promise<Track | undefined> {
  const root = await navigator.storage.getDirectory();
  const handle = await root.getFileHandle(fileName);
  const file = await handle.getFile();
  if (file.size < 5) return;
  const length = new DataView(await file.slice(0,4).arrayBuffer()).getUint32(0);
  if (!length || length > maxHeader || 4+length >= file.size) return;
  const {name,mimeType,size,modified} = JSON.parse(await file.slice(4,4+length).text());
  if (typeof name !== "string" || typeof mimeType !== "string" || size !== file.size-4-length ||
      !Number.isFinite(modified)) return;
  return {slot:"music",name,mimeType,modified,bytes:await file.slice(4+length).arrayBuffer()};
}

async function updateFile(track: Track) {
  const {name,mimeType,modified,bytes} = track;
  const header = new TextEncoder().encode(JSON.stringify({name,mimeType,modified,size:bytes.byteLength}));
  if (header.byteLength > maxHeader) throw Error("The music filename is too long.");
  const length = new DataView(new ArrayBuffer(4));
  length.setUint32(0,header.byteLength);
  const root = await navigator.storage.getDirectory();
  const handle = await root.getFileHandle(fileName,{create:true});
  const writer = await handle.createWritable();
  try {
    await writer.write(new Blob([length.buffer,header,bytes]));
    await writer.close();
  } catch (error) {
    await writer.abort().catch(() => {});
    throw error;
  }
}

export async function clearMusicFile() {
  if (!navigator.storage?.getDirectory) return;
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(fileName);
  } catch (error) {
    if ((error as Error).name !== "NotFoundError") throw error;
  }
}

export async function stored(): Promise<Track | undefined> {
  const [db,file] = await Promise.all([
    inDatabase().catch(() => undefined),inFile().catch(() => undefined),
  ]);
  // If one backend was temporarily unavailable, its old value must not win.
  return file && (!db || (file.modified ?? 0) > (db.modified ?? 0)) ? file : db;
}

export async function store(value?: Track) {
  const track = value && {...value,modified:Date.now()};
  if (!track) {
    const [db,file] = await Promise.allSettled([updateDatabase(),clearMusicFile()]);
    if (db.status === "rejected" && (!navigator.storage?.getDirectory || file.status === "rejected")) throw db.reason;
    if (db.status === "rejected" && await inDatabase().catch(() => undefined)) throw db.reason;
    if (file.status === "rejected" && await inFile().catch(() => undefined)) throw file.reason;
    return;
  }
  try {
    await updateDatabase(track);
  } catch (error) {
    if (!navigator.storage?.getDirectory) throw error;
    await updateFile(track);
    await updateDatabase().catch(() => {});
    return;
  }
  // Keep the last good file until IndexedDB commits its replacement.
  await clearMusicFile().catch(() => {});
}
