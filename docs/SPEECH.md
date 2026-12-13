# Speech input (STT)

Speech input transcribes a microphone recording into the current chat draft. It
works before the normal PI/Hayate send path; it does not change the chat model,
submit a message automatically, store an audio attachment, or implement TTS.

## Browser or backend

In **Workspace settings → Spracheingabe / Speech input**, choose **Browser · Web Speech API** to dictate without uploading recordings to Hayate. The browser may use its vendor's cloud service. **Browser · nur auf diesem Gerät** requires `SpeechRecognition.processLocally` and an installed language pack; if unsupported it does not switch to a remote service. Set a BCP 47 language such as `de-DE`. The mode, enabled flag and language are stored on this browser/origin only. No transcript or credential is stored with this preference. Browser choices leave the shared backend unchanged. Select and save a server provider to switch back.

## Configure a backend through the WebUI

Open **Workspace settings (⋮) → Spracheingabe / Speech input**. The legacy view
has a **Spracheingabe** header button. Enable the feature, choose the provider,
enter its base URL and model, optionally enter an API key, then save. The
microphone appears immediately beside Send. Click to record: the same microphone
button is highlighted, the editor is tinted and its caption shows a pulsing
recording dot and elapsed time, without moving the editor or toolbar. Click the
microphone again to stop and transcribe; Escape discards a pending recording or
transcription. There is no separate cancel button. Reduced-motion mode keeps the
recording dot static. The text is appended to the draft; review it and send
normally. Enter/send is blocked while dictating/transcribing.

Microphone capture requires HTTPS or a trusted loopback browser origin. Permission
is requested only on record. Browser support is negotiated via MediaRecorder;
WebM, MP4 and Ogg uploads are supported. The provider must decode that format.
Switching chats, hiding the page, or cancelling discards pending dictation and
stops the microphone. No automatic provider retry occurs.

## Language and model selection

Speak without changing a language setting. Language recognition is the chosen
model's responsibility: the WebUI sends neither a language constraint nor a
transcription prompt, and the managed worker uses automatic language detection
with transcription (not translation). Legacy saved language/prompt values are
ignored and cleared on the next save. There is no language selector.

If recognition is not good enough, switch **model or provider**, not language.
The managed catalog includes `large-v3-turbo`, `small` and `base`; compatible
local/remote servers accept their own model IDs. `base` is a low-resource option,
not a quality guarantee. Turbo requires more resources and can take tens of
seconds on CPU. No model is guaranteed to recognize every language switch.
The ordinary image remains model-free; new runtime families need a compatible
inference service, not just a different model name. Historical model experiments
in [SPEECH-EVALUATION.md](SPEECH-EVALUATION.md) are not product acceptance gates.

## External providers: local or remote

- **OpenAI-compatible:** base URL such as `https://api.openai.com/v1`, model such
  as `whisper-1`. The endpoint must support multipart `/audio/transcriptions`.
  A chat-completions-compatible server does not necessarily support speech.
- **whisper.cpp:** base URL without `/inference`; the adapter posts there.
  Browser formats require the provider's conversion support, for example
  `whisper-server --convert` with ffmpeg available on that server.
- **Self-hosted:** compatible services such as Speaches can run on the WebUI
  host or another machine. They are configured just like a remote provider.

Private destinations and all HTTP providers require a deployment allowlist:

```sh
HAYATE_SPEECH_ALLOWED_ORIGINS=http://127.0.0.1:8000,https://speech.internal.example
```

Entries are exact origins (scheme, hostname and port, no path), comma-separated.
The URL path is entered in Settings. The allowlist does not bypass TLS certificate
checks. Metadata/link-local targets and redirects are refused. DNS results are
checked and the selected address is pinned for the request. Provider requests
never carry browser/backend cookies. In a container, localhost is that container,
not the browser's computer. Private provider traffic should use HTTPS or an
isolated trusted network; the allowlist explicitly opts into private HTTP.

## Persistent settings

Both `npm start` and `npm run start:local` use:

- `HAYATE_SPEECH_DIR`: default `~/.local/state/hayate-webui/speech`.
- `HAYATE_SPEECH_ALLOWED_ORIGINS`: optional private destination allowlist.
- `HAYATE_SPEECH_LOCAL=1`: opt into the local CPU worker below.
- `HAYATE_SPEECH_PYTHON`: worker interpreter, default `python3`.

The settings directory is private (0700 for new directories); `settings.json` is
0600 and updated atomically. Keys are write-only in the API, never cached in
browser preferences, and never sent to chats. They are stored in the protected
settings file, **not encrypted at rest**: restrict access and protect backups.
An empty key field preserves the existing key; use the explicit remove checkbox
to delete it. Settings are installation-wide for the current single-operator
backend contract. This is not a multi-tenant credentials service.

