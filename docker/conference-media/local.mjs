import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chown, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const root = process.env.TRANSCRIPT_DIRECTORY || '/media/transcripts';
const key = Buffer.from(process.env.WHISPER_KEY || '', 'hex');
const endpoint = process.env.WHISPER_URL;
export const local = process.env.LOCAL_TRANSCRIPTION === '1';
if (local && (!endpoint || key.length !== 32)) throw new Error('Configure WHISPER_URL e WHISPER_KEY.');
const folder = receipt => join(root, 'local-' + receipt.id);
const grant = receipt => join(root, '.claim-' + receipt.roomName.toLowerCase());
const exists = async path => stat(path).then(() => true).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return false;
});

async function atomic(path, value) {
    await writeFile(path + '.tmp', JSON.stringify(value), { mode: 0o600 });
    await rename(path + '.tmp', path);
}

// One worker owns the volume. Serialize grant replacement and conditional removal
// so a late close cannot unlink a subsequent capture in the same room.
let grants = Promise.resolve();
function updateGrant(operation) {
    const result = grants.then(operation);
    grants = result.catch(() => {});
    return result;
}

export function revokeGrant(receipt) {
    return updateGrant(async () => {
        const path = grant(receipt);
        if (await exists(path) && JSON.parse(await readFile(path, 'utf8')).id === receipt.id) await rm(path, { force: true });
    });
}

export async function openCapture(receipt) {
    const { id, startedAt, maxMinutes } = receipt;
    const directory = folder(receipt);
    await mkdir(directory, { mode: 0o700 });
    const { uid, gid } = await stat(root); // Owned by Jigasi after its init script.
    await chown(directory, uid, gid);
    await updateGrant(async () => {
        const path = grant(receipt);
        await writeFile(path + '.tmp', JSON.stringify({ id, startedAt, maxMinutes }), { mode: 0o600 });
        await chown(path + '.tmp', uid, gid);
        await rename(path + '.tmp', path);
    });
}

export async function transcribe(pcm, rate) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(Buffer.from('audio-v1'));
    const header = Buffer.alloc(12);
    header.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000)));
    header.writeUInt32BE(rate, 8);
    const body = Buffer.concat([ nonce, cipher.update(header), cipher.update(pcm), cipher.final(), cipher.getAuthTag() ]);
    const response = await fetch(endpoint + '/v1/pcm', {
        method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(180000)
    });
    if (!response.ok) throw new Error('Whisper unavailable: ' + response.status);
    const data = Buffer.from(await response.arrayBuffer());
    const decoder = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
    decoder.setAuthTag(data.subarray(-16));
    decoder.setAAD(Buffer.concat([ Buffer.from('text-v1'), nonce ]));
    return JSON.parse(Buffer.concat([ decoder.update(data.subarray(12, -16)), decoder.final() ]).toString());
}

// Persist each completed chunk before erasing its audio. Restarting never reprocesses completed chunks.
export async function processTracks(directory, startedAt) {
    const events = [];
    const files = await readdir(directory);
    for (const file of files.sort()) {
        if (!/^[0-9a-f-]{36}\.json$/.test(file)) continue;
        const base = join(directory, file.slice(0, -5));
        const { name, rate, start, trackId } = JSON.parse(await readFile(base + '.json', 'utf8'));
        if (!await exists(base + '.result')) {
            const pcm = await readFile(base + '.pcm');
            await atomic(base + '.result', await transcribe(pcm, rate));
        }
        await rm(base + '.pcm', { force: true });
        const segments = JSON.parse(await readFile(base + '.result', 'utf8'));
        for (const segment of segments) {
            events.push({ timestamp: start + segment.start, end: start + (segment.end ?? segment.start),
                track: trackId || file, name, text: segment.text.replace(/[\r\n]+/g, ' ') });
        }
    }
    return { start_time: new Date(startedAt).toISOString(), events: groupSpeech(events) };
}

// Keep the order of turns. A display name alone never establishes speaker identity.
export function groupSpeech(events) {
    const turns = [];
    for (const part of events.sort((a, b) => a.timestamp - b.timestamp)) {
        if (!part.text.trim()) continue;
        const last = turns.at(-1);
        const text = last?.transcript[0].text;
        const complete = /[.!?…]["'”)]?$/.test(text);
        const gap = part.timestamp - last?.end;
        if (last && last.track === part.track && last.participant.name === part.name
            && gap <= (complete ? 1100 : 2400) && text.length < (complete ? 260 : 480)
            && part.timestamp - last.timestamp < 45000) {
            last.transcript[0].text += ' ' + part.text.trim();
            last.end = Math.max(last.end, part.end);
        } else {
            turns.push({ timestamp: part.timestamp, end: part.end, track: part.track,
                participant: { name: part.name }, transcript: [ { text: part.text.trim() } ] });
        }
    }
    return turns;
}

export async function collectLocal(receipts, request, publish) {
    for (const receipt of receipts.filter(item => item.local).reverse()) {
        const directory = folder(receipt);
        if (!await exists(directory)) continue;
        if (!receipt.endedAt || Date.now() - receipt.endedAt < 5000) continue;
        const signal = async value => request(receipt.id + '/transcription-state',
            { roomName: receipt.roomName, signal: value });
        if (await exists(join(directory, '.failed'))) {
            if ((await signal('processing_failed')).body?.stop) await rm(directory, { recursive: true, force: true });
            continue;
        }
        try {
            const transcript = await processTracks(directory, receipt.startedAt);
            await publish(receipt, directory, transcript);
        } catch (error) {
            if (error.code === 'ENOENT' || error instanceof SyntaxError) {
                await writeFile(join(directory, '.failed'), '');
            } else {
                console.warn('Transcrição local pendente. Nova tentativa agendada.');
            }
        }
    }
}

export async function cleanup(receipt) {
    await rm(folder(receipt), { recursive: true, force: true });
    await revokeGrant(receipt);
}
