import { marked } from "npm:marked@18.1.2";
import DOMPurify from "npm:dompurify@3.4.17";

// 应用部署路径，不需要末尾斜杠
const BASE_PATH = "/chat";

function appPath(path) {
  return BASE_PATH + (path.startsWith("/") ? path : "/" + path);
}

const $ = id => {
  const element = document.getElementById(id);

  if (!element) {
    throw new Error(
      `HTML 元素不存在：#${id}，请检查 index.html 与 client.js 是否同步`
    );
  }

  return element;
};
const enc = new TextEncoder();
const dec = new TextDecoder();

// Current reply target. Only valid for the selected credential.
let activeReply = null;

function normalizeReplySnapshot(reply) {
  if (!reply || typeof reply !== "object") return null;

  if (
    typeof reply.targetId !== "string" ||
    !reply.targetId ||
    reply.targetId.length > 256
  ) {
    return null;
  }

  const allowedKinds = [
    "text",
    "markdown",
    "webp",
    "file"
  ];

  if (!allowedKinds.includes(reply.kind)) return null;

  if (typeof reply.preview !== "string") return null;

  return {
    targetId: reply.targetId,
    kind: reply.kind,
    preview: Array.from(reply.preview).slice(0, 120).join("")
  };
}

// Build a compact, plain-text preview for quoting.
function makeReplyPreview(content, type) {
  let value = String(content || "");

  if (type === "markdown") {
    value = value
      .replace(/```[\s\S]*?```/g, "[代码块]")
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "[图片]")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/^#{1,6}\s+/gm, "")
      .replace(/[`*_~>|]/g, "");
  }

  value = value.replace(/\s+/g, " ").trim();

  return Array.from(value).slice(0, 120).join("") ||
    (type === "markdown" ? "富文本消息" : "文本消息");
}

function makeReplySnapshot(message, kind, preview) {
  return normalizeReplySnapshot({
    targetId: String(message.id),
    kind,
    preview
  });
}

// Only quote messages belonging to the currently selected credential.
function setReplyTarget(message, kind, preview) {
  const selectedUUID = $("keys").value;

  if (!selectedUUID || String(message.keyUUID) !== selectedUUID) {
    say("请先切换到该消息所属的凭证，再进行回复");
    return;
  }

  const snapshot = makeReplySnapshot(message, kind, preview);

  if (!snapshot) {
    say("无法创建回复");
    return;
  }

  activeReply = {
    ...snapshot,
    keyUUID: selectedUUID
  };

  renderReplyComposer();

  $("composePanel").scrollIntoView({
    behavior: "smooth",
    block: "nearest"
  });

  $("content").focus();

  say("已选择回复目标");
}

function clearReply() {
  activeReply = null;
  renderReplyComposer();
}

function renderReplyComposer() {
  const panel = $("replyComposer");

  panel.hidden = !activeReply;

  if (!activeReply) return;

  const labels = {
    text: "纯文本",
    markdown: "富文本",
    webp: "图片",
    file: "文件"
  };

  $("replyComposerTitle").textContent =
    "回复 · " + labels[activeReply.kind];

  $("replyComposerPreview").textContent =
    activeReply.preview;
}

$("cancelReply").onclick = clearReply;


// Create the reply quote displayed inside an existing message.
function renderMessageReply(div, reply, beforeNode = null) {
  const snapshot = normalizeReplySnapshot(reply);

  if (!snapshot) return;

  const quote = document.createElement("button");

  quote.type = "button";
  quote.className = "msg-reply-quote";

  const labels = {
    text: "纯文本",
    markdown: "富文本",
    webp: "图片",
    file: "文件"
  };

  const label = document.createElement("span");
  label.className = "msg-reply-label";
  label.textContent = "回复 · " + labels[snapshot.kind];

  const preview = document.createElement("span");
  preview.className = "msg-reply-preview";
  preview.textContent = snapshot.preview;

  quote.append(label, preview);

  quote.addEventListener("click", () => {
    scrollToMessage(snapshot.targetId);
  });

  if (beforeNode) {
    div.insertBefore(quote, beforeNode);
  } else {
    div.append(quote);
  }
}


// Scroll to the original message if it is still displayed.
function scrollToMessage(targetId) {
  const target = Array.from(
    $("messages").querySelectorAll("[data-message-id]")
  ).find(element =>
    element.dataset.messageId === targetId
  );

  if (!target) {
    say("原消息不在当前消息列表中");
    return;
  }

  target.scrollIntoView({
    behavior: "smooth",
    block: "center"
  });

  target.classList.remove("msg-highlight");

  // Restart the highlight animation.
  void target.offsetWidth;

  target.classList.add("msg-highlight");

  setTimeout(() => {
    target.classList.remove("msg-highlight");
  }, 1800);
}

// Find the scrollable element that contains the message list.
function getMessagesScrollContainer() {
  for (
    let element = $("messages");
    element && element !== document.body;
    element = element.parentElement
  ) {
    const overflowY = getComputedStyle(element).overflowY;

    if (
      /(auto|scroll|overlay)/.test(overflowY) &&
      element.scrollHeight > element.clientHeight
    ) {
      return element;
    }
  }

  return document.scrollingElement || document.documentElement;
}

// Used when asynchronous image metadata adds a reply quote above an image.
function isMessagesNearBottom(threshold = 100) {
  const element = getMessagesScrollContainer();

  return (
    element.scrollHeight -
    element.clientHeight -
    element.scrollTop
  ) <= threshold;
}

// Scroll to the newest message after the list has been laid out.
function scrollMessagesToBottom() {
  requestAnimationFrame(() => {
    const lastMessage = $("messages").lastElementChild;

    if (!lastMessage) return;

    lastMessage.scrollIntoView({
      block: "end",
      inline: "nearest"
    });
  });
}


// Add a reply action to a message.
function appendReplyAction(div, message, kind, preview) {
  const button = document.createElement("button");

  button.type = "button";
  button.className = "msg-reply-action";
  button.textContent = "回复";

  button.addEventListener("click", () => {
    setReplyTarget(message, kind, preview);
  });

  div.append(button);
}

function appendCopyAction(meta, messageElement) {
  const btn = document.createElement("button");

  btn.type = "button";
  btn.className = "msg-copy primary";
  btn.textContent = "复制";

  btn.addEventListener("click", async () => {
    // Clone the message to avoid copying metadata and action buttons.
    const clone = messageElement.cloneNode(true);

    // Extract rendered text.
    const text = clone.querySelector("pre.msg-plain").innerText || clone.querySelector("div.msg-file-name").innerText || clone.querySelector("div.markdown-body").innerText || "";

    try {
      await navigator.clipboard.writeText(text);

      btn.textContent = "已复制";

      setTimeout(() => {
        btn.textContent = "复制";
      }, 1500);

    } catch (err) {
      console.error("Copy failed:", err);
      btn.textContent = "复制失败";

      setTimeout(() => {
        btn.textContent = "复制";
      }, 1500);
    }
  });

  meta.append(btn);
}

// Assign a File object to an existing file input.
function assignFileToInput(input, file) {
  const transfer = new DataTransfer();

  transfer.items.add(file);

  input.files = transfer.files;

  input.dispatchEvent(
    new Event("change", { bubbles: true })
  );
}


// Determine the upload route and select the file.
function handleIncomingFile(file, source = "drop") {
  if (!(file instanceof File)) {
    say("无法识别文件");
    return;
  }

  // An explicitly selected file mode always preserves the original file.
  const keepOriginal = composerFormat === "file";

  const isImage = file.type.toLowerCase().startsWith("image/");

  const mode = isImage && !keepOriginal
    ? "image"
    : "file";

  // Some clipboard images have no filename.
  let selectedFile = file;

  if (!selectedFile.name) {
    const extensions = {
      "image/png": "png",
      "image/jpeg": "jpg",
      "image/webp": "webp",
      "image/gif": "gif"
    };

    const extension = extensions[file.type] || "bin";

    selectedFile = new File(
      [file],
      `pasted-${Date.now()}.${extension}`,
      {
        type: file.type,
        lastModified: Date.now()
      }
    );
  }

  applyComposerFormat(mode);

  const input = mode === "image"
    ? $("imageFile")
    : $("fileInput");

  assignFileToInput(input, selectedFile);

  const label = mode === "image" ? "图片" : "文件";

  say(
    `已通过${source}选择${label}：` +
    selectedFile.name +
    "。请检查后点击发布按钮。"
  );
}

// Paste images and files into the composer.
$("composePanel").addEventListener("paste", event => {
  const clipboard = event.clipboardData;

  if (!clipboard) return;

  const files = Array.from(clipboard.items || [])
    .filter(item => item.kind === "file")
    .map(item => item.getAsFile())
    .filter(file => file instanceof File);

  // Ordinary text is handled by the existing editor.
  if (!files.length) return;

  event.preventDefault();

  if (files.length > 1) {
    say("一次只能粘贴一个文件，请分别操作");
    return;
  }

  handleIncomingFile(files[0], "粘贴");
});

// Drag-and-drop support for the composer.
const dropTarget = $("composePanel");

let fileDragDepth = 0;

function containsDraggedFiles(event) {
  return Array.from(
    event.dataTransfer?.types || []
  ).includes("Files");
}

dropTarget.addEventListener("dragenter", event => {
  if (!containsDraggedFiles(event)) return;

  event.preventDefault();

  fileDragDepth++;

  dropTarget.classList.add("file-drag-over");
});

dropTarget.addEventListener("dragover", event => {
  if (!containsDraggedFiles(event)) return;

  event.preventDefault();

  event.dataTransfer.dropEffect = "copy";
});

dropTarget.addEventListener("dragleave", event => {
  if (!containsDraggedFiles(event)) return;

  event.preventDefault();

  fileDragDepth = Math.max(0, fileDragDepth - 1);

  if (fileDragDepth === 0) {
    dropTarget.classList.remove("file-drag-over");
  }
});

dropTarget.addEventListener("drop", event => {
  if (!containsDraggedFiles(event)) return;

  event.preventDefault();

  fileDragDepth = 0;

  dropTarget.classList.remove("file-drag-over");

  const files = Array.from(
    event.dataTransfer.files || []
  );

  if (!files.length) return;

  if (files.length > 1) {
    say("目前一次只支持拖入一个文件");
    return;
  }

  handleIncomingFile(files[0], "拖拽");
});

function say(x) { $("status").textContent = String(x); }
function b64(buf) {
  return btoa(String.fromCharCode(...new Uint8Array(buf)));
}
function unb64(s) {
  return Uint8Array.from(atob(s), c => c.charCodeAt(0));
}
function randomBytes(n) {
  return crypto.getRandomValues(new Uint8Array(n));
}
function randomCode() {
  const a = new Uint32Array(1);
  // 拒绝采样，避免简单取模产生的偏差。
  const max = Math.floor(0x100000000 / 100000000) * 100000000;
  do { crypto.getRandomValues(a); } while (a[0] >= max);
  return String(a[0] % 100000000).padStart(8, "0")
    .replace(/^(\d{4})(\d{4})$/, "$1-$2");
}

async function api(path, options = {}) {
  const response = await fetch(appPath(path), {
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers
    },
    cache: "no-store"
  });
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("服务器返回了非 JSON 响应（HTTP " + response.status + "）");
  }
  if (!response.ok) throw new Error(data?.error || response.statusText);
  return data;
}

// IndexedDB：所有凭证仅保存在当前浏览器。
const db = await new Promise((resolve, reject) => {
  const request = indexedDB.open("encrypted-chat", 1);
  request.onupgradeneeded = () =>
    request.result.createObjectStore("credentials", { keyPath: "uuid" });
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

function transaction(mode, fn) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("credentials", mode);
    const result = fn(tx.objectStore("credentials"));
    tx.oncomplete = () => resolve(result?.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}
function putCredential(c) {
  return transaction("readwrite", s => s.put(c));
}
function getCredential(uuid) {
  return transaction("readonly", s => s.get(uuid));
}
function allCredentials() {
  return transaction("readonly", s => s.getAll());
}

function savedSelectedUUID() {
  try { return localStorage.getItem("encrypted-chat-current-credential") || ""; }
  catch { return ""; }
}
function saveSelectedUUID(uuid) {
  try {
    if (uuid) localStorage.setItem("encrypted-chat-current-credential", uuid);
    else localStorage.removeItem("encrypted-chat-current-credential");
  } catch { /* localStorage 不可用时，仍可正常使用当前页面 */ }
}

async function updateCredentialBadge() {
  const uuid = $("keys").value;
  const buttons = [
    "share",
    "export",
    "send",
    "sendImage",
    "sendFile",
    "load"
  ];
  for (const id of buttons) $(id).disabled = !uuid;
  saveSelectedUUID(uuid);

  if (!uuid) {
    $("activeCredential").textContent = "尚未选择凭证";
    return;
  }

  const c = await getCredential(uuid);
  if (!c || $("keys").value !== uuid) return;
  $("activeCredential").textContent = c.name + " · " + uuid.slice(0, 8);
}

async function refreshKeys(selectUUID) {
  const list = await allCredentials();
  const previous = selectUUID || $("keys").value || savedSelectedUUID();
  $("keys").replaceChildren();

  for (const c of list) {
    const option = document.createElement("option");
    option.value = c.uuid;
    option.textContent = c.name + " (" + c.uuid.slice(0, 8) + ")";
    $("keys").append(option);
  }

  if (previous && list.some(c => c.uuid === previous)) {
    $("keys").value = previous;
  } else if (list.length) {
    $("keys").selectedIndex = 0;
  }
  await updateCredentialBadge();
}

async function currentCredential() {
  const uuid = $("keys").value;
  if (!uuid) throw new Error("请先创建或导入凭证");
  const c = await getCredential(uuid);
  if (!c) throw new Error("凭证不存在");
  return c;
}

async function importAES(raw) {
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false,
    ["encrypt", "decrypt"]);
}

async function encryptMessage(
  c,
  text,
  type = "text",
  reply = null
) {
  if (type !== "text" && type !== "markdown") {
    throw new Error("不支持的消息格式");
  }

  const key = await importAES(unb64(c.key));
  const iv = randomBytes(12);

  const plaintext = enc.encode(JSON.stringify({
    type,
    content: text,
    reply: normalizeReplySnapshot(reply)
  }));

  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    plaintext
  );

  return {
    ciphertext: b64(ciphertext),
    iv: b64(iv)
  };
}

async function decryptMessage(c, message) {
  const key = await importAES(unb64(c.key));
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: unb64(message.iv) },
    key, unb64(message.ciphertext)
  );
  const obj = JSON.parse(dec.decode(plaintext));
  // 兼容旧版 text 消息；不认识的类型不按 HTML 或纯文本擅自解释。
  if (!obj || typeof obj !== "object" ||
    (obj.type !== "text" && obj.type !== "markdown") ||
    typeof obj.content !== "string") {
    throw new Error("不支持的消息格式");
  }
  return {
    type: obj.type,
    content: obj.content,
    reply: normalizeReplySnapshot(obj.reply)
  };
}

async function decryptFileMetadata(owner, message) {
  if (
    typeof message.uuid !== "string" ||
    typeof message.salt !== "string" ||
    typeof message.noncePrefix !== "string" ||
    typeof message.metadataCiphertext !== "string"
  ) {
    throw new Error("文件元数据不完整");
  }

  const salt = unb64(message.salt);
  const prefix = unb64(message.noncePrefix);

  if (salt.length !== 16 || prefix.length !== 8) {
    throw new Error("文件加密参数无效");
  }

  if (
    message.chunkSize !== FILE_CHUNK_SIZE ||
    !Number.isSafeInteger(message.chunkCount) ||
    message.chunkCount < 0
  ) {
    throw new Error("文件分块参数无效");
  }

  const key = await deriveFileKey(
    owner,
    salt,
    message.uuid
  );

  const plaintext = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: fileNonce(prefix, 0),
      additionalData: fileMetadataAAD(
        message.uuid,
        message.chunkSize,
        message.chunkCount
      )
    },
    key,
    unb64(message.metadataCiphertext)
  );

  const metadata = JSON.parse(dec.decode(plaintext));

  if (
    !metadata ||
    typeof metadata.name !== "string" ||
    typeof metadata.type !== "string" ||
    !Number.isSafeInteger(metadata.size) ||
    metadata.size < 0
  ) {
    throw new Error("文件元数据格式无效");
  }

  const expectedChunks = Math.ceil(
    metadata.size / FILE_CHUNK_SIZE
  );

  if (
    expectedChunks !== message.chunkCount ||
    metadata.size + expectedChunks * 16 !== message.ciphertextSize
  ) {
    throw new Error("文件长度与分块信息不匹配");
  }

  return {
    ...metadata,
    reply: normalizeReplySnapshot(metadata.reply)
  };
}

class ExactByteReader {
  constructor(reader) {
    this.reader = reader;
    this.chunks = [];
    this.available = 0;
    this.offset = 0;
    this.ended = false;
  }

  async readExactly(length, allowEOF = false) {
    while (this.available < length && !this.ended) {
      const { value, done } = await this.reader.read();

      if (done) {
        this.ended = true;
        break;
      }

      if (value?.byteLength) {
        this.chunks.push(value);
        this.available += value.byteLength;
      }
    }

    if (this.available === 0 && this.ended && allowEOF) {
      return null;
    }

    if (this.available < length) {
      throw new Error("下载文件不完整");
    }

    const output = new Uint8Array(length);
    let written = 0;

    while (written < length) {
      const first = this.chunks[0];

      const remaining = first.byteLength - this.offset;
      const count = Math.min(length - written, remaining);

      output.set(
        first.subarray(this.offset, this.offset + count),
        written
      );

      written += count;
      this.offset += count;
      this.available -= count;

      if (this.offset === first.byteLength) {
        this.chunks.shift();
        this.offset = 0;
      }
    }

    return output;
  }
}

function safeDownloadName(name) {
  const result = name
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .slice(0, 240);

  return result || "download";
}

async function createFileDownloadTarget(
  filename,
  pickerPromise,
  uuid
) {
  // Chromium: write directly to the user-selected destination.
  if (pickerPromise) {
    const handle = await pickerPromise;
    const writable = await handle.createWritable();

    return {
      write: data => writable.write(data),
      close: () => writable.close(),
      finish: async () => { },
      abort: reason => writable.abort(reason)
    };
  }

  // Firefox: use OPFS as temporary disk-backed storage.
  if (!navigator.storage?.getDirectory) {
    throw new Error("当前浏览器不支持流式文件保存");
  }

  const root = await navigator.storage.getDirectory();

  const directory = await root.getDirectoryHandle(
    "encrypted-chat-downloads",
    { create: true }
  );

  const tempName = uuid + ".tmp";

  const handle = await directory.getFileHandle(
    tempName,
    { create: true }
  );

  const writable = await handle.createWritable();

  return {
    write: data => writable.write(data),

    close: () => writable.close(),

    abort: async reason => {
      try {
        await writable.abort(reason);
      } catch {
        // Already closed.
      }

      try {
        await directory.removeEntry(tempName);
      } catch {
        // Already removed.
      }
    },

    finish: async () => {
      const file = await handle.getFile();
      const objectURL = URL.createObjectURL(file);

      const a = document.createElement("a");
      a.href = objectURL;
      a.download = filename;

      document.body.append(a);
      a.click();
      a.remove();

      // Remove temporary plaintext after the browser has had time
      // to begin saving the downloaded file.
      setTimeout(async () => {
        URL.revokeObjectURL(objectURL);

        try {
          await directory.removeEntry(tempName);
        } catch {
          // Best-effort cleanup.
        }
      }, 120000);
    }
  };
}

function formatFileSize(size) {
  if (size < 1024) return size + " B";
  if (size < 1024 ** 2) return (size / 1024).toFixed(2) + " KiB";
  if (size < 1024 ** 3) return (size / 1024 ** 2).toFixed(2) + " MiB";

  return (size / 1024 ** 3).toFixed(2) + " GiB";
}

function appendFileMessage(div, owner, message, metadata) {
  const card = document.createElement("div");
  card.className = "msg-file-card";

  const title = document.createElement("div");
  title.className = "msg-file-name";
  title.textContent = metadata.name;

  const details = document.createElement("div");
  details.className = "msg-file-details";

  details.textContent =
    formatFileSize(metadata.size) +
    " · " +
    metadata.type;

  const button = document.createElement("button");

  button.type = "button";
  button.className = "primary";
  button.textContent = "下载并解密";

  button.addEventListener("click", () => {
    void downloadEncryptedFile(
      owner,
      message,
      metadata,
      button
    );
  });

  card.append(title, details, button);
  div.append(card);
}

async function downloadEncryptedFile(
  owner,
  message,
  metadata,
  button
) {
  if (clientFileTransferActive) {
    say("当前已有文件传输，请稍后再试");
    return;
  }

  clientFileTransferActive = true;

  if (button) button.disabled = true;

  let pickerPromise = null;
  let target = null;
  let reader = null;
  let finished = false;

  const filename = safeDownloadName(metadata.name);

  try {
    // Call the native save picker immediately during the click gesture.
    if (typeof window.showSaveFilePicker === "function") {
      pickerPromise = window.showSaveFilePicker({
        suggestedName: filename
      });
    }

    target = await createFileDownloadTarget(
      filename,
      pickerPromise,
      message.uuid
    );

    const salt = unb64(message.salt);
    const prefix = unb64(message.noncePrefix);

    const key = await deriveFileKey(
      owner,
      salt,
      message.uuid
    );

    say("正在从 BuzzHeavier 下载加密文件…");

    const response = await fetch(
      appPath("/api/files/" + encodeURIComponent(message.uuid)),
      {
        method: "GET",
        cache: "no-store"
      }
    );

    if (!response.ok) {
      let detail = "";

      try {
        const data = await response.json();
        detail = data.error || "";
      } catch {
        detail = response.statusText;
      }

      throw new Error(
        detail || "文件下载失败（HTTP " + response.status + "）"
      );
    }

    if (!response.body) {
      throw new Error("服务器返回了空文件");
    }

    reader = response.body.getReader();

    const source = new ExactByteReader(reader);

    const chunkCount = message.chunkCount;

    // Prepare one encrypted chunk and decrypt it.
    async function prepareDecryptedChunk(i) {
      const offset = i * FILE_CHUNK_SIZE;

      const plainLength = Math.min(
        FILE_CHUNK_SIZE,
        metadata.size - offset
      );

      const encrypted = await source.readExactly(
        plainLength + 16
      );

      const plaintext = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: fileNonce(prefix, i + 1),
          additionalData: fileChunkAAD(
            message.uuid,
            i,
            chunkCount
          )
        },
        key,
        encrypted
      );

      return {
        data: new Uint8Array(plaintext),
        plainLength
      };
    }

    // Convert rejection into a value to avoid unhandled promise rejections.
    function scheduleChunk(i) {
      return prepareDecryptedChunk(i).then(
        value => ({ value }),
        error => ({ error })
      );
    }

    // Double-buffered download and decryption.
    let current = null;

    if (chunkCount > 0) {
      const first = await scheduleChunk(0);

      if (first.error) throw first.error;

      current = first.value;
    }

    for (let i = 0; i < chunkCount; i++) {

      // Start downloading and decrypting the next chunk
      // before writing the current plaintext chunk.
      const nextPromise = i + 1 < chunkCount
        ? scheduleChunk(i + 1)
        : null;

      // Write the current plaintext chunk.
      await target.write(current.data);

      const completedBytes = Math.min(
        (i + 1) * FILE_CHUNK_SIZE,
        metadata.size
      );

      const progress = Math.min(
        100,
        completedBytes / Math.max(metadata.size, 1) * 100
      );

      say(
        "正在下载并解密：" +
        progress.toFixed(1) +
        "%"
      );

      // Wait for the next buffer to become ready.
      if (nextPromise) {
        const next = await nextPromise;

        if (next.error) throw next.error;

        current = next.value;
      }
    }

    // Reject truncated or appended data.
    const extra = await source.readExactly(1, true);

    if (extra !== null) {
      throw new Error("文件包含非预期的额外数据");
    }

    await target.close();
    await target.finish();

    finished = true;

    say("文件下载并解密完成：" + filename);
  } catch (e) {
    say("文件下载失败：" + e.message);
  } finally {
    if (!finished && reader) {
      try {
        await reader.cancel();
      } catch {
        // Ignore cancellation errors.
      }
    }

    if (!finished && target) {
      try {
        await target.abort(new Error("下载未完成"));
      } catch {
        // Ignore cleanup errors.
      }
    }

    clientFileTransferActive = false;

    if (button) button.disabled = false;
  }
}



// Image processing limits.
const MAX_IMAGE_EDGE = 960;
// Reserve 1 KiB for the encrypted reply metadata envelope.
const MAX_IMAGE_BYTES = 512 * 1024 - 1024;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validImageUUID(uuid) {
  return typeof uuid === "string" && UUID_PATTERN.test(uuid);
}

// Convert canvas to WebP.
function canvasToWebP(canvas, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (!blob) {
        reject(new Error("图片转换失败"));
        return;
      }

      if (blob.type !== "image/webp") {
        reject(new Error("当前浏览器不支持 WebP 编码"));
        return;
      }

      resolve(blob);
    }, "image/webp", quality);
  });
}

// Resize and compress an image into a single WebP file.
async function prepareWebP(file) {
  let bitmap;

  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error("无法读取所选图片");
  }

  try {
    if (!bitmap.width || !bitmap.height) {
      throw new Error("图片尺寸无效");
    }

    // The longest edge must not exceed 960 pixels.
    let scale = Math.min(
      1,
      MAX_IMAGE_EDGE / Math.max(bitmap.width, bitmap.height),
    );

    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");

    if (!ctx) {
      throw new Error("无法创建图片处理画布");
    }

    // Reduce quality first, then gradually reduce dimensions.
    const qualities = [
      0.82,
      0.72,
      0.62,
      0.52,
      0.42,
      0.32,
      0.22
    ];

    for (let attempt = 0; attempt < 8; attempt++) {
      canvas.width = Math.max(
        1,
        Math.round(bitmap.width * scale),
      );

      canvas.height = Math.max(
        1,
        Math.round(bitmap.height * scale),
      );

      ctx.clearRect(0, 0, canvas.width, canvas.height);

      ctx.drawImage(
        bitmap,
        0,
        0,
        canvas.width,
        canvas.height,
      );

      for (const quality of qualities) {
        const blob = await canvasToWebP(canvas, quality);

        if (blob.size <= MAX_IMAGE_BYTES) {
          return blob;
        }
      }

      // Still too large: reduce image dimensions.
      scale *= 0.85;
    }

    throw new Error("图片无法压缩到 512 KiB 以内");
  } finally {
    bitmap.close();
  }
}

const IMAGE_ENVELOPE_MAGIC = enc.encode("ECIMG001");
const IMAGE_ENVELOPE_MAX_METADATA = 1014;

async function encryptImage(c, blob, reply = null) {
  const key = await importAES(unb64(c.key));
  const iv = randomBytes(12);

  const imageBytes = new Uint8Array(
    await blob.arrayBuffer()
  );

  const metadataBytes = enc.encode(JSON.stringify({
    reply: normalizeReplySnapshot(reply)
  }));

  if (metadataBytes.byteLength > IMAGE_ENVELOPE_MAX_METADATA) {
    throw new Error("图片引用元数据过大");
  }

  // Layout:
  // 8 bytes magic
  // 2 bytes metadata length
  // N bytes JSON metadata
  // Remaining bytes: original WebP
  const plaintext = new Uint8Array(
    10 + metadataBytes.byteLength + imageBytes.byteLength
  );

  plaintext.set(IMAGE_ENVELOPE_MAGIC, 0);

  new DataView(plaintext.buffer).setUint16(
    8,
    metadataBytes.byteLength,
    false
  );

  plaintext.set(metadataBytes, 10);
  plaintext.set(imageBytes, 10 + metadataBytes.byteLength);

  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    plaintext
  );

  return {
    ciphertext: ciphertext,
    iv: b64(iv)
  };
}


// Decode the encrypted image envelope.
// Old messages without the envelope remain supported.
function decodeImageEnvelope(plaintext) {
  const bytes = new Uint8Array(plaintext);

  const hasMagic =
    bytes.byteLength >= 10 &&
    IMAGE_ENVELOPE_MAGIC.every(
      (value, index) => bytes[index] === value
    );

  // Legacy images: the decrypted content is directly WebP.
  if (!hasMagic) {
    return {
      imageBytes: bytes,
      reply: null
    };
  }

  const metadataLength = new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength
  ).getUint16(8, false);

  if (
    metadataLength > IMAGE_ENVELOPE_MAX_METADATA ||
    10 + metadataLength >= bytes.byteLength
  ) {
    throw new Error("图片元数据封装无效");
  }

  const metadata = JSON.parse(
    dec.decode(bytes.subarray(10, 10 + metadataLength))
  );

  return {
    imageBytes: bytes.subarray(10 + metadataLength),
    reply: normalizeReplySnapshot(metadata.reply)
  };
}

// Large-file encryption.
const FILE_CHUNK_SIZE = 4 * 1024 * 1024;
const FILE_WINDOW_SIZE = 4;

let clientFileTransferActive = false;

// Derive a unique AES-GCM key for each file.
async function deriveFileKey(c, salt, uuid) {
  const master = await crypto.subtle.importKey(
    "raw",
    unb64(c.key),
    "HKDF",
    false,
    ["deriveKey"]
  );

  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt,
      info: enc.encode("encrypted-chat-file-v1|" + uuid)
    },
    master,
    {
      name: "AES-GCM",
      length: 256
    },
    false,
    ["encrypt", "decrypt"]
  );
}

// 8-byte random prefix + 32-bit counter.
function fileNonce(prefix, counter) {
  const iv = new Uint8Array(12);

  iv.set(prefix, 0);

  new DataView(iv.buffer).setUint32(
    8,
    counter,
    false
  );

  return iv;
}

function fileMetadataAAD(uuid, chunkSize, chunkCount) {
  return enc.encode(
    `encrypted-chat-file-v1|${uuid}|metadata|${chunkSize}|${chunkCount}`
  );
}

function fileChunkAAD(uuid, index, chunkCount) {
  return enc.encode(
    `encrypted-chat-file-v1|${uuid}|chunk|${index}|${chunkCount}`
  );
}

function createFileUploadSocket() {
  const url = new URL(
    appPath("/api/files/upload"),
    location.href
  );

  url.protocol =
    location.protocol === "https:" ? "wss:" : "ws:";

  const socket = new WebSocket(url);

  socket.binaryType = "arraybuffer";

  const queue = [];
  const waiters = [];

  let closedError = null;

  function fail(error) {
    if (closedError) return;

    closedError = error;

    while (waiters.length) {
      waiters.shift().reject(error);
    }
  }

  const opened = new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });

    socket.addEventListener("error", () => {
      reject(new Error("无法连接文件上传服务"));
    }, { once: true });
  });

  socket.addEventListener("message", event => {
    let message;

    try {
      if (typeof event.data !== "string") {
        throw new Error("服务器消息格式无效");
      }

      message = JSON.parse(event.data);
    } catch (e) {
      fail(e);
      return;
    }

    if (waiters.length) {
      waiters.shift().resolve(message);
    } else {
      queue.push(message);
    }
  });

  socket.addEventListener("error", () => {
    fail(new Error("文件上传连接发生错误"));
  });

  socket.addEventListener("close", () => {
    fail(new Error("文件上传连接已关闭"));
  });

  function next() {
    if (queue.length) {
      return Promise.resolve(queue.shift());
    }

    if (closedError) {
      return Promise.reject(closedError);
    }

    return new Promise((resolve, reject) => {
      waiters.push({ resolve, reject });
    });
  }

  return {
    socket,
    opened,
    next
  };
}

async function uploadLargeFile() {
  if (clientFileTransferActive) return;

  clientFileTransferActive = true;
  $("sendFile").disabled = true;

  let channel = null;

  try {
    const c = await currentCredential();
    const file = $("fileInput").files?.[0];

    if (!file) {
      throw new Error("请先选择文件");
    }

    const hours = Number($("hours").value);

    if (!Number.isInteger(hours) || hours < 1 || hours > 168) {
      throw new Error("有效期必须为 1–168 小时的整数");
    }

    const uuid = crypto.randomUUID();

    const salt = randomBytes(16);
    const noncePrefix = randomBytes(8);

    const chunkCount = Math.ceil(file.size / FILE_CHUNK_SIZE);

    if (
      !Number.isSafeInteger(chunkCount) ||
      chunkCount > 0xffffffff
    ) {
      throw new Error("文件过大，超过分块计数范围");
    }

    const ciphertextSize = file.size + chunkCount * 16;

    if (!Number.isSafeInteger(ciphertextSize)) {
      throw new Error("文件大小超出安全范围");
    }

    // Derive the independent file encryption key.
    const key = await deriveFileKey(c, salt, uuid);

    // Encrypt file metadata separately.
    const metadata = {
      name: file.name,
      type: file.type || "application/octet-stream",
      size: file.size,
      lastModified: file.lastModified,
      reply: normalizeReplySnapshot(activeReply)
    };

    const metadataCiphertext = await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: fileNonce(noncePrefix, 0),
        additionalData: fileMetadataAAD(
          uuid,
          FILE_CHUNK_SIZE,
          chunkCount
        )
      },
      key,
      enc.encode(JSON.stringify(metadata))
    );

    say("正在连接文件存储服务…");

    channel = createFileUploadSocket();

    await channel.opened;

    // Send the upload metadata.
    channel.socket.send(JSON.stringify({
      type: "start",
      uuid,
      keyUUID: c.uuid,
      expiresInHours: hours,

      fileSize: file.size,
      chunkSize: FILE_CHUNK_SIZE,
      chunkCount,
      ciphertextSize,

      salt: b64(salt),
      noncePrefix: b64(noncePrefix),
      metadataCiphertext: b64(metadataCiphertext)
    }));

    // Wait until Deno has started the BuzzHeavier upload.
    const ready = await channel.next();

    if (ready.type === "error") {
      throw new Error(ready.error);
    }

    if (ready.type !== "ready") {
      throw new Error("服务器未准备好接收文件");
    }

    // Sliding window upload.
    let nextToSend = 0;
    let nextAck = 0;

    while (nextAck < chunkCount) {

      // Fill the window with encrypted chunks.
      while (
        nextToSend < chunkCount &&
        nextToSend - nextAck < FILE_WINDOW_SIZE
      ) {
        const i = nextToSend;

        const offset = i * FILE_CHUNK_SIZE;
        const end = Math.min(
          offset + FILE_CHUNK_SIZE,
          file.size
        );

        // Read only the current chunk.
        const plaintext = new Uint8Array(
          await file.slice(offset, end).arrayBuffer()
        );

        const ciphertext = await crypto.subtle.encrypt(
          {
            name: "AES-GCM",
            iv: fileNonce(noncePrefix, i + 1),
            additionalData: fileChunkAAD(uuid, i, chunkCount)
          },
          key,
          plaintext
        );

        channel.socket.send(ciphertext);

        nextToSend++;
      }

      // Wait for the next ACK.
      const ack = await channel.next();

      if (ack.type === "error") {
        throw new Error(ack.error);
      }

      if (
        ack.type !== "ack" ||
        ack.index !== nextAck
      ) {
        throw new Error("文件上传 ACK 不匹配");
      }

      nextAck++;

      const acknowledgedBytes = Math.min(
        nextAck * FILE_CHUNK_SIZE,
        file.size
      );

      const progress = Math.min(
        100,
        (acknowledgedBytes / Math.max(file.size, 1)) * 100
      );

      say(
        "正在上传并加密文件：" +
        progress.toFixed(1) +
        "%（" +
        (acknowledgedBytes / 1024 / 1024).toFixed(2) +
        " / " +
        (file.size / 1024 / 1024).toFixed(2) +
        " MiB）"
      );
    }

    // Tell Deno that all chunks have been transmitted.
    channel.socket.send(JSON.stringify({
      type: "finish"
    }));

    const result = await channel.next();

    if (result.type === "error") {
      throw new Error(result.error);
    }

    if (result.type !== "complete") {
      throw new Error("服务器未确认文件上传完成");
    }

    clearReply();

    channel.socket.close();

    $("fileInput").value = "";

    say("文件已成功加密上传至 BuzzHeavier，正在刷新消息…");

    try {
      await loadLatestMessages();
    } catch (e) {
      say("文件已上传，但刷新消息列表失败：" + e.message);
    }
  } catch (e) {
    say("文件上传失败：" + e.message);
  } finally {
    channel?.socket.close();

    clientFileTransferActive = false;

    await updateCredentialBadge().catch(() => { });
  }
}

$("sendFile").onclick = uploadLargeFile;

// 交换密钥派生。8 位短码无法抵御获得密文后的离线穷举。
async function exchangeKey(code, salt) {
  const base = await crypto.subtle.importKey(
    "raw", enc.encode(code), "PBKDF2", false, ["deriveKey"]
  );
  return crypto.subtle.deriveKey({
    name: "PBKDF2", salt, iterations: 310000, hash: "SHA-256"
  }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

async function encryptCredential(code, credential) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await exchangeKey(code, salt);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv }, key, enc.encode(JSON.stringify(credential))
  );
  return { ciphertext: b64(ciphertext), salt: b64(salt), iv: b64(iv) };
}

async function decryptCredential(code, record) {
  const key = await exchangeKey(code, unb64(record.salt));
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: unb64(record.iv) }, key,
    unb64(record.ciphertext)
  );
  const c = JSON.parse(dec.decode(plaintext));
  if (typeof c.uuid !== "string" || typeof c.name !== "string" ||
    typeof c.key !== "string" || unb64(c.key).length !== 32)
    throw new Error("凭证结构无效");
  return c;
}

$("create").onclick = async () => {
  try {
    const name = $("name").value.trim();
    if (!name || name.length > 100) throw new Error("名称须为 1–100 个字符");
    const c = {
      uuid: crypto.randomUUID(),
      name,
      key: b64(randomBytes(32)),
      createdAt: Date.now()
    };
    await putCredential(c);
    await refreshKeys(c.uuid);
    try { await loadLatestMessages(); } catch (e) {
      say("凭证已创建，但初始化消息列表失败：" + e.message);
      return;
    }
    say("凭证创建成功：" + c.name + "。请导出备份，或生成分享码交给通信对象。");
  } catch (e) { say(e.message); }
};

$("share").onclick = async () => {
  try {
    const c = await currentCredential();
    const code = randomCode();
    const encrypted = await encryptCredential(code, c);
    await api("/api/exchanges", {
      method: "POST",
      body: JSON.stringify({ code, ...encrypted })
    });
    $("shareResult").textContent =
      "分享码：" + code + "（24 小时内有效，最多使用 10 次）";
    say("分享码已生成。请通过可信渠道发送给接收者；不要与不可信人员分享。");
  } catch (e) { say(e.message); }
};

$("claim").onclick = async () => {
  try {
    const code = $("code").value.trim();
    if (!/^\d{4}-\d{4}$/.test(code))
      throw new Error("请输入格式为 1234-5678 的短码");
    const record = await api("/api/exchanges?code=" + encodeURIComponent(code));
    const c = await decryptCredential(code, record);
    await putCredential(c);
    await refreshKeys(c.uuid);
    applyLoadFormat("load");
    $("code").value = "";
    say("凭证领取并保存成功：" + c.name);
    try { await loadLatestMessages(); } catch (e) {
      say("凭证已领取，但获取消息失败：" + e.message);
    }
  } catch (e) { say("领取失败：" + e.message); }
};

// Markdown is parsed in the browser. DOMPurify sanitizes Marked's HTML before insertion.
// Both dependencies are served from this origin; no third-party CDN is required in clients.
function renderMarkdownInto(element, source) {
  const html = marked.parse(source, {
    async: false,
    gfm: true,
    breaks: true,
    pedantic: false
  });
  const safe = DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ["img", "picture", "video", "audio", "iframe", "object", "embed", "form", "input", "button", "style", "svg", "math"],
    FORBID_ATTR: ["style"],
    ALLOW_UNKNOWN_PROTOCOLS: false
  });
  element.innerHTML = safe;
  // Open links in a new tab without granting the destination access to this page.
  for (const link of element.querySelectorAll("a")) {
    link.target = "_blank";
    link.rel = "noopener noreferrer nofollow";
  }
}

const FORMAT_STORAGE_KEY = "encrypted-chat-message-format";
let composerFormat = "markdown";
let composerView = "edit";
try {
  const savedFormat = localStorage.getItem(FORMAT_STORAGE_KEY);
  if (
    savedFormat === "text" ||
    savedFormat === "markdown" ||
    savedFormat === "image" ||
    savedFormat === "file"
  ) {
    composerFormat = savedFormat;
  }
} catch { /* localStorage is optional */ }

function renderMarkdownPreview() {
  const source = $("content").value;
  if (!source.trim()) {
    const hint = document.createElement("p");
    hint.className = "muted";
    hint.textContent = "输入 Markdown 内容后，这里将显示预览。";
    $("previewPane").replaceChildren(hint);
    return;
  }
  renderMarkdownInto($("previewPane"), source);
}

function applyComposerFormat(format) {
  composerFormat =
    format === "text" ||
      format === "image" ||
      format === "file"
      ? format
      : "markdown";

  $("modeText").setAttribute(
    "aria-pressed",
    String(composerFormat === "text")
  );

  $("modeMarkdown").setAttribute(
    "aria-pressed",
    String(composerFormat === "markdown")
  );

  $("modeImage").setAttribute(
    "aria-pressed",
    String(composerFormat === "image")
  );

  $("modeFile").setAttribute(
    "aria-pressed",
    String(composerFormat === "file")
  );

  const isMarkdown = composerFormat === "markdown";
  const isImage = composerFormat === "image";
  const isFile = composerFormat === "file";

  $("markdownViewControls").hidden = !isMarkdown;
  // $("markdownViewControls2").hidden = !isMarkdown;

  $("imageComposeControl").hidden = !isImage;
  $("fileComposeControl").hidden = !isFile;

  $("send").hidden = isImage || isFile;
  $("sendImage").hidden = !isImage;
  $("sendFile").hidden = !isFile;

  $("content").placeholder = isMarkdown
    ? "输入 Markdown 内容：支持标题、粗体、列表、引用、链接、表格和代码块等文本类型格式，不支持图片。"
    : "输入纯文本消息。";

  try {
    localStorage.setItem(FORMAT_STORAGE_KEY, composerFormat);
  } catch {
    /* optional */
  }

  applyComposerView("edit");
}

function applyComposerView(view) {
  composerView =
    view === "preview" && composerFormat === "markdown"
      ? "preview"
      : "edit";

  const isImageOrFile =
    composerFormat === "image" ||
    composerFormat === "file";

  $("editorPane").hidden =
    isImageOrFile || composerView === "preview";

  $("previewPane").hidden =
    isImageOrFile || composerView !== "preview";

  $("showEditor").setAttribute(
    "aria-pressed",
    String(composerView === "edit")
  );

  $("showPreview").setAttribute(
    "aria-pressed",
    String(composerView === "preview")
  );

  if (composerView === "preview") {
    renderMarkdownPreview();
  }
}

$("modeText").onclick = () => applyComposerFormat("text");
$("modeMarkdown").onclick = () => applyComposerFormat("markdown");
$("modeImage").onclick = () => applyComposerFormat("image");
$("modeFile").onclick = () => applyComposerFormat("file");

$("showEditor").onclick = () => applyComposerView("edit");
$("showPreview").onclick = () => applyComposerView("preview");

$("content").addEventListener("input", () => {
  if (composerFormat === "markdown" && composerView === "preview") {
    renderMarkdownPreview();
  }
});
applyComposerFormat(composerFormat);

$("send").onclick = async () => {
  try {
    const c = await currentCredential();
    const content = $("content").value;
    const hours = Number($("hours").value);
    if (!content.trim()) throw new Error("消息不能为空");
    if (enc.encode(content).length > 40000)
      throw new Error("消息最多 40 KB");
    if (!Number.isInteger(hours) || hours < 1 || hours > 168)
      throw new Error("有效期必须为 1–168 小时的整数");

    const encrypted = await encryptMessage(
      c,
      content,
      composerFormat,
      activeReply
    );
    await api("/api/messages", {
      method: "POST",
      body: JSON.stringify({
        keyUUID: c.uuid, ...encrypted, expiresInHours: hours
      })
    });
    clearReply();
    $("content").value = "";
    if (composerView === "preview" && composerFormat === "markdown") {
      renderMarkdownPreview();
    }
    say("消息已加密并发布，正在更新列表…");
    try {
      await loadLatestMessages();
    } catch (e) {
      say("消息已发布，但刷新消息列表失败：" + e.message);
    }
  } catch (e) { say(e.message); }
};

$("sendImage").onclick = async () => {
  const button = $("sendImage");
  button.disabled = true;

  try {
    const c = await currentCredential();

    const file = $("imageFile").files?.[0];

    if (!file) {
      throw new Error("请先选择一张图片");
    }

    const hours = Number($("hours").value);

    if (!Number.isInteger(hours) || hours < 1 || hours > 168) {
      throw new Error("有效期必须为 1–168 小时的整数");
    }

    // Step 1: Compress the original image.
    say("正在转换图片为 WebP…");

    const webp = await prepareWebP(file);

    // Step 2: Generate a unique image UUID.
    const uuid = crypto.randomUUID();

    // Step 3: Encrypt the WebP binary.
    say("正在加密图片…");

    const encrypted = await encryptImage(
      c,
      webp,
      activeReply
    );

    // Step 4: Upload the encrypted binary.
    say(
      "正在上传图片（" +
      (webp.size / 1024).toFixed(1) +
      " KiB）…"
    );

    await api("/api/images", {
      method: "POST",
      body: encrypted.ciphertext,
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Image-UUID": uuid,
        "X-Key-UUID": c.uuid,
        "X-Image-IV": encrypted.iv,
        "X-Expires-In-Hours": String(hours)
      }
    });

    clearReply();

    $("imageFile").value = "";

    say("图片已加密并发布，正在更新列表…");

    try {
      await loadLatestMessages();
    } catch (e) {
      say("图片已发布，但刷新消息列表失败：" + e.message);
    }
  } catch (e) {
    say(e.message);
  } finally {
    button.disabled = false;
  }
};

// Lazy loading for encrypted image messages.
const pendingImageJobs = new WeakMap();

const imageObserver = typeof IntersectionObserver !== "undefined"
  ? new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;

      imageObserver.unobserve(entry.target);

      const job = pendingImageJobs.get(entry.target);

      if (job) {
        void loadEncryptedImage(
          entry.target,
          job.owner,
          job.message,
        );
      }
    }
  }, {
    rootMargin: "250px"
  })
  : null;

// Build a fixed-size image loading/error placeholder.
function createImagePlaceholder(label, isError = false) {
  const placeholder = document.createElement("div");

  placeholder.className = "msg-image-placeholder" +
    (isError ? " is-error" : "");
  placeholder.setAttribute("role", isError ? "alert" : "status");

  if (!isError) {
    const spinner = document.createElement("span");
    spinner.className = "msg-image-spinner";
    spinner.setAttribute("aria-hidden", "true");
    placeholder.append(spinner);
  }

  const text = document.createElement("span");
  text.textContent = label;
  placeholder.append(text);

  return placeholder;
}

function showImageError(wrapper, message) {
  wrapper.classList.remove("expanded");
  wrapper.replaceChildren(
    createImagePlaceholder(message, true)
  );
}

// Download, decrypt and display one image.
async function loadEncryptedImage(wrapper, owner, message) {
  try {
    if (!validImageUUID(message.uuid)) {
      throw new Error("图片 UUID 无效");
    }

    // Download ciphertext.
    const response = await fetch(
      appPath("/api/images/" + message.uuid),
      { cache: "no-store" }
    );

    if (!response.ok) {
      throw new Error("图片下载失败（HTTP " + response.status + "）");
    }

    const ciphertext = await response.arrayBuffer();

    // Decrypt locally.
    const key = await importAES(unb64(owner.key));

    const plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: unb64(message.iv)
      },
      key,
      ciphertext
    );

    const decoded = decodeImageEnvelope(plaintext);

    // Preserve bottom-follow only when the user was already reading the bottom.
    const followBottom = decoded.reply && isMessagesNearBottom();

    // Display the quoted message, if present.
    if (decoded.reply) {
      renderMessageReply(
        wrapper.parentElement,
        decoded.reply,
        wrapper
      );
    }

    const blob = new Blob([decoded.imageBytes], {
      type: "image/webp"
    });

    const objectURL = URL.createObjectURL(blob);

    const img = document.createElement("img");

    img.className = "msg-image";
    img.alt = "加密图片消息";
    img.tabIndex = 0;
    img.setAttribute("role", "button");
    img.setAttribute("aria-expanded", "false");
    img.setAttribute("aria-label", "展开图片");
    img.title = "点击展开图片";

    function toggleImageSize() {
      const expanded = wrapper.classList.toggle("expanded");

      img.setAttribute("aria-expanded", String(expanded));
      img.setAttribute(
        "aria-label",
        expanded ? "收起图片" : "展开图片"
      );
      img.title = expanded ? "点击收起图片" : "点击展开图片";
    }

    img.addEventListener("click", toggleImageSize);

    img.addEventListener("keydown", event => {
      if (event.key !== "Enter" && event.key !== " ") return;

      event.preventDefault();
      toggleImageSize();
    });

    // Release object URL after loading.
    img.onload = () => URL.revokeObjectURL(objectURL);

    img.onerror = () => {
      URL.revokeObjectURL(objectURL);
      showImageError(wrapper, "图片解码失败");
    };

    img.src = objectURL;

    wrapper.replaceChildren(img);
    if (followBottom) {
      scrollMessagesToBottom();
    }
  } catch (e) {
    showImageError(wrapper, "图片加载失败：" + e.message);
  }
}


// Add an image placeholder to the message.
function appendImageMessage(div, owner, message) {
  const wrapper = document.createElement("div");
  wrapper.className = "msg-image-wrap";

  const placeholder = createImagePlaceholder("图片加载中…");

  wrapper.append(placeholder);
  div.append(wrapper);

  pendingImageJobs.set(wrapper, {
    owner,
    message
  });

  if (imageObserver) {
    imageObserver.observe(wrapper);
  } else {
    void loadEncryptedImage(wrapper, owner, message);
  }
}

function addCollapseControl(messageElement, body) {
  const COLLAPSE_HEIGHT = 40;

  // 先测量自然高度，短消息不需要折叠
  if (body.scrollHeight <= COLLAPSE_HEIGHT) return;

  body.classList.add("msg-collapsed");

  const button = document.createElement("button");
  button.type = "button";
  button.className = "msg-expand-toggle";
  button.textContent = "展开全文";
  button.setAttribute("aria-expanded", "false");

  button.addEventListener("click", () => {
    const expanded = body.classList.toggle("msg-collapsed");

    button.textContent = expanded ? "展开全文" : "收起";
    button.setAttribute("aria-expanded", String(!expanded));
  });

  messageElement.append(button);
}

// Message synchronization: fixed 10-message pages, cursor-based history and polling.
const MESSAGE_POLL_INTERVAL = 15000;

let loadFormat = "load";
let currentMessageScope = null;
let syncGeneration = 0;

let oldestMessageCursor = null;
let newestMessageCursor = null;
let hasMoreOlderMessages = false;

let loadingLatestMessages = false;
let loadingOlderMessages = false;
let pollingNewerMessages = false;
let pollingTimer = null;

const loadedMessageIds = new Set();
let boundMessagesScrollContainer = null;

function applyLoadFormat(format) {
  loadFormat = format === "load" ? "load" : "loadAll";
  $("load").setAttribute("aria-pressed", String(loadFormat === "load"));
  $("loadAll").setAttribute("aria-pressed", String(loadFormat === "loadAll"));
}

// Preserve the existing two scopes:
// - load: only the currently selected credential;
// - loadAll: all credentials stored in this browser's IndexedDB.
async function getMessageSyncScope() {
  const all = loadFormat === "loadAll";
  const credentials = await allCredentials();

  const validCredentials = credentials.filter(credential =>
    credential &&
    typeof credential.uuid === "string" &&
    UUID_PATTERN.test(credential.uuid)
  );

  const selectedUUID = $("keys").value;
  const scopedCredentials = all
    ? validCredentials
    : validCredentials.filter(credential => credential.uuid === selectedUUID);

  const keyUUIDs = scopedCredentials
    .map(credential => credential.uuid)
    .sort();

  if (keyUUIDs.length > 100) {
    throw new Error("本地凭证数量超过单次消息同步上限（100）");
  }

  return {
    all,
    keyUUIDs,
    owners: new Map(scopedCredentials.map(credential => [credential.uuid, credential]))
  };
}

async function requestMessageSync(scope, mode, cursor = null) {
  if (!scope || !Array.isArray(scope.keyUUIDs) || scope.keyUUIDs.length === 0) {
    throw new Error("没有可用于消息同步的本地凭证");
  }

  const body = {
    keyUUIDs: scope.keyUUIDs,
    mode
  };

  if (cursor) body.cursor = cursor;

  const result = await api("/api/messages/sync", {
    method: "POST",
    body: JSON.stringify(body)
  });

  if (!result || !Array.isArray(result.messages)) {
    throw new Error("消息同步接口返回格式无效");
  }

  return result;
}

function normalizeMessageCursor(cursor) {
  if (
    !cursor ||
    typeof cursor !== "object" ||
    !Number.isFinite(Number(cursor.createdAt)) ||
    typeof cursor.id !== "string" ||
    !cursor.id
  ) {
    return null;
  }

  return {
    createdAt: Number(cursor.createdAt),
    id: cursor.id
  };
}

function sameMessageCursor(a, b) {
  return Boolean(
    a && b &&
    a.createdAt === b.createdAt &&
    a.id === b.id
  );
}

// Build one message DOM node. The decryption and rendering paths are the
// existing text / Markdown / image / file paths; only list insertion changed.
async function createMessageElement(m, owner, all) {
  const div = document.createElement("article");
  div.className = "msg";

  div.dataset.messageId = String(m.id);
  div.dataset.keyUuid = String(m.keyUUID);

  const meta = document.createElement("div");
  meta.className = "msg-meta";

  const created = document.createElement("span");
  created.className = "msg-time";
  created.textContent = new Date(m.createdAt).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  });

  const expires = document.createElement("span");
  expires.className = "msg-expiry";

  const remainingMs = m.expiresAt - Date.now();
  expires.textContent = remainingMs <= 0
    ? "已过期"
    : "剩余 " + String(Math.round(remainingMs / 360000) / 10) + " 小时";

  if (remainingMs <= 600000) {
    expires.classList.add("urgent");
  }

  meta.append(created, expires);

  if (all) {
    const tag = document.createElement("span");
    tag.className = "msg-tag";
    tag.textContent = String(owner.name) + " " + String(m.keyUUID).slice(0, 8);
    meta.append(tag);
  }

  div.append(meta);

  let replyKind = null;
  let replyPreview = "";
  let canReply = false;
  let canCopy = false;

  try {
    if (m.type === "file") {
      const metadata = await decryptFileMetadata(owner, m);

      if (metadata.reply) {
        renderMessageReply(div, metadata.reply);
      }

      appendFileMessage(div, owner, m, metadata);

      replyKind = "file";
      replyPreview = metadata.name || "文件消息";
      canReply = true;

    } else if (m.type === "webp") {
      appendImageMessage(div, owner, m);

      replyKind = "webp";
      replyPreview = "图片消息";
      canReply = true;

    } else {
      const payload = await decryptMessage(owner, m);

      if (payload.reply) {
        renderMessageReply(div, payload.reply);
      }

      if (payload.type === "markdown") {
        const body = document.createElement("div");
        body.className = "markdown-body";
        renderMarkdownInto(body, payload.content);
        div.append(body);

        replyKind = "markdown";

      } else {
        const body = document.createElement("pre");
        body.className = "msg-plain";
        body.textContent = payload.content;
        div.append(body);
        canCopy = true;

        replyKind = "text";
      }

      replyPreview = makeReplyPreview(
        payload.content,
        payload.type
      );

      canReply = true;
    }
  } catch {
    const body = document.createElement("pre");
    body.className = "msg-plain";
    body.textContent = "[解密失败：凭证不匹配或密文无效]";
    div.append(body);
  }


  // Only allow replying within the currently selected group.
  if (
    canReply &&
    String(m.keyUUID) === $("keys").value
  ) {
    appendReplyAction(
      meta,
      m,
      replyKind,
      replyPreview
    );
  }

  if (canCopy && String(m.keyUUID) === $("keys").value) {
    appendCopyAction(meta, div);
  }

  return div;
}


async function buildMessageFragment(messageRecords, scope, generation) {
  const fragment = document.createDocumentFragment();
  const elements = [];
  let displayed = 0;

  for (const message of messageRecords) {
    if (generation !== syncGeneration) {
      return { fragment, displayed, stale: true };
    }
    const messageId = message?.id == null ? "" : String(message.id);
    if (!messageId || loadedMessageIds.has(messageId)) continue;

    const owner = scope.owners.get(String(message.keyUUID));
    if (!owner) continue;

    const element = await createMessageElement(message, owner, scope.all);

    if (generation !== syncGeneration) {
      return { fragment, displayed, stale: true };
    }

    loadedMessageIds.add(messageId);
    fragment.append(element);
    elements.push(element);
    displayed++;
  }

  return { fragment, elements, displayed, stale: false };
}

function finalizeMessageElements(elements) {
  for (const element of elements) {
    const body = element.querySelector(".markdown-body, .msg-plain");
    if (body) addCollapseControl(element, body);
  }
}

function showEmptyMessages(scope) {
  const empty = document.createElement("div");
  empty.className = "empty-state";
  empty.textContent = scope.all
    ? "本地凭证对应的消息暂时为空。"
    : "当前凭证暂无消息。发布一条消息后，它会显示在这里。";
  $("messages").replaceChildren(empty);
}

function bindMessagesScrollHandler() {
  const nextContainer = getMessagesScrollContainer();

  if (nextContainer === boundMessagesScrollContainer) return;

  if (boundMessagesScrollContainer) {
    boundMessagesScrollContainer.removeEventListener(
      "scroll",
      handleMessagesScroll
    );
  }

  boundMessagesScrollContainer = nextContainer;

  boundMessagesScrollContainer?.addEventListener(
    "scroll",
    handleMessagesScroll,
    { passive: true }
  );
}

function handleMessagesScroll() {
  const scroller = boundMessagesScrollContainer || getMessagesScrollContainer();

  if (
    scroller.scrollTop <= 40 &&
    hasMoreOlderMessages &&
    !loadingOlderMessages
  ) {
    void loadOlderMessages().catch(error => {
      console.error("加载历史消息失败：", error);
      say("加载更早消息失败：" + error.message);
    });
  }
}

function messagesListNeedsMoreContent() {
  const list = $("messages");
  return list.scrollHeight <= list.clientHeight + 1;
}

async function loadLatestMessages() {
  const generation = ++syncGeneration;
  stopMessagePolling();
  loadingLatestMessages = true;

  try {
    const scope = await getMessageSyncScope();
    if (generation !== syncGeneration) return;

    currentMessageScope = scope;

    oldestMessageCursor = null;
    newestMessageCursor = null;
    hasMoreOlderMessages = false;

    if (scope.keyUUIDs.length === 0) {
      loadedMessageIds.clear();
      $("messages").replaceChildren();

      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "创建或导入凭证后，这里会显示对应的消息。";
      $("messages").append(empty);

      say("请先创建或导入凭证");
      return;
    }

    const result = await requestMessageSync(scope, "latest");
    if (generation !== syncGeneration) return;

    loadedMessageIds.clear();

    const rendered = await buildMessageFragment(
      result.messages,
      scope,
      generation
    );

    if (rendered.stale || generation !== syncGeneration) return;

    oldestMessageCursor = normalizeMessageCursor(result.oldestCursor);
    newestMessageCursor = normalizeMessageCursor(result.newestCursor);
    hasMoreOlderMessages = Boolean(result.hasMoreOlder);

    const container = $("messages");
    container.replaceChildren(rendered.fragment);
    finalizeMessageElements(rendered.elements);

    if (rendered.displayed === 0) {
      showEmptyMessages(scope);
      say(scope.all ? "本地凭证对应的消息暂时为空" : "当前凭证暂无消息");
    } else {
      scrollMessagesToBottom();
      say(
        "已显示最新 " + rendered.displayed +
        " 条消息" + (scope.all ? "（全部本地凭证）" : "（当前凭证）")
      );
    }

    bindMessagesScrollHandler();

    // If one page does not fill the message viewport, fetch another older page
    // automatically; otherwise the user would have no scrollbar to reach the top.
    requestAnimationFrame(() => {
      if (
        generation === syncGeneration &&
        hasMoreOlderMessages &&
        messagesListNeedsMoreContent()
      ) {
        void loadOlderMessages().catch(error => {
          console.error("补充历史消息失败：", error);
        });
      }
    });
  } finally {
    if (generation === syncGeneration) {
      loadingLatestMessages = false;
      scheduleMessagePolling();
    }
  }
}

async function loadOlderMessages() {
  if (
    loadingOlderMessages ||
    loadingLatestMessages ||
    !hasMoreOlderMessages ||
    !oldestMessageCursor ||
    !currentMessageScope
  ) {
    return;
  }

  loadingOlderMessages = true;
  const generation = syncGeneration;
  const scope = currentMessageScope;
  const container = $("messages");

  try {
    // Usually one page is enough. If the current page still does not create
    // a scrollable message list, continue filling it (up to 20 pages per trigger).
    let pagesFetched = 0;

    while (
      hasMoreOlderMessages &&
      oldestMessageCursor &&
      pagesFetched < 20 &&
      generation === syncGeneration
    ) {
      const scroller = getMessagesScrollContainer();
      const previousHeight = scroller.scrollHeight;
      const previousTop = scroller.scrollTop;
      const previousCursor = oldestMessageCursor;

      const result = await requestMessageSync(
        scope,
        "older",
        oldestMessageCursor
      );
      if (generation !== syncGeneration) return;

      const rendered = await buildMessageFragment(
        result.messages,
        scope,
        generation
      );

      if (rendered.stale || generation !== syncGeneration) return;

      const nextCursor = normalizeMessageCursor(result.oldestCursor);
      if (nextCursor) oldestMessageCursor = nextCursor;

      hasMoreOlderMessages = Boolean(result.hasMoreOlder);

      if (rendered.displayed > 0) {
        container.querySelector(".empty-state")?.remove();
        container.prepend(rendered.fragment);
        finalizeMessageElements(rendered.elements);

        // Keep the same visible message in the same viewport position.
        const nextHeight = scroller.scrollHeight;
        scroller.scrollTop = previousTop + (nextHeight - previousHeight);
      }

      pagesFetched++;
      bindMessagesScrollHandler();

      // A non-advancing cursor or an empty page must not create an infinite loop.
      if (
        !nextCursor ||
        sameMessageCursor(previousCursor, nextCursor) ||
        result.messages.length === 0
      ) {
        hasMoreOlderMessages = false;
      }

      if (!hasMoreOlderMessages || !messagesListNeedsMoreContent()) {
        break;
      }
    }
  } finally {
    loadingOlderMessages = false;
  }
}

async function loadNewerMessages() {
  if (
    pollingNewerMessages ||
    loadingLatestMessages ||
    loadingOlderMessages
  ) {
    return;
  }

  if (!currentMessageScope) {
    await loadLatestMessages();
    return;
  }

  // An empty initial result has no message cursor. Re-run latest until the
  // first message appears; after that, normal cursor polling takes over.
  if (!newestMessageCursor) {
    await loadLatestMessages();
    return;
  }

  pollingNewerMessages = true;
  const generation = syncGeneration;
  const scope = currentMessageScope;
  const followBottom = isMessagesNearBottom();
  try {
    let pagesFetched = 0;
    let hasMore = true;

    while (hasMore && generation === syncGeneration) {
      const previousCursor = newestMessageCursor;

      const result = await requestMessageSync(
        scope,
        "newer",
        newestMessageCursor
      );

      if (generation !== syncGeneration) return;

      const rendered = await buildMessageFragment(
        result.messages,
        scope,
        generation
      );

      if (rendered.stale || generation !== syncGeneration) return;

      const nextCursor = normalizeMessageCursor(result.newestCursor);
      if (nextCursor) newestMessageCursor = nextCursor;

      if (rendered.displayed > 0) {
        $("messages").querySelector(".empty-state")?.remove();
        $("messages").append(rendered.fragment);
        finalizeMessageElements(rendered.elements);
      }

      hasMore = Boolean(result.hasMoreNewer);
      pagesFetched++;

      // Stop if the server says there are more rows but the cursor did not move.
      if (
        !nextCursor ||
        sameMessageCursor(previousCursor, nextCursor) ||
        result.messages.length === 0
      ) {
        hasMore = false;
      }
    }

    if (followBottom && pagesFetched > 0) {
      scrollMessagesToBottom();
    }

    bindMessagesScrollHandler();
  } finally {
    pollingNewerMessages = false;
  }
}
function stopMessagePolling() {
  if (pollingTimer !== null) {
    clearTimeout(pollingTimer);
    pollingTimer = null;
  }
}

function scheduleMessagePolling() {
  stopMessagePolling();

  if (
    document.hidden ||
    !currentMessageScope ||
    currentMessageScope.keyUUIDs.length === 0
  ) {
    return;
  }

  pollingTimer = setTimeout(async () => {
    try {
      await loadNewerMessages();
    } catch (error) {
      console.error("消息增量刷新失败：", error);
    } finally {
      scheduleMessagePolling();
    }
  }, MESSAGE_POLL_INTERVAL);
}

// Recheck immediately when the page becomes visible or the network returns.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    stopMessagePolling();
    return;
  }

  void loadNewerMessages()
    .catch(error => console.error("恢复消息同步失败：", error))
    .finally(scheduleMessagePolling);
});

window.addEventListener("online", () => {
  void loadNewerMessages()
    .catch(error => console.error("网络恢复后同步失败：", error))
    .finally(scheduleMessagePolling);
});

// Manual refresh always resets the current message window to the newest page.
$("load").onclick = async () => {
  applyLoadFormat("load");
  try {
    await loadLatestMessages();
  } catch (error) {
    say(error.message);
  }
};

// Keep the existing all-credentials view, but paginate it using the same API.
$("loadAll").onclick = async () => {
  applyLoadFormat("loadAll");
  try {
    await loadLatestMessages();
  } catch (error) {
    say(error.message);
  }
};

applyLoadFormat(loadFormat);

$("refreshKeys").onclick = async () => {
  try {
    await refreshKeys();
    await loadLatestMessages();
    say("凭证列表与消息范围已刷新");
  } catch (e) {
    say(e.message);
  }
};
$("keys").addEventListener("change", async () => {
  try {
    if (
      activeReply &&
      activeReply.keyUUID !== $("keys").value
    ) {
      clearReply();
    }
    await updateCredentialBadge();
    applyLoadFormat("load");
    if ($("keys").value) await loadLatestMessages();
    else {
      await loadLatestMessages();
      say("请先创建或导入凭证");
    }
  } catch (e) { say(e.message); }
});
const SIDEBAR_STATE_KEY = "encrypted-chat-sidebar-collapsed";
function applySidebarState(collapsed) {
  $("app").classList.toggle("sidebar-collapsed", collapsed);
  $("toggleSidebar").textContent = collapsed ? "显示凭证区" : "收起凭证区";
  $("toggleSidebar").setAttribute("aria-expanded", String(!collapsed));
}
let sidebarCollapsed = false;
try { sidebarCollapsed = localStorage.getItem(SIDEBAR_STATE_KEY) === "1"; }
catch { /* default to expanded if localStorage is unavailable */ }
applySidebarState(sidebarCollapsed);
$("toggleSidebar").onclick = () => {
  const collapsed = !$("app").classList.contains("sidebar-collapsed");
  applySidebarState(collapsed);
  try { localStorage.setItem(SIDEBAR_STATE_KEY, collapsed ? "1" : "0"); }
  catch { /* current-page toggle still works */ }
};

$("export").onclick = async () => {
  try {
    const c = await currentCredential();
    const blob = new Blob([JSON.stringify(c, null, 2)], {
      type: "application/json"
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = c.uuid + ".json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    say("已导出凭证。导出文件包含秘密密钥，请妥善保管。");
  } catch (e) { say(e.message); }
};

$("importFile").onchange = async event => {
  try {
    const file = event.target.files[0];
    if (!file) return;
    if (file.size > 10000) throw new Error("文件过大");
    const c = JSON.parse(await file.text());
    if (typeof c.uuid !== "string" || typeof c.name !== "string" ||
      typeof c.key !== "string" || unb64(c.key).length !== 32)
      throw new Error("凭证文件格式错误");
    await putCredential(c);
    await refreshKeys(c.uuid);
    applyLoadFormat("load");
    say("凭证导入成功：" + c.name);
    try { await loadLatestMessages(); } catch (e) {
      say("凭证已导入，但获取消息失败：" + e.message);
    }
  } catch (e) { say("导入失败：" + e.message); }
  finally { $("importFile").value = ""; }
};

// 页面打开/刷新时，优先恢复本地凭证；若存在凭证，自动获取当前凭证的消息。
try {
  await refreshKeys();
  if ($("keys").value) {
    say("已找到本地凭证，正在自动获取当前凭证的消息…");
    try { await loadLatestMessages(); }
    catch (e) { say("本地凭证已就绪，但自动获取消息失败：" + e.message); }
  } else {
    say("就绪。请先创建或导入凭证。");
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "创建或导入凭证后，这里会显示对应的消息。";
    $("messages").replaceChildren(empty);
  }
} catch (e) {
  say("初始化失败：" + e.message);
}

// 消息记录全屏切换
const messagesPanel = $("messagesPanel");
const fullscreenButton = $("toggleMessagesFullscreen");

fullscreenButton.addEventListener("click", async () => {
  try {
    if (document.fullscreenElement === messagesPanel) {
      await document.exitFullscreen();
    } else {
      await messagesPanel.requestFullscreen();
    }
  } catch (e) {
    say("无法切换全屏：" + (e.message || e));
  }
});

// 同步按钮状态，包括通过 Esc 退出全屏的情况
document.addEventListener("fullscreenchange", () => {
  const active = document.fullscreenElement === messagesPanel;

  fullscreenButton.textContent = active ? "退出全屏" : "全屏查看";
  fullscreenButton.setAttribute("aria-pressed", String(active));
});

// 发布消息：全屏编辑
const composePanel = $("composePanel");
const composerFullscreenButton = $("toggleComposerFullscreen");

composerFullscreenButton.onclick = async () => {
  try {
    if (document.fullscreenElement === composePanel) {
      await document.exitFullscreen();
    } else {
      await composePanel.requestFullscreen();
    }
  } catch (e) {
    say("全屏切换失败：" + e.message);
  }
};

// 同步按钮状态，包括按 Esc 退出
document.addEventListener("fullscreenchange", () => {
  const active = document.fullscreenElement === composePanel;

  composerFullscreenButton.textContent =
    active ? "退出全屏" : "全屏编辑";

  composerFullscreenButton.setAttribute(
    "aria-pressed",
    String(active)
  );
});