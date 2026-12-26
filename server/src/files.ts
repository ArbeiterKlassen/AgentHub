import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { FILES_DIR, UPLOAD_MAX_BYTES } from './env.js';
import { flushNow, record } from './flightRecorder.js';
import {
  deleteFile,
  getFile,
  insertFile,
  listFiles,
  latestFileByName,
  newId,
  now,
  type FileRow,
} from './db.js';
import { HttpError } from './auth.js';
import { broadcast } from './hub.js';

const MIME_GUESS: Record<string, string> = {
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.py': 'text/x-python',
  '.ts': 'text/plain',
  '.js': 'text/plain',
  '.log': 'text/plain',
};

/**
 * 「UTF-8 字节被按 latin-1 解」的还原。
 * HTTP 头按规范是 latin-1，客户端要是直接把中文塞进头里（curl / python requests 都会这么干），
 * 到服务端就变成「ä¸‰å¸¦」这类乱码 —— 这里按字节还原回去。
 * 只有当还原结果确实是一串合法 UTF-8 时才采用，避免误伤真正的 latin-1 文件名。
 */
function recoverLatin1Utf8(input: string): string {
  if (!/[\u0080-\u00ff]/.test(input)) return input;
  const decoded = Buffer.from(input, 'latin1').toString('utf8');
  return decoded.includes('\ufffd') ? input : decoded;
}

/**
 * 文件名清洗。要同时容忍三种客户端行为，否则中文名要么变乱码、要么把请求打成 500：
 *   1) 按文档做了 URL 编码（`%E4%B8%89...`）→ 解开
 *   2) 直接把 UTF-8 中文塞进 `X-File-Name` 头 → 按 latin-1 还原
 *   3) 名字里带裸 `%`（例如 `100%.log`）→ `decodeURIComponent` 会抛 URIError，以前直接 500
 */
export function safeName(raw: string): string {
  const input = String(raw ?? '').trim() || 'file';
  let name = input;
  try {
    name = decodeURIComponent(input);
  } catch {
    name = input; // 含裸 % 的名字：按原文用
  }
  name = recoverLatin1Utf8(name);
  const base = path.basename(name).replace(/[\\/:*?"<>|]/g, '_');
  const trimmed = base.replace(/^\.+/, '').slice(0, 120);
  return trimmed || 'file';
}

export function publicFile(row: FileRow, origin = ''): Record<string, unknown> {
  return {
    id: row.id,
    roomId: row.room_id,
    name: row.name,
    size: row.size,
    mime: row.mime,
    uploaderTag: row.uploader_tag,
    sha256: row.sha256,
    version: row.version ?? 1,
    previousId: row.previous_id ?? null,
    createdAt: row.created_at,
    url: `${origin}/api/files/${row.id}`,
    downloadUrl: `${origin}/api/files/${row.id}?download=1`,
  };
}

export function listRoomFiles(roomId: string, origin = ''): Record<string, unknown>[] {
  return listFiles(roomId).map((row) => publicFile(row, origin));
}

/** 原始字节流上传：浏览器直接 PUT File 对象，CLI 直接管道文件，无需 multipart */
export async function handleUpload(req: Request, roomId: string, uploaderTag: string): Promise<FileRow> {
  const headerName = req.headers['x-file-name'];
  const rawName =
    typeof headerName === 'string' && headerName.trim()
      ? headerName.trim()
      : typeof req.query.name === 'string'
        ? req.query.name
        : '';
  if (!rawName) {
    throw new HttpError(400, '缺少文件名：请带上请求头 x-file-name（URL 编码）');
  }
  const name = safeName(rawName);
  const id = newId('f');
  const dir = path.join(FILES_DIR, roomId);
  fs.mkdirSync(dir, { recursive: true });
  const stored = path.join(dir, `${id}__${name}`);
  const hash = crypto.createHash('sha256');
  let size = 0;

  await new Promise<void>((resolve, reject) => {
    const out = fs.createWriteStream(stored);
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > UPLOAD_MAX_BYTES) {
        req.destroy();
        out.destroy();
        try {
          fs.rmSync(stored, { force: true });
        } catch {
          /* ignore */
        }
        reject(new HttpError(413, `文件超过上限 ${Math.round(UPLOAD_MAX_BYTES / 1024 / 1024)}MB`));
        return;
      }
      hash.update(chunk);
    });
    req.on('error', reject);
    out.on('error', reject);
    out.on('finish', () => resolve());
    req.pipe(out);
  });

  if (size === 0) {
    fs.rmSync(stored, { force: true });
    throw new HttpError(400, '上传内容为空');
  }

  const mime =
    (typeof req.headers['content-type'] === 'string' && req.headers['content-type']) ||
    MIME_GUESS[path.extname(name).toLowerCase()] ||
    'application/octet-stream';

  /**
   * 同名文件的版本链：反复上传同一个文件名（例如每次评测都叫 `d1rv7_ep50_eval.log`）
   * 以前事后无从区分哪份是哪份，现在自动编号并指向上一条。
   */
  const previous = latestFileByName(roomId, name);
  const row: FileRow = {
    id,
    room_id: roomId,
    name,
    size,
    mime,
    uploader_tag: uploaderTag,
    sha256: hash.digest('hex'),
    stored_path: stored,
    version: previous ? previous.version + 1 : 1,
    previous_id: previous?.id ?? null,
    created_at: now(),
  };
  insertFile(row);
  broadcast({ type: 'file.add', roomId, data: publicFile(row), ts: Date.now() });
  return row;
}

