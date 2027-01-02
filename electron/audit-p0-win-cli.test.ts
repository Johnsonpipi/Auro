import assert from 'node:assert/strict';
import type { ChildProcess, execFile as execFileType, SpawnOptions, spawnSync as spawnSyncType } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import {
  clearAgyModelCache,
  generateJsonViaAgyCli,
  listAgyModels,
  openAgyAcpSession,
  testAgyAgentChannel,
  withAgyJsonSession,
} from './agy-cli';
import {
  generateJsonViaClaudeCli,
  prepareClaudeJsonSchemaArg,
  runClaudeExecTurn,
  testClaudeAgentChannel,
} from './claude-cli';
import {
  assertSafeCliEffort,
  assertSafeCliModelName,
  assertSafeCliSessionId,
  escapeCmdExeArg,
  isWindowsBatchFilePath,
  reapActiveCliProcesses,
  resolveCliSpawnCommand,
  resolveWindowsBatchShim,
  spawnCliProcess,
  terminateChildProcess,
  toStrictJsonSchema,
} from './cli-runtime';
import {
  baseCodexExecArgs,
  buildCodexResumeArgs,
  generateJsonViaCodexCli,
  runCodexExecTurn,
  testStudioAgentChannel,
} from './codex-cli';
import { SLIDE_HTML_SCHEMA } from './studio-ai';
import { buildWindowsNodeShim, writeNodeCliMock } from './test-support/cli-mock';

// ── Helper: Faithful cmd.exe two-pass + Win32 CRT CommandLineToArgvW simulator ──

interface CmdPassResult {
  output: string;
  unescapedMetaOutsideQuotes: string[];
  expandedEnvVars: string[];
  endedInQuotes: boolean;
}

/**
 * Simulates Windows `cmd.exe` Phase 1 (env expansion, Pass 1 only) + Phase 2
 * (caret/quote/metacharacter lexing) on an argument tail.
 */
function simulateCmdExeLex(
  input: string,
  opts: { expandEnv?: boolean; env?: Record<string, string> },
): CmdPassResult {
  const expandedEnvVars: string[] = [];
  let line = input;

  // Phase 1: `%VAR%` expansion (occurs in `/c` Pass 1; batch `%*` substitution does NOT re-expand `%VAR%`).
  if (opts.expandEnv) {
    const env = opts.env ?? {};
    let out = '';
    let i = 0;
    while (i < line.length) {
      if (line[i] === '%') {
        const nextPct = line.indexOf('%', i + 1);
        if (nextPct > i + 1) {
          const name = line.slice(i + 1, nextPct);
          const envKey = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
          if (envKey !== undefined) {
            expandedEnvVars.push(name);
            out += env[envKey];
            i = nextPct + 1;
            continue;
          }
        }
      }
      out += line[i];
      i += 1;
    }
    line = out;
  }

  // Phase 2: Quote state toggling, caret escaping, and metacharacter detection.
  let inQuotes = false;
  let output = '';
  const unescapedMetaOutsideQuotes: string[] = [];
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (!inQuotes && ch === '^' && i + 1 < line.length) {
      output += line[i + 1];
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      output += '"';
      continue;
    }
    if (!inQuotes && '&|<>()'.includes(ch)) {
      unescapedMetaOutsideQuotes.push(ch);
    }
    output += ch;
  }

  return { output, unescapedMetaOutsideQuotes, expandedEnvVars, endedInQuotes: inQuotes };
}

/**
 * Simulates Win32 CRT / `CommandLineToArgvW` parsing of a single argv token produced by Pass 2.
 */
function parseWin32CrtArgv(cmdLine: string): string[] {
  const args: string[] = [];
  let i = 0;
  while (i < cmdLine.length) {
    while (i < cmdLine.length && (cmdLine[i] === ' ' || cmdLine[i] === '\t')) i += 1;
    if (i >= cmdLine.length) break;
    let cur = '';
    let inQuotes = false;
    while (i < cmdLine.length) {
      const ch = cmdLine[i];
      if (!inQuotes && (ch === ' ' || ch === '\t')) break;
      if (ch === '\\') {
        let bsCount = 0;
        while (i < cmdLine.length && cmdLine[i] === '\\') {
          bsCount += 1;
          i += 1;
        }
        if (i < cmdLine.length && cmdLine[i] === '"') {
          cur += '\\'.repeat(Math.floor(bsCount / 2));
          if (bsCount % 2 === 1) {
            cur += '"';
          } else {
            inQuotes = !inQuotes;
          }
          i += 1;
        } else {
          cur += '\\'.repeat(bsCount);
        }
        continue;
      }
      if (ch === '"') {
        inQuotes = !inQuotes;
        i += 1;
        continue;
      }
      cur += ch;
      i += 1;
    }
    args.push(cur);
  }
  return args;
}

const STRICT_JSON_MODE_SETTINGS_FIXTURE = JSON.stringify({
  agentMode: '',
  toolPermission: 'strict',
  permissions: {
    deny: ['command(*)', 'write_file(*)', 'read_file(*)', 'read_url(*)', 'mcp(*)'],
  },
});

// ── 1. P0-2: Batch extension normalization & double-layer BatBadBut escaping ──

