// Self-contained ASR transcription runner supporting MiniMax (asr-1.0) and StepFun.
// It deliberately writes one durable result per chunk so stopping or restarting never loses finished work.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isNetworkError } from './domain/errors.mjs';

const dir = process.argv[2];
const ffmpegBin = process.env.FFMPEG_BIN || 'ffmpeg';

function resolveAsrConfig(env = process.env) {
  const explicit = (env.ASR_PROVIDER || '').trim().toLowerCase();
  const minimaxKey = (env.MINIMAX_API_KEY || '').trim();
  const stepKey = (env.STEP_API_KEY || env.ANTHROPIC_AUTH_TOKEN || '').trim();
  const provider = explicit || (minimaxKey ? 'minimax' : 'stepfun');
  if (provider === 'minimax') {
    return {
      provider: 'minimax',
      key: minimaxKey,
      base: (env.MINIMAX_API_BASE || 'https://api.minimaxi.com').replace(/\/$/, ''),
      model: env.MINIMAX_ASR_MODEL || 'asr-1.0',
    };
  }
  return {
    provider: 'stepfun',
    key: stepKey,
    base: (env.STEP_API_BASE || 'https://api.stepfun.com/step_plan/v1').replace(/\/$/, ''),
    model: env.STEP_ASR_MODEL || 'stepaudio-2.5-asr',
  };
}

const asrConfig = resolveAsrConfig();
const key = asrConfig.key;
const asrModel = asrConfig.model;

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.pipe(process.stdout);
    child.stderr.pipe(process.stderr);
    child.on('error', reject);
    child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(`${command} 退出 ${code}`)));
  });
}

function timestamp(seconds) {
  const ms = Math.round(seconds * 1000);
  const h = String(Math.floor(ms / 3600000)).padStart(2, '0');
  const m = String(Math.floor(ms % 3600000 / 60000)).padStart(2, '0');
  const s = String(Math.floor(ms % 60000 / 1000)).padStart(2, '0');
  return `${h}:${m}:${s},${String(ms % 1000).padStart(3, '0')}`;
}

async function transcribeChunkMinimax(file) {
  const audio = await fs.readFile(file);
  const form = new FormData();
  form.append('model', asrConfig.model);
  form.append('response_format', 'json');
  form.append('file', new Blob([audio], { type: 'audio/mpeg' }), path.basename(file));
  const res = await fetch(`${asrConfig.base}/v1/speech_to_text`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${asrConfig.key}`,
    },
    body: form,
  });
  if (!res.ok) {
    if (res.status === 402) throw coded('transcription_quota_exhausted', '转录服务额度已用尽。补充额度后可以从这一段继续。');
    if (res.status === 401 || res.status === 403) throw coded('transcription_auth_failed', '转录服务授权失效，请检查设置后重试。');
    throw coded('internal_error', '转录服务暂时没有响应，请稍后重试。', { transient: true });
  }
  const data = await res.json();
  if (data?.base_resp?.status_code && data.base_resp.status_code !== 0) {
    const code = Number(data.base_resp.status_code);
    if (code === 1004 || code === 2049) throw coded('transcription_auth_failed', '转录服务授权失效，请检查设置后重试。');
    if (code === 1008) throw coded('transcription_quota_exhausted', '转录服务额度已用尽。补充额度后可以从这一段继续。');
    throw coded('internal_error', '转录服务返回错误。', { transient: true });
  }
  const text = String(data?.text || '').trim();
  if (!text) throw coded('internal_error', '转录服务没有返回文字，请重试。');
  return text;
}

async function transcribeChunkStepfun(file) {
  const audio = await fs.readFile(file);
  const res = await fetch(`${asrConfig.base}/audio/asr/sse`, {
    method: 'POST',
    headers: {
      Accept: 'text/event-stream',
      Authorization: `Bearer ${asrConfig.key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      audio: {
        data: audio.toString('base64'),
        input: {
          transcription: {
            model: asrConfig.model,
            language: 'zh',
            enable_itn: true,
          },
          format: { type: 'mp3' },
        },
      },
    }),
  });
  if (!res.ok) {
    if (res.status === 402) throw coded('transcription_quota_exhausted', '转录服务额度已用尽。补充额度后可以从这一段继续。');
    if (res.status === 401 || res.status === 403) throw coded('transcription_auth_failed', '转录服务授权失效，请检查设置后重试。');
    throw coded('internal_error', '转录服务暂时没有响应，请稍后重试。', { transient: true });
  }
  const events = (await res.text())
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter((line) => line && line !== '[DONE]');
  let text = '';
  for (const event of events) {
    let data;
    try { data = JSON.parse(event); } catch { continue; }
    if (data.type === 'error') throw coded('internal_error', '转录服务返回错误。', { transient: true });
    if (data.type === 'transcript.text.delta') text += String(data.delta || '');
    if (data.type === 'transcript.text.done') text = String(data.text || text);
  }
  if (!text.trim()) throw coded('internal_error', '转录服务没有返回文字，请重试。');
  return text.trim();
}

