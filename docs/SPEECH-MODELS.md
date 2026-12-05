# Multilingual STT models and deployment choices

Research checked **2026-12-05** against the upstream sources below. This is a
selection guide, not a claim that every model is integrated or benchmarked here.

## German and English: automatic is the default

Leave **Sprache / Language → Automatisch** selected in Speech input Settings.
The API stores this as `language: ""` and omits the provider language hint. The
managed worker passes no forced language. Explicit German/English are overrides
for intentionally single-language recordings, not installation defaults.

Three different requirements must not be conflated:

1. German in one recording and English in the next: language identification.
2. German and English in the **same recording/sentence**: code-switching.
3. Returning the original words rather than translating them: transcription.

A multilingual model or automatic language identification does **not** guarantee
(2). The provider must be evaluated on mixed recordings; detecting one language
for the whole recording can still corrupt the other language.

**Current central evidence:** automatic mode with `Systran/faster-whisper-base`
recognized separate German and English synthetic test recordings. In a combined
German→English recording it mangled the German part while preserving English.
That is a real limitation, not a successful code-switching qualification. These
synthetic checks are smoke tests, not a representative accuracy benchmark.

## Candidate shortlist

Parameter counts describe weights, **not** total runtime RAM. Memory includes
runtime, audio, decoder state and concurrency. Benchmark speeds from different
hardware/datasets are not directly comparable.

