const { createHash } = require("node:crypto");
const { basename, extname, resolve } = require("node:path");

const sourcePrefix = "pi-desktop-file-";
const textExtensions = new Set([".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".jsonl"]);
const imageTypes = new Map([[".png", "png"], [".jpg", "jpeg"], [".jpeg", "jpeg"], [".webp", "webp"], [".gif", "gif"]]);

async function loadKnowledgeFile(path, projectPath, signal, { getWorkspace, readFileRange, extractDocument, statFile }) {
  if (typeof path !== "string" || !path || path.length > 1000 || /[:\u0000-\u001f]/.test(path) ||
    /^[\\/]/.test(path) || path.split(/[\\/]/).some((part) => part === ".." || part === "." || !part)) {
    throw new Error("请输入项目内的相对文件路径。");
  }
  const filename = basename(path.replaceAll("\\", "/"));
  const extension = extname(filename).toLowerCase();
  const imageType = imageTypes.get(extension);
  const nativeDocument = [".pdf", ".docx", ".xlsx", ".pptx"].includes(extension);
  if (!imageType && !textExtensions.has(extension) && !nativeDocument) throw new Error("请选择受支持的 UTF-8 文档、PDF、现代 Office 文档或图片。");

  async function checkWorkspace() {
    const workspace = await getWorkspace();
    if (!workspace?.path || resolve(workspace.path) !== resolve(projectPath)) {
      throw new Error("MemOS 无法确认文件属于发起会话的项目。");
    }
    signal?.throwIfAborted();
  }

  const maxBytes = nativeDocument ? 20 * 1024 * 1024 : imageType ? 1024 * 1024 : 32 * 1024;
  await checkWorkspace();
  const chunkSize = 4 * 1024 * 1024;
  const before = nativeDocument ? await statFile(path) : null;
  if (before && (!Number.isSafeInteger(before.size) || before.size < 1 || before.size > maxBytes)) {
    throw new Error("文件为空或超过导入上限。");
  }
  const first = await readFileRange(path, nativeDocument ? Math.min(chunkSize, before.size) : maxBytes + 1, 0);
  await checkWorkspace();
  const { totalSize } = first;
  if (!first.bytes?.length || !Number.isSafeInteger(totalSize) || totalSize > maxBytes ||
    (before ? totalSize !== before.size || first.bytes.length !== Math.min(chunkSize, totalSize) : first.bytes.length !== totalSize)) {
    throw new Error("文件为空、超过导入上限或读取时发生了变化。");
  }
  let bytes = first.bytes;
  if (before) {
    const parts = [Buffer.from(bytes)];
    for (let offset = bytes.length; offset < totalSize; offset += chunkSize) {
      const length = Math.min(chunkSize, totalSize - offset);
      const part = await readFileRange(path, length, offset);
      await checkWorkspace();
      if (part.totalSize !== totalSize || part.bytes?.length !== length) throw new Error("文件读取时发生了变化。");
      parts.push(Buffer.from(part.bytes));
    }
    const after = await statFile(path);
    await checkWorkspace();
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new Error("文件读取时发生了变化。");
    bytes = Buffer.concat(parts, totalSize);
  }

  const sourceId = sourcePrefix + createHash("sha256").update(bytes).digest("hex");
  if (nativeDocument) {
    if (typeof extractDocument !== "function") throw new Error("请安装文档解析依赖并启动本机管理器。");
    const parsed = await extractDocument(filename, bytes);
    await checkWorkspace();
    if (typeof parsed?.text !== "string" || !parsed.text.trim() || parsed.text.length > 512 * 1024 || parsed.text.includes("\u0000")) throw new Error("文档未产生有效正文或超过解析上限。");
    return { filename, sourceId, content: parsed.text, kind: "document" };
  }
  if (imageType) {
    const image = Buffer.from(bytes);
    if (!matchesImageType(image, imageType)) throw new Error("图片内容与文件扩展名不符。");
    const content = [{ type: "image_url", image_url: { url: `data:image/${imageType};base64,${image.toString("base64")}` } }];
    return { filename, sourceId, content, kind: "image" };
  }

  let content;
  try { content = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error("文档必须采用 UTF-8 编码。"); }
  if (!content.trim() || content.includes("\u0000")) throw new Error("文档必须包含有效的 UTF-8 文本。");
  return { filename, sourceId, content, kind: "document" };
}

function matchesImageType(bytes, type) {
  switch (type) {
    case "png": return bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"));
    case "jpeg": return bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"));
    case "gif": return ["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6));
    case "webp": return bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
  }
}

module.exports = { loadKnowledgeFile, sourcePrefix };
