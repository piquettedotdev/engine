/**
 * The proof (#159, ticket B / #174): run a ticket's journeys plus the repo's
 * non-negotiables against the current revision, optionally record them, and
 * write a receipt. `piquette prove` is a thin CLI over `prove()`; ticket D's chain
 * step calls `prove()` directly.
 *
 *   revision → journeys (+ non-negotiables) → [recording → upload]
 *            → revision again → verdict → receipt
 *
 * Evidence decides, and missing evidence is never a pass: a recorder
 * failure, a journey that couldn't run, or a revision that moved during the
 * proof all make the receipt CAN'T TELL. A receipt is always written when a
 * revision could be read — a failed or inconclusive proof is evidence too.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { collectJourneyEvidence, evidenceLimits, readEvidenceFile, type DroppedFile, type EvidenceLimits } from "./journey_evidence.ts";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ConsoleRecorder } from "./recorder.ts";
import { BROWSER_SESSION_ENV, type BrowserRecorder, type BrowserTake } from "./browser_recorder.ts";
import { mergeJourneys, runJourneys, type JourneySpec, type JourneyWrap } from "./journeys.ts";
import {
  decideVerdict,
  evidenceKey,
  nextAttempt,
  RECEIPT_SCHEMA_VERSION,
  revisionLabel,
  revisionOf,
  sameRevision,
  storeExclusions,
  writeReceipt,
  type EvidenceItem,
  type Receipt,
  type ReceiptStage,
} from "./receipt.ts";
import { createReceiptStore, type ReceiptStore } from "./receipt_store.ts";
import type { SFConfig } from "./data_types.ts";

/** A proof that could not even start (no git revision to bind to). There is no receipt to write. */
export class ProofCannotStart extends Error {}

export { repoSegment, legacyRepoSegment, segmentForRun } from "./repo_slug.ts";

/** The receipt store for a repo: `receipts.store`, or a local store in the gitignored data dir. Shared by `piquette prove` and the chain steps. */
export function proofStore(cfg: Pick<SFConfig, "receipts">, repoRoot: string): ReceiptStore {
  return createReceiptStore(cfg.receipts?.store ?? { kind: "local", path: ".piquette/data/receipts" }, { repoRoot });
}

export interface ProveParams {
  repoRoot: string;
  store: ReceiptStore;
  /** Store namespace for this repo — a single key segment. */
  repo: string;
  runId: string;
  issue: string | null;
  stage: ReceiptStage;
  journeys: JourneySpec[];
  nonNegotiables?: JourneySpec[];
  /** Records the journeys when given; no recorder means no video (the receipt says so). */
  recorder?: ConsoleRecorder;
  /**
   * Records the browser of every `record: browser` journey (the real UI). When at least one take is
   * usable it is the receipt's video and the terminal replay is skipped. Evidence only: a failure here
   * is "not recorded" with a reason, never a verdict input.
   */
  browserRecorder?: BrowserRecorder;
  env?: NodeJS.ProcessEnv;
  /** Caps for journey evidence (#235); defaults to `receipts.evidence`'s defaults. */
  evidenceLimits?: EvidenceLimits;
  now?: () => Date;
}

export interface ProveResult {
  receipt: Receipt;
  key: string;
}

const CONTENT_TYPES: Record<string, string> = {
  video: "video/mp4",
  poster: "image/gif",
  contact_sheet: "image/png",
  source: "video/webm",
  transcript: "text/plain; charset=utf-8",
};
const FILE_NAMES: Record<string, string> = {
  video: "video.mp4",
  poster: "poster.gif",
  contact_sheet: "contact-sheet.png",
  source: "source.webm",
  transcript: "terminal.txt",
};
/** A browser recording's transcript is its take index. */
const BROWSER_FILE_NAMES: Record<string, string> = { ...FILE_NAMES, transcript: "browser.txt" };

