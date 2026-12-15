import { spawn, spawnSync } from 'node:child_process';

export interface RunProcessOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin: string;
  timeoutMs: number;
  /** Called for every complete stdout line. Return a string to abort the process with that reason. */
  onStdoutLine?: (line: string) => string | void;
  maxStdoutBytes?: number;
  /** Aborting terminates the process tree; the result reports aborted = "cancelled by the user". */
  signal?: AbortSignal;
  /**
   * Multi-turn input: when given, `stdin` is written but not closed, and this is called once with a writer. The caller must call `end()` when
   * it has no more input (the process then finishes); the timeout and the abort signal still end the process.
   */
  onStart?: (stdin: { write: (text: string) => void; end: () => void }) => void;
}

export interface RunProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: string | null;
  durationMs: number;
  spawnError: string | null;
}

/** Abort reason recorded when the caller cancels the process. */
export const CANCELLED = 'cancelled by the user';

function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === 'win32') {
    // taskkill is a Windows system binary; arguments are passed as an array, no shell.
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    try { process.kill(pid, 'SIGTERM'); } catch { /* already exited */ }
  }
}

/** Spawns a process with an argument array (never a shell), capturing stdout and stderr separately. */
export function runProcess(options: RunProcessOptions): Promise<RunProcessResult> {
  const started = Date.now();
  const maxStdout = options.maxStdoutBytes ?? 200 * 1024 * 1024;
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let pending = '';
    let timedOut = false;
    let aborted: string | null = null;
    let spawnError: string | null = null;
    let settled = false;

    const child = spawn(options.command, [...options.args], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const abort = (reason: string): void => {
      if (aborted || timedOut) return;
      aborted = reason;
      killTree(child.pid);
    };

    const onAbort = (): void => abort(CANCELLED);
    if (options.signal?.aborted) queueMicrotask(onAbort);
    else options.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, options.timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.length > maxStdout) { abort(`stdout exceeded ${maxStdout} bytes`); return; }
      if (!options.onStdoutLine) return;
      pending += chunk;
      let newline = pending.indexOf('\n');
      while (newline >= 0) {
        const line = pending.slice(0, newline).replace(/\r$/, '');
        pending = pending.slice(newline + 1);
        if (line.trim().length > 0) {
          const reason = options.onStdoutLine(line);
          if (reason) { abort(reason); break; }
        }
        newline = pending.indexOf('\n');
      }
    });
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 1024 * 1024) stderr += chunk;
    });
    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (options.onStdoutLine && pending.trim().length > 0 && !aborted) {
        const reason = options.onStdoutLine(pending.replace(/\r$/, ''));
        if (reason) aborted = reason;
      }
      resolve({ exitCode: code, signal, stdout, stderr, timedOut, aborted, durationMs: Date.now() - started, spawnError });
    };

    child.on('error', (error) => {
      spawnError = error.message;
      // A failed spawn has no pid and may never emit 'close'.
      if (child.pid === undefined) finish(null, null);
    });
    child.stdin.on('error', () => { /* child exited before reading stdin */ });
    if (options.onStart) {
      child.stdin.write(options.stdin);
      options.onStart({ write: (text) => { try { child.stdin.write(text); } catch { /* the child already exited */ } }, end: () => { try { child.stdin.end(); } catch { /* already closed */ } } });
    } else child.stdin.end(options.stdin);
    child.on('close', (code, signal) => finish(code, signal));
  });
}