test('P0-2: isWindowsBatchFilePath normalizes trailing dots and spaces on Windows batch paths', () => {
  assert.equal(isWindowsBatchFilePath('C:\\Tools\\claude.cmd'), true);
  assert.equal(isWindowsBatchFilePath('C:\\Tools\\claude.CMD'), true);
  assert.equal(isWindowsBatchFilePath('C:\\Tools\\claude.bat'), true);
  assert.equal(isWindowsBatchFilePath('C:\\Tools\\claude.cmd.'), true);
  assert.equal(isWindowsBatchFilePath('C:\\Tools\\claude.cmd..'), true);
  assert.equal(isWindowsBatchFilePath('C:\\Tools\\claude.cmd '), true);
  assert.equal(isWindowsBatchFilePath('C:\\Tools\\claude.cmd . '), true);
  assert.equal(isWindowsBatchFilePath('C:\\Tools\\claude.bat.  '), true);
  assert.equal(isWindowsBatchFilePath('C:\\Tools\\claude.cmd\n'), true);

  assert.equal(isWindowsBatchFilePath('C:\\Tools\\claude.exe'), false);
  assert.equal(isWindowsBatchFilePath('C:\\Tools\\claude.cmd.exe'), false);
  assert.equal(isWindowsBatchFilePath('C:\\Tools\\dir.cmd\\claude.exe'), false);

  // resolveCliSpawnCommand must wrap `.cmd.` and ` .cmd ` variants via cmd.exe and strip trailing dots/spaces
  for (const variant of ['C:\\Tools\\claude.cmd.', 'C:\\Tools\\claude.cmd ', 'C:\\Tools\\claude.cmd . ']) {
    const spec = resolveCliSpawnCommand(variant, ['--version'], {
      platform: 'win32',
      comSpec: 'C:\\Windows\\System32\\cmd.exe',
      resolveBatchShim: false,
    });
    assert.equal(spec.command, 'C:\\Windows\\System32\\cmd.exe');
    assert.equal(spec.windowsVerbatimArguments, true);
    assert.ok(spec.args[3].startsWith('""C:\\Tools\\claude.cmd" '));
  }

  // Control characters in trailing-dot batch path must still be rejected
  assert.throws(
    () => resolveCliSpawnCommand('C:\\Tools\\claude.cmd\n', ['--version'], { platform: 'win32' }),
    /disallowed characters/i,
  );
});

test('P0-2: escapeCmdExeArg double-layer escaping prevents BatBadBut quote flip & metachar injection across Pass 1 + Pass 2 + CRT', () => {
  const slideSchemaJson = JSON.stringify(toStrictJsonSchema(SLIDE_HTML_SCHEMA));
  assert.ok(slideSchemaJson.includes('<section'), 'SLIDE_HTML_SCHEMA fixture must contain <section> tags');

  const cases = [
    { name: 'BatBadBut calc PoC', value: 'x"&calc&"' },
    { name: 'BatBadBut env + calc PoC', value: 'x"%COMSPEC%"&calc&"' },
    { name: 'SLIDE_HTML_SCHEMA JSON', value: slideSchemaJson },
    { name: 'STRICT_JSON_MODE_SETTINGS JSON', value: STRICT_JSON_MODE_SETTINGS_FIXTURE },
    { name: 'env var %PATH%', value: '%PATH%' },
    { name: 'multiple env vars %PATH%%COMSPEC%', value: 'pre %PATH% mid %COMSPEC% 100%' },
    { name: 'carets + pipes + redirects + parens + bang', value: 'a^&b^|c<d>e(f)!VAR!^' },
    { name: 'caret-percent combinations', value: 'a^%b%^c%%d' },
    { name: 'backslashes and quotes', value: 'nested\\"quote\\\\" and trailing\\' },
    { name: 'empty string', value: '' },
  ];

  const mockEnv = {
    PATH: 'C:\\Windows\\System32',
    COMSPEC: 'C:\\Windows\\System32\\cmd.exe',
    VAR: 'EXPANDED',
  };

  for (const tc of cases) {
    const spec = resolveCliSpawnCommand('C:\\Users\\Alice\\AppData\\Roaming\\npm\\claude.cmd', ['--arg', tc.value], {
      platform: 'win32',
      comSpec: 'C:\\Windows\\System32\\cmd.exe',
      resolveBatchShim: false,
    });
    assert.equal(spec.windowsVerbatimArguments, true);
    const rawCmdArg = spec.args[3];
    // cmd.exe /s strips only the outermost first and last `"`
    assert.equal(rawCmdArg.startsWith('"') && rawCmdArg.endsWith('"'), true);
    const strippedOuter = rawCmdArg.slice(1, -1);
    const prefix = '"C:\\Users\\Alice\\AppData\\Roaming\\npm\\claude.cmd" ';
    assert.equal(strippedOuter.startsWith(prefix), true);
    const pass1TailInput = strippedOuter.slice(prefix.length);

    // Pass 1: cmd.exe /d /s /c evaluates the command line before invoking the .cmd shim
    const pass1 = simulateCmdExeLex(pass1TailInput, { expandEnv: true, env: mockEnv });
    assert.deepEqual(
      pass1.expandedEnvVars,
      [],
      `[${tc.name}] Pass 1 must not expand env vars`,
    );
    assert.deepEqual(
      pass1.unescapedMetaOutsideQuotes,
      [],
      `[${tc.name}] Pass 1 must have zero unescaped metacharacters outside quotes`,
    );
    assert.equal(pass1.endedInQuotes, false, `[${tc.name}] Pass 1 must keep balanced quote state`);

    // Pass 2: inside `.cmd` (`"%_prog%" "%dp0%\cli.js" %*`), cmd.exe re-parses `%*`
    const pass2 = simulateCmdExeLex(pass1.output, { expandEnv: false });
    assert.deepEqual(
      pass2.unescapedMetaOutsideQuotes,
      [],
      `[${tc.name}] Pass 2 (%*) must NOT flip quote state or expose unescaped metacharacters`,
    );
    assert.equal(pass2.endedInQuotes, false, `[${tc.name}] Pass 2 must keep quote state false`);

    // Pass 3: target node.exe CRT parses the resulting command line into argv
    const parsedArgv = parseWin32CrtArgv(pass2.output);
    assert.deepEqual(
      parsedArgv,
      ['--arg', tc.value],
      `[${tc.name}] target process must recover exact original argument`,
    );
  }

  // Control characters must still throw
  assert.throws(() => escapeCmdExeArg('ok\ncalc'), /disallowed control characters/i);
  assert.throws(() => escapeCmdExeArg('ok\rcalc'), /disallowed control characters/i);
  assert.throws(() => escapeCmdExeArg('ok\0calc'), /disallowed control characters/i);
});

