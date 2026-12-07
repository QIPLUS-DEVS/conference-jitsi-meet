ARG JITSI_IMAGE_VERSION=stable-10888
FROM jitsi/jigasi:${JITSI_IMAGE_VERSION} AS jigasi
FROM eclipse-temurin:21-jdk AS compiler
COPY --from=jigasi /usr/share/jigasi /jigasi
COPY LocalTranscriptionService.java /src/
RUN javac -proc:none --release 17 -cp '/jigasi/jigasi.jar:/jigasi/lib/*' -d /classes /src/*.java && jar cf /local.jar -C /classes .
FROM jigasi
COPY --from=compiler /local.jar /usr/share/jigasi/lib/qiplus-local.jar
COPY start.sh /opt/qiplus/start.sh
ENTRYPOINT ["/bin/sh", "/opt/qiplus/start.sh"]
