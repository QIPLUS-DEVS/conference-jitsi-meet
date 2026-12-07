import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

const token = process.env.CONFERENCE_MEDIA_SERVICE_TOKEN;
const api = process.env.CONFERENCE_MEDIA_API_URL?.replace(/\/$/, '');
if (!token || !api) throw new Error('Configure o token e a URL da API de captura.');
const recorderOnly = process.env.CONFERENCE_WORKER_MODE === 'recorder';
const state = '/state';
const recordings = '/media/recordings';
const transcripts = '/media/transcripts';
const day = 24 * 60 * 60 * 1000;
const maxTranscriptBytes = 16 * 1024 * 1024;
const safeId = /^[A-Za-z0-9_-]{1,256}$/;
const hash = value => createHash('sha256').update(value).digest();

// The remote recorder has no access to the meeting host's receipt volume.
function recordingProof(id, roomName) {
    return createHmac('sha256', token).update('recording:' + id + ':' + roomName).digest('hex');
}

function remoteReceipt(metadata) {
    const { qiplus_capture_id: id, qiplus_room: roomName, qiplus_proof: proof } = metadata;
    if (typeof id !== 'string' || !safeId.test(id) || typeof roomName !== 'string' || !safeId.test(roomName)
        || typeof proof !== 'string' || !timingSafeEqual(hash(proof), hash(recordingProof(id, roomName)))) {
        return null;
    }
    return { id, roomName, kind: 'recording' };
}

if (!recorderOnly) await mkdir(state, { recursive: true, mode: 0o700 });

async function request(path, body) {
    const response = await fetch(api + '/internal/conference-media/' + path, {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) return { status: response.status };
    return { status: 200, body: await response.json() };
}

async function saveReceipt(receipt) {
    const target = join(state, receipt.id + '.json');
    await writeFile(target + '.tmp', JSON.stringify(receipt), { mode: 0o600 });
    await rename(target + '.tmp', target);
}

const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const reply = (status, body = {}) => {
        res.writeHead(status);
        res.end(JSON.stringify(body));
    };
    if (req.method !== 'POST' || ![ '/claim', '/transcription-state' ].includes(req.url)) return reply(404);
    if (typeof req.headers.authorization !== 'string'
        || !timingSafeEqual(hash(req.headers.authorization), hash('Bearer ' + token))) {
        return reply(401);
    }

    try {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
            size += chunk.length;
            if (size > 4096) return reply(413);
            chunks.push(chunk);
        }
        const { roomName, actorUid, kind, id, signal } = JSON.parse(Buffer.concat(chunks).toString());
        if (typeof roomName !== 'string' || !safeId.test(roomName)) return reply(400);
        if (req.url === '/transcription-state') {
            if (typeof id !== 'string' || !safeId.test(id)
                || (signal !== undefined && ![ 'started', 'finished', 'failed' ].includes(signal))) {
                return reply(400);
            }
            const result = await request(id + '/transcription-state', { roomName, signal });
            return reply(result.status, result.body);
        }
        if (typeof actorUid !== 'string' || !safeId.test(actorUid)
            || ![ 'recording', 'transcription' ].includes(kind)) {
            return reply(400);
        }
        const result = await request('claim', { roomName, actorUid, kind });
        if (result.status !== 200) return reply(result.status);
        const capture = result.body;
        if (typeof capture?.id !== 'string' || !safeId.test(capture.id)) return reply(502);
        await saveReceipt({ ...capture, roomName, kind });
        if (kind === 'recording') capture.recordingProof = recordingProof(capture.id, roomName);
        return reply(200, capture);
    } catch {
        return reply(503);
    }
});
server.requestTimeout = 10_000;
if (!recorderOnly) server.listen(8080, '0.0.0.0');

async function exportFile(receipt, file, size, directory) {
    const result = await request(receipt.id + '/upload', { roomName: receipt.roomName, size });
    if (result.status === 409 || result.status === 404 || result.body?.ready) {
        await rm(directory, { recursive: true, force: true });
        return;
    }
    if (result.status !== 200 || result.body.awaitingSpace) return;
    const response = await fetch(result.body.uploadUrl, {
        method: 'PUT',
        headers: {
            'Content-Type': result.body.contentType,
            'Content-Length': String(size),
            'x-goog-if-generation-match': '0'
        },
        body: createReadStream(file),
        duplex: 'half',
        redirect: 'error',
        signal: AbortSignal.timeout(receipt.kind === 'transcription' ? 30_000 : 25 * 60 * 1000)
    });
    if (response.ok || response.status === 412) {
        await rm(directory, { recursive: true, force: true });
    }
}

