# Authoring Proof Scripts

A repo's own `scripts/proof/*.sh` are what a non-negotiable or a ticket's
journey actually runs — durable, hand-maintained infrastructure, not
something an agent generates. This is a human-interactive task, done in a
session like this one, not a chain step: these scripts are typically listed
in `defaults.protected_files`, so an agent inside an automated chain run
cannot write them even if it tried. Reach for this when the planner's plan
says it couldn't find a script to verify a UI-shaped change for real (see
the planner's own `{{verification}}` rule), or when you're adding a new
non-negotiable.

## The contract

A proof script is **one shell command**, judged purely on its exit code and
its merged stdout+stderr, exactly as a terminal would show them
(`core/journeys.ts`'s `ExpectSchema`: `exit`/`exit_nonzero`,
`output_contains`/`output_not_contains`, `first_line_matches`, `max_lines`).
That is the entire surface a journey or non-negotiable can judge — nothing
structural, nothing visual, no DOM tree. So:

- **Exit 0 on pass, non-zero on fail.** Never exit 0 because "it ran" —
  exit 0 only when what you checked is actually true.
- **Print something a person would recognize at a glance** — a success
  line (`output_contains` matches this) and, on failure, enough context to
  debug without re-running it.
- **Exit 126/127 is reserved** for "the command itself couldn't run" (not
  found, not executable) — piquette treats that as CAN'T TELL, never a
  pass or a fail. Don't let a missing dependency produce one of these
  codes by accident; fail loudly with your own message and a real nonzero
  exit instead.
- **Idempotent and self-contained.** Boot whatever it needs on a free
  loopback port, tear it down on exit, never touch real services or data —
  the same discipline `scripts/proof/lib.sh`-style helpers give you for
  free (a port picker, an HTTP-readiness poller, process-group cleanup).
- **`$PIQUETTE_EVIDENCE_DIR`, if set, is yours to write recordings or
  screenshots into** (mp4/webm/mov, png/jpg/gif, txt/json/log) — always
  guarded (`[ -n "$PIQUETTE_EVIDENCE_DIR" ] && { ...; } || true`, never
  `${PIQUETTE_EVIDENCE_DIR:-.}`), and it never decides pass/fail.

## Where it lives, and how it gets run

Two wiring points, same script either way:

- **A repo-wide non-negotiable** (`.piquette/verify/non-negotiables.yaml`):
  merged into *every* proof, whatever the ticket. Good for "the app's core
  UI still loads and responds," not for one ticket's specific behavior.
  ```yaml
  - id: checkout-ui-boots
    criterion: "the checkout page renders and the submit control is present"
    run: bash scripts/proof/checkout-ui.sh
    expect: { exit: 0, output_contains: ["checkout ui proof OK"] }
  ```
- **A ticket's own journey** (written by the planner into
  `journeys.yaml`): names your script directly, often with an argument for
  what this ticket specifically needs checked.
  ```yaml
  run: bash scripts/proof/checkout-ui.sh --assert-aria-busy-toggle
  ```

Either way, the planner only ever *names* the script — the planner's
`{{verification}}` rule tells it to look for one before falling back to a
text-match, never to write one. Writing it is this cookbook.

## A worked pattern: a real browser check with `agent-browser`

