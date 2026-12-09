import {getDocument, GlobalWorkerOptions} from './vendor/pdfjs/pdf.min.mjs';

GlobalWorkerOptions.workerSrc = new URL('./vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;

const bbcFooter = /^(?:.*©\s*British Broadcasting Corporation.*|bbc(?:learningenglish|\.co\.uk).*Page\s+\d+\s+of\s+\d+|Page\s+\d+\s+of\s+\d+)$/i;

export function transcriptText(pages) {
  const lines = pages.flat().map(line => line.trim()).filter(Boolean);
  const bbc = lines.some(line => /BBC LEARNING ENGLISH|British Broadcasting Corporation/i.test(line));
  if (!bbc) return pages.map(page => page.join(' ').replace(/\s+/g, ' ').trim()).join('\n');
  const body = lines.filter(line => !bbcFooter.test(line));
  const header = body.findIndex(line => /word.for.word script/i.test(line));
  const transcript = header < 0 ? body : body.slice(header + 1);
  // The BBC PDF puts recurring speaker names on their own lines before each turn.
  const namePattern = /^[A-Z][a-z]+(?: [A-Z][a-z]+)?$/;
  const counts = new Map();
  for (const line of transcript) {
    if (namePattern.test(line)) counts.set(line, (counts.get(line) || 0) + 1);
  }
  const turns = [];
  let speaker = '', words = [];
  const flush = () => {
    if (words.length) turns.push((speaker ? speaker + ': ' : '') + words.join(' '));
    words = [];
  };
  for (const line of transcript) {
    if ((counts.get(line) || 0) >= 2) {
      flush();
      speaker = line;
    } else {
      words.push(line);
    }
  }
  flush();
  return turns.join('\n\n');
}

export async function readPdfTranscript(file, progress = () => {}) {
  if (!file.size || file.size > 15 * 1024 * 1024) throw Error('请选择 15 MB 以内的 PDF。');
  const task = getDocument({
    data: new Uint8Array(await file.arrayBuffer()),
    isEvalSupported: false,
    disableFontFace: true,
    useWasm: false,
    useSystemFonts: false,
    stopAtErrors: true,
  });
  // Reject protected documents immediately so the import dialog never waits indefinitely.
  task.onPassword = () => { void task.destroy(); };
  const timeout = setTimeout(() => { void task.destroy(); }, 30000);
  try {
    const pdf = await task.promise;
    if (pdf.numPages > 80) throw Error('每次最多导入 80 页 PDF。请拆分后重试。');
    const pages = [];
    let size = 0;
    for (let number = 1; number <= pdf.numPages; number++) {
      const page = await pdf.getPage(number);
      const {items} = await page.getTextContent();
      const lines = [];
      let line = '', previousY = null;
      const flush = () => { if (line.trim()) lines.push(line); line = ''; };
      for (const item of items) {
        if (!('str' in item)) continue;
        const y = item.transform[5];
        if (previousY != null && Math.abs(y - previousY) > 3) flush();
        line += item.str;
        size += item.str.length;
        if (size > 80000) throw Error('PDF 正文超过 8 万字符，请拆分后重试。');
        previousY = y;
        if (item.hasEOL) flush();
      }
      flush();
      pages.push(lines);
      progress(number, pdf.numPages);
    }
    const text = transcriptText(pages);
    if (text.replace(/\s/g, '').length < 10) throw Error('PDF 中没有可提取的正文。扫描件可以先做 OCR，再导入识别后的 PDF 或 TXT。');
    return text;
  } catch (error) {
    if (error.name === 'PasswordException' || task.destroyed) throw Error('PDF 读取已结束。请确认文件无需密码、可以复制文本，再试一次。');
    if (error.name === 'InvalidPDFException') throw Error('PDF 无法读取，请重新下载原文件。');
    throw error;
  } finally {
    clearTimeout(timeout);
    await task.destroy().catch(() => {});
  }
}

