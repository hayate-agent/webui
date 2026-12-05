# German/English CPU smoke test: Parakeet v3 versus Whisper base

Measured **2026-12-05**. This is a small synthetic **screening test**, not a model
qualification, production-server benchmark or general accuracy ranking. It tests
the language-switching requirement in [model selection](SPEECH-MODELS.md).

## Setup

- Local Apple M4, macOS 26.6.2 arm64, CPU only, four inference threads.
- Parakeet: `onnx-asr==0.12.0`, `onnxruntime==1.32.0`, NumPy 2.5.5,
  `CPUExecutionProvider`, `quantization='int8'`, default greedy decoding.
- Exact conversion: `istupakov/parakeet-tdt-0.6b-v3-onnx`, revision
  `8f23f0c03c8761650bdb5b40aaf3e40d2c15f1ce`. Original weights NVIDIA,
  CC-BY-4.0; conversion attribution: istupakov. This test does not redistribute
  weights or change their license.
- Comparison: `faster-whisper==1.2.1`, CTranslate2 4.9.2, CPU/int8, four threads,
  beam size 5, VAD enabled, `language=None`, `task='transcribe'`. Existing pinned
  Systran base model revision `ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66`.
- Short synthetic 16kHz mono signed-16-bit WAVs; DE voice Anna / EN voice Samantha
  from macOS `say`. Mixed files concatenate the two voices with ffmpeg. These
  abrupt voice/language boundaries are **not** natural operator code-switching.
- Parakeet ran twice per file. Numbers below are from the final sequential run;
  earlier runs varied considerably. No p50/p95 or statistically valid speedup is
  inferred. All weights already on disk; network disabled through HF offline mode.

## Recognition results

Punctuation/case/hyphen differences are ignored in these descriptions. All
recognizers were asked to transcribe, not translate.

| Clip | Reference / intended words | Parakeet v3 int8 | Whisper base int8 |
| --- | --- | --- | --- |
| German, 3.85s | Guten Morgen, dies ist ein Test der lokalen Spracheingabe. | Correct | Correct (Sprach-Eingabe) |
| English, 4.67s | Please keep the original English wording and deploy the next version after the tests pass. | Correct | Correct |
| DE→EN, 6.67s | Bitte behalte den deutschen Text bei. + English reference above | Retained both languages, but `bei` became `by` | German corrupted into English-sounding words (`bit of a halted in Dutch and text by`); English retained |
| EN→DE, 6.67s | English reference above + Bitte behalte den deutschen Text bei. | English retained; German reduced to `Bitte behaltem text bei.` (omission/corruption) | English retained; German corrupted into English-sounding words |
| Mid-sentence EN→DE, 4.59s | Please deploy the next version und behalte die deutschen Fachbegriffe unverändert. | **Entire English prefix omitted**; German suffix correct | Both languages retained, but `unverändert` became `und verhindert` |
| Silence, 3s | Empty | Empty | Empty (with VAD) |

**Conclusion:** Parakeet is promising for separate DE/EN and preserves more of the
DE→EN example, but **fails the mid-sentence omission gate**. It must not be
promoted to the default on this evidence. Whisper base also does not qualify as
reliable code-switching. Qwen3-ASR remains an **untested challenger**, not an
asserted solution. A larger consented corpus with natural speech and explicit
omission/foreign-term checks is needed before choosing the default.

## Resource observations (not container sizing guarantees)

| Metric | Parakeet v3 int8 | Whisper base int8 |
| --- | --- | --- |
| Model load with warm filesystem | 0.85s | 0.10s |
| Process lifetime peak RSS | 1.07GiB | 0.49GiB |
| DE inference | 0.195 / 0.176s | 0.722s |
| EN inference | 0.225 / 0.263s | 0.585s |
| DE→EN inference | 0.320 / 0.339s | 0.844s |
| EN→DE inference | 0.345 / 0.414s | 0.930s |
| Mid-sentence inference | 0.840 / 0.947s | 1.207s |
| Silence inference | 0.309 / 0.272s | 0.512s |

