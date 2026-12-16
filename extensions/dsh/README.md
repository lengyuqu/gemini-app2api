<p align="center">
  <img src="https://raw.githubusercontent.com/ShawTim/gemini-app2api/main/extensions/antigravity/assets/logo.png" alt="dsh-gemini-app" width="112" />
</p>

# `dsh-gemini-app` — Google Gemini App for DeepSeek Harness

A native **DeepSeek Harness** provider route for the Google Gemini App subscription models (**Neon**, **Carbon**, **Hydrogen**, **Flash Lite**, **Auto**). It registers a `gemini-app` route on the Host's `llm` service and speaks Google's native HTTP/2 `ProcessQuery` protocol in-process — no gateway daemon, no Docker, no extra npm runtime dependencies.

> **Disclaimer**: Unofficial interoperability software. Not affiliated with, endorsed by, or sponsored by Google. Sign in only with your own eligible Google account.

## What it is

DeepSeek Harness resolves every model call through `ctx.llm`, which dispatches to whichever adapter registered the request's provider. This package is that adapter for `gemini-app`: it owns the wire protocol, the model catalog, the reasoning vocabulary, and the failure codes, and it persists the Google grant on the Host credential seam. The plugin row is inserted by the bundle's own patch, so nothing in your profile's `cordis.patch.yml` changes.

## Install

From the repository:

```bash
dsh plugin --profile <name> add /path/to/gemini-app2api/extensions/dsh
```

Or install the local directory through **Plugins → Add plugin** in the desktop app. The bundle selects itself once installed; the `gemini-app` row appears under **Plugins** and activates immediately.

## Sign in

The route serves nothing until an account is connected. Sign in from a terminal:

```text
/gemini-login
```

That opens a loopback OAuth listener and prints the consent URL. Complete it in the browser and the attempt finishes on its own. On a headless machine, paste the `http://localhost:…` URL your browser landed on:

```text
/gemini-login http://localhost:PORT/?state=…&code=…
```

Completing sign-in **accepts the native Google Gemini Terms of Service** for that account, which the native endpoint requires before it answers a turn. A transient `TOS_*` failure does not undo the sign-in; the next turn surfaces it if it persists.

Optional environment overrides for your own OAuth desktop client:

- `GEMINI_OAUTH_CLIENT_ID`
- `GEMINI_OAUTH_CLIENT_SECRET`

## Commands

| Command | What it does |
| --- | --- |
| `/gemini-login` | Start a browser sign-in, or complete one with a pasted redirect URL |
| `/gemini-import` | Store a grant you already hold (JSON with `access`, `refresh`, `expires`) through the credential seam |
| `/gemini-logout` | Forget the stored account and withdraw the catalog |
| `/gemini-quota` | Show the detected subscription tier and rolling usage windows |

## Image generation

The plugin registers a `generate_image` tool, so the model can produce an image
on its own initiative and then look at what it made. It is the same Nano Banana
pipeline the standalone gateway, MCP server, and CLI use.

- **Models**: `nano-banana` (default), `nano-banana-3`, or a chat model id.
- **Aspect ratios**: `1:1`, `16:9`, `9:16`, `4:3`, `3:4`, `3:2`, `2:3`, `4:5`, `5:4`, `21:9`.
- **Editing**: pass up to four `reference_images` by path; the first is the main subject when the prompt describes an edit.
- **Output**: the image is written under `gemini-images/` in the session's working directory (never overwriting an existing file) and returned to the model as a durable attachment, so it can see the result instead of guessing.

Ask for an image in ordinary language — "draw a minimal app icon, soft blue circle, square" — and the model calls the tool itself. The tool takes up to five minutes, because image generation is slower than a text turn.

## Models

| Model id | Context window | Notes |
| --- | ---: | --- |
| `gemini-neon` | 512,000 | Gemini 4 Neon. Hidden on **Free** and **AI Plus** accounts. |
| `gemini-carbon` | 512,000 | Gemini 4 Carbon, for eligible **AI Pro** / **AI Ultra** accounts. |
| `gemini-hydrogen` | 512,000 | Gemini 4 Hydrogen — faster, lower quota use. |
| `gemini-flash-lite` | 128,000 | Lightweight model for quick tasks. |
| `gemini-auto` | 128,000 | Dynamic routing. The only model a **Free** account sees. |

The catalog is filtered by the tier detected at sign-in, so a Free account is offered only `gemini-auto`, and an AI Plus account is offered Hydrogen, Flash Lite, and Auto. Reasoning effort (`off`, `low`, `medium`, `high`) maps onto the native thinking level; `medium` is the default.

## How a request is built

The native endpoint accepts one user turn of plain text plus uploaded images, so the whole Harness transcript is flattened into that single prompt:

- System messages become the prompt preamble.
- Tool declarations are encoded into a caller-owned Markdown `tool_call` protocol (the same contract the gateway and the Pi extension use) and the model's fenced calls are decoded back to your exact tool names and call ids. Names that already match `[A-Za-z0-9_-]{1,64}` pass through unchanged.
- Images are resolved to one request version each through the Host attachment service, then uploaded by the transport with a per-account Blob-ID cache. An image that cannot be resolved degrades to a placeholder instead of failing the turn.
- Streamed text is withheld until 2 KB of verified output exists, so an upstream revision cannot leak draft text; tool calls are held until the turn is final for the same reason.

## Failure codes

Native failures are restated in the Host's vocabulary so its retry policy and UI can act on them: `AUTH`, `QUOTA`, `RATE_LIMIT`, `CONTEXT_WINDOW_EXCEEDED`, `CONTENT_REFUSED`, `MODEL_UNSUPPORTED`, `EMPTY_RESPONSE`, `MALFORMED_RESPONSE`, `INVALID_TOOL_ARGUMENTS`, `TIMEOUT`, `TRANSPORT`, `SERVER`, `ABORTED`, `MISSING_CREDENTIAL`. The route declares a normal retry policy over the transient ones.

## Privacy and security

- The refresh token is stored as a `gemini-app/oauth` grant on the Host credential seam; nothing is written to your profile configuration.
- Credentials are read per request, so a rotated or refreshed token applies to the next turn without a restart.
- Pure ESM on Node's built-in APIs. No `child_process`, no background daemons, no telemetry.

## Known limitations

- The native endpoint is undocumented and may change; the protocol constants live in `native-wire/` beside the gateway that also uses them.
- Token counters are local character-based estimates, not Google's own counts.
- One Google account per profile. Multi-account pooling is the standalone gateway's job.
- Sign-in is offered as a command; the Plugins page card and the authorization flow register the same attempt, but the desktop Models page does not render a sign-in button for this route.
- Native search, YouTube, and Deep Think are not exposed through this route.

## Development

```bash
node --test test/dsh-extension.test.mjs
```

The suite drives the plugin's own modules against synthetic native frames, so it proves the Harness-side translation (catalog filtering, prompt projection, chunk protocol, failure codes) without network access.

## Disclaimer & License

Independent open-source community project, not affiliated with Google. See [DISCLAIMER.md](../../DISCLAIMER.md) and [LICENSE](../../LICENSE).
