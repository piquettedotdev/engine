/**
 * Browser recorder: video of the real UI a journey drives, instead of a
 * terminal replaying its output. For a journey with `record: browser` the
 * prover opens a dedicated agent-browser session, hands its name to the
 * journey command as `$AGENT_BROWSER_SESSION` (agent-browser reads it
 * itself, so every `agent-browser …` in the command drives this browser)
 * and `$PIQUETTE_BROWSER_SESSION`, starts `record start` before the command
 * and `record stop` after it. The takes go through the same ffmpeg pipeline
 * as the terminal replay (core/recorder.ts `encodeRecording`), so the
 * receipt's video, GIF poster and contact sheet — and the PR's GIF — show
 * the page itself.
 *
 * agent-browser sessions are daemon-backed and machine-global by name: any
 * process that names the session drives the same browser and the same
 * recording (verified with agent-browser 0.27.0). So names are unique per
 * journey and run, and stop + close always run, even when the journey threw.
 *
 * Evidence only. A recorder failure is "not recorded" with a reason on the
 * receipt; it never makes a proof PASS, FAIL or CAN'T TELL.
 *
 * Known limits (documented, not hidden):
 *  - `record start` opens a fresh browser context: cookies and localStorage
 *    carry over, sessionStorage, in-page state and element refs do not. A
 *    command that reads refs (`snapshot -i`) must do so itself, after start.
 *  - Frames are captured while the page paints (about 10 fps); a command
 *    that clicks through instantly makes a short video. Short waits between
 *    actions make it watchable.
 *  - Everything the page shows is on the video. Log in with `record_setup`
 *    (run before recording starts, output discarded), never inside the
 *    recorded command, and use a dedicated proof account.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { encodeRecording, replayEnv, type Recording } from "./recorder.ts";
import { operatorEnv } from "./utils.ts";

/** The env vars a browser journey's command gets: agent-browser's own, and piquette's documented alias. */
export const BROWSER_SESSION_ENV = ["AGENT_BROWSER_SESSION", "PIQUETTE_BROWSER_SESSION"] as const;

export interface BrowserTake {
  journey: string;
  /** The raw recording (webm). */
  source: string;
  /** Wall-clock seconds between record start and stop — what the take covers. */
  seconds: number;
  url?: string;
  exit: number | null;
}

export interface BrowserStartOptions {
  session: string;
  journey: string;
  url?: string;
  setup?: string;
  /** Where the setup command runs (the repo root). */
  cwd: string;
  /** The env the journey runs with; the setup command gets it too, plus the session vars. */
  env?: NodeJS.ProcessEnv;
  workDir: string;
  setupTimeoutMs?: number;
}

export interface BrowserRecorder {
  /** A session name unique to this journey and run. */
  sessionName(journey: string): string;
  /** Sets the viewport, runs `setup` (unrecorded), starts recording. Throws when it can't; leaves nothing recording when it does. */
  start(opts: BrowserStartOptions): Promise<void>;
  /** Stops the recording started for `session`; returns the take's file. Throws when there is no usable file. */
  stop(session: string): Promise<{ source: string; seconds: number }>;
  /** Closes the session. Never throws. */
  close(session: string): Promise<void>;
  /** Joins the takes (in order) into the receipt's video, poster, contact sheet and a take index. Throws when it can't produce real evidence. */
  encode(takes: BrowserTake[], opts: { workDir: string; title?: string }): Promise<Recording>;
}

export interface ExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

export type Exec = (cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv; cwd?: string; timeoutMs: number }) => Promise<ExecResult>;

const KILL_GRACE_MS = 500;

/**
 * Async on purpose: a journey's app may be served from a process piquette also waits on, and a sync spawn
 * blocks this thread (see core/ui_fixture.ts). Runs in its own process group; a timeout kills the group.
 */
export const execAsync: Exec = (cmd, args, opts) =>
  new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const done = (r: ExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const child = spawn(cmd, args, { env: opts.env, cwd: opts.cwd, stdio: ["ignore", "pipe", "pipe"], detached: true });
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => done({ status: null, stdout, stderr, error: e.message }));
    child.on("close", (status) => done({ status, stdout, stderr }));
    timer = setTimeout(() => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      setTimeout(() => done({ status: null, stdout, stderr, error: `timed out after ${opts.timeoutMs}ms` }), KILL_GRACE_MS);
    }, opts.timeoutMs);
  });

function failure(what: string, r: ExecResult): Error {
  if (r.error) return new Error(`${what}: ${r.error}`);
  const detail = `${r.stderr}${r.stdout}`.trim().split("\n").slice(-2).join(" ");
  return new Error(`${what} failed (exit ${r.status})${detail ? `: ${detail}` : ""}`);
}

export interface AgentBrowserRecorderOptions {
  viewport?: { width: number; height: number };
  /** Replaces the real process spawn — tests only. */
  exec?: Exec;
  /** Replaces the ffmpeg encode — tests only. */
  encode?: typeof encodeRecording;
}

