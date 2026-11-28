/**
 * Browser recording of UI journeys: the `record: browser` journey fields,
 * the `around` hook that hands a journey its session, and
 * `core/browser_recorder.ts` with agent-browser and ffmpeg faked (the order
 * of agent-browser calls, the session handed to `record_setup`, setup output
 * never reported, a stop that finds no file, and the take index).
 */
import "./hermetic_git.js"; // house rule for any test that spawns processes in a repo context
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as v from "valibot";
import { AgentBrowserRecorder, browserIndex, BROWSER_SESSION_ENV, type Exec } from "../core/browser_recorder.js";
import { JourneySpecSchema, runJourneys, type JourneySpec } from "../core/journeys.js";
import { encodeRecording } from "../core/recorder.js";

const spec = (over: Record<string, unknown>): JourneySpec => v.parse(JourneySpecSchema, { id: "P01", criterion: "c", run: "true", expect: { exit: 0 }, ...over });
const valid = (over: Record<string, unknown>) => v.safeParse(JourneySpecSchema, { id: "P01", criterion: "c", run: "true", expect: { exit: 0 }, ...over }).success;

test("record: browser takes an optional record_url and record_setup; those need record: browser", () => {
  assert.equal(spec({}).record, "terminal", "terminal replay by default");
  const b = spec({ record: "browser", record_url: "http://127.0.0.1:5173/", record_setup: "scripts/proof/login.sh" });
  assert.equal(b.record, "browser");
  assert.equal(b.record_url, "http://127.0.0.1:5173/");
  assert.equal(b.record_setup, "scripts/proof/login.sh");
  assert.equal(valid({ record_url: "http://x/" }), false);
  assert.equal(valid({ record_setup: "x" }), false);
  assert.equal(valid({ record: "browser", record_url: "file:///etc/passwd" }), false);
  assert.equal(valid({ record: "video" }), false);
  assert.equal(valid({ record: "terminal" }), true);
});