// ── 2. P0-2: npm / scoop `.cmd` shim resolution to direct `node.exe` / `.exe` ──

test('P0-2: resolveWindowsBatchShim & spawnCliProcess launch npm and scoop .cmd shims directly without cmd.exe', async () => {
  const npmShimContent = [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ')',
    '',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" --no-warnings "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*',
  ].join('\r\n');

  const shimPath = 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\claude.cmd';
  const entryPath = 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js';
  const pathNodeExe = 'C:\\Program Files\\nodejs\\node.exe';
  const siblingNodeExe = 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\node.exe';

  // 2a. Resolves node.exe from PATH (including quoted PATH entry) when sibling node.exe is absent
  const existingFromPath = new Set([shimPath.toLowerCase(), entryPath.toLowerCase(), pathNodeExe.toLowerCase()]);
  const viaPath = resolveCliSpawnCommand(
    `${shimPath}. `, // trailing dot + space must still resolve cleanly!
    ['-p', '--json-schema', JSON.stringify(toStrictJsonSchema(SLIDE_HTML_SCHEMA))],
    {
      platform: 'win32',
      env: { PATH: '"C:\\Program Files\\nodejs";C:\\Windows\\System32' },
      existsSyncImpl: (p) => existingFromPath.has(p.toLowerCase()),
      readFileSyncImpl: () => npmShimContent,
    },
  );
  assert.equal(viaPath.command, pathNodeExe);
  assert.equal(viaPath.windowsVerbatimArguments, false);
  assert.equal(viaPath.windowsHide, true);
  assert.equal(viaPath.args[0], '--no-warnings');
  assert.equal(viaPath.args[1], entryPath);
  assert.equal(viaPath.args[2], '-p');
  assert.equal(viaPath.args[3], '--json-schema');
  assert.equal(viaPath.args[4], JSON.stringify(toStrictJsonSchema(SLIDE_HTML_SCHEMA)));

  // 2b. Prefers sibling node.exe when present (matching npm cmd-shim precedence)
  const existingSibling = new Set([
    shimPath.toLowerCase(),
    entryPath.toLowerCase(),
    siblingNodeExe.toLowerCase(),
    pathNodeExe.toLowerCase(),
  ]);
  const viaSibling = resolveCliSpawnCommand(shimPath, ['--version'], {
    platform: 'win32',
    env: { PATH: 'C:\\Program Files\\nodejs' },
    existsSyncImpl: (p) => existingSibling.has(p.toLowerCase()),
    readFileSyncImpl: () => npmShimContent,
  });
  assert.equal(viaSibling.command, siblingNodeExe);
  assert.deepEqual(viaSibling.args, ['--no-warnings', entryPath, '--version']);

  // 2c. Legacy npm shim format (`@IF EXIST "%~dp0\node.exe"`) resolves cleanly
  const legacyShim = [
    '@IF EXIST "%~dp0\\node.exe" (',
    '  "%~dp0\\node.exe"  "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
    ') ELSE (',
    '  @SETLOCAL',
    '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
    '  node  "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
    ')',
  ].join('\r\n');
  const codexShim = 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex.cmd';
  const codexEntry = 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js';
  const codexExisting = new Set([codexShim.toLowerCase(), codexEntry.toLowerCase(), pathNodeExe.toLowerCase()]);
  const codexDirect = resolveWindowsBatchShim(codexShim, ['exec', '--json', '-'], {
    env: { PATH: 'C:\\Program Files\\nodejs' },
    existsSyncImpl: (p) => codexExisting.has(p.toLowerCase()),
    readFileSyncImpl: () => legacyShim,
  });
  assert.deepEqual(codexDirect, {
    command: pathNodeExe,
    args: [codexEntry, 'exec', '--json', '-'],
  });

  // 2d. Scoop native .exe shim resolves directly without cmd.exe
  const scoopShim = 'C:\\Users\\Alice\\scoop\\shims\\agy.cmd';
  const scoopExe = 'C:\\Users\\Alice\\scoop\\apps\\agy\\current\\agy.exe';
  const scoopExisting = new Set([scoopShim.toLowerCase(), scoopExe.toLowerCase()]);
  const scoopDirect = resolveCliSpawnCommand(scoopShim, ['--settings', STRICT_JSON_MODE_SETTINGS_FIXTURE], {
    platform: 'win32',
    existsSyncImpl: (p) => scoopExisting.has(p.toLowerCase()),
    readFileSyncImpl: () => `@echo off\r\n@"${scoopExe}" %*\r\n`,
  });
  assert.equal(scoopDirect.command, scoopExe);
  assert.deepEqual(scoopDirect.args, ['--settings', STRICT_JSON_MODE_SETTINGS_FIXTURE]);
  assert.equal(scoopDirect.windowsVerbatimArguments, false);

  // 2e. Fail-closed fallbacks to cmd.exe when custom SET / CALL / missing node.exe / missing entry
  const customEnvShim = '@echo off\r\nSET "NODE_PATH=C:\\pnpm\\global"\r\nnode "%~dp0\\cli.js" %*\r\n';
  const fallbackCustomEnv = resolveCliSpawnCommand(shimPath, ['--version'], {
    platform: 'win32',
    comSpec: 'C:\\Windows\\System32\\cmd.exe',
    env: { PATH: 'C:\\Program Files\\nodejs' },
    existsSyncImpl: () => true,
    readFileSyncImpl: () => customEnvShim,
  });
  assert.equal(fallbackCustomEnv.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(fallbackCustomEnv.windowsVerbatimArguments, true);

  const callOtherShim = '@echo off\r\nCALL "%~dp0\\env.cmd"\r\nnode "%~dp0\\cli.js" %*\r\n';
  assert.equal(
    resolveWindowsBatchShim(shimPath, ['--version'], {
      env: { PATH: 'C:\\Program Files\\nodejs' },
      existsSyncImpl: () => true,
      readFileSyncImpl: () => callOtherShim,
    }),
    null,
  );

  // Missing node.exe falls back safely to cmd.exe
  const fallbackNoNode = resolveCliSpawnCommand(shimPath, ['--version'], {
    platform: 'win32',
    comSpec: 'C:\\Windows\\System32\\cmd.exe',
    env: { PATH: '' },
    existsSyncImpl: (p) => p.toLowerCase() === entryPath.toLowerCase(),
    readFileSyncImpl: () => npmShimContent,
  });
  assert.equal(fallbackNoNode.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(fallbackNoNode.windowsVerbatimArguments, true);

  // 2f. End-to-end real-disk shim + spawnCliProcess test
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'aside-win-shim-test-'));
  try {
    const entryDir = path.join(tmpDir, 'node_modules', '@anthropic-ai', 'claude-code');
    await mkdir(entryDir, { recursive: true });
    const realEntry = path.join(entryDir, 'cli.js');
    const realNode = path.join(tmpDir, 'node.exe');
    const realShim = path.join(tmpDir, 'claude.cmd');
    await writeFile(realEntry, '// cli entry\n', 'utf8');
    await writeFile(realNode, 'stub', 'utf8');
    await writeFile(realShim, npmShimContent, 'utf8');

    const captured: Array<{ command: string; args: readonly string[]; options: SpawnOptions }> = [];
    const fakeSpawn = ((command: string, args: readonly string[], options: SpawnOptions) => {
      captured.push({ command, args, options });
      return new EventEmitter() as unknown as ChildProcess;
    }) as unknown as typeof import('child_process').spawn;

    spawnCliProcess(realShim, ['-p', '--model', 'claude-sonnet-4-5'], {
      platform: 'win32',
      env: { PATH: tmpDir },
      spawnImpl: fakeSpawn,
    });
    assert.equal(captured.length, 1);
    assert.equal(captured[0].command, realNode);
    assert.deepEqual(captured[0].args, ['--no-warnings', realEntry, '-p', '--model', 'claude-sonnet-4-5']);
    assert.equal(captured[0].options.windowsVerbatimArguments, false);
    assert.equal(captured[0].options.windowsHide, true);
    assert.equal(captured[0].options.detached, false);

    // 2g. Test-support buildWindowsNodeShim resolves directly to node.exe + .mjs/.cjs without cmd.exe
    const helperShim = path.join(tmpDir, 'mock-helper.cmd');
    const helperScript = path.join(tmpDir, 'mock-helper.mjs');
    await writeFile(helperScript, '#!/usr/bin/env node\nconsole.log("ok");\n', 'utf8');
    await writeFile(helperShim, buildWindowsNodeShim('mock-helper.mjs', realNode), 'utf8');
    const helperSpec = resolveCliSpawnCommand(helperShim, ['--json-schema', '{"a":1}'], {
      platform: 'win32',
      env: { PATH: tmpDir },
    });
    assert.equal(helperSpec.command, realNode);
    assert.deepEqual(helperSpec.args, [helperScript, '--json-schema', '{"a":1}']);
    assert.equal(helperSpec.windowsVerbatimArguments, false);
    assert.equal(helperSpec.windowsHide, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// ── 3. P0-2 & P2-12: `--model`, `--effort`, and Claude `--resume` validation + schema length ──

test('P0-2 & P2-12: assertSafeCliModelName, assertSafeCliSessionId, and assertSafeCliEffort enforce strict whitelists', () => {
  // Valid model names must pass
  for (const okModel of [
    'claude-sonnet-4-5',
    'o3-mini',
    'gemini-2.5-pro',
    'provider/model:tag',
    'models/gemini-2.5-pro',
    'openrouter/anthropic/claude-3.5-sonnet:beta',
    'claude-3-5-sonnet-v2@20241022',
  ]) {
    assert.equal(assertSafeCliModelName(okModel), okModel);
  }
  assert.equal(assertSafeCliModelName(undefined), undefined);
  assert.equal(assertSafeCliModelName('   '), undefined);

  // Unsafe model names (injection, quotes, metacharacters, flag injection, control chars) must throw
  for (const badModel of [
    'x"&calc&"',
    'x\'&calc\'',
    '--dangerously-skip-permissions',
    '-m',
    'gpt-4o\ncalc',
    'gpt-4o\rcalc',
    'gpt-4o\0',
    'a&b',
    'a|b',
    'a<b',
    'a>b',
    'a^b',
    'a%PATH%',
    'a!VAR!',
    'a;id',
    'model with space',
  ]) {
    assert.throws(() => assertSafeCliModelName(badModel), /Invalid CLI model/, `should reject ${JSON.stringify(badModel)}`);
  }

  // Valid session IDs must pass
  for (const okId of ['sess_01', '550e8400-e29b-41d4-a716-446655440000', 'thr:1.2_3', 'abc.def']) {
    assert.equal(assertSafeCliSessionId(okId), okId);
  }
  assert.equal(assertSafeCliSessionId(undefined), undefined);
  assert.equal(assertSafeCliSessionId('   '), undefined);

  // Unsafe session IDs must throw
  for (const badId of ['-x', '--dangerously-skip-permissions', 'sess"&calc', '../escape', 'sess id', 'a;b', 'a\nb']) {
    assert.throws(() => assertSafeCliSessionId(badId), /Invalid CLI sessionId/, `should reject ${JSON.stringify(badId)}`);
  }

  assert.equal(assertSafeCliEffort('high'), 'high');
  assert.equal(assertSafeCliEffort('xhigh'), 'xhigh');
  assert.throws(() => assertSafeCliEffort('high"&calc'), /Invalid CLI effort/);
  assert.throws(() => assertSafeCliEffort('--flag'), /Invalid CLI effort/);
});

test('P0-2 & P2-12: claude-cli, codex-cli, and agy-cli execution layers reject injected --model / --effort / --resume before spawning', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'aside-cli-validate-'));
  try {
    const markerFile = path.join(tmpDir, 'must-not-spawn.txt');
    const mockBin = await writeNodeCliMock(
      path.join(tmpDir, 'mock-bin.mjs'),
      `#!/usr/bin/env node\nimport fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(markerFile)}, 'SPAWNED');\n`,
    );

    // Claude CLI execution sites
    await assert.rejects(
      () =>
        generateJsonViaClaudeCli('sys', 'user', { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } } }, {
          claudeBin: mockBin,
          model: 'x"&calc&"',
        }),
      /Invalid Claude model/,
    );
    await assert.rejects(
      () =>
        runClaudeExecTurn({
          claudeBin: mockBin,
          mcpUrl: 'http://127.0.0.1:9/mcp',
          toolNames: ['read_slide'],
          systemPrompt: 'sys',
          prompt: 'hi',
          model: 'claude-sonnet-4-5;calc',
        }),
      /Invalid Claude model/,
    );
    await assert.rejects(
      () =>
        runClaudeExecTurn({
          claudeBin: mockBin,
          mcpUrl: 'http://127.0.0.1:9/mcp',
          toolNames: ['read_slide'],
          systemPrompt: 'sys',
          prompt: 'hi',
          resumeSessionId: '--dangerously-skip-permissions',
        }),
      /Invalid Claude resumeSessionId/,
    );
    await assert.rejects(
      () =>
        runClaudeExecTurn({
          claudeBin: mockBin,
          mcpUrl: 'http://127.0.0.1:9/mcp',
          toolNames: ['read_slide'],
          systemPrompt: 'sys',
          prompt: 'hi',
          resumeSessionId: 'sess"&calc',
        }),
      /Invalid Claude resumeSessionId/,
    );
    await assert.rejects(
      () => testClaudeAgentChannel({ claudeBin: mockBin, claudeModel: 'x"&calc&"' }),
      /Invalid Claude model/,
    );

    // Codex CLI arg builders & execution sites
    assert.throws(() => baseCodexExecArgs('x"&calc&"'), /Invalid Codex model/);
    assert.throws(() => baseCodexExecArgs('o3-mini', { effort: 'high"&calc' as never }), /Invalid Codex effort/);
    assert.throws(
      () => buildCodexResumeArgs('thr_ok', 'mcp_servers.studio.url="http://127.0.0.1:1/mcp"', 'x"&calc&"'),
      /Invalid Codex model/,
    );
    await assert.rejects(
      () =>
        generateJsonViaCodexCli('sys', 'user', { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } } }, {
          cliBin: mockBin,
          model: 'x"&calc&"',
        }),
      /Invalid Codex model/,
    );
    await assert.rejects(
      () => testStudioAgentChannel({ engine: 'codex-cli', cliBin: mockBin, codexModel: 'x"&calc&"' }),
      /Invalid Codex model/,
    );

    // Agy CLI execution sites
    await assert.rejects(
      () =>
        generateJsonViaAgyCli(
          'sys',
          'user',
          { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } } },
          { agyBin: mockBin, model: 'x"&calc&"', minGapMs: 0 },
        ),
      /Invalid Antigravity model/,
    );
    await assert.rejects(
      () =>
        withAgyJsonSession(
          { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } } },
          { agyBin: mockBin, model: 'gemini-2.5-pro|calc', minGapMs: 0 },
          async () => 'never',
        ),
      /Invalid Antigravity model/,
    );
    await assert.rejects(
      () => testAgyAgentChannel({ agyBin: mockBin, agyModel: 'x"&calc&"' }),
      /Invalid Antigravity model/,
    );

    // Verify mock binary was NEVER spawned in any of the rejected cases above
    const entries = await readdir(tmpDir);
    assert.equal(entries.includes('must-not-spawn.txt'), false, 'no subprocess may spawn when validation rejects');
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('P2-12: prepareClaudeJsonSchemaArg keeps full schema for node.exe direct shims, compacts for cmd.exe fallback, and rejects impossible >8191 cmd lines', () => {
  const verboseProps: Record<string, unknown> = {};
  for (let i = 0; i < 35; i += 1) {
    verboseProps[`field_${i}`] = {
      type: 'STRING',
      description: `Detailed    multiline\n   instructions   for   field_${i}   with   "<section>content</section>"   and   extra   explanation   ${'A'.repeat(120)}`,
    };
  }
  const verboseSchema = {
    type: 'OBJECT',
    properties: verboseProps,
    required: Object.keys(verboseProps),
  };

  const shimBin = 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\claude.cmd';
  const entryPath = 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js';
  const nodeExe = 'C:\\Program Files\\nodejs\\node.exe';
  const npmShim = '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n';
  const baseArgs = ['-p', '--output-format', 'json'];

  // 1. Direct node.exe shim bypasses cmd.exe 8,191 limit -> preserves full descriptions verbatim
  const directSchemaJson = prepareClaudeJsonSchemaArg(shimBin, baseArgs, verboseSchema, {
    platform: 'win32',
    env: { PATH: 'C:\\Program Files\\nodejs' },
    existsSyncImpl: (p) => p.toLowerCase() === entryPath.toLowerCase() || p.toLowerCase() === nodeExe.toLowerCase(),
    readFileSyncImpl: () => npmShim,
  });
  assert.ok(directSchemaJson.includes('Detailed    multiline'), 'direct shim keeps full descriptions');

  // 2. Forced cmd.exe fallback (>7,800 chars escaped) strips non-structural descriptions so command fits under 8,191
  const fallbackSchemaJson = prepareClaudeJsonSchemaArg(shimBin, baseArgs, verboseSchema, {
    platform: 'win32',
    comSpec: 'C:\\Windows\\System32\\cmd.exe',
    resolveBatchShim: false,
  });
  const parsedFallback = JSON.parse(fallbackSchemaJson) as {
    type: string;
    additionalProperties: boolean;
    required: string[];
    properties: Record<string, { type: string; description?: string }>;
  };
  assert.equal(parsedFallback.type, 'object');
  assert.equal(parsedFallback.additionalProperties, false);
  assert.equal(parsedFallback.required.length, 35);
  assert.equal(parsedFallback.properties.field_0.type, 'string');
  assert.equal(parsedFallback.properties.field_0.description, undefined, 'cmd.exe fallback strips descriptions to fit 8,191');
  const finalSpec = resolveCliSpawnCommand(shimBin, [...baseArgs, '--json-schema', fallbackSchemaJson], {
    platform: 'win32',
    comSpec: 'C:\\Windows\\System32\\cmd.exe',
    resolveBatchShim: false,
  });
  assert.ok(finalSpec.args[3].length <= 8_191, `compacted cmd.exe arg length ${finalSpec.args[3].length} must fit <= 8191`);

  // 3. Even stripped schema exceeding 8,191 under cmd.exe fallback throws a clear actionable error
  const hugeProps: Record<string, unknown> = {};
  for (let i = 0; i < 300; i += 1) {
    hugeProps[`very_long_property_identifier_number_${i}`] = { type: 'STRING' };
  }
  assert.throws(
    () =>
      prepareClaudeJsonSchemaArg(shimBin, baseArgs, { type: 'OBJECT', properties: hugeProps }, {
        platform: 'win32',
        comSpec: 'C:\\Windows\\System32\\cmd.exe',
        resolveBatchShim: false,
      }),
    /8191/,
  );
});

