FROM python:3.11-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 HF_HUB_DISABLE_XET=1 OMP_NUM_THREADS=3 OPENBLAS_NUM_THREADS=1
RUN pip install --no-cache-dir faster-whisper==1.2.1 cryptography==46.0.5
COPY download_model.py /srv/download_model.py
ARG WHISPER_MODEL=turbo
RUN python /srv/download_model.py
ENV HF_HUB_OFFLINE=1
COPY server.py /srv/server.py
USER 65534:65534
CMD ["python", "/srv/server.py"]
