"""Build-time only. The deployed service reads its model offline."""
import os

from huggingface_hub import snapshot_download

MODELS = {
    "small": ("Systran/faster-whisper-small", "536b0662742c02347bc0e980a01041f333bce120"),
    "turbo": ("mobiuslabsgmbh/faster-whisper-large-v3-turbo", "0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf"),
}

name = os.environ.get("WHISPER_MODEL") or "turbo"
if name not in MODELS:
    raise ValueError("WHISPER_MODEL must be small or turbo")
repo, revision = MODELS[name]
snapshot_download(repo, revision=revision, local_dir="/model", allow_patterns=[
    "model.bin", "config.json", "tokenizer.json", "vocabulary.txt", "vocabulary.json", "preprocessor_config.json",
])
