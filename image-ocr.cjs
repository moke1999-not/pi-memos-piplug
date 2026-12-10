const { spawn } = require('node:child_process');
async function recognizeImage(bytes, language, signal, run = spawn) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 1024 * 1024) throw new Error('图片大小必须在 1 MiB 以内。');
  if (!['eng', 'chi_sim', 'chi_sim+eng'].includes(language)) throw new Error('请选择有效的 OCR 语言。');
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = run('tesseract', ['stdin', 'stdout', '-l', language], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const parts = [];
    let size = 0;
    let done = false;
    const timer = setTimeout(() => fail(new Error('本机 OCR 超时。')), 18000);
    const abort = () => fail(signal.reason);
    function finish(error, text) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(text);
    }
    function fail(error) { finish(error); child.kill('SIGKILL'); }
    child.on('error', error => finish(new Error(error.code === 'ENOENT' ? '请安装 Tesseract 并将其加入 PATH。' : '无法启动本机 OCR。')));
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') fail(new Error('无法将图片传给本机 OCR。')); });
    child.stdout.on('error', () => fail(new Error('无法读取本机 OCR 输出。')));
    child.stdout.on('data', chunk => {
      if (done) return;
      size += chunk.length;
      if (size > 256 * 1024) fail(new Error('OCR 正文超过导入上限。'));
      else parts.push(chunk);
    });
    child.on('close', code => {
      if (done) return;
      if (code !== 0) return finish(new Error('本机 OCR 失败，请检查图片格式和语言包。'));
      try {
        const value = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)).trim();
        if (!value || value.includes('\0')) throw new Error('未识别到可导入的图片文字。');
        finish(null, value);
      } catch (error) { finish(error); }
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) return abort();
    child.stdin.end(bytes);
  });
}
module.exports = { recognizeImage };
