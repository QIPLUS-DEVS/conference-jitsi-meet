package plus.qi;

import com.google.gson.Gson;
import java.io.IOException;
import java.nio.file.*;
import java.util.*;
import java.util.function.Consumer;
import java.util.function.Supplier;
import org.jitsi.jigasi.transcription.*;

/** Each Jigasi stream belongs to one participant. Never mix rooms or reopen a later claim. */
public final class LocalTranscriptionService extends AbstractTranscriptionService {
    private static final Path ROOT = Path.of("/tmp/transcripts");
    private static final Gson JSON = new Gson();
    private final Map<Transcriber, Claim> claims = new WeakHashMap<>();
    record Claim(String id, long startedAt, long maxMinutes) {}

    public boolean supportsFragmentTranscription() { return false; }
    public boolean supportsStreamRecognition() { return true; }
    public boolean supportsLanguageRouting() { return false; }
    public boolean isConfiguredProperly() { return Files.isWritable(ROOT); }
    public void sendSingleRequest(TranscriptionRequest r, Consumer<TranscriptionResult> c) {
        throw new UnsupportedOperationException();
    }

    private Claim readClaim(Transcriber transcriber) {
        String room = transcriber.getRoomName().split("@")[0].toLowerCase(Locale.ROOT);
        if (!room.matches("[a-z0-9_-]{1,256}")) throw new IllegalArgumentException("Invalid room");
        try {
            Claim claim = JSON.fromJson(Files.readString(ROOT.resolve(".claim-" + room)), Claim.class);
            long age = System.currentTimeMillis() - claim.startedAt();
            if (!claim.id().matches("[A-Za-z0-9_-]{1,256}") || age < -5000 || age > 125000)
                throw new IllegalStateException("Expired local capture");
            return claim;
        } catch (IOException e) {
            throw new IllegalStateException("Missing local capture", e);
        }
    }

    public synchronized StreamingRecognitionSession initStreamingSession(Participant participant) {
        Claim claim = claims.computeIfAbsent(participant.getTranscriber(), this::readClaim);
        return new Track(participant::getName, claim);
    }

    static final class Track implements StreamingRecognitionSession {
        private final Supplier<String> speaker;
        private final Claim claim;
        private final Path directory;
        private final List<TranscriptionListener> listeners = new ArrayList<>();
        private Path file;
        private long last, bytes;
        private int rate;
        private boolean closed;

        Track(Supplier<String> speaker, Claim claim) {
            this.speaker = speaker;
            this.claim = claim;
            directory = ROOT.resolve("local-" + claim.id());
        }

        public synchronized void addTranscriptionListener(TranscriptionListener listener) { listeners.add(listener); }
        public synchronized boolean ended() { return closed; }
        public synchronized void end() {
            if (closed) return;
            closed = true;
            listeners.forEach(TranscriptionListener::completed);
        }

        public synchronized void sendRequest(TranscriptionRequest request) {
            long now = System.currentTimeMillis();
            if (closed || now > claim.startedAt() + claim.maxMinutes() * 60000L) return;
            try {
                if (Files.exists(directory.resolve(".closed"))) return;
                var format = request.getFormat();
                int hz = (int) format.getSampleRate();
                byte[] audio = request.getAudio();
                if (audio.length == 0) return;
                if (format.getSampleSizeInBits() != 16 || format.getChannels() != 1
                    || format.getEndian() == 1 || hz < 8000 || hz > 48000 || audio.length > hz * 2)
                    throw new IOException("Unexpected PCM format");
                long ms = audio.length * 500L / hz;
                if (file == null || rate != hz || now - last > ms + 500 || bytes + audio.length > hz * 56L) {
                    if (Files.getFileStore(directory).getUsableSpace() < 1073741824L)
                        throw new IOException("Low disk space");
                    String base = UUID.randomUUID().toString();
                    file = directory.resolve(base + ".pcm");
                    rate = hz;
                    bytes = 0;
                    Files.writeString(directory.resolve(base + ".json"), JSON.toJson(Map.of(
                        "name", Objects.toString(speaker.get(), "Participante"),
                        "start", Math.max(claim.startedAt(), now - ms), "rate", hz)));
                }
                Files.write(file, audio, StandardOpenOption.CREATE, StandardOpenOption.APPEND);
                last = now;
                bytes += audio.length;
            } catch (IOException e) {
                try { Files.createFile(directory.resolve(".failed")); } catch (IOException ignored) {}
                System.err.println("Local transcription audio write failed");
                end();
            }
        }
    }
}
