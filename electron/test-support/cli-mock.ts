import { chmodSync, writeFileSync } from 'node:fs';
import { chmod, writeFile } from 'node:fs/promises';
import * as path from 'node:path';

function stripJsExt(fileName: string): string {
  return fileName.replace(/\.(?:[cm]?js)$/i, '');
}

function resolveWindowsScriptName(baseName: string, source: string): string {
  if (/\.(?:[cm]?js)$/i.test(baseName)) return baseName;
  return /^\s*import\s+/m.test(source) ? `${baseName}.mjs` : `${baseName}.cjs`;
}

/**
 * Generates a Windows `.cmd` shim matching `NODE_SHIM_LINE_RE` in `electron/cli-runtime.ts`
 * so `resolveWindowsBatchShim` launches `node.exe` + script directly without `cmd.exe`
 * 8,191-char / quoting overhead, while still working if invoked via `cmd.exe`.
 */
export function buildWindowsNodeShim(targetJsName: string, nodeExe = process.execPath): string {
  return `@echo off\r\n@"${nodeExe}" "%~dp0\\${targetJsName}" %*\r\n`;
}

/**
 * Writes an executable Node.js mock CLI script.
 * - On POSIX: writes `scriptPath` with `0o755` permissions and returns `scriptPath`.
 * - On Windows (`win32`): writes the JS script (appending `.mjs`/`.cjs` when extensionless)
 *   plus a paired `<base>.cmd` shim invoking `process.execPath`, returning the `.cmd` path.
 */
export async function writeNodeCliMock(scriptPath: string, source: string): Promise<string> {
  const isWin = process.platform === 'win32';
  const dir = path.dirname(scriptPath);
  const baseName = path.basename(scriptPath);
  const actualScriptName = isWin ? resolveWindowsScriptName(baseName, source) : baseName;
  const actualScriptPath = path.join(dir, actualScriptName);
  await writeFile(actualScriptPath, source, 'utf8');
  if (!isWin) {
    await chmod(actualScriptPath, 0o755);
    return actualScriptPath;
  }
  const cmdPath = path.join(dir, `${stripJsExt(baseName)}.cmd`);
  await writeFile(cmdPath, buildWindowsNodeShim(actualScriptName), 'utf8');
  return cmdPath;
}

export function writeNodeCliMockSync(scriptPath: string, source: string): string {
  const isWin = process.platform === 'win32';
  const dir = path.dirname(scriptPath);
  const baseName = path.basename(scriptPath);
  const actualScriptName = isWin ? resolveWindowsScriptName(baseName, source) : baseName;
  const actualScriptPath = path.join(dir, actualScriptName);
  writeFileSync(actualScriptPath, source, 'utf8');
  if (!isWin) {
    chmodSync(actualScriptPath, 0o755);
    return actualScriptPath;
  }
  const cmdPath = path.join(dir, `${stripJsExt(baseName)}.cmd`);
  writeFileSync(cmdPath, buildWindowsNodeShim(actualScriptName), 'utf8');
  return cmdPath;
}

function escapePdfLiteral(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/**
 * Pure-JS minimal multi-page PDF generator for cross-platform `pdfjs-dist` tests on non-macOS
 * (where Quartz `osascript` is unavailable). Draws a filled 640×360 colored background rectangle
 * plus optional ASCII text lines on each page so both text extraction and visual-only drift
 * hashing can be verified end-to-end.
 */
export function buildMinimalColoredPdfBuffer(
  pages: Array<{ label: string; color: [number, number, number] }>,
): Buffer {
  const fontObjNum = 3;
  const pageObjNums: number[] = [];
  let nextObjNum = 4;
  for (let i = 0; i < pages.length; i += 1) {
    pageObjNums.push(nextObjNum);
    nextObjNum += 2;
  }

  const objs: string[] = [
    `1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`,
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pages.length} >>\nendobj\n`,
    `${fontObjNum} 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`,
  ];

  for (let i = 0; i < pages.length; i += 1) {
    const pageObjNum = pageObjNums[i];
    const contentObjNum = pageObjNum + 1;
    const [r, g, b] = pages[i].color;
    const lines = pages[i].label
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    const rectOp = `${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg 0 0 640 360 re f`;
    const textOp = lines.length
      ? `0 0 0 rg BT /F1 24 Tf 40 280 Td 30 TL ${lines
          .map((line, idx) => `${idx > 0 ? 'T* ' : ''}(${escapePdfLiteral(line)}) Tj`)
          .join(' ')} ET`
      : '';
    const stream = `${rectOp}\n${textOp}\n`;
    objs.push(
      `${pageObjNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 640 360] /Resources << /Font << /F1 ${fontObjNum} 0 R >> >> /Contents ${contentObjNum} 0 R >>\nendobj\n`,
    );
    objs.push(
      `${contentObjNum} 0 obj\n<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream\nendobj\n`,
    );
  }

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += obj;
  }
  const xrefPos = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}
