import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TextDecoder } from 'node:util';

const WORKER = fileURLToPath(new URL('./document-worker.py', import.meta.url));
export const DOCUMENT_LIMITS = Object.freeze({
  inputBytes: 20 * 1024 * 1024,
  textChars: 512 * 1024, // UTF-16 code units, also enforced by the worker.
  outputBytes: 4 * 1024 * 1024, // Combined stdout + stderr, including JSON escaping.
  timeoutMs: 30_000,
});

const MESSAGES = Object.freeze({
  INVALID_ARGUMENT: 'Expected a filename, a Buffer of document bytes, and an optional AbortSignal.',
  INVALID_FILENAME: 'Provide a bare document filename without paths or NUL characters.',
  INVALID_BYTES: 'Document bytes must be a Buffer; file paths are not accepted.',
  EMPTY_INPUT: 'The document is empty.',
  INPUT_TOO_LARGE: 'The document exceeds the 20 MiB input limit.',
  LEGACY_FORMAT: 'Legacy .doc, .xls and .ppt files are unsupported; convert to .docx, .xlsx or .pptx first.',
  MACRO_FORMAT: 'Macro-enabled Office files are unsupported; convert to a macro-free Office format first.',
  UNSUPPORTED_FORMAT: 'Supported document extensions are .pdf, .docx, .xlsx and .pptx.',
  SIGNATURE_MISMATCH: 'The document signature does not match its extension.',
  CANCELLED: 'Document extraction was cancelled.',
  TIMEOUT: 'Document extraction exceeded the 30 second time limit.',
  OUTPUT_LIMIT: 'The document worker exceeded its output limit.',
  PYTHON_NOT_FOUND: 'Python was not found. An administrator must install Python or configure MEMOS_PYTHON locally.',
  WORKER_START_FAILED: 'The document worker could not be started; check the local Python configuration.',
  WORKER_IO_FAILED: 'Communication with the document worker failed.',
  WORKER_FAILED: 'The document worker failed to extract this document.',
  INVALID_PROTOCOL: 'The document worker returned an invalid response.',
  INVALID_REQUEST: 'The document worker received an invalid request.',
  DEPENDENCY_MISSING: 'Document parser dependencies are unavailable. Ask an administrator to install requirements-documents.txt.',
  INVALID_DOCUMENT: 'The document is damaged, invalid, or unsupported by its parser.',
  UNSAFE_ARCHIVE: 'The Office archive is unsafe or exceeds archive resource limits.',
  PDF_ENCRYPTED: 'Encrypted PDFs are unsupported; decrypt the PDF before retrying.',
  PDF_NO_TEXT_OCR: 'The PDF has no extractable text. Scanned pages require OCR before import; this module does not perform OCR.',
  NO_TEXT: 'The document contains no extractable text.',
  TEXT_TOO_LARGE: 'Extracted text exceeds the 512 Ki character limit; split the document before importing.',
  DOCUMENT_COMPLEXITY: 'The document exceeds parser complexity limits; split it before importing.',
});
const WORKER_CODES = new Set([
  'INVALID_REQUEST', 'EMPTY_INPUT', 'INPUT_TOO_LARGE', 'LEGACY_FORMAT', 'MACRO_FORMAT',
  'UNSUPPORTED_FORMAT', 'SIGNATURE_MISMATCH', 'DEPENDENCY_MISSING', 'INVALID_DOCUMENT',
  'UNSAFE_ARCHIVE', 'PDF_ENCRYPTED', 'PDF_NO_TEXT_OCR', 'NO_TEXT', 'TEXT_TOO_LARGE',
  'DOCUMENT_COMPLEXITY',
]);
const SUPPORTED = new Set(['.pdf', '.docx', '.xlsx', '.pptx']);
const LEGACY = new Set(['.doc', '.xls', '.ppt']);
const MACROS = new Set(['.docm', '.dotm', '.xlsm', '.xltm', '.xlam', '.xlsb', '.pptm', '.potm', '.ppsm', '.sldm']);

export class DocumentExtractionError extends Error {
  constructor(code) {
    super(MESSAGES[code] ?? MESSAGES.WORKER_FAILED);
    this.name = 'DocumentExtractionError';
    this.code = Object.hasOwn(MESSAGES, code) ? code : 'WORKER_FAILED';
  }
}
const failure = (code) => new DocumentExtractionError(code);