For the ordinary read-only container, mount a writable private volume at
`HAYATE_SPEECH_DIR`; otherwise saving fails visibly. No key is required in an
environment variable. Keys can be entered in Settings.

## Optional local model download and inference

The normal WebUI image remains Node-only. The opt-in `Dockerfile.speech` variant
includes Python/faster-whisper and a bounded child worker. No model is downloaded
at image build or on page load. To use the example TLS deployment:

```sh
docker compose -f compose.yaml -f compose.speech.yaml up --build -d
```

Supply the existing backend/TLS settings from `compose.yaml`. The overlay adds
persistent model/settings and Hugging Face cache volumes, a temporary filesystem,
and CPU/RAM/process limits. This is an optional heavier image, not a separately
published release tag. The production dashboard remains unchanged until deployed.

Alternatively, in a native installation with Python 3.11+:

```sh
python3 -m venv .venv-speech
.venv-speech/bin/pip install -r server/speech-requirements.txt
HAYATE_SPEECH_LOCAL=1 \
HAYATE_SPEECH_PYTHON="$PWD/.venv-speech/bin/python" \
HAYATE_AGENT_URL=https://YOUR-EXISTING-API npm start
```

Never commit that venv or the speech settings. Then open Speech input settings,
choose **Lokales CPU-Modell**, download `large-v3-turbo`, `small` or `base`, wait
for `ready`, and save with that model. Language detection stays automatic.

- `large-v3-turbo`: roughly 1.6 GB weights, stronger recognition, higher CPU/RAM cost.
  Pinned conversion `deepdml/faster-whisper-large-v3-turbo-ct2` (MIT).
- `base`: roughly 150 MB model weights, lower CPU cost.
- `small`: roughly 500 MB weights, potentially better accuracy, higher cost.
- Require at least 4 GiB free disk for turbo, 2 GiB for smaller models before downloading. Disk cache and staging
  can consume more than the weight size. RAM is separate; the example allows 4 GiB.
- Downloads are pinned to specific reviewed Hugging Face commit IDs in
  `server/speech-worker.py`. LFS SHA-256 integrity is checked, and the complete
  model is loaded offline before `.ready` is written.
- Download state is shown in Settings; cancel kills the worker. A partial
  `<model>.part` directory may remain and is replaced on the next download.
  Installed models and settings survive process/container restarts. Job status
  itself is in-memory; after a server restart, reload Settings to see installed
  models and restart an interrupted download explicitly.
- No arbitrary model repositories, scripts or executable downloads are accepted.
- Transcription uses CPU int8, VAD and offline-only model loading. It loads the
  model per request (bounded memory/lifecycle; cold starts are slower than a
  resident inference server). For lower latency or GPU use, configure an external
  provider instead. No real-time latency guarantee is claimed.
- The worker incrementally decodes and limits audio to 180 seconds before
  inference. Two concurrent transcriptions at most; no inference during download.
- Uploaded audio is temporary. It is removed after success/error/cancel while
  the server is alive. A hard process/host crash can leave `audio-*.{wav,webm,mp4,ogg}`
  in the private directory; inspect/remove stale files with the service stopped.
  Model/cache deletion is currently an operator filesystem action, not a UI action.

Limits: 20 MiB per recording, 180 seconds capture, 120 seconds provider/worker
processing timeout, 30 minutes per download. Providers may impose stricter limits;
external providers are responsible for decoder/duration enforcement server-side.
Audio is not written to chat history; text is saved there only when sent normally.
Cloud providers have their own retention, privacy and billing policies.

## Security and verification

Every speech route performs a server-side check against the configured backend's
`/api/auth`. On a network dashboard, that backend must require authentication and
report an authenticated operator. The existing same-user loopback deployment also
accepts `required:false, authenticated:true`. Host/Origin/Fetch-Site/CSRF checks
continue to apply. Auth failure/outage denies access; a cookie's existence alone
never authorizes speech. No Core or plugin implementations are imported.

```sh
npm run build
node --test test/speech.test.mjs test/server.test.mjs
node test/speech.browser.mjs
node test/composer-toolbar.browser.mjs
```

Browser tests use synthetic MediaRecorder output and a mock provider. They verify
settings, append-only drafts, cancellation, navigation isolation and no auto-send,
not real microphone/audio quality on every browser. Real Safari/iOS, microphone
permission interruptions and a real provider should be checked on target devices.
The optional local image has also been smoke-tested with a downloaded `base`
model and a German WAV, transcribed with container networking disabled.