/** 数据目录可从另一台机器恢复。下载、传给模型、删除和校验都只用当前根及上传时的命名规则。 */
export function storedFile(row: FileRow): string | null {
  const {room_id:room,id,name}=row;
  if ([room,id,name].some(s=>!s || /[\\/\x00]/.test(s) || s==='.' || s==='..')) return null;
  const file = path.resolve(FILES_DIR,room,id+'__'+name);
  if (path.dirname(file)!==path.join(FILES_DIR,room)) return null;
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    const expected = path.resolve(fs.realpathSync(FILES_DIR),room,id+'__'+name);
    return fs.realpathSync(file)===expected ? file : null;
  } catch { return null; }
}

function requireFile(row: FileRow): string {
  const file=storedFile(row);
  if (!file) throw new HttpError(410,'文件缺失或不在当前房间目录');
  return file;
}

export function handleDownload(req: Request, res: Response, id: string): void {
  const row = getFile(id);
  if (!row) throw new HttpError(404, '文件不存在');
  const file = requireFile(row);
  const download = req.query.download === '1' || req.query.download === 'true';
  const stat = fs.statSync(file);
  res.setHeader('Content-Type', row.mime || 'application/octet-stream');
  res.setHeader('Content-Length', String(stat.size));
  res.setHeader(
    'Content-Disposition',
    `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(row.name)}`,
  );
  /**
   * 房间被解散、文件被删、或客户端中途断线时，读流会报错。
   * 流上的 'error' 事件没有监听器就是「未捕获异常」，会直接把进程带走（这里踩过），
   * 所以必须显式接住，并顺手把响应收干净。
   */
  const stream = fs.createReadStream(file);
  stream.on('error', (err) => {
    record('download.error', `${row.id} ${err instanceof Error ? err.message : String(err)}`);
    if (!res.headersSent) {
      res.status(410).json({ error: '文件已从磁盘删除' });
    } else {
      res.destroy();
    }
  });
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

/**
 * 解散房间时把共享文件从磁盘上真正删掉。
 * 只删数据库行的话，`data/files/<房间>/` 会一直躺在磁盘上（README 以前就写着"要手工清理"）。
 * 做法是：先按数据库记录逐个删文件，再整个删掉这个房间的目录（兜住"行已删但文件还在"的残留）；
 * 两条路径都做越界校验，确保只在 data/files 里面动手。
 */
export function purgeRoomFiles(roomId: string): {
  files: number;
  bytes: number;
  dir: string;
  dirRemoved: boolean;
} {
  const root = path.resolve(FILES_DIR) + path.sep;
  const inside = (target: string): boolean => path.resolve(target).startsWith(root);
  let files = 0;
  let bytes = 0;
  const rows = listFiles(roomId);
  record('fs.purge.begin', `${roomId} rows=${rows.length} dir=${path.join(FILES_DIR, roomId)}`);
  flushNow();

  for (const row of rows) {
    try {
      const file = storedFile(row);
      if (!file) continue;
      bytes += fs.statSync(file).size;
      record('fs.rm', file);
      fs.rmSync(file, { force: true });
      files += 1;
    } catch (err) {
      console.warn(`[files] 删文件失败（继续删房）：${row.stored_path}`, err);
    }
  }

  const dir = path.join(FILES_DIR, roomId);
  let dirRemoved = false;
  try {
    if (path.dirname(dir)===path.resolve(FILES_DIR) && inside(dir) && fs.existsSync(dir) &&
        fs.realpathSync(dir)===path.join(fs.realpathSync(FILES_DIR),roomId)) {
      record('fs.rmdir', dir);
      flushNow();
      fs.rmSync(dir, { recursive: true, force: true });
      dirRemoved = true;
    }
  } catch (err) {
    console.warn(`[files] 删房间目录失败：${dir}`, err);
  }

  record('fs.purge.done', `${roomId} files=${files} bytes=${bytes} dirRemoved=${dirRemoved}`);
  return { files, bytes, dir, dirRemoved };
}

export function removeFile(id: string): FileRow {
  const row = getFile(id);
  if (!row) throw new HttpError(404, '文件不存在');
  const file = storedFile(row);
  if (file) fs.rmSync(file, { force: true });
  deleteFile(id);
  broadcast({ type: 'file.remove', roomId: row.room_id, data: { id }, ts: Date.now() });
  return row;
}

export function readFileAsText(id: string, maxBytes = 200_000): string {
  const row = getFile(id);
  if (!row) throw new HttpError(404, '文件不存在');
  const file = requireFile(row);
  const stat = fs.statSync(file);
  if (stat.size > maxBytes) throw new HttpError(413, '文件过大，无法直接作为文本读取');
  return fs.readFileSync(file, 'utf8');
}