export async function prove(params: ProveParams): Promise<ProveResult> {
  const now = params.now ?? (() => new Date());
  // The proof's own output (a local store inside the repo) is not part of what it proves.
  const revisionOptions = { exclude: storeExclusions(params.store, params.repoRoot) };
  let revision;
  try {
    revision = revisionOf(params.repoRoot, revisionOptions);
  } catch (error) {
    throw new ProofCannotStart(`can't bind a proof to a revision: ${(error as Error).message}`);
  }

  const specs = mergeJourneys(params.journeys, params.nonNegotiables ?? []);
  const attempt = await nextAttempt(params.store, params.repo, params.runId);
  const evidenceRoot = mkdtempSync(path.join(tmpdir(), "piquette-evidence-")); // OUTSIDE the repo: revisionOf hashes untracked files
  let browserRoot: string | null = null;
  let receipt: Receipt;
  try {
    // Browser journeys: a session of their own, recorded around the command. Never a check, never cantTell.
    const takes: BrowserTake[] = [];
    const notRecorded: string[] = [];
    const browser = params.browserRecorder;
    const around = browser
      ? async (spec: JourneySpec): Promise<JourneyWrap | null> => {
          if (spec.record !== "browser") return null;
          browserRoot ??= mkdtempSync(path.join(tmpdir(), "piquette-browser-"));
          const session = browser.sessionName(spec.id);
          let started = false;
          try {
            await browser.start({ session, journey: spec.id, url: spec.record_url, setup: spec.record_setup, cwd: params.repoRoot, env: params.env, workDir: browserRoot });
            started = true;
          } catch (error) {
            notRecorded.push(`${spec.id}: ${(error as Error).message}`);
          }
          return {
            env: Object.fromEntries(BROWSER_SESSION_ENV.map((name) => [name, session])),
            done: async (run) => {
              try {
                if (started) {
                  const take = await browser.stop(session);
                  takes.push({ journey: spec.id, source: take.source, seconds: take.seconds, url: spec.record_url, exit: run?.exit ?? null });
                }
              } catch (error) {
                notRecorded.push(`${spec.id}: ${(error as Error).message}`);
              } finally {
                await browser.close(session);
              }
            },
          };
        }
      : undefined;
    const outcome = await runJourneys(specs, { cwd: params.repoRoot, env: params.env, evidenceRoot, around });
    const cantTell = [...outcome.cantTell];
    const limits = params.evidenceLimits ?? evidenceLimits();
    const evidence: Record<string, EvidenceItem> = {};
    const observations: Record<string, unknown> = {
      coverage: outcome.coverage,
      outputs: Object.fromEntries(outcome.runs.map((r) => [r.spec.id, r.output])),
    };

    // Evidence a journey wrote itself, uploaded whatever happened (a failed proof is evidence too) and
    // BEFORE the recorder. Never a check, never cantTell.
    const collected = collectJourneyEvidence(
      outcome.runs.filter((r) => r.evidenceDir).map((r) => ({ id: r.spec.id, dir: r.evidenceDir as string })),
      limits,
    );
    const dropped: DroppedFile[] = [...collected.dropped];
    let readTotal = 0; // the walk's sizes can be stale (a recorder still writing): the cap counts bytes actually read
    for (const f of collected.files) {
      try {
        const bytes = readEvidenceFile(f, limits);
        if (readTotal + bytes.length > limits.maxTotalBytes) throw new Error("over the per-receipt cap (receipts.evidence.max_total_mb)");
        readTotal += bytes.length;
        const stored = await params.store.put(evidenceKey(params.repo, params.runId, attempt, `evidence/${f.journey}/${f.rel}`), bytes, f.contentType);
        evidence[`journey:${f.journey}/${f.rel}`] = {
          key: stored.key,
          content_type: stored.content_type,
          bytes: stored.bytes,
          sha256: stored.sha256,
          journey: f.journey,
        };
      } catch (error) {
        dropped.push({ journey: f.journey, file: f.rel, reason: `upload failed: ${(error as Error).message}` });
      }
    }
    if (dropped.length > 0) observations.evidence_dropped = dropped;

    // The browser takes: each one kept as its journey's evidence, and all of them joined into the receipt's
    // video, whatever the verdict (a failed proof is evidence too).
    let browserVideo = false;
    const takeNames = new Set<string>();
    const browserJourneys = specs.filter((s) => s.record === "browser").map((s) => s.id);
    if (browser && takes.length > 0) {
      for (const take of takes) {
        try {
          const bytes = readFileSync(take.source);
          if (bytes.length > limits.maxFileBytes) throw new Error("over the per-file cap (receipts.evidence.max_file_mb)");
          // a name no journey can have taken in its own evidence dir already
          let file = "piquette-browser.webm";
          for (let n = 2; evidence[`journey:${take.journey}/${file}`]; n++) file = `piquette-browser-${n}.webm`;
          const stored = await params.store.put(evidenceKey(params.repo, params.runId, attempt, `evidence/${take.journey}/${file}`), bytes, "video/webm");
          takeNames.add(`journey:${take.journey}/${file}`);
          evidence[`journey:${take.journey}/${file}`] = { key: stored.key, content_type: stored.content_type, bytes: stored.bytes, sha256: stored.sha256, journey: take.journey };
        } catch (error) {
          notRecorded.push(`${take.journey}: the take was not kept: ${(error as Error).message}`);
        }
      }
      const workDir = mkdtempSync(path.join(tmpdir(), "piquette-proof-"));
      try {
        const recording = await browser.encode(takes, { workDir, title: `proof ${params.runId}#${attempt} · ${params.stage} · ${revisionLabel(revision)}` });
        const primary: Record<string, EvidenceItem> = {};
        for (const [name, file] of Object.entries(recording.files)) {
          if (!file || name === "source") continue; // each take is already kept under its journey
          const stored = await params.store.put(evidenceKey(params.repo, params.runId, attempt, BROWSER_FILE_NAMES[name]), readFileSync(file), CONTENT_TYPES[name]);
          primary[name] = { key: stored.key, content_type: stored.content_type, bytes: stored.bytes, sha256: stored.sha256 };
        }
        if (primary.video) {
          primary.video.duration_s = recording.duration_s;
          Object.assign(evidence, primary);
          browserVideo = true;
        }
      } catch (error) {
        notRecorded.push(`the browser video could not be made: ${(error as Error).message}`);
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    }
    if (browserJourneys.length > 0) {
      observations.browser_recording = browser
        ? { journeys: browserJourneys, recorded: takes.map((t) => t.journey), video: browserVideo, ...(notRecorded.length > 0 ? { not_recorded: notRecorded } : {}) }
        : { journeys: browserJourneys, recorded: [], video: false, not_recorded: ["browser recording is off for this proof"] };
    }

    // A journey that recorded its own video (the real UI) already shows the run; the terminal video is left out.
    // Image-only evidence does not replace it.
    // A browser take whose joined video could not be made is not one: the terminal replay still runs then.
    const ownVideo = Object.entries(evidence).some(([name, e]) => !takeNames.has(name) && e.journey && e.content_type.startsWith("video/"));
    const recordedJourneys = takes.map((t) => t.journey).join(", ");
    if (browserVideo) {
      observations.recording = `agent-browser recording of the browser the journeys drove (${recordedJourneys})${params.recorder ? "; terminal replay skipped" : ""}`;
    } else if (params.recorder && ownVideo) {
      observations.recording = "terminal replay skipped: a journey recorded its own video";
    } else if (params.recorder && cantTell.length === 0) {
      const workDir = mkdtempSync(path.join(tmpdir(), "piquette-proof-"));
      try {
        const recording = await params.recorder.record(
          outcome.runs.map((r) => ({ command: r.spec.run, transcript: r.transcript, exit: r.exit, ms: r.ms })),
          { workDir, title: `proof ${params.runId}#${attempt} · ${params.stage} · ${revisionLabel(revision)}` },
        );
        for (const [name, file] of Object.entries(recording.files)) {
          if (!file) continue;
          const stored = await params.store.put(evidenceKey(params.repo, params.runId, attempt, FILE_NAMES[name]), readFileSync(file), CONTENT_TYPES[name]);
          evidence[name] = { key: stored.key, content_type: stored.content_type, bytes: stored.bytes, sha256: stored.sha256 };
        }
        if (evidence.video) evidence.video.duration_s = recording.duration_s;
        observations.recording = "agent-browser + ttyd; the video plays back the captured output of the run the checks judged (no second execution; idle gaps capped)";
      } catch (error) {
        cantTell.push(`recording failed: ${(error as Error).message}`);
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    } else if (!params.recorder) {
      observations.recording = "not recorded (no recorder)";
    }

    // Evidence from two builds proves neither.
    try {
      const after = revisionOf(params.repoRoot, revisionOptions);
      if (!sameRevision(revision, after)) {
        cantTell.push(`the revision changed during the proof (${revisionLabel(revision)} → ${revisionLabel(after)})`);
      }
    } catch (error) {
      cantTell.push(`can't re-read the revision after the proof: ${(error as Error).message}`);
    }

    const { verdict, reason, next } = decideVerdict({ checks: outcome.checks, cantTell, revisionLabel: revisionLabel(revision) });
    receipt = {
      schema: RECEIPT_SCHEMA_VERSION,
      run_id: params.runId,
      attempt,
      repo: params.repo,
      issue: params.issue,
      stage: params.stage,
      revision,
      verdict,
      reason,
      next,
      at: now().toISOString(),
      subject: browserVideo ? { kind: "web", detail: `browser recording: ${takes.map((t) => t.journey).join(", ")}` } : { kind: "console" },
      journeys: outcome.journeys,
      checks: outcome.checks,
      judgments: [],
      observations,
      evidence,
    };
  } finally {
    if (browserRoot) rmSync(browserRoot, { recursive: true, force: true });
    try {
      rmSync(evidenceRoot, { recursive: true, force: true });
    } catch (error) {
      // A journey made something undeletable (chmod 000): a leftover temp dir must not throw away a finished proof.
      process.stderr.write(`piquette: could not remove the evidence temp dir ${evidenceRoot}: ${(error as Error).message}\n`);
    }
  }
  const stored = await writeReceipt(params.store, receipt);
  return { receipt, key: stored.key };
}