const DEFAULT_SETUP_TIMEOUT_MS = 60_000;
const AB_TIMEOUT_MS = 30_000;

export class AgentBrowserRecorder implements BrowserRecorder {
  private readonly viewport: { width: number; height: number };
  private readonly exec: Exec;
  private readonly encodeFn: typeof encodeRecording;
  private readonly takes = new Map<string, { source: string; started: number }>();

  constructor(options: AgentBrowserRecorderOptions = {}) {
    this.viewport = options.viewport ?? { width: 1280, height: 720 };
    this.exec = options.exec ?? execAsync;
    this.encodeFn = options.encode ?? encodeRecording;
  }

  sessionName(journey: string): string {
    return `piq-${process.pid}-${randomBytes(3).toString("hex")}-${journey}`.slice(0, 64);
  }

  private async ab(session: string, args: string[], what: string): Promise<string> {
    // never PIQUETTE_EVIDENCE_DIR or the sync credentials: this is a process piquette starts, not the journey
    const r = await this.exec("agent-browser", ["--session", session, ...args], { env: replayEnv(), timeoutMs: AB_TIMEOUT_MS });
    if (r.status !== 0) throw failure(`agent-browser ${what}`, r);
    return r.stdout;
  }

  async start(opts: BrowserStartOptions): Promise<void> {
    const source = path.join(opts.workDir, `${opts.journey}.webm`);
    await this.ab(opts.session, ["set", "viewport", String(this.viewport.width), String(this.viewport.height)], "set viewport");
    if (opts.setup) {
      const env: NodeJS.ProcessEnv = { ...(opts.env ?? operatorEnv()) };
      delete env.PIQUETTE_EVIDENCE_DIR;
      for (const name of BROWSER_SESSION_ENV) env[name] = opts.session;
      const r = await this.exec("bash", ["-c", opts.setup], { env, cwd: opts.cwd, timeoutMs: opts.setupTimeoutMs ?? DEFAULT_SETUP_TIMEOUT_MS });
      // Its output may hold credentials: only the exit code is ever reported.
      if (r.status !== 0) throw new Error(`record_setup ${r.error ? `did not finish (${r.error.split(":")[0]})` : `exited ${r.status}`}; output not kept`);
    }
    await this.ab(opts.session, ["record", "start", source, ...(opts.url ? [opts.url] : [])], "record start");
    this.takes.set(opts.session, { source, started: Date.now() });
    if (opts.url) {
      try {
        await this.ab(opts.session, ["wait", "500"], "wait for first paint");
      } catch {
        /* cosmetic */
      }
    }
  }

  async stop(session: string): Promise<{ source: string; seconds: number }> {
    const take = this.takes.get(session);
    if (!take) throw new Error("no recording was started");
    this.takes.delete(session);
    try {
      await this.ab(session, ["wait", "800"], "wait before stop"); // the last frame painted, not cut off
    } catch {
      /* cosmetic */
    }
    const seconds = (Date.now() - take.started) / 1000;
    await this.ab(session, ["record", "stop"], "record stop");
    if (!existsSync(take.source) || statSync(take.source).size === 0) throw new Error("agent-browser produced no recording");
    return { source: take.source, seconds };
  }

  async close(session: string): Promise<void> {
    this.takes.delete(session);
    try {
      await this.ab(session, ["close"], "close");
    } catch {
      /* best effort */
    }
  }

  async encode(takes: BrowserTake[], opts: { workDir: string; title?: string }): Promise<Recording> {
    if (takes.length === 0) throw new Error("nothing to record");
    const files = {
      video: path.join(opts.workDir, "video.mp4"),
      poster: path.join(opts.workDir, "poster.gif"),
      contact_sheet: path.join(opts.workDir, "contact-sheet.png"),
      transcript: path.join(opts.workDir, "browser.txt"),
      ...(takes.length === 1 ? { source: takes[0].source } : {}),
    };
    writeFileSync(files.transcript, browserIndex(takes, opts.title));
    const { duration_s } = this.encodeFn(
      takes.map((t) => t.source),
      files,
      this.viewport,
    );
    return { files, duration_s };
  }
}

/** The take index written next to a browser video: which journey is where, from what page, with what exit code. */
export function browserIndex(takes: BrowserTake[], title?: string): string {
  const lines = [title ? `# ${title}` : "# browser recording", "# agent-browser recording of the browser each journey drove; offsets are approximate (wall clock)"];
  let at = 0;
  for (const t of takes) {
    lines.push(`${t.journey}\t${at.toFixed(1)}s-${(at + t.seconds).toFixed(1)}s\texit ${t.exit ?? "?"}${t.url ? `\tstarts at ${t.url}` : ""}`);
    at += t.seconds;
  }
  return lines.join("\n") + "\n";
}