async function transcribeChunk(file) {
  return asrConfig.provider === 'minimax'
    ? transcribeChunkMinimax(file)
    : transcribeChunkStepfun(file);
}

// A long episode is dozens of chunks; one network blip must not fail the whole job.
// Retry only what can succeed on a second try: network errors and server-side hiccups.
const RETRY_WAITS_MS = [2000, 5000];

async function transcribeChunkWithRetry(file, label) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await transcribeChunk(file);
    } catch (err) {
      if (!isNetworkError(err) && !err.transient) throw err;
      if (attempt === RETRY_WAITS_MS.length) {
        throw err.userMessage ? err : coded('internal_error', '连不上转录服务。已完成的片段已保存，稍后点「继续」即可。');
      }
      console.log(`${label}没有成功，${RETRY_WAITS_MS[attempt] / 1000} 秒后重试…`);
      await new Promise((resolve) => setTimeout(resolve, RETRY_WAITS_MS[attempt]));
    }
  }
}

function coded(code, userMessage, { transient = false } = {}) {
  const err = new Error(userMessage);
  err.code = code;
  err.userMessage = userMessage;
  err.transient = transient;
  return err;
}

async function main() {
  if (!dir) throw coded('internal_error', '缺少期次目录');
  if (!key) throw coded('transcription_auth_failed', '还没有配置转录服务，暂时不能转录。');
  const files = await fs.readdir(dir);
  const source = files.find((name) => /^source\./.test(name));
  if (!source) throw coded('internal_error', '这一卷没有音轨。');
  const chunks = path.join(dir, 'chunks');
  await fs.mkdir(chunks, { recursive: true });
  let parts = (await fs.readdir(chunks)).filter((name) => /^chunk_\d+\.mp3$/.test(name)).sort();
  if (!parts.length) {
    console.log('正在切分音轨…');
    await run(ffmpegBin, ['-y', '-i', path.join(dir, source), '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '64k', '-f', 'segment', '-segment_time', '180', '-reset_timestamps', '1', path.join(chunks, 'chunk_%03d.mp3')]);
    parts = (await fs.readdir(chunks)).filter((name) => /^chunk_\d+\.mp3$/.test(name)).sort();
  }
  const rows = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const base = path.join(chunks, part.replace(/\.mp3$/, ''));
    let text = '';
    try { text = (await fs.readFile(base + '.txt', 'utf8')).trim(); } catch {}
    if (!text) {
      console.log(`正在识别 ${i + 1}/${parts.length}…`);
      text = await transcribeChunkWithRetry(path.join(chunks, part), `第 ${i + 1} 段`);
      await fs.writeFile(base + '.txt', text, 'utf8');
    } else {
      console.log(`已保留 ${i + 1}/${parts.length}`);
    }
    rows.push({ start: i * 180, text });
  }
  const raw = rows.map(({ start, text }) => `[${timestamp(start)}] Speaker 0: ${text}`).join('\n');
  const srt = rows.map(({ start, text }, i) => `${i + 1}\n${timestamp(start)} --> ${timestamp(start + 180)}\n${text}`).join('\n\n');
  await fs.writeFile(path.join(dir, 'asr_raw.txt'), raw + '\n', 'utf8');
  await fs.writeFile(path.join(dir, 'asr_raw.srt'), srt + '\n', 'utf8');
  await fs.writeFile(path.join(dir, 'asr-meta.json'), JSON.stringify({ provider: asrConfig.provider, model: asrModel }), 'utf8');
  console.log('✅ 转录完成');
}

main().catch((err) => {
  const payload = {
    code: err.code || 'internal_error',
    userMessage: err.userMessage || err.message || '转录没有完成。',
  };
  console.log(`@@error ${JSON.stringify(payload)}`);
  console.error(`❌ ${payload.userMessage}`);
  process.exitCode = 1;
});
