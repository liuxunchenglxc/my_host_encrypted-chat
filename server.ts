export {};

const PORT = Number(Deno.env.get("PORT") || 8000);
const MAX_MESSAGE_TTL = 168 * 60 * 60 * 1000;
const MAX_BODY_SIZE = 128 * 1024;

const MESSAGE_PAGE_SIZE = 10;

// Large-file transfer.
const FILE_CHUNK_SIZE = 4 * 1024 * 1024;
const FILE_WINDOW_SIZE = 4;

// BuzzHeavier account storage.
const BUZZHEAVIER_BZID = Deno.env.get("BUZZHEAVIER_BZID") || "";
const BUZZHEAVIER_PARENT_ID =
  Deno.env.get("BUZZHEAVIER_PARENT_ID") || "";

if (!BUZZHEAVIER_BZID || !BUZZHEAVIER_PARENT_ID) {
  throw new Error(
    "缺少 BUZZHEAVIER_BZID 或 BUZZHEAVIER_PARENT_ID 环境变量",
  );
}

// Encrypted image storage.
const IMAGE_DIR = "./data/webp";
const MAX_IMAGE_PLAINTEXT_SIZE = 512 * 1024;
const MAX_IMAGE_CIPHERTEXT_SIZE = MAX_IMAGE_PLAINTEXT_SIZE + 16;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// SurrealDB connection settings.
// Do not hard-code the database password in this file.
const DB_URL = (Deno.env.get("DB_URL") || "http://127.0.0.1:8010").replace(/\/+$/, "");
const DB_USER = Deno.env.get("DB_USER") || "root";
const DB_PASSWORD = Deno.env.get("DB_PASSWORD");
const DB_NAMESPACE = Deno.env.get("DB_NAMESPACE") || "encrypted_chat";
const DB_DATABASE = Deno.env.get("DB_DATABASE") || "chat";

if (!DB_PASSWORD) {
  throw new Error("缺少 DB_PASSWORD 环境变量；请设置 SurrealDB 登录密码");
}

type Exchange = {
  ciphertext: string;
  salt: string;
  iv: string;
  expiresAt: number;
  reads: number;
};

type Message = {
  id: string;
  keyUUID: string;

  type?: "text" | "webp" | "file";

  // Text
  ciphertext?: string;
  iv?: string;

  // Image / file
  uuid?: string;
  fileId?: string;
  size?: number;

  // Large file encryption metadata
  salt?: string;
  noncePrefix?: string;
  metadataCiphertext?: string;
  chunkSize?: number;
  chunkCount?: number;
  ciphertextSize?: number;

  createdAt: number;
  expiresAt: number;
};

type MessageCursor = {
  createdAt: number;
  id: string;
};

function makeMessageCursor(message: any): MessageCursor {
  const createdAt = message?.createdAt;
  const rawId = String(message?.id ?? "");

  if (
    typeof createdAt !== "number" ||
    !Number.isSafeInteger(createdAt) ||
    createdAt < 0
  ) {
    throw new Error(
      `消息 createdAt 无效：${String(createdAt)}`
    );
  }

  // SurrealDB 的字符串记录 ID 可能带反引号。
  // 提取其中真正的 UUID，作为客户端游标。
  const match = rawId.match(
    /^messages:`?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})`?$/i
  );

  if (!match) {
    throw new Error(`消息 id 无效：${rawId}`);
  }

  return {
    createdAt,
    id: match[1],
  };
}

function validMessageCursor(value: any): value is MessageCursor {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof value.createdAt === "number" &&
    Number.isSafeInteger(value.createdAt) &&
    value.createdAt >= 0 &&
    validUUID(value.id)
  );
}

type DbScope = {
  namespace?: string;
  database?: string;
} | null;

const ROOT_SCOPE: DbScope = null;
const NAMESPACE_SCOPE: DbScope = { namespace: DB_NAMESPACE };
const APP_SCOPE: DbScope = {
  namespace: DB_NAMESPACE,
  database: DB_DATABASE,
};

function base64Utf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

const DB_AUTH = `Basic ${base64Utf8(`${DB_USER}:${DB_PASSWORD}`)}`;

/**
 * Execute parameterised SurrealQL through the local HTTP /sql endpoint.
 * SurrealDB's /sql endpoint accepts query parameters as URL parameters;
 * values are bound by the database and are not concatenated into SQL text.
 */
async function surrealQuery(
  sql: string,
  params: Record<string, string | number> = {},
  scope: DbScope = APP_SCOPE,
): Promise<unknown[]> {
  const url = new URL(`${DB_URL}/sql`);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, String(value));
  }

  const headers = new Headers({
    "Authorization": DB_AUTH,
    "Accept": "application/json",
    "Content-Type": "text/plain; charset=utf-8",
  });

  if (scope?.namespace) headers.set("Surreal-NS", scope.namespace);
  if (scope?.database) headers.set("Surreal-DB", scope.database);

  const response = await fetch(url, {
    method: "POST",
    headers,
    body: sql,
    signal: AbortSignal.timeout(15_000),
  });

  const responseText = await response.text();
  let payload: unknown;
  try {
    payload = JSON.parse(responseText);
  } catch {
    throw new Error(
      `SurrealDB 返回了非 JSON 响应（HTTP ${response.status}）：${responseText.slice(0, 300)}`,
    );
  }

  if (!response.ok) {
    const err = payload && typeof payload === "object"
      ? payload as Record<string, unknown>
      : {};

    console.error(
      "SurrealDB HTTP Error:",
      JSON.stringify(payload, null, 2),
    );

    console.error(
      "Failed SurrealQL:",
      sql,
    );

    const detail = [
      err.information,
      err.description,
      err.details,
      err.message,
    ]
      .filter(value => value !== undefined && value !== null)
      .map(String)
      .join("\n");

    throw new Error(
      `SurrealDB HTTP ${response.status}:\n${detail || response.statusText}`,
    );
  }

  if (!Array.isArray(payload)) {
    throw new Error("SurrealDB SQL 响应结构无效");
  }

  const failed = payload.find((item) =>
    item && typeof item === "object" &&
    (item as Record<string, unknown>).status === "ERR"
  ) as Record<string, unknown> | undefined;

  if (failed) {
    throw new Error(
      `SurrealQL 执行失败：${String(failed.detail ?? failed.result ?? "未知数据库错误")}`,
    );
  }

  return payload.map((item) =>
    item && typeof item === "object"
      ? (item as Record<string, unknown>).result
      : undefined
  );
}