`core/recorder.ts` already proves this exact pattern works (it's how
piquette's own receipt videos get recorded) — reuse its CLI shape rather
than guessing at one:

```sh
#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/lib.sh"   # proof_free_port, proof_wait_http, cleanup-on-exit, if this repo has one

PORT=$(proof_free_port)
BASE="http://127.0.0.1:$PORT"
if [ -n "${AGENT_BROWSER_SESSION:-}" ]; then
  SESSION="$AGENT_BROWSER_SESSION"   # piquette is recording this browser (record: browser): drive it, never close it
else
  SESSION="checkout-ui-proof-$$"
  trap 'agent-browser --session "$SESSION" close >/dev/null 2>&1 || true' EXIT
fi

# boot whatever serves the page under test, then wait for it
your_dev_server --port "$PORT" & proof_wait_http "$BASE/" 15

agent-browser --session "$SESSION" open "$BASE/checkout"
agent-browser --session "$SESSION" click "#submit-button"

# read real DOM state back — don't assume, verify
BUSY=$(agent-browser --session "$SESSION" eval \
  'document.querySelector("#submit-button").getAttribute("aria-busy")')

if [ "$BUSY" = '"true"' ]; then
  echo "checkout ui proof OK: aria-busy set on click"
  exit 0
else
  echo "FAIL: aria-busy was $BUSY after click, expected \"true\""
  exit 1
fi
```

The pieces worth keeping from `recorder.ts`'s own usage:
`--session <id>` scopes one browser instance so a script never collides
with a concurrent proof or the recorder itself; `eval <js>` is how you read
real page state (an attribute, computed style, text content — whatever the
ticket is actually about) rather than trusting that a click "probably"
worked; always `close` a session you opened in a trap, since a leaked
session is a leaked browser process. The one exception is a session
piquette handed you (next section): piquette closes that one itself.

## The receipt video is the browser: `record: browser`

By default a receipt's video is a terminal replaying the journey's output.
For a UI journey that is the wrong picture: the reviewer wants the page. Mark
the journey `record: browser` and piquette records the browser itself:

```yaml
- id: P01
  criterion: "clicking submit marks the button busy"
  record: browser                                   # record the real UI, not the terminal
  record_setup: bash scripts/proof/login.sh --login member-pro   # optional: runs BEFORE recording, output discarded
  record_url: http://127.0.0.1:4173/checkout        # optional: only for a page already served when recording starts
  run: bash scripts/proof/checkout-ui.sh --assert-aria-busy-toggle
  expect: { exit: 0, output_contains: ["checkout ui proof OK"] }
```

What piquette does for such a journey (`core/browser_recorder.ts`):

1. Opens a dedicated agent-browser session with a unique name and sets a
   1280×720 viewport.
2. Runs `record_setup`, if any, with that session, and throws its output
   away. Only its exit code is reported. Cookies and localStorage it sets
   carry into the recording.
3. Runs `agent-browser record start` (on `record_url` when given), then the
   journey's `run:` with the session name in **`$AGENT_BROWSER_SESSION`**
   (agent-browser reads it itself) and **`$PIQUETTE_BROWSER_SESSION`**.
4. Runs `record stop`, then `close`, even when the command failed. The take
   becomes the receipt's video, GIF poster and contact sheet. With several
   browser journeys, the takes are joined in order. `browser.txt` says which
   journey is where. Each raw take is also kept as that journey's evidence.

What that asks of your script:

- **Drive the session you were given.** Plain `agent-browser open …` uses
  `$AGENT_BROWSER_SESSION` automatically. `--session "$SESSION"` works when
  `SESSION` came from it, as in the pattern above. A script that opens a
  session of its own drives a browser nobody is recording.
- **Never `close` a session piquette gave you.** Closing it before
  `record stop` can leave the video unfinished.
- **Expect a fresh context.** `record start` reloads the page in a new
  browser context. Cookies and localStorage survive, sessionStorage and
  in-page state don't. Take `snapshot -i` refs after the recording starts,
  never before.
- **Pace it for a person.** Frames are captured only while the page paints
  (about 10 fps). A script that clicks through in 200 ms makes a video
  nobody can follow. Add a short `agent-browser wait 500` after each step
  that changes the page.
- **Log in outside the recording.** Put the login in `record_setup` (or
  set a session cookie), never in the recorded `run:`. The video shows
  everything the page shows. `record_setup` must finish: it can't leave a
  server running, because piquette waits for it to exit.
- **`record_url` only for a page that is already up.** If the script boots
  its own server, leave `record_url` out. The video starts blank, then
  shows the page from the script's own `open`.

The recording is evidence only. A recording that fails (agent-browser
missing, `record_setup` failing, no frames) is written on the receipt as not
recorded, with the reason. The verdict stays whatever the checks said, and
the terminal replay is used as the video instead. Without
`receipts.record`/`--record`, browser journeys still run but aren't
recorded, and piquette sets no `$AGENT_BROWSER_SESSION`.

## A worked pattern: a fixture page, no dev server required (Node)

Sometimes there's no cheap way to boot the real app on a port — or the page
under test needs a backend/third-party SDK (payments, auth) that has no
throwaway local instance. If the app exposes its own render function (server
templates, a component-to-HTML renderer, anything that returns markup) and
ships its client behavior as a separate script, you can render a minimal
fixture with that *real* render function, serve it alongside the *real*
client script on a loopback port, and mock only the handful of things that
script reaches outside the page — all in one Node proof script, no server
process to boot or tear down separately.

`core/ui_fixture.ts` ships exactly this (`@piquette/engine/dist/core/ui_fixture.js`
— the `./dist/*` export): an async loopback static-file server
(`startFixtureServer`) and an async `agent-browser` session wrapper
(`agentBrowserSession`) with the same `--session`/`eval`/`close` discipline as
the shell pattern above, plus a `waitFor` poll for a page's own async init
(a fetch, an SDK load) instead of a fixed `wait` guessing how long that takes.

Most repos only have piquette as a **global** CLI (`npm i -g @piquette/engine`
— never a dependency of the repo itself), so this import doesn't resolve until
you add it as one: `npm install -D @piquette/engine`. That's deliberate and
one-time, the same relationship `docs/cloud.md` already documents for
`@piquette/engine/receipts` — the global CLI install is unrelated and stays
either way.

```js
import { startFixtureServer, agentBrowserSession } from "@piquette/engine/dist/core/ui_fixture.js";
import { writeFileSync } from "node:fs";
import { renderCheckoutPage } from "../../src/render.js"; // the app's own real renderer

const { html } = renderCheckoutPage({ /* minimal realistic props */ });

// Mock what the page reaches outside itself, same-origin, before serving it:
// (1) a data-* attribute the client script reads for its API base, pointed
//     back at this fixture's own server; (2) a global the client script
//     checks for before loading the real SDK, defined in an inline <script>
//     BEFORE the client script's own <script src> tag — most client code
//     either reads config off data-* attributes or short-circuits its own
//     init when a global is already present, so both hooks are usually
//     already there without the app needing to change anything for this.
const server = await startFixtureServer(fixtureDir, {
  onRequest(req, res) {
    if (req.method === "POST" && req.url === "/api/checkout-session") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ clientSecret: "fixture-only, never a real one" }));
      return true;
    }
    return false; // falls through to serving the real files below
  },
});
const stub = `<script>window.PaymentsSdk = function () { return { confirm: () => new Promise(() => {}) }; };</script>`;
writeFileSync(
  `${fixtureDir}/index.html`,
  html
    .replace("<html>", `<html data-api-base-url="${server.url}">`)
    .replace("<script src=\"/checkout.js\">", `${stub}\n<script src="/checkout.js">`),
);

const session = agentBrowserSession();
try {
  await session.run(["open", `${server.url}/`], "open");
  await session.waitFor("document.querySelector('#submit').disabled", "false", "wait for init", 5_000);
  await session.run(["click", "#submit"], "click");
  const busy = await session.run(["eval", "document.querySelector('#submit').getAttribute('aria-busy')"], "read aria-busy");
  if (busy !== JSON.stringify("true")) throw new Error(`expected aria-busy=true, got ${busy}`);
  console.log("PASS checkout-submit-busy");
} finally {
  await session.close();
  await server.close();
}
```

## A worked pattern: a surface behind login

A page a UI/UX ticket changes is sometimes only reachable signed in — a
dashboard, a member area, anything a middleware or route guard protects.
"We have no login here" is not a reason to prove something else instead
(a login wall, a public page that merely looks similar); it is a reason
this script needs one more capability. The shape:

1. **A dedicated, seeded database — never the developer's own.** Bring up a
   throwaway database (its own container/project/volume/port, distinct from
   whatever `make dev` or local development uses) and run the repo's own
   migrations and seed scripts against it. Make bringing it up idempotent
   (start if absent, otherwise reuse) so repeated proofs don't pay the boot
   cost every time, and give it its own `status` check other scripts can
   call before trusting it's ready.
2. **A persona allowlist, never an address.** The script accepts a small,
   named set of personas (`member-free`, `admin`, ...) mapped internally to
   the seeded fixture accounts' real addresses — a journey's `run:` names
   `--login member-pro`, never an email. Password comes from an env var
   with a default that is the repo's own seeded local value, never a
   secret: these are throwaway fixtures created by the seed script, not
   real credentials.
3. **Log in with the real form, through `agent-browser`**, the same way a
   person would — fill the email field, fill the password field, click the
   real submit control — and verify you landed somewhere that proves it
   worked (the post-login URL, an element only a signed-in page has) rather
   than assuming the click succeeded. A repo's own existing browser-driven
   login code (an e2e helper, a synthetic-auth script) is worth reusing for
   the exact selectors and flow — a login form's markup is usually already
   proven to work that way.
4. **Fail loudly, never fall through.** A login that didn't work must be a
   `FAIL: could not sign in as <persona>`, exiting non-zero — never a
   silent continuation that goes on to screenshot the login page it never
   got past. A proof that quietly screenshots the wrong page is worse than
   one that fails outright: it looks verified when it isn't.
5. **Never print the credential.** No `set -x`, no echoing the password,
   no screenshot before login completes, and with `record: browser` no
   recording before it completes: log in from `record_setup`, which runs
   before piquette starts recording. Everything the browser reaches
   under this persona is a seeded fixture account, not a real user's data,
   so it is fine to capture and upload — but the password itself never
   belongs on the recording or in the script's own output.
6. **Boot order:** database → whatever backend service(s) the page's data
   depends on → the web app, pointed at that backend → sign in → open the
   path under test. Each stage waits for the next to be ready the same way
   the rest of this repo's proof scripts already do (a port picker, an
   HTTP-readiness poll) rather than a fixed sleep.

