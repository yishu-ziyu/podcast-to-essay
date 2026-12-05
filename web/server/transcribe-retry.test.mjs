// A chunk that hits a network blip is retried instead of failing the whole transcription,
// and a persistent outage reaches the user as plain language, not "fetch failed".
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function fakeAsr(failFirst) {
  let calls = 0;
  const server = http.createServer((req, res) => {
    calls += 1;
    req.resume();
    if (calls <= failFirst) { req.socket.destroy(); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"type":"transcript.text.done","text":"模拟识别结果"}\n\ndata: [DONE]\n\n');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, calls: () => calls })));
}

async function episodeDir() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'p2e-retry-'));
  await fsp.mkdir(path.join(dir, 'chunks'));
  await fsp.writeFile(path.join(dir, 'source.mp3'), 'x');
  await fsp.writeFile(path.join(dir, 'chunks', 'chunk_000.mp3'), 'fake audio');
  return dir;
}

function runTranscribe(dir, port, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'transcribe.mjs'), dir], {
      env: { ...process.env, MINIMAX_API_KEY: '', ASR_PROVIDER: 'stepfun', STEP_API_KEY: 'test', STEP_API_BASE: `http://127.0.0.1:${port}`, ...extraEnv },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('exit', (code) => resolve({ code, out }));
  });
}

async function transcribeAgainst(failFirst, t) {
  const asr = await fakeAsr(failFirst);
  const dir = await episodeDir();
  t.after(async () => { asr.server.close(); await fsp.rm(dir, { recursive: true, force: true }); });
  return { dir, calls: asr.calls, ...(await runTranscribe(dir, asr.server.address().port)) };
}

test('网络断两次后第三次成功，转录照常完成', async (t) => {
  const { dir, calls, code, out } = await transcribeAgainst(2, t);
  assert.equal(code, 0, out);
  assert.equal(calls(), 3);
  assert.match(await fsp.readFile(path.join(dir, 'asr_raw.txt'), 'utf8'), /模拟识别结果/);
});

test('一直连不上时给出人话提示，不暴露 fetch failed', async (t) => {
  const { calls, code, out } = await transcribeAgainst(99, t);
  assert.equal(code, 1);
  assert.equal(calls(), 3, '重试两次后停止');
  assert.match(out, /连不上转录服务/);
  assert.doesNotMatch(out.split('\n').find((line) => line.startsWith('@@error')) || '', /fetch failed/);
});

test('MiniMax asr-1.0 走 /v1/speech_to_text multipart 并正确落盘逐字稿与元数据', async (t) => {
  let seenUrl = '';
  let seenAuth = '';
  let seenBody = '';
  const server = http.createServer((req, res) => {
    seenUrl = req.url || '';
    seenAuth = req.headers.authorization || '';
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seenBody = Buffer.concat(chunks).toString('utf8');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: '这是 MiniMax 识别出的文字。', duration: 3.2 }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = await episodeDir();
  t.after(async () => { server.close(); await fsp.rm(dir, { recursive: true, force: true }); });

  const { code, out } = await runTranscribe(dir, server.address().port, {
    ASR_PROVIDER: 'minimax',
    MINIMAX_API_KEY: 'sk-cp-test-key',
    MINIMAX_API_BASE: `http://127.0.0.1:${server.address().port}`,
    STEP_API_KEY: '',
  });
  assert.equal(code, 0, out);
  assert.equal(seenUrl, '/v1/speech_to_text');
  assert.equal(seenAuth, 'Bearer sk-cp-test-key');
  assert.match(seenBody, /name="model"[\s\S]*asr-1\.0/);
  assert.match(seenBody, /filename="chunk_000\.mp3"/);
  assert.match(await fsp.readFile(path.join(dir, 'asr_raw.txt'), 'utf8'), /这是 MiniMax 识别出的文字。/);
  assert.deepEqual(JSON.parse(await fsp.readFile(path.join(dir, 'asr-meta.json'), 'utf8')), { provider: 'minimax', model: 'asr-1.0' });
});
