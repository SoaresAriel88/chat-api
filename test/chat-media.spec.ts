import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { prepareChatMedia } from '../src/common/prepare-chat-media';

const run = promisify(execFile);
describe('compatibilidade real dos arquivos de mídia (FFmpeg)', () => {
  let directory: string;
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'chat-media-test-'));
  });
  afterAll(async () => {
    if (!directory) return;
    for (const name of await readdir(directory))
      await unlink(join(directory, name));
    await rmdir(directory);
  });

  it('converte áudio WebM em MP3 para o player e Ogg/Opus para mensagem de voz', async () => {
    const input = join(directory, 'recording.webm');
    await run(
      'ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=0.3',
        '-c:a',
        'libopus',
        input,
      ],
      { windowsHide: true },
    );
    const player = await prepareChatMedia(input, 'audio');
    const voice = await prepareChatMedia(player.filePath, 'voice');
    expect(player.mimeType).toBe('audio/mpeg');
    expect(voice.mimeType).toBe('audio/ogg; codecs=opus');
    for (const file of [player, voice]) {
      expect(file.fileSize).toBeGreaterThan(0);
      await run(
        'ffmpeg',
        ['-nostdin', '-v', 'error', '-i', file.filePath, '-f', 'null', '-'],
        { windowsHide: true },
      );
    }
    const result = await run(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'a:0',
        '-show_entries',
        'stream=codec_name',
        '-of',
        'csv=p=0',
        voice.filePath,
      ],
      { windowsHide: true },
    );
    expect(result.stdout.trim()).toBe('opus');
  }, 30000);

  it('converte vídeo WebM em MP4 H.264 reproduzível', async () => {
    const input = join(directory, 'video.webm');
    await run(
      'ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=size=64x64:rate=10:duration=0.3',
        '-c:v',
        'libvpx-vp9',
        input,
      ],
      { windowsHide: true },
    );
    const video = await prepareChatMedia(input, 'video');
    const result = await run(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=codec_name,pix_fmt',
        '-of',
        'csv=p=0',
        video.filePath,
      ],
      { windowsHide: true },
    );
    expect(video.mimeType).toBe('video/mp4');
    expect(result.stdout.trim()).toBe('h264,yuv420p');
    await run(
      'ffmpeg',
      ['-nostdin', '-v', 'error', '-i', video.filePath, '-f', 'null', '-'],
      { windowsHide: true },
    );
  }, 30000);
});