These are inference calls only, excluding HTTP upload, browser encoding,
permission UI, container startup and model download. Different decoders/VAD,
implementation paths and repetition counts make this an operational observation,
not an apples-to-apples architecture benchmark. Peak RSS is for each complete
process, measured using macOS `resource.getrusage(...).ru_maxrss` (bytes). Memory
must be remeasured on Linux under target concurrency and 180s inputs.

The Parakeet int8 encoder plus decoder occupy **670,386,003 bytes (~639MiB)**,
plus vocabulary/config. The first download was interrupted after 120s; retry
with `HF_HUB_DISABLE_XET=1` completed in ~184s. This is network-path evidence,
not an inference cold-start measurement. Prefer explicit bootstrap and cache,
not a model download on every WebUI start.

### Exact Parakeet artifacts

| File | SHA-256 |
| --- | --- |
| `encoder-model.int8.onnx` | `6139d2fa7e1b086097b277c7149725edbab89cc7c7ae64b23c741be4055aff09` |
| `decoder_joint-model.int8.onnx` | `eea7483ee3d1a30375daedc8ed83e3960c91b098812127a0d99d1c8977667a70` |
| `config.json` | `666903c76b9798caf2c210afd4f6cd60b08a8dbf9800ec8d7a3bc0d2148ac466` |
| `vocab.txt` | `d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d` |

## Reproduction outline

Use a disposable Python 3.12 environment, not the WebUI or operator runtime.
Install the pinned ONNX packages above plus `huggingface-hub` (evaluation used
2.6.0). Download **only** the four artifacts above and `README.md` using
`snapshot_download` with the exact repository revision and `allow_patterns`.
Verify SHA-256 before loading. Do not fetch or execute remote Python model code.
Set `HF_HUB_OFFLINE=1` for inference after acquisition.

```python
import onnx_asr
import onnxruntime as ort

options = ort.SessionOptions()
options.intra_op_num_threads = 4
options.inter_op_num_threads = 1
model = onnx_asr.load_model(
    'nemo-parakeet-tdt-0.6b-v3', path='/path/to/verified/artifacts',
    quantization='int8', sess_options=options,
    providers=['CPUExecutionProvider'],
)
print(model.recognize('/path/to/mono-16khz.wav'))
```

Generate or supply separate DE/EN references, concatenate in both directions,
include a mid-sentence switch and silence; measure with `time.perf_counter()`.
Use the **same WAV bytes** for both models. Keep natural operator recordings
private and consented. Synthetic corpus hashes from this session:

| Clip | SHA-256 |
| --- | --- |
| DE | `29aa187932e7b7eeb81327d1e59187fca4b5dd990f152c1ed722bcb0a6643c97` |
| EN | `8aabdbeb7af54e4d8b8490773968e973935a73712fb5f06c9d5e2bf19059229c` |
| DE→EN | `2974616cf49e94d2e919edceaae849c0cf43632cd9e59b0733d81ab67cdb0d6a` |
| EN→DE | `b3920d2ca0ae3572e4230faa32af2d77b97bb8b8015d74b6259c23ae7b8638af` |
| Mid-sentence | `123f9e9546b31599dba52e4be347d8253767bde7435319b18656a2d3fd2a05ff` |
| Silence | `7ec88a17fa0f6e986c17819a8ba692f1ea15c1cf9780d2ac6d78817d2d9cf5a6` |

The local comparison environment had PyAV 19.0.2 whose `av.open` rejected
faster-whisper's `metadata_errors` keyword. The comparison therefore decoded
known WAVs through standard-library `wave` to NumPy float32, bypassing PyAV.
It does **not** validate browser codec decoding or prove the local managed
worker's current dependency set healthy. Central HTTP tests use a different
container runtime and remained successful. No production dependencies were
changed for this experiment.

## Production disposition

Keep automatic language mode and the existing explicit provider override. The
experiment does not install Parakeet centrally, add an HTTP adapter, publish a
container or change the default. Before an optional bundled Parakeet profile is
shippable: address omission cases, qualify natural speech, test the target Linux
CPU/runtime, implement/verify the multipart API and browser codecs, and meet the
security/persistence/cancellation gates in [SPEECH-MODELS.md](SPEECH-MODELS.md).