// ── 4. P1-7: Windows child process tree reaping via taskkill /T /F ────────────

test('P1-7: terminateChildProcess uses taskkill /PID <pid> /T /F on win32 with child.kill() fallback and idempotency', async () => {
  const makeFakeChild = (pid?: number) => {
    const ee = new EventEmitter() as EventEmitter & {
      pid?: number;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
      killCalls: Array<NodeJS.Signals | undefined>;
      kill: (sig?: NodeJS.Signals) => boolean;
    };
    ee.pid = pid;
    ee.exitCode = null;
    ee.signalCode = null;
    ee.killCalls = [];
    ee.kill = (sig?: NodeJS.Signals) => {
      ee.killCalls.push(sig);
      return true;
    };
    return ee;
  };

  // 4a. Happy path: invokes taskkill /PID <pid> /T /F with windowsHide: true, idempotent, no premature child.kill()
  const execCalls: Array<{ file: string; args: readonly string[]; opts: Record<string, unknown> }> = [];
  const fakeExecSuccess = ((
    file: string,
    args: readonly string[],
    opts: Record<string, unknown>,
    cb?: (err: Error | null, stdout: string, stderr: string) => void,
  ) => {
    execCalls.push({ file, args, opts });
    cb?.(null, '', '');
    return new EventEmitter() as unknown as ChildProcess;
  }) as unknown as typeof execFileType;

  const childOk = makeFakeChild(43210);
  terminateChildProcess(childOk as unknown as ChildProcess, 120, {
    platform: 'win32',
    execFileImpl: fakeExecSuccess,
  });
  // Idempotent second call must be a no-op
  terminateChildProcess(childOk as unknown as ChildProcess, 120, {
    platform: 'win32',
    execFileImpl: fakeExecSuccess,
  });
  assert.equal(execCalls.length, 1);
  assert.equal(execCalls[0].file, 'taskkill');
  assert.deepEqual(execCalls[0].args, ['/PID', '43210', '/T', '/F']);
  assert.equal(execCalls[0].opts.windowsHide, true);
  assert.equal(childOk.killCalls.length, 0, 'must not call child.kill() before taskkill finishes');

  // Simulate process exiting after taskkill -> cancels fallback timer so child.kill() is never called
  childOk.exitCode = 1;
  childOk.emit('exit', 1, null);
  await new Promise((r) => setTimeout(r, 160));
  assert.equal(childOk.killCalls.length, 0);

  // 4b. Error callback from taskkill triggers fallback child.kill()
  const fakeExecErr = ((
    _file: string,
    _args: readonly string[],
    _opts: Record<string, unknown>,
    cb?: (err: Error | null, stdout: string, stderr: string) => void,
  ) => {
    cb?.(new Error('ENOENT taskkill'), '', '');
    return new EventEmitter() as unknown as ChildProcess;
  }) as unknown as typeof execFileType;

  const childErr = makeFakeChild(43211);
  terminateChildProcess(childErr as unknown as ChildProcess, 500, {
    platform: 'win32',
    execFileImpl: fakeExecErr,
  });
  assert.equal(childErr.killCalls.length, 1);
  childErr.exitCode = 1;
  childErr.emit('exit', 1, null);

  // 4c. Synchronous throw from execFileImpl triggers fallback child.kill()
  const fakeExecThrow = (() => {
    throw new Error('spawn failed');
  }) as unknown as typeof execFileType;
  const childThrow = makeFakeChild(43212);
  terminateChildProcess(childThrow as unknown as ChildProcess, 500, {
    platform: 'win32',
    execFileImpl: fakeExecThrow,
  });
  assert.equal(childThrow.killCalls.length, 1);
  childThrow.exitCode = 1;
  childThrow.emit('exit', 1, null);

  // 4d. Missing PID falls back directly to child.kill()
  const childNoPid = makeFakeChild(undefined);
  terminateChildProcess(childNoPid as unknown as ChildProcess, 500, {
    platform: 'win32',
    execFileImpl: fakeExecSuccess,
  });
  assert.equal(childNoPid.killCalls.length, 1);
});

