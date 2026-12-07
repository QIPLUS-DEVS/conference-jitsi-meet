#!/bin/sh
set -eu
cp /opt/qiplus/transcriber.properties /config/custom-sip-communicator.properties
if [ "${LOCAL_TRANSCRIPTION:-0}" = 1 ]; then
    export JIGASI_TRANSCRIBER_CUSTOM_SERVICE=plus.qi.LocalTranscriptionService
    unset GC_PROJECT_ID GC_CLIENT_ID GC_CLIENT_EMAIL GC_CLIENT_CERT_URL GC_PRIVATE_KEY_ID GC_PRIVATE_KEY
    echo 'org.jitsi.jigasi.transcription.SAVE_JSON=false' >> /config/custom-sip-communicator.properties
fi
exec /init