This is strictly additive to the public-page pattern above: a repo's proof
script can support both a public mode (fast, no database, the default) and
`--login <persona>` for the surfaces that need it, so a ticket that touches
a public page still gets the cheap, fast proof.

> **Pitfall: never call `agent-browser` with a synchronous spawn from the
> same process that's running the fixture's own server.** `spawnSync`
> blocks that process's one thread entirely, so an in-process HTTP server
> can never answer the browser's request while the sync call sits there
> waiting for the browser to finish — a one-process deadlock (confirmed the
> hard way: the exact same server answered `curl` and a standalone
> `agent-browser` call fine on their own, and only hung once both ran in one
> `spawnSync`-driven process). This does *not* apply to `recorder.ts`'s own
> (synchronous) agent-browser calls against `ttyd` — ttyd is a separate OS
> process there, so blocking this thread never stops it answering. The rule
> is specific to a server living in the **same process and event loop** as
> the agent-browser call, which is exactly the fixture-server case above;
> `agentBrowserSession`/`spawnCapture` already use async `spawn` for this
> reason, so you get the safe behavior for free by using them rather than
> shelling out yourself.

## Before you finish

- Run the script directly first (`bash scripts/proof/your-script.sh`) and
  confirm it exits 0 on today's code and the message it prints.
- If this is meant to catch a regression, break the behavior on purpose
  and confirm the script actually exits non-zero — a proof script that
  can't fail proves nothing (the same "red before green" discipline
  `core/journeys.ts` asks of every journey).
- Wire it in (a non-negotiable, or tell the engineer running the ticket to
  reference it from their journey) and re-run `piquette prove` or the
  chain so the planner picks it up on the next plan.
