"""Single-flight, memory-only inference. The Conference keeps the durable queue."""
import io
import json
import os
import time
import wave
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from faster_whisper import WhisperModel

CPUS = sorted(os.sched_getaffinity(0))
MAX_AUDIO = 48000 * 2 * 28
key = bytes.fromhex(os.environ["WHISPER_KEY"])
if len(key) != 32:
    raise ValueError("Expected a 32-byte key")
cipher = AESGCM(key)
os.nice(12)
model = WhisperModel("/model", device="cpu", compute_type="int8", cpu_threads=3, num_workers=1)


def capacity():
    memory = Path("/proc/meminfo").read_text().split("MemAvailable:")[1].split()[0]
    if int(memory) < 1024 * 1024 or os.getloadavg()[0] > len(CPUS) * 1.25:
        return 0
    marker = Path("/activity/recording")
    try:
        busy = time.time() - marker.stat().st_mtime < 15
    except FileNotFoundError:
        busy = False
    return 1 if busy else min(3, len(CPUS))


def recognize(data, rate, limit):
    for tid in Path("/proc/self/task").iterdir():
        try:
            os.sched_setaffinity(int(tid.name), CPUS[:limit])
        except ProcessLookupError:
            pass
    stream = io.BytesIO()
    with wave.open(stream, "wb") as output:
        output.setparams((1, 2, rate, 0, "NONE", ""))
        output.writeframes(data)
    stream.seek(0)
    segments, _ = model.transcribe(stream, language="pt", vad_filter=True, beam_size=5,
                                   temperature=0.0, word_timestamps=True,
                                   vad_parameters={"threshold": 0.35, "speech_pad_ms": 550},
                                   condition_on_previous_text=False, task="transcribe")
    return [{"start": round(s.start * 1000), "end": round(s.end * 1000), "text": s.text.strip()}
            for s in segments if s.text.strip()]


class PrivateServer(HTTPServer):
    def verify_request(self, request, client_address):
        request.settimeout(10)
        return client_address[0] == os.environ["CONFERENCE_PRIVATE_IP"]


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        self.connection.settimeout(10)
        try:
            size = int(self.headers.get("Content-Length", 0))
            if self.path != "/v1/pcm" or not 40 < size <= MAX_AUDIO + 40:
                return self.send_error(400)
            packet = self.rfile.read(size)
            nonce = packet[:12]
            raw = cipher.decrypt(nonce, packet[12:], b"audio-v1")
            timestamp = int.from_bytes(raw[:8], "big")
            rate = int.from_bytes(raw[8:12], "big")
            if abs(time.time() - timestamp) > 90 or not 8000 <= rate <= 48000 or len(raw) % 2:
                return self.send_error(400)
        except (ValueError, InvalidTag):
            return self.send_error(403)
        limit = capacity()
        if not limit:
            return self.send_error(503)
        try:
            results = recognize(raw[12:], rate, limit)
            iv = os.urandom(12)
            response = iv + cipher.encrypt(iv, json.dumps(results).encode(), b"text-v1" + nonce)
        except Exception as error:
            print("Inference failed:", type(error).__name__)
            return self.send_error(500)
        self.send_response(200)
        self.send_header("Content-Length", str(len(response)))
        self.end_headers()
        self.wfile.write(response)


if __name__ == "__main__":
    if not os.environ.get("CONFERENCE_PRIVATE_IP"):
        raise ValueError("Missing allowed Conference address")
    PrivateServer(("0.0.0.0", 8091), Handler).serve_forever()