async function readJSON(file, maxBytes = maxTranscriptBytes) {
    const metadata = await stat(file);
    if (!metadata.isFile() || metadata.size > maxBytes) return null;
    return JSON.parse(await readFile(file, 'utf8'));
}

async function collectRecordings(receipts) {
    for (const entry of await readdir(recordings, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const directory = join(recordings, entry.name);
        try {
            const marker = await stat(join(directory, '.qiplus-complete'));
            if (Date.now() - marker.mtimeMs > day) {
                await rm(directory, { recursive: true, force: true });
                continue;
            }
            const metadata = await readJSON(join(directory, 'metadata.json'), 1024 * 1024) || {};
            const receipt = recorderOnly ? remoteReceipt(metadata)
                : receipts.find(item => item.id === metadata.qiplus_capture_id && item.kind === 'recording');
            if (!receipt) continue;
            const entries = await readdir(directory, { withFileTypes: true });
            const output = entries.find(item => item.isFile() && item.name.endsWith('.mp4'));
            if (!output) continue;
            const file = join(directory, output.name);
            await exportFile(receipt, file, (await stat(file)).size, directory);
        } catch (error) {
            if (error.code !== 'ENOENT') console.warn('Falha ao importar gravação. Nova tentativa agendada.');
            if (Date.now() - (await stat(directory).catch(() => ({ mtimeMs: Date.now() }))).mtimeMs > day) {
                await rm(directory, { recursive: true, force: true });
            }
        }
    }
}

function textFor(transcript) {
    const rows = [ 'Transcrição da reunião' ];
    for (const event of transcript.events ?? []) {
        const text = event.transcript?.[0]?.text;
        if (typeof text !== 'string' || !text.trim() || event.is_interim) continue;
        const name = String(event.participant?.name || 'Participante').replace(/[\r\n]/g, ' ');
        const seconds = Math.max(0, Math.floor((Number(event.timestamp) - Date.parse(transcript.start_time)) / 1000));
        const time = Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString().slice(11, 19) + ' ' : '';
        rows.push(time + name + ' — ' + text);
    }
    return rows.length > 1 ? rows.join('\n\n') + '\n' : null;
}

async function collectTranscripts(receipts) {
    for (const entry of await readdir(transcripts, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const directory = join(transcripts, entry.name);
        try {
            if (Date.now() - (await stat(directory)).mtimeMs > day) {
                await rm(directory, { recursive: true, force: true });
                continue;
            }
            const files = await readdir(directory, { withFileTypes: true });
            const data = files.find(file => file.isFile() && /^transcript_.*\.json$/.test(file.name));
            if (!data) continue;
            const transcript = await readJSON(join(directory, data.name));
            if (!transcript?.end_time || !transcript.room_name) continue;
            const room = String(transcript.room_name).split('@')[0].toLowerCase();
            const startedAt = Date.parse(transcript.start_time);
            const receipt = receipts.find(item => item.kind === 'transcription'
                && item.roomName.toLowerCase() === room
                && startedAt >= item.startedAt - 2000 && startedAt <= item.startedAt + 2 * 60 * 1000);
            if (!receipt) continue;
            const text = textFor(transcript);
            if (text === null) {
                const result = await request(receipt.id + '/transcription-state', {
                    roomName: receipt.roomName,
                    signal: 'no_speech'
                });
                if (result.body?.stop === true) await rm(directory, { recursive: true, force: true });
                continue;
            }
            const file = join(directory, 'transcription.txt');
            await writeFile(file, text, { mode: 0o600 });
            await exportFile(receipt, file, Buffer.byteLength(text), directory);
        } catch (error) {
            if (!(error instanceof SyntaxError)) console.warn('Falha ao importar transcrição. Nova tentativa agendada.');
        }
    }
}

async function collect(kind, interval, collectFiles) {
    try {
        const receipts = [];
        for (const entry of recorderOnly ? [] : await readdir(state)) {
            if (!entry.endsWith('.json')) continue;
            const file = join(state, entry);
            const receipt = await readJSON(file, 4096);
            if (receipt?.kind !== kind) continue;
            if (Date.now() - receipt.startedAt > day) {
                await rm(file, { force: true });
            } else {
                receipts.push(receipt);
            }
        }
        receipts.sort((a, b) => b.startedAt - a.startedAt);
        await collectFiles(receipts);
    } catch {
        console.warn('Exportação indisponível. Nova tentativa agendada.');
    } finally {
        setTimeout(collect, interval, kind, interval, collectFiles);
    }
}
void collect('recording', 2000, collectRecordings);
if (!recorderOnly) void collect('transcription', 2000, collectTranscripts);