async function initializeDatabase(): Promise<void> {
  // SurrealDB may still be starting when this process launches. Retry the
  // first administrative query briefly rather than failing immediately.
  let lastError: unknown;
  let connected = false;

  for (let attempt = 1; attempt <= 20; attempt++) {
    try {
      await surrealQuery(
        `DEFINE NAMESPACE IF NOT EXISTS ${DB_NAMESPACE};`,
        {},
        ROOT_SCOPE,
      );
      connected = true;
      break;
    } catch (error) {
      lastError = error;
      if (attempt < 20) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  }

  if (!connected) {
    throw new Error(
      `无法连接 SurrealDB（${DB_URL}）。请检查数据库进程、端口和 DB_PASSWORD。原因：${String(lastError)}`,
    );
  }

  await surrealQuery(
    `DEFINE DATABASE IF NOT EXISTS ${DB_DATABASE};`,
    {},
    NAMESPACE_SCOPE,
  );

  await surrealQuery(
    `
      DEFINE TABLE IF NOT EXISTS exchanges SCHEMALESS;
      DEFINE TABLE IF NOT EXISTS messages SCHEMALESS;
      DEFINE INDEX IF NOT EXISTS messages_key_created
        ON TABLE messages FIELDS keyUUID, createdAt;
      DEFINE INDEX IF NOT EXISTS messages_expires
        ON TABLE messages FIELDS expiresAt;
      DEFINE INDEX IF NOT EXISTS messages_image_uuid
        ON TABLE messages FIELDS uuid;
      DEFINE INDEX IF NOT EXISTS messages_uuid
        ON TABLE messages FIELDS uuid;
      DEFINE INDEX IF NOT EXISTS exchanges_expires
        ON TABLE exchanges FIELDS expiresAt;
    `,
    {},
    APP_SCOPE,
  );
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function error(message: string, status = 400): Response {
  return json({ error: message }, status);
}

async function readJSON(req: Request): Promise<any> {
  const length = Number(req.headers.get("content-length") || 0);
  if (Number.isFinite(length) && length > MAX_BODY_SIZE) {
    throw new Error("请求体过大");
  }

  const text = await req.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_SIZE) {
    throw new Error("请求体过大");
  }

  return JSON.parse(text);
}

function validHours(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) >= 1 &&
    Number(value) <= 168;
}

function validString(value: unknown, max = 50000): value is string {
  return typeof value === "string" && value.length > 0 &&
    value.length <= max;
}

function validCode(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{4}$/.test(value);
}