test('P1-7: reapActiveCliProcesses invokes spawnSync taskkill /PID <pid> /T /F with 2000ms timeout on win32', () => {
  const spawnSyncCalls: Array<{ file: string; args: readonly string[]; opts: Record<string, unknown> }> = [];
  const fallbackKills: Array<{ pid: number; sig: NodeJS.Signals }> = [];

  const fakeSpawnSync = ((file: string, args: readonly string[], opts: Record<string, unknown>) => {
    spawnSyncCalls.push({ file, args, opts });
    const pid = args[1];
    if (pid === '55002') {
      return { status: 1, error: new Error('taskkill failed') };
    }
    return { status: 0, error: undefined };
  }) as unknown as typeof spawnSyncType;

  reapActiveCliProcesses({
    platform: 'win32',
    pids: [55001, 55002],
    spawnSyncImpl: fakeSpawnSync,
    killPidImpl: (pid, sig) => fallbackKills.push({ pid, sig }),
  });

  assert.equal(spawnSyncCalls.length, 2);
  assert.equal(spawnSyncCalls[0].file, 'taskkill');
  assert.deepEqual(spawnSyncCalls[0].args, ['/PID', '55001', '/T', '/F']);
  assert.equal(spawnSyncCalls[0].opts.windowsHide, true);
  assert.equal(spawnSyncCalls[0].opts.timeout, 2000);

  assert.equal(spawnSyncCalls[1].file, 'taskkill');
  assert.deepEqual(spawnSyncCalls[1].args, ['/PID', '55002', '/T', '/F']);
  assert.equal(spawnSyncCalls[1].opts.windowsHide, true);
  assert.equal(spawnSyncCalls[1].opts.timeout, 2000);

  // Only the failed PID triggers direct SIGKILL fallback
  assert.deepEqual(fallbackKills, [{ pid: 55002, sig: 'SIGKILL' }]);

  // Passing numeric exitCode (as Node process.on('exit') does) must not crash
  assert.doesNotThrow(() => reapActiveCliProcesses(0 as unknown as undefined));
});

