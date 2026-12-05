"""Opt-in, CPU-only STT worker. Run with the pinned speech requirements.

No arbitrary repository/model/code loading. Nothing is downloaded by transcription.
The parent bounds execution time and never exposes native exceptions to the browser.
"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys

MODELS = {
    "large-v3-turbo": ("deepdml/faster-whisper-large-v3-turbo-ct2", "4df90f75321148c3a29a9e2351b7ddf8f5b115a8"),
    "base": ("Systran/faster-whisper-base", "ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66"),
    "small": ("Systran/faster-whisper-small", "536b0662742c02347bc0e980a01041f333bce120"),
}


def main():
    action, root, model = sys.argv[1:4]
    repo, revision = MODELS[model]
    root = Path(root)
    target = root / model
    if action == "download":
        from huggingface_hub import HfApi, snapshot_download
        root.mkdir(parents=True, exist_ok=True, mode=0o700)
        if (target / ".ready").is_file():
            print(json.dumps({"ready": True}))
            return
        required_gib = 4 if model == "large-v3-turbo" else 2
        if shutil.disk_usage(root).free < required_gib * 1024**3:
            raise RuntimeError(f"At least {required_gib} GiB free disk space required")
        stage = root / (model + ".part")
        shutil.rmtree(stage, ignore_errors=True)
        snapshot_download(repo_id=repo, revision=revision, local_dir=str(stage),
                          allow_patterns=["config.json", "model.bin", "tokenizer.json", "vocabulary.*", "preprocessor_config.json"])
        info = HfApi().model_info(repo, revision=revision, files_metadata=True)
        for sibling in info.siblings:
            artifact = stage / sibling.rfilename
            if artifact.is_file() and sibling.lfs:
                digest = hashlib.sha256()
                with artifact.open("rb") as handle:
                    for block in iter(lambda: handle.read(1024 * 1024), b""):
                        digest.update(block)
                if digest.hexdigest() != sibling.lfs.sha256:
                    raise RuntimeError("Model integrity check failed")
        from faster_whisper import WhisperModel
        # Verify the complete, offline-loadable artifact before marking it ready.
        WhisperModel(str(stage), device="cpu", compute_type="int8", local_files_only=True)
        (stage / ".ready").write_text(revision + "\n")
        if target.exists():
            shutil.rmtree(target)
        stage.rename(target)
        print(json.dumps({"ready": True}))
    elif action == "transcribe":
        if not (target / ".ready").is_file():
            raise RuntimeError("Model not installed")
        import av
        import numpy as np
        from faster_whisper import WhisperModel
        # Decode incrementally with a hard duration bound before inference.
        parts, count = [], 0
        with av.open(sys.argv[4]) as source:
            resampler = av.AudioResampler(format="fltp", layout="mono", rate=16000)
            for frame in source.decode(audio=0):
                for converted in resampler.resample(frame):
                    count += converted.samples
                    if count > 180 * 16000:
                        raise RuntimeError("Audio exceeds 180 seconds")
                    parts.append(converted.to_ndarray().flatten())
            for converted in resampler.resample(None):
                count += converted.samples
                if count > 180 * 16000:
                    raise RuntimeError("Audio exceeds 180 seconds")
                parts.append(converted.to_ndarray().flatten())
        if not parts:
            print(json.dumps({"text": ""}))
            return
        engine = WhisperModel(str(target), device="cpu", compute_type="int8", local_files_only=True,
                              cpu_threads=min(os.cpu_count() or 2, 4))
        segments, _ = engine.transcribe(np.concatenate(parts), language=None, task="transcribe", vad_filter=True)
        print(json.dumps({"text": " ".join(segment.text.strip() for segment in segments)}, ensure_ascii=False))
    else:
        raise ValueError("Unknown action")


if __name__ == "__main__":
    main()