function validUUID(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function validIV(value: string | null): value is string {
  if (!value || value.length > 100) return false;

  try {
    return atob(value).length === 12;
  } catch {
    return false;
  }
}

function validBuzzFileId(value: unknown): value is string {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 200 &&
    !/[\/\\?#\r\n]/.test(value);
}

function validBase64(
  value: unknown,
  minBytes: number,
  maxBytes: number,
): value is string {
  if (typeof value !== "string" || value.length > maxBytes * 2) {
    return false;
  }

  try {
    const length = atob(value).length;
    return length >= minBytes && length <= maxBytes;
  } catch {
    return false;
  }
}

type BuzzTLSConnection =
  Awaited<ReturnType<typeof Deno.connectTls>>;

// Write all bytes, handling partial socket writes.
async function writeAll(
  conn: BuzzTLSConnection,
  data: Uint8Array,
): Promise<void> {
  let offset = 0;

  while (offset < data.byteLength) {
    const written = await conn.write(data.subarray(offset));

    if (written <= 0) {
      throw new Error("BuzzHeavier TLS 写入失败");
    }

    offset += written;
  }
}

// Establish a raw HTTPS PUT request with an explicit Content-Length.
async function openBuzzUpload(
  filename: string,
  contentLength: number,
): Promise<BuzzTLSConnection> {
  const conn = await Deno.connectTls({
    hostname: "w.buzzheavier.com",
    port: 443,
    alpnProtocols: ["http/1.1"],
  });

  try {
    const path =
      `/${encodeURIComponent(BUZZHEAVIER_PARENT_ID)}` +
      `/${encodeURIComponent(filename)}`;

    const request = [
      `PUT ${path} HTTP/1.1`,
      "Host: w.buzzheavier.com",
      `Authorization: Bearer ${BUZZHEAVIER_BZID}`,
      "Content-Type: application/octet-stream",
      `Content-Length: ${contentLength}`,
      "Accept: application/json",
      "Connection: close",
      "",
      "",
    ].join("\r\n");

    await writeAll(
      conn,
      new TextEncoder().encode(request),
    );

    return conn;
  } catch (e) {
    conn.close();
    throw e;
  }
}

// Read the small HTTP response after the complete file has been sent.
async function readBuzzUploadResponse(
  conn: BuzzTLSConnection,
): Promise<{ status: number; body: string }> {
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const buffer = new Uint8Array(8192);
    const n = await conn.read(buffer);

    if (n === null) break;

    if (n === 0) continue;

    total += n;

    // An upload receipt should never need more than 1 MiB.
    if (total > 1024 * 1024) {
      throw new Error("BuzzHeavier 响应异常：超过 1 MiB");
    }

    chunks.push(buffer.subarray(0, n).slice());
  }

  const raw = new Uint8Array(total);
  let offset = 0;

  for (const chunk of chunks) {
    raw.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const separator = "\r\n\r\n";
  const separatorBytes = new TextEncoder().encode(separator);

  let headerEnd = -1;

  for (let i = 0; i <= raw.length - 4; i++) {
    if (
      raw[i] === separatorBytes[0] &&
      raw[i + 1] === separatorBytes[1] &&
      raw[i + 2] === separatorBytes[2] &&
      raw[i + 3] === separatorBytes[3]
    ) {
      headerEnd = i;
      break;
    }
  }

  if (headerEnd < 0) {
    throw new Error("BuzzHeavier HTTP 响应头无效");
  }

  const header = new TextDecoder().decode(
    raw.subarray(0, headerEnd),
  );

  const match = header.match(/^HTTP\/1\.[01]\s+(\d{3})/);

  if (!match) {
    throw new Error("无法解析 BuzzHeavier HTTP 状态码");
  }

  const body = new TextDecoder().decode(
    raw.subarray(headerEnd + 4),
  );

  return {
    status: Number(match[1]),
    body,
  };
}

async function buzzFindFileId(filename: string): Promise<string> {
  const response = await fetch(
    `https://buzzheavier.com/api/fs/${encodeURIComponent(BUZZHEAVIER_PARENT_ID)}`,
    {
      headers: {
        Authorization: `Bearer ${BUZZHEAVIER_BZID}`,
        Accept: "application/json",
      },
      redirect: "error",
    },
  );

  if (!response.ok) {
    throw new Error(`BuzzHeavier 目录查询失败：HTTP ${response.status}`);
  }

  const data = await response.json();
  const children = data?.data?.children;

  if (!Array.isArray(children)) {
    throw new Error("BuzzHeavier 目录响应结构无效");
  }

  const item = children.find(
    (entry: Record<string, unknown>) => entry.name === filename,
  );

  if (!item || !validBuzzFileId(item.id)) {
    throw new Error(`BuzzHeavier 中找不到上传文件：${filename}`);
  }

  return item.id;
}

async function buzzDownloadResponse(
  fileId: string,
): Promise<Response> {
  if (!validBuzzFileId(fileId)) {
    throw new Error("BuzzHeavier fileId 无效");
  }

  let current = new URL(
    `https://ts.buzzheavier.com/d/${encodeURIComponent(fileId)}`,
  );

  // Never forward account credentials to a different origin.
  let allowAuthorization = true;

  for (let hop = 0; hop < 6; hop++) {
    const headers = new Headers({
      Accept: "application/octet-stream",
    });

    if (allowAuthorization) {
      headers.set(
        "Authorization",
        `Bearer ${BUZZHEAVIER_BZID}`,
      );
    }

    const response = await fetch(current, {
      headers,
      redirect: "manual",
    });

    const isRedirect = [
      301, 302, 303, 307, 308,
    ].includes(response.status);

    if (!isRedirect) {
      return response;
    }

    const location = response.headers.get("location");

    await response.body?.cancel();

    if (!location) {
      throw new Error("BuzzHeavier 重定向缺少 Location");
    }

    const next = new URL(location, current);

    if (
      next.protocol !== "https:" ||
      next.username ||
      next.password
    ) {
      throw new Error("BuzzHeavier 返回了不安全的下载地址");
    }

    if (next.origin !== current.origin) {
      allowAuthorization = false;
    }

    current = next;
  }

  throw new Error("BuzzHeavier 重定向次数过多");
}

async function readBinary(
  req: Request,
  maxBytes = MAX_IMAGE_CIPHERTEXT_SIZE,
): Promise<Uint8Array> {
  const rawLength = req.headers.get("content-length");

  if (rawLength !== null) {
    const length = Number(rawLength);

    if (!Number.isSafeInteger(length) || length < 0) {
      throw new Error("请求体长度无效");
    }

    if (length > maxBytes) {
      throw new Error("图片过大");
    }
  }

  if (!req.body) {
    throw new Error("图片内容为空");
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) break;

      total += value.byteLength;

      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("图片过大");
      }

      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (total === 0) {
    throw new Error("图片内容为空");
  }

  const result = new Uint8Array(total);
  let offset = 0;

  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return result;
}

async function hashCode(code: string): Promise<string> {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(code),
  );
  return Array.from(new Uint8Array(bytes))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// Simple in-process rate limiting. It resets when the Deno process restarts.
const attempts = new Map<string, { count: number; until: number }>();

function rateLimited(key: string, limit = 30): boolean {
  const now = Date.now();
  let entry = attempts.get(key);

  if (!entry || entry.until <= now) {
    entry = { count: 0, until: now + 60_000 };
    attempts.set(key, entry);
  }

  entry.count++;
  return entry.count > limit;
}

function clientIP(req: Request): string {
  // This header must be overwritten by a trusted reverse proxy.
  return req.headers.get("x-real-ip") || "unknown";
}

// Expired records are removed at startup and at most once per minute while
// requests are arriving. API reads also filter expired records immediately.
let lastCleanupAt = 0;
let cleanupInFlight: Promise<void> | null = null;

async function cleanupExpiredRecords(): Promise<void> {
  const now = Date.now();

  // 先获取已过期图片的 UUID。
  const imageResults = await surrealQuery(
    `
      SELECT uuid FROM messages
      WHERE type = "webp"
      AND expiresAt <= <int> $now;
    `,
    { now },
    APP_SCOPE,
  );

  const images = Array.isArray(imageResults[0])
    ? imageResults[0] as Array<{ uuid?: string }>
    : [];

  // 删除图片文件。
  for (const image of images) {
    if (!validUUID(image.uuid)) {
      throw new Error("过期图片记录中的 UUID 无效");
    }

    try {
      await Deno.remove(`${IMAGE_DIR}/${image.uuid}`);
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) {
        throw e;
      }
    }
  }

  // 文件删除完成后，再删除数据库记录。
  await surrealQuery(
    `
      DELETE exchanges WHERE expiresAt <= <int> $now OR reads >= 10;
      DELETE messages WHERE expiresAt <= <int> $now;
    `,
    { now },
    APP_SCOPE,
  );
}