// ── 5. P2-11: codex-cli exception temp-file cleanup & agy-cli close/probe exit waits ──

test('P2-11: codex-cli cleans up temp image and schema files when an exception occurs before spawn', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'aside-codex-leak-test-'));
  try {
    const mockBin = await writeNodeCliMock(
      path.join(tmpDir, 'mock-codex.mjs'),
      '#!/usr/bin/env node\nprocess.exit(0);\n',
    );

    const beforeImgs = new Set((await readdir(os.tmpdir())).filter((f) => f.startsWith('aside-codex-img-')));
    const beforeSchemas = new Set((await readdir(os.tmpdir())).filter((f) => f.startsWith('aside-codex-schema-')));

    // 5a. runCodexExecTurn writes temp images then buildCodexResumeArgs throws on invalid threadId
    await assert.rejects(
      () =>
        runCodexExecTurn({
          cliBin: mockBin,
          mcpUrl: 'http://127.0.0.1:9/mcp',
          prompt: 'describe these images',
          resumeThreadId: '--evil-flag',
          images: [
            { mimeType: 'image/png', data: Buffer.from('fake-png-1').toString('base64') },
            { mimeType: 'image/jpeg', data: Buffer.from('fake-jpg-2').toString('base64') },
          ],
        }),
      /Invalid Codex threadId/,
    );

    const afterImgs = (await readdir(os.tmpdir())).filter((f) => f.startsWith('aside-codex-img-') && !beforeImgs.has(f));
    assert.deepEqual(afterImgs, [], 'all temp images written before buildCodexResumeArgs failure must be unlinked');

    // 5b. generateJsonViaCodexCli cleans up schemaPath if spawn/execution fails after schema write.
    // Use an executable file with an invalid shebang (so resolveStudioCodexBin accepts it instead of falling back to system PATH codex,
    // and spawn immediately fails ENOENT after schemaPath is written).
    const brokenExecBin = path.join(tmpDir, 'broken-exec-codex');
    await writeFile(brokenExecBin, '#!/nonexistent-codex-interpreter-for-test\n', 'utf8');
    await chmod(brokenExecBin, 0o755);
    await assert.rejects(
      () =>
        generateJsonViaCodexCli(
          'sys',
          'user',
          { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } }, required: ['ok'] },
          { cliBin: brokenExecBin, timeoutMs: 3000 },
        ),
    );
    const afterSchemas = (await readdir(os.tmpdir())).filter(
      (f) => f.startsWith('aside-codex-schema-') && !beforeSchemas.has(f),
    );
    assert.deepEqual(afterSchemas, [], 'schema temp file must be cleaned up when codex execution throws');
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('P2-11: agy-cli openAgyAcpSession.close() (persistSession & ephemeral) and listAgyModels wait for child exit before returning or deleting dirs', async () => {
  if (process.platform === 'win32') return;
  clearAgyModelCache();
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'aside-agy-close-wait-'));
  try {
    // Run 5c (persist slow exit), 5d (ephemeral stubborn SIGKILL), and 5e (probeAcp exit wait) in parallel:
    // each uses isolated mock binaries, scratch dirs, and pid files.
    const persistPidFile = path.join(tmpDir, 'persist.pid');
    const persistExitFlag = path.join(tmpDir, 'persist.exited');
    const persistMockBin = path.join(tmpDir, 'mock-agy-persist-slow-exit.mjs');
    const stubbornCwdFile = path.join(tmpDir, 'stubborn.cwd');
    const stubbornPidFile = path.join(tmpDir, 'stubborn.pid');
    const stubbornMockBin = path.join(tmpDir, 'mock-agy-stubborn.mjs');
    const probePidFile = path.join(tmpDir, 'probe.pid');
    const probeCwdFile = path.join(tmpDir, 'probe.cwd');
    const probeMockBin = path.join(tmpDir, 'mock-agy-probe.mjs');

    await Promise.all([
      writeFile(
        persistMockBin,
        `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

fs.writeFileSync(${JSON.stringify(persistPidFile)}, String(process.pid));
// Keep process alive even after stdin EOF, and delay exit slightly on SIGTERM to simulate slow shutdown.
const keepAlive = setInterval(() => {}, 30000);
process.on('SIGTERM', () => {
  setTimeout(() => {
    fs.writeFileSync(${JSON.stringify(persistExitFlag)}, 'EXITED');
    clearInterval(keepAlive);
    process.exit(0);
  }, 80);
});

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-persist-wait' } }) + '\\n');
  }
});
`,
        { mode: 0o755 },
      ),
      writeFile(
        stubbornMockBin,
        `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

fs.writeFileSync(${JSON.stringify(stubbornPidFile)}, String(process.pid));
fs.writeFileSync(${JSON.stringify(stubbornCwdFile)}, process.cwd());
process.on('SIGTERM', () => {});
setInterval(() => {}, 30000);

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-ephem-stubborn' } }) + '\\n');
  }
});
`,
        { mode: 0o755 },
      ),
      writeFile(
        probeMockBin,
        `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

if (process.argv[2] === 'models') process.exit(1);
fs.writeFileSync(${JSON.stringify(probePidFile)}, String(process.pid));
fs.writeFileSync(${JSON.stringify(probeCwdFile)}, process.cwd());
const keep = setInterval(() => {}, 30000);
process.on('SIGTERM', () => {
  setTimeout(() => {
    clearInterval(keep);
    process.exit(0);
  }, 80);
});

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'sess-probe-1',
        configOptions: [{
          id: 'model',
          category: 'model',
          currentValue: 'gemini-3-pro',
          options: [{ value: 'gemini-3-pro', name: 'Gemini 3 Pro' }],
        }],
        models: { availableModels: [{ modelId: 'gemini-3-pro-high' }] },
      },
    }) + '\\n');
  }
});
`,
        { mode: 0o755 },
      ),
    ]);

    const runPersistCheck = async () => {
      const persistSession = await openAgyAcpSession({
        agyBin: persistMockBin,
        mcpUrl: 'http://127.0.0.1:9/mcp',
        toolNames: ['read_slide'],
        systemPrompt: 'sys',
        persistSession: true,
        workspaceKey: `test-persist-${Date.now()}`,
        timeoutMs: 3000,
      });
      const persistPid = Number((await readFile(persistPidFile, 'utf8')).trim());
      assert.ok(persistPid > 0);

      await persistSession.close();
      assert.equal(
        await readFile(persistExitFlag, 'utf8'),
        'EXITED',
        'persistSession close() must wait for child exit before resolving',
      );
      let persistAlive = false;
      try {
        process.kill(persistPid, 0);
        persistAlive = true;
      } catch {
        persistAlive = false;
      }
      assert.equal(persistAlive, false, 'persistSession child must no longer be alive after close() resolves');
    };

    const runStubbornCheck = async () => {
      const ephemSession = await openAgyAcpSession({
        agyBin: stubbornMockBin,
        mcpUrl: 'http://127.0.0.1:9/mcp',
        toolNames: ['read_slide'],
        systemPrompt: 'sys',
        persistSession: false,
        timeoutMs: 3000,
      });
      const stubbornPid = Number((await readFile(stubbornPidFile, 'utf8')).trim());
      const stubbornCwd = (await readFile(stubbornCwdFile, 'utf8')).trim();
      assert.ok(stubbornCwd.includes('aside-agy-acp-ephemeral-'));

      await ephemSession.close();
      let stubbornAlive = false;
      try {
        process.kill(stubbornPid, 0);
        stubbornAlive = true;
      } catch {
        stubbornAlive = false;
      }
      assert.equal(stubbornAlive, false, 'ephemeral stubborn child must be dead before close() returns');
      const remainingTmp = await readdir(os.tmpdir());
      assert.equal(
        remainingTmp.includes(path.basename(stubbornCwd)),
        false,
        'ephemeral scratch dir must be cleanly deleted after child exits',
      );
    };

    const runProbeCheck = async () => {
      const models = await listAgyModels({ agyBin: probeMockBin, timeoutMs: 4000, forceRefresh: true });
      assert.equal(models.length, 1);
      assert.equal(models[0].id, 'gemini-3-pro');

      const probePid = Number((await readFile(probePidFile, 'utf8')).trim());
      const probeCwd = (await readFile(probeCwdFile, 'utf8')).trim();
      let probeAlive = false;
      try {
        process.kill(probePid, 0);
        probeAlive = true;
      } catch {
        probeAlive = false;
      }
      assert.equal(probeAlive, false, 'probeAcp child must have exited before listAgyModels returns');
      const afterProbeTmp = await readdir(os.tmpdir());
      assert.equal(
        afterProbeTmp.includes(path.basename(probeCwd)),
        false,
        'probeDir must be cleaned up after probe child exits',
      );
    };

    await Promise.all([runPersistCheck(), runStubbornCheck(), runProbeCheck()]);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
