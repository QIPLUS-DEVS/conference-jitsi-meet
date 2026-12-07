import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const root = await mkdtemp(join(tmpdir(), 'local-asr-'));
const key = randomBytes(32);
process.env.WHISPER_KEY = key.toString('hex');
process.env.WHISPER_URL = 'http://whisper.invalid';
process.env.TRANSCRIPT_DIRECTORY = root;
process.env.LOCAL_TRANSCRIPTION = '1';
const { cleanup, revokeGrant, collectLocal, groupSpeech, openCapture, processTracks, transcribe } = await import('../local.mjs');
after(() => rm(root, { recursive: true, force: true }));

function reply(body, text) {
    const nonce = body.subarray(0, 12);
    const decoder = createDecipheriv('aes-256-gcm', key, nonce);
    decoder.setAAD(Buffer.from('audio-v1'));
    decoder.setAuthTag(body.subarray(-16));
    const data = Buffer.concat([ decoder.update(body.subarray(12, -16)), decoder.final() ]);
    assert.equal(data.readUInt32BE(8), 48000);
    assert.equal(data.subarray(12).toString(), 'pcm!');
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.concat([ Buffer.from('text-v1'), nonce ]));
    return new Response(Buffer.concat([ iv, cipher.update(JSON.stringify(text)), cipher.final(), cipher.getAuthTag() ]));
}

test('retoma sem repetir áudio, ordena participantes e aguarda o fim da captura', async t => {
    const receipt = { id: 'a', roomName: 'room', startedAt: Date.now() - 30000, maxMinutes: 60, local: true };
    await openCapture(receipt);
    const dir = join(root, 'local-a');
    const ids = [ randomUUID(), randomUUID() ].sort();
    for (const [ i, id ] of ids.entries()) {
        await writeFile(join(dir, id + '.json'), JSON.stringify({
            name: i ? 'Ana' : 'João', start: receipt.startedAt + (i ? 1000 : 5000), rate: 48000
        }));
        await writeFile(join(dir, id + '.pcm'), 'pcm!');
    }
    let count = 0;
    t.mock.method(globalThis, 'fetch', async (_, { body }) => {
        if (++count === 2) return new Response('', { status: 503 });
        return reply(body, [ { start: 100, text: 'Olá' } ]);
    });
    await collectLocal([ receipt ], assert.fail, assert.fail);
    assert.equal(count, 0);
    await assert.rejects(processTracks(dir, receipt.startedAt), /503/);
    assert.equal((await readdir(dir)).filter(p => p.endsWith('.pcm')).length, 1);
    receipt.endedAt = Date.now() - 6000;
    let result;
    await collectLocal([ receipt ], assert.fail, async (_, __, transcript) => { result = transcript; });
    assert.equal(count, 3);
    assert.deepEqual(result.events.map(e => [ e.participant.name, e.timestamp - receipt.startedAt ]),
        [ [ 'Ana', 1100 ], [ 'João', 5100 ] ]);
    assert.equal((await readdir(dir)).filter(p => p.endsWith('.pcm')).length, 0);
});

test('recusa uma resposta de outro trecho, mesmo com a chave correta', async t => {
    let previous;
    t.mock.method(globalThis, 'fetch', async (_, { body }) => {
        previous ??= reply(body, []);
        return previous.clone();
    });
    assert.deepEqual(await transcribe(Buffer.from('pcm!'), 48000), []);
    await assert.rejects(transcribe(Buffer.from('pcm!'), 48000), /authenticate/i);
});

test('liga continuações sem juntar homônimos, interrupções ou pausas longas', () => {
    const part = (track, timestamp, end, text) => ({ track, timestamp, end, text, name: 'Alex' });
    const turns = groupSpeech([
        part('one', 5000, 5600, 'retomando.'),
        part('one', 1000, 2400, 'Fiz um teste'),
        part('two', 4300, 4800, 'Sim.'),
        part('one', 2600, 4200, 'e funcionou.'),
        part('one', 9000, 9200, 'Próximo assunto.')
    ]);
    assert.deepEqual(turns.map(t => [ t.timestamp, t.transcript[0].text ]), [
        [ 1000, 'Fiz um teste e funcionou.' ], [ 4300, 'Sim.' ], [ 5000, 'retomando.' ], [ 9000, 'Próximo assunto.' ]
    ]);
});

test('encerra a autorização sem apagar o áudio pendente nem afetar a próxima captura da sala', async () => {
    const first = { id: 'first', roomName: 'Restart', startedAt: Date.now(), maxMinutes: 60 };
    const second = { ...first, id: 'second' };
    const path = join(root, '.claim-restart');
    await openCapture(first);
    await writeFile(join(root, 'local-first', 'pending.pcm'), 'pending');
    await revokeGrant(first);
    await assert.rejects(readFile(path), { code: 'ENOENT' });
    assert.equal(await readFile(join(root, 'local-first', 'pending.pcm'), 'utf8'), 'pending');
    await openCapture(second);
    await cleanup(first);
    assert.equal(JSON.parse(await readFile(path, 'utf8')).id, second.id);
    await cleanup(second);
    await assert.rejects(readFile(path), { code: 'ENOENT' });
});