function validateInput(input) {
  if (!input || typeof input !== 'object') throw failure('INVALID_ARGUMENT');
  const { filename, bytes, signal } = input;
  if (typeof filename !== 'string' || !filename.trim() || filename.length > 1024 || /[\x00/\\]/u.test(filename)) {
    throw failure('INVALID_FILENAME');
  }
  if (!Buffer.isBuffer(bytes)) throw failure('INVALID_BYTES');
  if (signal != null && (typeof signal.aborted !== 'boolean'
    || typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) {
    throw failure('INVALID_ARGUMENT');
  }
  if (signal?.aborted) throw failure('CANCELLED');
  const extension = /\.[^.]+$/u.exec(filename)?.[0].toLowerCase() ?? '';
  if (LEGACY.has(extension)) throw failure('LEGACY_FORMAT');
  if (MACROS.has(extension)) throw failure('MACRO_FORMAT');
  if (!SUPPORTED.has(extension)) throw failure('UNSUPPORTED_FORMAT');
  if (bytes.length === 0) throw failure('EMPTY_INPUT');
  if (bytes.length > DOCUMENT_LIMITS.inputBytes) throw failure('INPUT_TOO_LARGE');
  const signature = extension === '.pdf' ? Buffer.from('%PDF-') : Buffer.from([0x50, 0x4b, 0x03, 0x04]);
  if (!bytes.subarray(0, signature.length).equals(signature)) throw failure('SIGNATURE_MISMATCH');
  return { extension, bytes, signal };
}

function decodeResponse(chunks, exitCode, exitSignal) {
  let response;
  try {
    response = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw failure(exitCode === 0 && !exitSignal ? 'INVALID_PROTOCOL' : 'WORKER_FAILED');
  }
  if (!response || typeof response !== 'object' || Array.isArray(response)) throw failure('INVALID_PROTOCOL');
  if (Object.hasOwn(response, 'error')) {
    // Never trust or echo the worker's message, traceback, filename or document text.
    const code = response.error?.code;
    throw failure(WORKER_CODES.has(code) ? code : 'WORKER_FAILED');
  }
  if (exitCode !== 0 || exitSignal) throw failure('WORKER_FAILED');
  if (Object.keys(response).length !== 1 || typeof response.text !== 'string') throw failure('INVALID_PROTOCOL');
  const text = response.text.replaceAll('\0', '').trim();
  if (text.length > DOCUMENT_LIMITS.textChars) throw failure('TEXT_TOO_LARGE');
  if (!text) throw failure('NO_TEXT');
  return { text };
}

/**
 * Local composition/test hook only. Never populate these options from HTTP or Agent data.
 * runner has node:child_process.spawn's signature and returns a ChildProcess-like object.
 * executable is a single executable name/path, not a shell command or argument list.
 * Tests may lower (never raise) timeoutMs/outputBytes. Production defaults are fixed.
 */
export function createDocumentExtractor({
  runner = spawn,
  executable = process.env.MEMOS_PYTHON || 'python',
  timeoutMs = DOCUMENT_LIMITS.timeoutMs,
  outputBytes = DOCUMENT_LIMITS.outputBytes,
} = {}) {
  if (typeof runner !== 'function' || typeof executable !== 'string' || !executable.trim() || executable.includes('\0')
    || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > DOCUMENT_LIMITS.timeoutMs
    || !Number.isInteger(outputBytes) || outputBytes < 1 || outputBytes > DOCUMENT_LIMITS.outputBytes) {
    throw failure('INVALID_ARGUMENT');
  }
  return async function extract(input) {
    const { extension, bytes, signal } = validateInput(input);
    const request = JSON.stringify({ extension, base64: bytes.toString('base64') });
    return new Promise((resolve, reject) => {
      let child;
      let settled = false;
      let timer;
      let received = 0;
      const chunks = [];
      const terminate = () => {
        try { child?.stdin?.destroy(); } catch { /* Best-effort shutdown, never surface raw errors. */ }
        try { child?.kill('SIGKILL'); } catch { /* Windows also terminates the direct Python child. */ }
      };
      const finish = (error, value, kill = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        chunks.length = 0;
        if (kill) terminate();
        if (error) reject(error);
        else resolve(value);
      };
      const onAbort = () => finish(failure('CANCELLED'), undefined, true);
      const onData = (chunk, retain) => {
        if (settled) return;
        try {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          received += buffer.length;
          if (received > outputBytes) {
            finish(failure('OUTPUT_LIMIT'), undefined, true);
          } else if (retain) {
            chunks.push(buffer);
          }
        } catch {
          finish(failure('WORKER_IO_FAILED'), undefined, true);
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) { onAbort(); return; }
      try {
        child = runner(executable, ['-I', '-B', '-X', 'utf8', WORKER], {
          shell: false,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        if (!child || typeof child.on !== 'function' || typeof child.kill !== 'function'
          || !child.stdin || !child.stdout || !child.stderr) throw new Error('Invalid runner');
        // Keep error handlers attached through shutdown: late errors must not be unhandled.
        child.on('error', (error) => finish(failure(error?.code === 'ENOENT' ? 'PYTHON_NOT_FOUND' : 'WORKER_START_FAILED'), undefined, true));
        child.stdin.on('error', (error) => {
          // EPIPE commonly precedes an informative worker error/close (e.g. missing dependency).
          if (error?.code !== 'EPIPE') finish(failure('WORKER_IO_FAILED'), undefined, true);
        });
        child.stdout.on('error', () => finish(failure('WORKER_IO_FAILED'), undefined, true));
        child.stderr.on('error', () => finish(failure('WORKER_IO_FAILED'), undefined, true));
        child.stdout.on('data', (chunk) => onData(chunk, true));
        child.stderr.on('data', (chunk) => onData(chunk, false));
        child.on('close', (code, closeSignal) => {
          if (settled) return;
          try { finish(undefined, decodeResponse(chunks, code, closeSignal)); }
          catch (error) { finish(error instanceof DocumentExtractionError ? error : failure('WORKER_FAILED')); }
        });
        if (settled) { terminate(); return; }
        timer = setTimeout(() => finish(failure('TIMEOUT'), undefined, true), timeoutMs);
        child.stdin.end(request, 'utf8');
      } catch (error) {
        finish(failure(error?.code === 'ENOENT' ? 'PYTHON_NOT_FOUND' : 'WORKER_START_FAILED'), undefined, true);
      }
    });
  };
}

/** Extract from in-memory bytes only; no paths, installs, downloads or OCR. */
export async function extractDocument({ filename, bytes, signal } = {}) {
  return createDocumentExtractor()({ filename, bytes, signal });
}
