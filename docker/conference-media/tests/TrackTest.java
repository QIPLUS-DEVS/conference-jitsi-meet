package plus.qi;

import java.nio.file.*;
import java.util.Locale;
import javax.media.format.AudioFormat;
import org.jitsi.jigasi.transcription.TranscriptionRequest;

public class TrackTest {
    public static void main(String[] args) throws Exception {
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
    }
}