async function cleanupOrphanImageFiles(): Promise<void> {
  const results = await surrealQuery(
    `SELECT uuid FROM messages WHERE type = "webp";`,
    {},
    APP_SCOPE,
  );

  const rows = Array.isArray(results[0])
    ? results[0] as Array<{ uuid?: string }>
    : [];

  const referenced = new Set<string>();

  for (const row of rows) {
    if (validUUID(row.uuid)) {
      referenced.add(row.uuid);
    }
  }

  // Only remove UUID-named files not referenced by the database.
  for await (const entry of Deno.readDir(IMAGE_DIR)) {
    if (!entry.isFile || !validUUID(entry.name)) {
      continue;
    }

    if (referenced.has(entry.name)) {
      continue;
    }

    await Deno.remove(`${IMAGE_DIR}/${entry.name}`);
  }
}

async function maybeCleanup(): Promise<void> {
  if (cleanupInFlight) return;
  if (Date.now() - lastCleanupAt < 60_000) return;

  lastCleanupAt = Date.now();
  cleanupInFlight = cleanupExpiredRecords()
    .catch((error) => {
      console.error("SurrealDB 过期数据清理失败：", error);
      // Allow a retry on the next request instead of waiting another minute.
      lastCleanupAt = 0;
    })
    .finally(() => {
      cleanupInFlight = null;
    });

  await cleanupInFlight;
}

const HTML_FILE = "./public/index.html";
const CSS_FILE = "./public/style.min.css";
const JS_FILE = "./public/client.min.js";

const [html, css, clientJs] = await Promise.all([
  Deno.readTextFile(HTML_FILE),
  Deno.readTextFile(CSS_FILE),
  Deno.readTextFile(JS_FILE),
]);

await Deno.mkdir(IMAGE_DIR, { recursive: true });

await initializeDatabase();
await cleanupExpiredRecords();
await cleanupOrphanImageFiles();

lastCleanupAt = Date.now();

console.log(
  `SurrealDB connected: ${DB_URL} / ${DB_NAMESPACE} / ${DB_DATABASE}`,
);