test("runJourneys `around`: adds env for the command (never over PIQUETTE_EVIDENCE_DIR) and gets every run back, checks untouched", async () => {
  const root = mkdtempSync(join(tmpdir(), "piquette-around-"));
  try {
    const seen: Array<[string, number | null]> = [];
    const outcome = await runJourneys(
      [
        spec({ id: "A", run: 'echo "s=$AGENT_BROWSER_SESSION ev=$PIQUETTE_EVIDENCE_DIR"', expect: { exit: 0 } }),
        spec({ id: "B", run: 'echo "s=${AGENT_BROWSER_SESSION:-none}"; exit 4', expect: { exit: 4 } }),
      ],
      {
        cwd: tmpdir(),
        env: { PATH: process.env.PATH },
        evidenceRoot: root,
        around: async (s) =>
          s.id === "A" ? { env: { AGENT_BROWSER_SESSION: "piq-A", PIQUETTE_EVIDENCE_DIR: "/hijack" }, done: async (r) => void seen.push([s.id, r?.exit ?? null]) } : null,
      },
    );
    assert.match(outcome.runs[0].output, /^s=piq-A ev=.*piquette-around-.*\/A$/m);
    assert.match(outcome.runs[1].output, /s=none/);
    assert.deepEqual(seen, [["A", 0]]);
    assert.ok(outcome.checks.every((c) => c.pass));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function fakeExec(opts: { setupExit?: number; writeOnStop?: boolean; failOn?: string } = {}) {
  const calls: { cmd: string; args: string[]; env: NodeJS.ProcessEnv; cwd?: string }[] = [];
  const exec: Exec = async (cmd, args, o) => {
    calls.push({ cmd, args, env: o.env, cwd: o.cwd });
    if (cmd === "bash") return { status: opts.setupExit ?? 0, stdout: "password=hunter2\n", stderr: "token abc" };
    const verb = args.slice(2, 4).join(" ");
    if (opts.failOn && verb.startsWith(opts.failOn)) return { status: 1, stdout: "", stderr: `${verb} broke` };
    if (verb === "record start") writeFileSync(args[4], ""); // agent-browser creates the file, empty until stop
    if (verb === "record stop" && opts.writeOnStop !== false) {
      const started = calls.find((c) => c.args[2] === "record" && c.args[3] === "start");
      writeFileSync(started!.args[4], "webm-bytes");
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  return { calls, exec };
}

const verbs = (calls: { cmd: string; args: string[] }[]) => calls.map((c) => (c.cmd === "bash" ? "SETUP" : c.args.slice(2).join(" ")));

test("start → stop → close: viewport, setup (with the session), record start on the url, record stop, close", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piquette-browser-test-"));
  try {
    const { calls, exec } = fakeExec();
    const rec = new AgentBrowserRecorder({ exec, viewport: { width: 1000, height: 600 } });
    const session = rec.sessionName("P01");
    assert.match(session, /^piq-\d+-[0-9a-f]{6}-P01$/);
    assert.notEqual(session, rec.sessionName("P01"), "unique per call: sessions are machine-global by name");
    await rec.start({ session, journey: "P01", url: "http://127.0.0.1:9/app", setup: "./login.sh", cwd: dir, env: { PATH: "/bin", PIQUETTE_EVIDENCE_DIR: "/ev" }, workDir: dir });
    const take = await rec.stop(session);
    await rec.close(session);
    assert.deepEqual(verbs(calls), [
      "set viewport 1000 600",
      "SETUP",
      `record start ${join(dir, "P01.webm")} http://127.0.0.1:9/app`,
      "wait 500",
      "wait 800",
      "record stop",
      "close",
    ]);
    const ab = calls.filter((c) => c.cmd === "agent-browser");
    assert.ok(ab.every((c) => c.args[0] === "--session" && c.args[1] === session));
    assert.ok(ab.every((c) => !("PIQUETTE_EVIDENCE_DIR" in c.env)));
    const setup = calls.find((c) => c.cmd === "bash")!;
    assert.deepEqual(setup.args, ["-c", "./login.sh"]);
    assert.equal(setup.cwd, dir);
    for (const name of BROWSER_SESSION_ENV) assert.equal(setup.env[name], session);
    assert.equal("PIQUETTE_EVIDENCE_DIR" in setup.env, false);
    assert.equal(take.source, join(dir, "P01.webm"));
    assert.ok(take.seconds >= 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("without a url the recording starts on the current page and does not wait for a first paint", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piquette-browser-test-"));
  try {
    const { calls, exec } = fakeExec();
    const rec = new AgentBrowserRecorder({ exec });
    await rec.start({ session: "s", journey: "P01", cwd: dir, workDir: dir });
    assert.deepEqual(verbs(calls), ["set viewport 1280 720", `record start ${join(dir, "P01.webm")}`]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failing record_setup stops before recording and reports only its exit code, never its output", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piquette-browser-test-"));
  try {
    const { calls, exec } = fakeExec({ setupExit: 3 });
    const rec = new AgentBrowserRecorder({ exec });
    await assert.rejects(rec.start({ session: "s", journey: "P01", setup: "./login.sh", cwd: dir, workDir: dir }), (e: Error) => {
      assert.match(e.message, /record_setup exited 3/);
      assert.doesNotMatch(e.message, /hunter2|abc/);
      return true;
    });
    assert.ok(!verbs(calls).some((x) => x.startsWith("record start")), "nothing recorded");
    await assert.rejects(rec.stop("s"), /no recording was started/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stop throws when agent-browser left no usable file, or record stop failed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piquette-browser-test-"));
  try {
    const empty = new AgentBrowserRecorder({ exec: fakeExec({ writeOnStop: false }).exec });
    await empty.start({ session: "s", journey: "P01", cwd: dir, workDir: dir });
    await assert.rejects(empty.stop("s"), /produced no recording/);
    const broken = new AgentBrowserRecorder({ exec: fakeExec({ failOn: "record stop" }).exec });
    await broken.start({ session: "t", journey: "P02", cwd: dir, workDir: dir });
    await assert.rejects(broken.stop("t"), /agent-browser record stop failed \(exit 1\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("close never throws", async () => {
  const rec = new AgentBrowserRecorder({ exec: fakeExec({ failOn: "close" }).exec });
  await rec.close("s");
});

test("encode joins every take in order through the shared ffmpeg pipeline and writes the take index", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piquette-browser-test-"));
  try {
    const seen: { sources: string[]; frame?: { width: number; height: number } }[] = [];
    const rec = new AgentBrowserRecorder({
      viewport: { width: 1280, height: 720 },
      exec: fakeExec().exec,
      encode: (sources, out, frame) => {
        seen.push({ sources, frame });
        for (const f of [out.video, out.poster, out.contact_sheet]) writeFileSync(f, "x");
        return { duration_s: 9 };
      },
    });
    const takes = [
      { journey: "P01", source: "/a.webm", seconds: 4, url: "http://127.0.0.1:1/", exit: 0 },
      { journey: "P02", source: "/b.webm", seconds: 5, exit: 2 },
    ];
    const one = await rec.encode([takes[0]], { workDir: dir });
    assert.equal(one.files.source, "/a.webm", "one take is the source");
    const both = await rec.encode(takes, { workDir: dir, title: "proof r#1" });
    assert.equal(both.files.source, undefined, "joined takes have no single source");
    assert.equal(both.duration_s, 9);
    assert.deepEqual(seen[1], { sources: ["/a.webm", "/b.webm"], frame: { width: 1280, height: 720 } });
    const index = readFileSync(both.files.transcript, "utf-8");
    assert.match(index, /^# proof r#1$/m);
    assert.match(index, /^P01\t0\.0s-4\.0s\texit 0\tstarts at http:\/\/127\.0\.0\.1:1\/$/m);
    assert.match(index, /^P02\t4\.0s-9\.0s\texit 2$/m);
    await assert.rejects(rec.encode([], { workDir: dir }), /nothing to record/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("browserIndex without a title still says what it is", () => {
  assert.match(browserIndex([{ journey: "X", source: "s", seconds: 1.5, exit: null }]), /^# browser recording\n.*\nX\t0\.0s-1\.5s\texit \?\n$/);
});

const hasFfmpeg = ["ffmpeg", "ffprobe"].every((t) => spawnSync("bash", ["-c", `command -v ${t}`]).status === 0);
test("encodeRecording joins takes of different sizes into one video, poster and contact sheet (real ffmpeg)", { skip: !hasFfmpeg && "ffmpeg/ffprobe not on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "piquette-encode-test-"));
  try {
    const a = join(dir, "a.webm");
    const b = join(dir, "b.webm");
    for (const [file, size] of [[a, "640x360"], [b, "500x400"]]) {
      const r = spawnSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", `testsrc=size=${size}:rate=10:duration=1.5`, "-c:v", "libvpx", file]);
      assert.equal(r.status, 0, String(r.stderr));
    }
    const out = { video: join(dir, "video.mp4"), poster: join(dir, "poster.gif"), contact_sheet: join(dir, "sheet.png") };
    const { duration_s } = encodeRecording([a, b], out, { width: 640, height: 360 });
    assert.ok(duration_s >= 2.5 && duration_s <= 3.5, `joined duration ${duration_s}`);
    assert.ok(statSync(out.poster).size > 0 && statSync(out.contact_sheet).size > 0);
    assert.ok(encodeRecording([a], { ...out, video: join(dir, "one.mp4") }).duration_s >= 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