| Model / runtime | DE + EN and size | License of weights | Deployment fit and caveat |
| --- | --- | --- | --- |
| Whisper `base` / `small`, faster-whisper int8 | Multilingual; 74M / 244M | MIT | **Working fallback today.** Existing managed worker supports these two pinned models; private Speaches service supports compatible Whisper models. Base is small but failed our mixed-language smoke test. Never choose `.en` for DE/EN. |
| **NVIDIA Parakeet TDT 0.6B v3**, ONNX int8 | 25 European languages including DE/EN; 600M; automatic language identification | CC-BY-4.0 (retain attribution and identify conversions) | **First alternative CPU-companion candidate.** Upstream NeMo/Transformers plus CPU paths in sherpa-onnx and onnx-asr. ONNX can avoid shipping the full NeMo/CUDA stack. v2 is English-only, so the exact **v3** matters. [Local CPU screening](SPEECH-EVALUATION.md) improved DE→EN but omitted an English prefix in a mid-sentence switch; **not qualified as default**. |
| **Qwen3-ASR 0.6B**, optional 1.7B | 30 languages incl DE/EN plus 22 Chinese dialects; automatic language identification | Apache-2.0 | **Second multilingual candidate.** Transformers and vLLM; upstream streaming currently uses vLLM. GPU serving is a natural option. [CPU/int8 screening with sherpa-onnx](SPEECH-EVALUATION.md#qwen3-asr-06b-cpu-follow-up) retained more mixed content but translated/paraphrased a German suffix; **not qualified as a verbatim DE/EN default**. This finding is conversion/runtime-specific. Neither parameter count nor upstream throughput establishes small-host latency. |
| Moonshine Voice streaming Tiny / Small | Current **separate language models** for German and English; 34M / 123M | Current streaming models MIT; older non-English non-streaming models may be Community/noncommercial | Attractive low-resource/edge/streaming option, but two language checkpoints are **not one proven auto-switching model**. Would need routing or a verified multilingual checkpoint. Do not select as DE/EN code-switching default on language support alone. |
| Whisper `large-v3-turbo` | Multilingual; 809M | MIT | Quality-oriented Whisper alternative for a stronger private inference host. Not in the managed two-model downloader. OpenAI's original-runtime table lists ~6GB VRAM; that is not an int8 CPU RSS measurement. |
| NVIDIA Canary 1B v2 | 25 languages incl DE/EN; ~1B | CC-BY-4.0 | ASR plus translation; upstream examples use source/target language controls. Heavier than Parakeet and requires care not to translate. Candidate for dedicated inference, not the first lightweight default. |
| IBM Granite 4.0 1B Speech | English, French, German, Spanish, Portuguese, Japanese; ~1B | Apache-2.0 | Speech-language model with keyword biasing; Transformers/vLLM. Worth a quality/technical-vocabulary comparison, not automatically a smaller/faster container than dedicated ASR. |
| Cohere Transcribe `03-2026` | DE/EN included in the repository metadata's 14-language list; runtime footprint not qualified here | Apache-2.0 according to upstream repository metadata | Relevant 2026 release, but weight access is **gated** (`auto`); the raw model card returned 401 during research. Requires accepting upstream access terms and verifying packaging before any unattended bundled download. Not qualified as a small default. |
| Meta Omnilingual ASR | 1,600+ languages; CTC 300M and larger variants | Apache-2.0 | Useful for broader language coverage. Model naming can be misleading: `LLM_300M` has ~1.63B total parameters and upstream lists ~5GiB inference VRAM. Not the obvious minimal DE/EN default. |

**Not shortlisted for this requirement:** SenseVoiceSmall's concrete small-model
language controls/card cover Chinese, Cantonese, English, Japanese and Korean;
the broader SenseVoice family's language-count claim does not establish German
support in that checkpoint. Check the exact model license, not just runtime code.

This shortlist is not exhaustive. Do not interpret absence as a quality verdict.
Upstream English WER/RTFx tables are useful leads, not a ranking for mixed German
and English or for our Kubernetes CPU nodes.

## What the WebUI can actually deploy today

| Profile | Status | Runtime / weights | How to override or disable |
| --- | --- | --- | --- |
| Ordinary WebUI image | Shipped | Node-only; no inference weights or Python | Disable Speech input, or configure an external provider in Settings. |
| Optional managed CPU image | Shipped: `Dockerfile.speech` + `compose.speech.yaml` | Python/faster-whisper; pinned `base` / `small` downloaded explicitly in Settings, persistent volume | Disable Speech input or choose another provider. Omit the Compose overlay to omit the runtime. |
| Private separate Whisper service | Deployed centrally; owner GitOps `kubernetes/dashboard-speech/` in overlays repository | Speaches CPU/int8, persistent model cache and settings, private authenticated service | Settings can point elsewhere or disable STT; inference deployment has a separate optional Argo application. |
| Parakeet v3 ONNX companion | **Proposed; not shipped here** | Pinned CPU ONNX runtime and exact int8 weight revision; measure before setting resource limits | Would use the same provider selection if a compatible HTTP adapter is supplied. Not a drop-in model name for faster-whisper/Speaches. |
| Qwen3-ASR companion / GPU service | **Proposed; not shipped here** | Isolated Transformers/vLLM runtime, pinned weights and optional GPU placement | Requires compatible transcription HTTP serving or an adapter; switching the model string alone is not sufficient. |

### Recommended distribution policy

Keep the ordinary WebUI image small. Ship/document an **opt-in inference service
profile** with a reproducible model manifest, rather than silently embedding a
large model or fetching weights every startup. A deployment can preselect that
profile, but must retain:

- **off / bundled private service / external provider** choices;
- automatic language detection by default, without overriding existing explicit
  operator settings during an upgrade;
- persistent settings and model cache, explicit initial download or documented
  prefetch, integrity/revision pins and weight license/attribution;
- non-root execution, resource bounds, authenticated private API and no public
  inference ingress; never expose keys to browser code;
- reproducible x86-64/ARM64 support claims (only after testing each), health probes,
  restart/cache checks and clear missing-model/error behavior;
- no silent cloud fallback and no automatic resend of recordings on failure.

**Recommendation after CPU screening:** retain the current working Whisper path
with automatic language and explicit mixed-language limitations; do not silently
promote either alternative. [Measured screening](SPEECH-EVALUATION.md) found a
**whole-prefix omission** in Parakeet and **unwanted translation/paraphrase** in
the Qwen3-ASR ONNX conversion. Neither has earned default status. Validate natural
operator speech, official-backend/export parity and target Linux behavior before
shipping a new optional profile. Do **not** migrate the production model merely
on the basis of this research. A small optional model can be preconfigured only
after the gates below pass; "bundled" must say whether weights are embedded,
prefetched or downloaded on enablement.

### HTTP and audio contract

The existing OpenAI-compatible provider expects multipart
`POST <base-url>/audio/transcriptions`, accepts `model`, optional `language`, and
an audio file, and consumes JSON `{ "text": "..." }`. The service must accept
browser WebM/Opus, MP4 and Ogg as well as WAV, or securely decode/resample them to
the runtime's required PCM format (often 16kHz mono). A Python inference library,
LLM chat endpoint or raw WebSocket demo alone is not that contract.

Private origins need `HAYATE_SPEECH_ALLOWED_ORIGINS` with the exact scheme/host/
port. Keep authentication, TLS checks, DNS target validation, bounded audio,
timeouts and cancellation. Streaming capability in a model does not make the
current record→stop→draft WebUI transport streaming; that is separate work.

## Qualification gate before selecting a default

Use the same consented reference corpus and hardware for every candidate:

- separate DE and EN, DE→EN and EN→DE within one recording, mid-sentence switches;
- developer vocabulary, proper names, numbers, acronyms, accents and punctuation;
- no unintended translation, no invented text for silence/noise;
- normalized WER plus exact retention of foreign terms/names; inspect omissions
  and substitutions, not just aggregate English scores;
- p50/p95 time from Stop to draft for 5/30/180-second audio, cold vs warm startup,
  peak RSS/VRAM, disk footprint and concurrency 1/2 under deployment limits;
- desktop/mobile browser codec tests, cancelled requests, model-download failure,
  restart with cache, provider unavailable/auth failure and editable draft/no-send.

Record results and acceptance thresholds **before** promotion. No alternative
above has yet passed this project's mixed-language or target-hardware gate.

## Primary sources

1. [OpenAI Whisper model sizes, languages and MIT license](https://github.com/openai/whisper#available-models-and-languages)
2. [faster-whisper CPU/int8 runtime and hardware-specific measurements](https://github.com/SYSTRAN/faster-whisper)
3. [NVIDIA Parakeet TDT 0.6B v3 model card](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3)
4. [sherpa-onnx Parakeet v3 int8 CPU examples](https://k2-fsa.github.io/sherpa/onnx/pretrained_models/offline-transducer/nemo-transducer-models.html)
5. [onnx-asr runtime](https://github.com/istupakov/onnx-asr) and [Parakeet v3 conversion card](https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx)
6. [Qwen3-ASR 0.6B model card and serving examples](https://huggingface.co/Qwen/Qwen3-ASR-0.6B)
7. [Moonshine current models and checkpoint-specific licenses](https://github.com/moonshine-ai/moonshine/blob/main/docs/models/available-models.md)
8. [Canary 1B v2 card](https://huggingface.co/nvidia/canary-1b-v2)
9. [Granite 4.0 1B Speech card](https://huggingface.co/ibm-granite/granite-4.0-1b-speech)
10. [Meta Omnilingual ASR model specifications](https://github.com/facebookresearch/omnilingual-asr#model-architectures)
11. [SenseVoiceSmall exact checkpoint card](https://huggingface.co/FunAudioLLM/SenseVoiceSmall)
12. [Cohere Transcribe announcement](https://cohere.com/blog/transcribe) and [repository metadata/access gate](https://huggingface.co/api/models/CohereLabs/cohere-transcribe-03-2026)