function upgradeFileUpload(req: Request): Response {

  const { socket, response } = Deno.upgradeWebSocket(
    req,
    { idleTimeout: 0 },
  );

  // fileTransferBusy = true;
  socket.binaryType = "arraybuffer";

  let released = false;
  let completed = false;
  let started = false;

  let buzzConn: BuzzTLSConnection | null = null;

  let receivedBytes = 0;
  let receivedChunks = 0;
  let pendingChunks = 0;

  type UploadInfo = {
    uuid: string;
    keyUUID: string;
    hours: number;
    fileSize: number;
    chunkCount: number;
    ciphertextSize: number;
    salt: string;
    noncePrefix: string;
    metadataCiphertext: string;
  };

  let info: UploadInfo | null = null;

  function send(data: unknown): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(data));
    }
  }

  function fail(reason: unknown): void {
    if (completed) return;

    completed = true;

    const message = reason instanceof Error
      ? reason.message
      : String(reason);

    console.error("大文件上传失败：", message);

    if (buzzConn) {
      try {
        buzzConn.close();
      } catch {
        // Already closed.
      }

      buzzConn = null;
    }

    send({
      type: "error",
      error: message,
    });

    try {
      socket.close(1011, "Upload failed");
    } catch {
      // Socket may already be closed.
    }
  }

  async function startUpload(raw: string): Promise<void> {
    if (started) {
      throw new Error("上传已经开始");
    }

    started = true;

    const value = JSON.parse(raw) as Record<string, unknown>;

    const uuid = value.uuid;
    const keyUUID = value.keyUUID;
    const hours = value.expiresInHours;
    const fileSize = value.fileSize;
    const chunkSize = value.chunkSize;
    const chunkCount = value.chunkCount;
    const ciphertextSize = value.ciphertextSize;
    const salt = value.salt;
    const noncePrefix = value.noncePrefix;
    const metadataCiphertext = value.metadataCiphertext;

    if (
      !validUUID(uuid) ||
      !validString(keyUUID, 100) ||
      !validHours(hours) ||
      typeof fileSize !== "number" ||
      !Number.isSafeInteger(fileSize) ||
      fileSize < 0 ||
      chunkSize !== FILE_CHUNK_SIZE ||
      typeof chunkCount !== "number" ||
      !Number.isSafeInteger(chunkCount) ||
      chunkCount < 0 ||
      chunkCount > 0xffffffff ||
      !validBase64(salt, 16, 16) ||
      !validBase64(noncePrefix, 8, 8) ||
      !validBase64(metadataCiphertext, 16, 16384)
    ) {
      throw new Error("文件上传参数无效");
    }

    const expectedChunks = Math.ceil(fileSize / FILE_CHUNK_SIZE);
    const expectedCipherSize = fileSize + expectedChunks * 16;

    if (
      chunkCount !== expectedChunks ||
      !Number.isSafeInteger(expectedCipherSize) ||
      ciphertextSize !== expectedCipherSize
    ) {
      throw new Error("文件分块信息或密文长度不匹配");
    }

    info = {
      uuid,
      keyUUID,
      hours,
      fileSize,
      chunkCount,
      ciphertextSize: expectedCipherSize,
      salt,
      noncePrefix,
      metadataCiphertext,
    };

    // Reject duplicate UUID before uploading.
    const existingResults = await surrealQuery(
      `SELECT uuid FROM messages WHERE uuid = $uuid LIMIT 1;`,
      { uuid },
      APP_SCOPE,
    );

    const existingRows = Array.isArray(existingResults[0])
      ? existingResults[0]
      : [];

    if (existingRows.length > 0) {
      throw new Error("文件 UUID 已存在");
    }

    // Establish HTTPS connection with an explicit Content-Length.
    const filename = `${uuid}.enc`;

    buzzConn = await openBuzzUpload(
      filename,
      expectedCipherSize,
    );

    send({ type: "ready" });
  }

  async function acceptChunk(data: unknown): Promise<void> {
    if (!info || !buzzConn || completed) {
      throw new Error("上传尚未准备好");
    }

    if (!(data instanceof ArrayBuffer)) {
      throw new Error("不支持的文件数据格式");
    }

    if (receivedChunks >= info.chunkCount) {
      throw new Error("收到多余的数据块");
    }

    const bytes = new Uint8Array(data);

    const plainLength = Math.min(
      FILE_CHUNK_SIZE,
      info.fileSize - receivedChunks * FILE_CHUNK_SIZE,
    );

    const expectedLength = plainLength + 16;

    if (bytes.byteLength !== expectedLength) {
      throw new Error("文件数据块长度不正确");
    }

    // Write the encrypted chunk directly into the TLS socket.
    await writeAll(buzzConn, bytes);

    receivedBytes += bytes.byteLength;

    const acknowledgedIndex = receivedChunks;
    receivedChunks++;

    send({
      type: "ack",
      index: acknowledgedIndex,
      receivedBytes,
    });
  }

  async function finishUpload(): Promise<void> {
    if (!info || !buzzConn || completed) {
      throw new Error("上传状态无效");
    }

    if (
      receivedChunks !== info.chunkCount ||
      receivedBytes !== info.ciphertextSize
    ) {
      throw new Error("文件未完整上传");
    }

    // The exact Content-Length has now been transmitted.
    const conn = buzzConn;

    const uploadResponse = await readBuzzUploadResponse(conn);

    conn.close();
    buzzConn = null;

    if (
      uploadResponse.status < 200 ||
      uploadResponse.status >= 300
    ) {
      throw new Error(
        `BuzzHeavier 上传失败：HTTP ${uploadResponse.status} ${uploadResponse.body.slice(0, 300)}`,
      );
    }

    // Reuse the already tested Python directory lookup method.
    const filename = `${info.uuid}.enc`;
    const fileId = await buzzFindFileId(filename);

    const id = crypto.randomUUID();
    const now = Date.now();
    const expiresAt =
      now + info.hours * 60 * 60 * 1000;

    // Save metadata only. The binary remains on BuzzHeavier.
    await surrealQuery(
      `
        CREATE type::record("messages", $id) CONTENT {
          keyUUID: $keyUUID,
          type: "file",
          uuid: $uuid,
          fileId: $fileId,
          salt: $salt,
          noncePrefix: $noncePrefix,
          metadataCiphertext: $metadataCiphertext,
          chunkSize: <int> $chunkSize,
          chunkCount: <int> $chunkCount,
          ciphertextSize: <int> $ciphertextSize,
          createdAt: <int> $createdAt,
          expiresAt: <int> $expiresAt
        };
      `,
      {
        id,
        keyUUID: info.keyUUID,
        uuid: info.uuid,
        fileId,
        salt: info.salt,
        noncePrefix: info.noncePrefix,
        metadataCiphertext: info.metadataCiphertext,
        chunkSize: FILE_CHUNK_SIZE,
        chunkCount: info.chunkCount,
        ciphertextSize: info.ciphertextSize,
        createdAt: now,
        expiresAt,
      },
      APP_SCOPE,
    );

    completed = true;

    send({
      type: "complete",
      id,
      uuid: info.uuid,
      expiresAt,
    });

    socket.close(1000, "Upload complete");
  }

  async function handleMessage(data: unknown): Promise<void> {
    if (typeof data === "string") {
      const message = JSON.parse(data);

      if (!started && message.type === "start") {
        await startUpload(data);
        return;
      }

      if (started && message.type === "finish") {
        await finishUpload();
        return;
      }

      throw new Error("未知的文件上传控制消息");
    }

    await acceptChunk(data);
  }

  let messageChain: Promise<void> = Promise.resolve();

  socket.onmessage = (event) => {
    const isBinary = typeof event.data !== "string";

    // Count incoming chunks before they enter the processing queue.
    if (isBinary) {
      pendingChunks++;

      if (pendingChunks > FILE_WINDOW_SIZE) {
        fail(new Error("客户端超过允许的在途分块窗口"));
        return;
      }
    }

    messageChain = messageChain
      .then(() => handleMessage(event.data))
      .then(() => {
        if (isBinary) {
          pendingChunks--;
        }
      })
      .catch((e) => fail(e));
  };

  socket.onclose = () => {
    if (!completed) {
      fail(new Error("客户端中断了文件上传"));
    }
  };

  socket.onerror = () => {
    fail(new Error("文件上传 WebSocket 发生错误"));
  };

  return response;
}

