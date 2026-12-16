import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export async function prepareChatMedia(
  inputPath: string,
  kind: 'audio' | 'video' | 'voice',
) {
  const extension =
    kind === 'video' ? '.mp4' : kind === 'voice' ? '.ogg' : '.mp3';
  const fileName = `${randomUUID()}${extension}`;
  const filePath = join(dirname(inputPath), fileName);
  const encoding =
    kind === 'video'
      ? [
          '-map',
          '0:v:0',
          '-map',
          '0:a:0?',
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '23',
          '-vf',
          'scale=trunc(iw/2)*2:trunc(ih/2)*2',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-movflags',
          '+faststart',
        ]
      : [
          '-map',
          '0:a:0',
          '-vn',
          '-c:a',
          kind === 'voice' ? 'libopus' : 'libmp3lame',
          '-ar',
          '48000',
          '-ac',
          kind === 'voice' ? '1' : '2',
          '-b:a',
          kind === 'voice' ? '64k' : '128k',
        ];
  try {
    await run(
      process.env.FFMPEG_PATH || 'ffmpeg',
      ['-nostdin', '-v', 'error', '-i', inputPath, ...encoding, filePath],
      { windowsHide: true, timeout: 120000, maxBuffer: 1024 * 1024 },
    );
    const { size } = await stat(filePath);
    if (!size) throw new Error('Arquivo convertido vazio');
    return {
      filePath,
      fileName,
      fileSize: size,
      mimeType:
        kind === 'video'
          ? 'video/mp4'
          : kind === 'voice'
            ? 'audio/ogg; codecs=opus'
            : 'audio/mpeg',
    };
  } catch (error) {
    await unlink(filePath).catch(() => undefined);
    throw new Error(
      'Não foi possível preparar a mídia para reprodução. Verifique o arquivo e a instalação do FFmpeg.',
      { cause: error },
    );
  }
}
