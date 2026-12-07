package plus.qi;

import java.nio.file.*;
import java.util.Locale;
import javax.media.format.AudioFormat;
import org.jitsi.jigasi.transcription.TranscriptionRequest;

public class TrackTest {
    public static void main(String[] args) throws Exception {
        byte[] speech = new byte[48000];
        java.util.Arrays.fill(speech, (byte) 20);
        if (LocalTranscriptionService.Track.pauseOffset(speech, 48000) != -1) throw new AssertionError();
        byte[] pause = speech.clone();
        java.util.Arrays.fill(pause, 10000, 30000, (byte) 0);
        int split = LocalTranscriptionService.Track.pauseOffset(pause, 48000);
        if (split <= 10000 || split >= 30000 || split % 2 != 0) throw new AssertionError();
        var claim = new LocalTranscriptionService.Claim("test", System.currentTimeMillis(), 10);
        Path dir = Files.createDirectories(Path.of("/tmp/transcripts/local-test"));
        var request = new TranscriptionRequest(new byte[48000],
            new AudioFormat(AudioFormat.LINEAR, 48000, 16, 1, AudioFormat.LITTLE_ENDIAN, AudioFormat.SIGNED),
            Locale.forLanguageTag("pt-BR"));
        for (String name : new String[]{"Ana", "João"}) {
            var track = new LocalTranscriptionService.Track(() -> name, claim);
            track.sendRequest(request);
            track.sendRequest(request);
            track.end();
            track.sendRequest(request);
        }
        var files = Files.list(dir).toList();
        if (files.size() != 4) throw new AssertionError(files);
        for (Path file : files) {
            if (file.toString().endsWith(".pcm") && Files.size(file) != 96000) throw new AssertionError(file);
            if (file.toString().endsWith(".json")) System.out.println(Files.readString(file));
        }
        var longClaim = new LocalTranscriptionService.Claim("long", System.currentTimeMillis(), 10);
        Path pieces = Files.createDirectories(Path.of("/tmp/transcripts/local-long"));
        var track = new LocalTranscriptionService.Track(() -> "Ana", longClaim);
        var expected = new java.io.ByteArrayOutputStream();
        for (int i = 0; i < 103; i++) {
            byte[] data = (i == 41 ? pause : speech).clone();
            data[0] = (byte) (i + 1);
            expected.write(data);
            track.sendRequest(new TranscriptionRequest(data, request.getFormat(), request.getLocale()));
        }
        track.end();
        var pcm = Files.list(pieces).filter(f -> f.toString().endsWith(".pcm")).toList();
        if (pcm.size() != 3) throw new AssertionError(pcm);
        var actual = new java.io.ByteArrayOutputStream();
        // The pause crosses the first cut. The second file starts with the remaining silence.
        var chunks = new java.util.TreeMap<Integer, byte[]>();
        for (Path f : pcm) {
            byte[] data = Files.readAllBytes(f);
            if (data.length > 28 * 96000) throw new AssertionError("oversize");
            int order = data[0] == 0 ? 42 : data[0];
            chunks.put(order, data);
        }
        for (byte[] chunk : chunks.values()) actual.write(chunk);
        if (!java.util.Arrays.equals(expected.toByteArray(), actual.toByteArray())) throw new AssertionError("lost samples");
    }
}