Deno.serve({ port: PORT }, async (req) => {
  const url = new URL(req.url);
  const path = url.pathname;
  const ip = clientIP(req);

  try {
    await maybeCleanup();

    if (path.startsWith("/api/") && rateLimited(ip, 120)) {
      return error("请求过于频繁", 429);
    }

    if (req.method === "GET" && path === "/") {
      return new Response(html, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy":
            "default-src 'self'; img-src 'self' blob:; " +
            "script-src 'self' 'unsafe-inline'; " +
            "style-src 'self' 'unsafe-inline'; connect-src 'self'; " +
            "object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        },
      });
    }

    // WebSocket streaming file upload.
    if (req.method === "GET" && path === "/api/files/upload") {
      if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return error("该接口需要 WebSocket", 426);
      }

      if (rateLimited("file-upload:" + ip, 3)) {
        return error("文件上传请求过于频繁", 429);
      }

      return upgradeFileUpload(req);
    }

    // Create a credential exchange record.
    if (req.method === "POST" && path === "/api/exchanges") {
      const body = await readJSON(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return error("请求格式无效");
      }

      if (
        !validCode(body.code) ||
        !validString(body.ciphertext, 10000) ||
        !validString(body.salt, 100) ||
        !validString(body.iv, 100)
      ) {
        return error("参数无效");
      }

      const codeHash = await hashCode(body.code);
      const now = Date.now();
      const existingResults = await surrealQuery(
        `SELECT * FROM type::record("exchanges", $hash) LIMIT 1;`,
        { hash: codeHash },
      );
      const existingRows = Array.isArray(existingResults[0])
        ? existingResults[0] as Exchange[]
        : [];
      const existing = existingRows[0];

      if (existing && Number(existing.expiresAt) > now &&
        Number(existing.reads) < 10) {
        return error("该短码已存在，请重新生成", 409);
      }

      await surrealQuery(
        `
          UPSERT type::record("exchanges", $hash) CONTENT {
            ciphertext: $ciphertext,
            salt: $salt,
            iv: $iv,
            expiresAt: <int> $expiresAt,
            reads: 0
          };
        `,
        {
          hash: codeHash,
          ciphertext: body.ciphertext,
          salt: body.salt,
          iv: body.iv,
          expiresAt: now + 24 * 60 * 60 * 1000,
        },
      );

      return json({ ok: true, expiresInHours: 24 });
    }

    // Claim a credential by its short code. The UPDATE is atomic, so
    // concurrent claims cannot overwrite each other's read counter.
    if (req.method === "GET" && path === "/api/exchanges") {
      const code = url.searchParams.get("code") || "";
      if (!validCode(code)) return error("短码无效", 400);

      const codeHash = await hashCode(code);
      if (rateLimited("exchange:" + ip, 5)) {
        return error("短码操作次数过多，请稍后再试", 429);
      }

      const results = await surrealQuery(
        `
          UPDATE type::record("exchanges", $hash)
          SET reads += 1
          WHERE expiresAt > <int> $now AND reads < 10
          RETURN AFTER;
        `,
        { hash: codeHash, now: Date.now() },
      );
      const rows = Array.isArray(results[0]) ? results[0] as Exchange[] : [];
      const record = rows[0];

      if (!record) {
        return error("短码不存在、已过期或领取次数已达上限", 404);
      }

      return json({
        ciphertext: record.ciphertext,
        salt: record.salt,
        iv: record.iv,
        expiresAt: record.expiresAt,
      });
    }

    // Upload an encrypted image.
    if (req.method === "POST" && path === "/api/images") {
      if (rateLimited("image-upload:" + ip, 10)) {
        return error("图片上传过于频繁", 429);
      }

      const imageUUID = req.headers.get("x-image-uuid") || "";
      const keyUUID = req.headers.get("x-key-uuid") || "";
      const iv = req.headers.get("x-image-iv");
      const hours = Number(req.headers.get("x-expires-in-hours"));

      if (
        !validUUID(imageUUID) ||
        !validString(keyUUID, 100) ||
        !validIV(iv) ||
        !validHours(hours)
      ) {
        return error("图片上传参数无效");
      }

      if (
        !req.headers.get("content-type")
          ?.toLowerCase()
          .startsWith("application/octet-stream")
      ) {
        return error("图片必须使用二进制请求体上传");
      }

      const ciphertext = await readBinary(req);

      // 不允许 UUID 重复。
      const existingResults = await surrealQuery(
        `SELECT uuid FROM messages WHERE uuid = $uuid LIMIT 1;`,
        { uuid: imageUUID },
      );

      const existingRows = Array.isArray(existingResults[0])
        ? existingResults[0]
        : [];

      if (existingRows.length > 0) {
        return error("图片 UUID 已存在", 409);
      }

      const now = Date.now();
      const id = crypto.randomUUID();

      const expiresAt = now + hours * 60 * 60 * 1000;
      const filePath = `${IMAGE_DIR}/${imageUUID}`;

      let fileCreated = false;

      try {
        // createNew 防止覆盖已有图片。
        await Deno.writeFile(filePath, ciphertext, {
          createNew: true,
        });

        fileCreated = true;

        await surrealQuery(
          `
            CREATE type::record("messages", $id) CONTENT {
              keyUUID: $keyUUID,
              type: "webp",
              uuid: $uuid,
              iv: $iv,
              size: <int> $size,
              createdAt: <int> $createdAt,
              expiresAt: <int> $expiresAt
            };
          `,
          {
            id,
            keyUUID,
            uuid: imageUUID,
            iv,
            size: ciphertext.byteLength,
            createdAt: now,
            expiresAt,
          },
        );
      } catch (e) {
        // 数据库写入失败时，回滚刚刚创建的文件。
        if (fileCreated) {
          try {
            await Deno.remove(filePath);
          } catch (cleanupError) {
            console.error("图片回滚删除失败：", cleanupError);
          }
        }

        if (e instanceof Deno.errors.AlreadyExists) {
          return error("图片 UUID 已存在", 409);
        }

        throw e;
      }

      return json({
        ok: true,
        id,
        uuid: imageUUID,
        size: ciphertext.byteLength,
        expiresAt,
      });
    }

    // Publish a message. The server only receives client-encrypted ciphertext.
    if (req.method === "POST" && path === "/api/messages") {
      const body = await readJSON(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return error("请求格式无效");
      }

      if (
        typeof body.keyUUID !== "string" ||
        body.keyUUID.length > 100 ||
        !validString(body.ciphertext, 120000) ||
        !validString(body.iv, 100) ||
        !validHours(body.expiresInHours)
      ) {
        return error("参数无效");
      }

      const id = crypto.randomUUID();
      const now = Date.now();
      const expiresAt = now + Math.min(
        body.expiresInHours * 60 * 60 * 1000,
        MAX_MESSAGE_TTL,
      );

      await surrealQuery(
        `
          CREATE type::record("messages", $id) CONTENT {
            keyUUID: $keyUUID,
            type: "text",
            ciphertext: $ciphertext,
            iv: $iv,
            createdAt: <int> $createdAt,
            expiresAt: <int> $expiresAt
          };
        `,
        {
          id,
          keyUUID: body.keyUUID,
          ciphertext: body.ciphertext,
          iv: body.iv,
          createdAt: now,
          expiresAt,
        },
      );

      return json({ ok: true, id, expiresAt });
    }

    // Download encrypted file from BuzzHeavier.
    if (req.method === "GET" && path.startsWith("/api/files/")) {
      const uuid = path.slice("/api/files/".length);

      if (!validUUID(uuid)) {
        return error("文件 UUID 无效", 400);
      }

      const results = await surrealQuery(
        `
          SELECT fileId, ciphertextSize
          FROM messages
          WHERE type = "file"
          AND uuid = $uuid
          AND expiresAt > <int> $now
          LIMIT 1;
        `,
        {
          uuid,
          now: Date.now(),
        },
        APP_SCOPE,
      );

      const rows = Array.isArray(results[0])
        ? results[0] as Array<{
            fileId?: string;
            ciphertextSize?: number;
          }>
        : [];

      const record = rows[0];

      if (
        !record ||
        !validBuzzFileId(record.fileId) ||
        !Number.isSafeInteger(record.ciphertextSize) ||
        Number(record.ciphertextSize) < 0
      ) {
        return error("文件不存在或已过期", 404);
      }

      try {
        const upstream = await buzzDownloadResponse(record.fileId);

        if (!upstream.ok) {
          const detail = await upstream.text();

          return error(
            `BuzzHeavier 下载失败：HTTP ${upstream.status} ${detail.slice(0, 200)}`,
            502,
          );
        }

        const contentType = upstream.headers
          .get("content-type")?.toLowerCase() || "";

        if (
          contentType.includes("text/html") ||
          contentType.includes("application/json")
        ) {
          await upstream.body?.cancel();
          return error("BuzzHeavier 返回的不是文件数据", 502);
        }

        if (!upstream.body) {
          return error("BuzzHeavier 返回空响应", 502);
        }

        const reader = upstream.body.getReader();

        // Forward the response stream without buffering it.
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const { done, value } = await reader.read();

              if (done) {
                controller.close();
                return;
              }

              controller.enqueue(value);
            } catch (e) {
              controller.error(e);
            }
          },

          async cancel(reason) {
            try {
              await reader.cancel(reason);
            } finally {
            }
          },
        });

        return new Response(stream, {
          headers: {
            "Content-Type": "application/octet-stream",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      } catch (e) {
        console.error("文件下载失败：", e);
        return error("远端文件暂时不可用", 502);
      }
    }

    // Download an encrypted image.
    if (req.method === "GET" && path.startsWith("/api/images/")) {
      const uuid = path.slice("/api/images/".length);

      if (!validUUID(uuid)) {
        return error("图片 UUID 无效", 400);
      }

      // 检查图片记录是否存在，以及是否已经过期。
      const results = await surrealQuery(
        `
          SELECT uuid FROM messages
          WHERE type = "webp"
          AND uuid = $uuid
          AND expiresAt > <int> $now
          LIMIT 1;
        `,
        {
          uuid,
          now: Date.now(),
        },
      );

      const rows = Array.isArray(results[0]) ? results[0] : [];

      if (rows.length === 0) {
        return error("图片不存在或已过期", 404);
      }

      try {
        const data = await Deno.readFile(`${IMAGE_DIR}/${uuid}`);

        if (data.byteLength > MAX_IMAGE_CIPHERTEXT_SIZE) {
          return error("图片文件大小异常", 500);
        }

        return new Response(data, {
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(data.byteLength),
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      } catch (e) {
        if (e instanceof Deno.errors.NotFound) {
          return error("图片文件不存在", 404);
        }

        throw e;
      }
    }

    if (req.method === "POST" && path === "/api/messages/sync") {
      const body = await readJSON(req);

      // 1. 验证请求结构
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return error("请求格式无效");
      }

      // 2. 验证凭证 UUID 集合
      if (
        !Array.isArray(body.keyUUIDs) ||
        body.keyUUIDs.length === 0 ||
        !body.keyUUIDs.every(validUUID)
      ) {
        return error("Invalid keyUUIDs", 400);
      }

      const keyUUIDs = [...new Set<string>(body.keyUUIDs)];

      // 3. 验证同步模式
      const mode = body.mode;

      if (
        mode !== "latest" &&
        mode !== "older" &&
        mode !== "newer"
      ) {
        return error("Invalid sync mode", 400);
      }

      // 4. 验证游标
      const cursor = body.cursor;

      if (mode !== "latest" && !validMessageCursor(cursor)) {
        return error("Invalid cursor", 400);
      }

      // 5. 构建凭证查询条件
      //
      // 不直接传递 UUID 数组。
      // /sql 的 URL 查询参数只能传递字符串，
      // 因此使用多个独立的参数构建 OR 条件。
      //
      // 所有 UUID 已经通过 validUUID 校验，
      // 参数值仍然通过 surrealQuery 绑定，不拼接用户输入。

      const keyConditions = keyUUIDs
        .map((_, index) => `keyUUID = $keyUUID${index}`)
        .join(" OR ");

      const params: Record<string, string | number> = {
        now: Date.now(),
      };

      for (let i = 0; i < keyUUIDs.length; i++) {
        params[`keyUUID${i}`] = keyUUIDs[i];
      }

      // 6. 根据模式构建游标条件和排序
      let cursorCondition = "";
      let orderBy = "createdAt DESC, id DESC";

      if (mode === "older") {
        params.cursorCreatedAt = cursor.createdAt;
        params.cursorId = cursor.id;

        cursorCondition = `
          AND (
            createdAt < <int> $cursorCreatedAt
            OR (
              createdAt = <int> $cursorCreatedAt
              AND id < type::record("messages", $cursorId)
            )
          )
        `;

      } else if (mode === "newer") {
        params.cursorCreatedAt = cursor.createdAt;
        params.cursorId = cursor.id;

        cursorCondition = `
          AND (
            createdAt > <int> $cursorCreatedAt
            OR (
              createdAt = <int> $cursorCreatedAt
              AND id > type::record("messages", $cursorId)
            )
          )
        `;

        orderBy = "createdAt ASC, id ASC";
      }

      // 7. 执行查询
      //
      // createdAt 和 expiresAt 都是 Date.now() 毫秒整数。
      // 因此使用 <int> $now，而不是 time::now()。
      //
      // LIMIT 11：实际返回最多 10 条，
      // 额外一条用于判断是否还有下一页。

      const sql = `
        SELECT * FROM messages
        WHERE (${keyConditions})
          AND expiresAt > <int> $now
          ${cursorCondition}
        ORDER BY ${orderBy}
        LIMIT 11;
      `;

      const results = await surrealQuery(sql, params);

      // 8. 解包 SurrealDB SQL 响应
      //
      // surrealQuery 返回的是每条 SQL 语句的结果数组。
      // 第一条 SQL 的结果才是消息记录数组。

      const rows = Array.isArray(results[0])
        ? results[0] as Message[]
        : [];

      // 9. 判断是否还有下一页
      const hasMore = rows.length > MESSAGE_PAGE_SIZE;

      let messages = rows.slice(0, MESSAGE_PAGE_SIZE);

      // 10. latest 和 older 查询按照倒序获取，
      // 返回客户端之前反转为时间正序。
      if (mode !== "newer") {
        messages.reverse();
      }

      // 11. 生成本页的最早和最新游标
      const oldestCursor = messages.length > 0
        ? makeMessageCursor(messages[0])
        : null;

      const newestCursor = messages.length > 0
        ? makeMessageCursor(messages[messages.length - 1])
        : null;

      // 12. 返回统一结果
      return json({
        messages,

        hasMoreOlder:
          mode === "latest" || mode === "older"
            ? hasMore
            : false,

        hasMoreNewer:
          mode === "newer"
            ? hasMore
            : false,

        oldestCursor,
        newestCursor,
      });
    }

    // // Get all messages or messages belonging to a specific credential UUID.
    // if (req.method === "GET" && path === "/api/messages") {
    //   const uuid = url.searchParams.get("uuid");
    //   if (uuid !== null && (uuid.length > 100 || uuid.length === 0)) {
    //     return error("UUID 参数无效");
    //   }

    //   const params: Record<string, string | number> = { now: Date.now() };
    //   let filter = "";
    //   if (uuid !== null) {
    //     filter = "AND keyUUID = $uuid";
    //     params.uuid = uuid;
    //   }

    //   const results = await surrealQuery(
    //     `
    //       SELECT * FROM messages
    //       WHERE expiresAt > <int> $now ${filter}
    //       ORDER BY createdAt DESC
    //       LIMIT 500;
    //     `,
    //     params,
    //   );
    //   const messages = Array.isArray(results[0]) ? results[0] as Message[] : [];
    //   return json({ messages });
    // }

    // Serve static CSS.
    if (req.method === "GET" && path === "/style.min.css") {
      return new Response(css, {
        headers: {
          "Content-Type": "text/css; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    // Serve the bundled browser JavaScript.
    if (req.method === "GET" && path === "/client.min.js") {
      return new Response(clientJs, {
        headers: {
          "Content-Type": "text/javascript; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    return error("Not Found", 404);
  } catch (e) {
    console.error(e);
    if (e instanceof SyntaxError) {
      return error("JSON 格式错误");
    }

    if (
      e instanceof Error &&
      (e.message === "请求体过大" || e.message === "图片过大")
    ) {
      return error(e.message, 413);
    }

    if (
      e instanceof Error &&
      (e.message === "图片内容为空" || e.message === "请求体长度无效")
    ) {
      return error(e.message, 400);
    }
    return error("服务器内部错误", 500);
  }
});

console.log(`Encrypted Chat listening on port ${PORT}`);
