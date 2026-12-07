FROM python:3.11-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 HF_HUB_DISABLE_XET=1 OMP_NUM_THREADS=3 OPENBLAS_NUM_THREADS=1
RUN pip install --no-cache-dir faster-whisper==1.2.1 cryptography==46.0.5
# Bake a specific model revision into the image. No model downloads at runtime.
RUN python -c "from huggingface_hub import snapshot_download; snapshot_download('Systran/faster-whisper-small', revision='536b0662742c02347bc0e980a01041f333bce120', local_dir='/model', allow_patterns=['model.bin','config.json','tokenizer.json','vocabulary.txt'])"
ENV HF_HUB_OFFLINE=1
COPY server.py /srv/server.py
USER 65534:65534
CMD ["python", "/srv/server.py"]
