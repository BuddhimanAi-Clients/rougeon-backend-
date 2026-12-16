import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileTypeFromFile } from 'file-type';
import { AppError } from '../errors/app-error.js';

function ffmpegPath() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  return (createRequire(import.meta.url)('ffmpeg-static') as string | null) ?? 'ffmpeg';
}

function run(args: string[], timeoutMs: number) {
  return new Promise<{ ok: boolean; stderr: string }>((resolve) => {
    execFile(ffmpegPath(), args, { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 }, (error, _stdout, stderr) => {
      resolve({ ok: !error, stderr: stderr || (error ? String(error) : '') });
    });
  });
}

// The demuxer is chosen from the file's real contents and forced, so a
// disguised playlist cannot make ffmpeg read other files or URLs.
const DEMUXERS: Record<string, string> = {
  'video/mp4': 'mov',
  'video/quicktime': 'mov',
  'video/x-m4v': 'mov',
  'video/webm': 'matroska',
  'video/matroska': 'matroska',
};

const HDR_TO_SDR = 'zscale=t=linear:npl=203,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,';

/**
 * Turns an uploaded MOV, MP4 or WebM into the one format every browser plays:
 * H.264 MP4, at most 1920px on the long side, SDR colours, no audio (the
 * Website plays every video muted), with the index first so playback starts
 * before the download finishes.
 */
export async function convertToWebMp4(inputPath: string, outputPath: string) {
  const detected = await fileTypeFromFile(inputPath);
  const demuxer = detected ? DEMUXERS[detected.mime] : undefined;
  if (!demuxer) throw new AppError(400, 'UNSUPPORTED_VIDEO_TYPE', 'That file is not a video we can use. Upload a MOV, MP4 or WebM.');
  const input = ['-protocol_whitelist', 'file', '-f', demuxer, '-i', inputPath];
  const probe = await run(['-hide_banner', ...input], 30_000);
  const videoLine = probe.stderr.split('\n').find((line) => /Stream #.*Video:/.test(line));
  if (!videoLine) throw new AppError(400, 'UNSUPPORTED_VIDEO_TYPE', 'That file has no picture we can read. Try exporting it again.');
  const hdr = /arib-std-b67|smpte2084/.test(videoLine);
  const filters = `${hdr ? HDR_TO_SDR : ''}format=yuv420p,scale=w='min(1920,iw)':h='min(1920,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;
  const result = await run([
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...input,
    '-map', '0:v:0', '-an', '-sn', '-dn', '-map_metadata', '-1',
    '-vf', filters, '-fpsmax', '30',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '25', '-maxrate', '5M', '-bufsize', '10M',
    '-movflags', '+faststart', '-f', 'mp4', outputPath,
  ], 20 * 60_000);
  if (!result.ok) throw new AppError(422, 'VIDEO_CONVERSION_FAILED', 'That video could not be converted. Try exporting it again, or upload it as an MP4.', undefined);
  return readFile(outputPath);
}
