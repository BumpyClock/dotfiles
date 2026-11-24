import { describe, expect, test } from 'bun:test';
import { ThinkingLevel } from '@google/genai';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_MODEL,
  buildRequestParts,
  extractFinalResponseParts,
  outputPathFor,
  parseRequest,
} from './nanobanana.ts';

const createTempDir = (): string =>
  fs.mkdtempSync(path.join(os.tmpdir(), 'dotfiles-nanobanana-test-'));

const neverExists = () => false;

function expectOk(argv: string[], pathExists: (p: string) => boolean = neverExists) {
  const outcome = parseRequest(argv, pathExists);
  expect(outcome.kind).toBe('ok');
  if (outcome.kind !== 'ok') {
    throw new Error(`Expected ok, got ${outcome.kind}`);
  }
  return outcome.plan;
}

function expectError(
  argv: string[],
  pattern: RegExp,
  pathExists: (p: string) => boolean = neverExists,
) {
  const outcome = parseRequest(argv, pathExists);
  expect(outcome.kind).toBe('error');
  if (outcome.kind === 'error') {
    expect(outcome.error).toMatch(pattern);
  }
}

describe('parseRequest', () => {
  test('keeps legacy single-image and image + --ref syntax working', () => {
    expect(expectOk(['photo.png', 'remove the background', 'edited.png'])).toEqual({
      model: DEFAULT_MODEL,
      imagePaths: ['photo.png'],
      prompt: 'remove the background',
      explicitOutputPath: 'edited.png',
      config: { responseModalities: ['TEXT', 'IMAGE'] },
    });

    expect(
      expectOk([
        'room.png',
        '--ref',
        'chair.png',
        'place this chair by the window',
        'staged-room.png',
      ]),
    ).toEqual({
      model: DEFAULT_MODEL,
      imagePaths: ['room.png', 'chair.png'],
      prompt: 'place this chair by the window',
      explicitOutputPath: 'staged-room.png',
      config: { responseModalities: ['TEXT', 'IMAGE'] },
    });

    expect(
      expectOk(['room.png', '--ref=chair.png', 'place this chair by the window']),
    ).toEqual({
      model: DEFAULT_MODEL,
      imagePaths: ['room.png', 'chair.png'],
      prompt: 'place this chair by the window',
      explicitOutputPath: undefined,
      config: { responseModalities: ['TEXT', 'IMAGE'] },
    });
  });

  test('disambiguates prompts ending in image extensions and existing files', () => {
    const promptWithExt = expectOk(['photo.jpg', 'make a logo.png']);
    expect(promptWithExt.imagePaths).toEqual(['photo.jpg']);
    expect(promptWithExt.prompt).toBe('make a logo.png');

    const promptOnlyWithExt = expectOk([
      '-r',
      'base.png',
      'recreate the style of banner.png',
      'out.png',
    ]);
    expect(promptOnlyWithExt.imagePaths).toEqual(['base.png']);
    expect(promptOnlyWithExt.prompt).toBe('recreate the style of banner.png');
    expect(promptOnlyWithExt.explicitOutputPath).toBe('out.png');

    const heicLegacy = expectOk(['scan.heic', 'brighten it']);
    expect(heicLegacy.imagePaths).toEqual(['scan.heic']);
    expect(heicLegacy.prompt).toBe('brighten it');

    const existingSpacedFile = expectOk(
      ['my photo.png', 'brighten it'],
      (p) => p === 'my photo.png',
    );
    expect(existingSpacedFile.imagePaths).toEqual(['my photo.png']);
    expect(existingSpacedFile.prompt).toBe('brighten it');

    const cwdNonImage = (p: string) => p === 'docs' || p === 'README.md';
    const promptMatchingCwdDir = expectOk(['docs', 'out.png'], cwdNonImage);
    expect(promptMatchingCwdDir.imagePaths).toEqual([]);
    expect(promptMatchingCwdDir.prompt).toBe('docs');
    expect(promptMatchingCwdDir.explicitOutputPath).toBe('out.png');

    const editPromptMatchingCwdDir = expectOk(['photo.png', 'docs'], cwdNonImage);
    expect(editPromptMatchingCwdDir.imagePaths).toEqual(['photo.png']);
    expect(editPromptMatchingCwdDir.prompt).toBe('docs');

    const explicitPathWithSpaces = expectOk([
      './missing photo.png',
      'make the label say logo.png',
    ]);
    expect(explicitPathWithSpaces.imagePaths).toEqual(['./missing photo.png']);
    expect(explicitPathWithSpaces.prompt).toBe('make the label say logo.png');

    const verbatimOutput = expectOk(['a cat', '-o', ' leading.png']);
    expect(verbatimOutput.explicitOutputPath).toBe(' leading.png');
  });

  test('supports prompt-only generation, unified flags, and API config wiring', () => {
    const proPlan = expectOk([
      '-m',
      'pro',
      '-a',
      'landscape',
      '-s',
      '2k',
      '--search',
      'a minimalist Kyoto poster',
      '-o',
      'kyoto.png',
    ]);
    expect(proPlan).toEqual({
      model: 'gemini-3-pro-image',
      imagePaths: [],
      prompt: 'a minimalist Kyoto poster',
      explicitOutputPath: 'kyoto.png',
      config: {
        responseModalities: ['TEXT', 'IMAGE'],
        imageConfig: { aspectRatio: '16:9', imageSize: '2K' },
        tools: [{ googleSearch: {} }],
      },
    });

    const defaultPlan = expectOk([
      '-r',
      'a.png',
      '-r',
      'b.png',
      '-t',
      'medium',
      '--image-search',
      'combine these subjects',
      'out.png',
    ]);
    expect(defaultPlan).toEqual({
      model: DEFAULT_MODEL,
      imagePaths: ['a.png', 'b.png'],
      prompt: 'combine these subjects',
      explicitOutputPath: 'out.png',
      config: {
        responseModalities: ['TEXT', 'IMAGE'],
        thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM },
        tools: [
          {
            googleSearch: {
              searchTypes: { webSearch: {}, imageSearch: {} },
            },
          },
        ],
      },
    });

    expect(
      expectOk(['-m', '2', '-s', '0.5k', 'a tiny icon']).config.imageConfig?.imageSize,
    ).toBe('512');
  });

  test('handles -h/--help and treats -- -h as a literal prompt', () => {
    expect(parseRequest(['--help'])).toEqual({ kind: 'help' });
    expect(parseRequest(['-h'])).toEqual({ kind: 'help' });
    expect(expectOk(['--', '-h']).prompt).toBe('-h');
  });

  test('enforces per-model capability constraints and rejects invalid arguments', () => {
    expectError(['-m', 'lite', '-s', '2K', 'cat'], /Size "2K"/);
    expectError(['-s', '512', 'cat'], /Size "512"/);
    expectError(['-m', 'pro', '-a', '1:4', 'panorama'], /Aspect ratio "1:4"/);
    expectError(['-m', 'pro', '-t', 'high', 'logo'], /--thinking/);
    expectError(['-m', 'lite', '-t', 'medium', 'cat'], /Thinking level "medium"/);
    expectError(['-m', 'lite', '--search', 'news'], /--search/);
    expectError(['-m', 'pro', '--image-search', 'butterfly'], /--image-search/);
    expectError(['-m', 'gemini-2.5-flash-image', 'cat'], /Unsupported model/);
    expectError(['photo.png', 'edited.png'], /Ambiguous image arguments/);
    expectError(['a.png', 'b.png', 'out.png'], /Ambiguous image arguments/);
    expectError(['./photo.tiff', 'brighten it'], /Ambiguous positional arguments/);
    expectError(['a cat', 'on a mat', 'out.png'], /first must be an input image/);
    expectError(['-o', 'out.png', 'a.png', 'b.png'], /Unexpected positional arguments/);
    expectError(['-o', 'a.png', 'photo.png', 'edit it', 'b.png'], /not both/);
    expectError(['photo.png', '   '], /Missing prompt/);
    expectError(['a cat', '   '], /Ambiguous positional arguments/);
    expectError(['photo.png', 'edit it', '   '], /Output path cannot be empty/);
    expectError(['   ', 'edit it', 'out.png'], /first must be an input image/);
    expectError(['-r', 'notes.txt', 'edit it'], /Unsupported image format/);
    expectError(['-r', 'anim.gif', 'edit it'], /Unsupported image format/);
    expectError(
      ['room.png', '--ref=chair.png', 'place chair', 'staged.png', 'extra'],
      /Too many positional arguments/,
    );
    expectError(
      [...Array.from({ length: 15 }, (_, i) => ['-r', `img${i}.png`]).flat(), 'prompt'],
      /Maximum is 14/,
    );
  });
});

describe('extractFinalResponseParts', () => {
  test('skips interim thought parts and keeps the first final image and all non-thought text', () => {
    const result = extractFinalResponseParts([
      { thought: true, text: 'drafting layout' },
      { thought: true, inlineData: { data: 'aW50ZXJpbQ==', mimeType: 'image/png' } },
      { text: 'Here is your image.' },
      { inlineData: { data: 'Zmlyc3Q=', mimeType: 'image/webp' } },
      { inlineData: { data: 'c2Vjb25k', mimeType: 'image/png' } },
    ]);

    expect(result).toEqual({
      texts: ['Here is your image.'],
      image: { data: 'Zmlyc3Q=', mimeType: 'image/webp' },
    });
  });
});

describe('outputPathFor', () => {
  test('derives prompt-only and edit default paths', () => {
    expect(outputPathFor([], undefined, '.png')).toBe(
      path.join(process.cwd(), 'nanobanana.png'),
    );
    expect(outputPathFor(['/tmp/photo.jpg'], undefined, '.webp')).toBe(
      path.join('/tmp', 'photo_edited.webp'),
    );
  });
});

test('buildRequestParts adds one inline image part for each input image and rejects unsupported formats', async () => {
  const tempDir = createTempDir();
  const firstImagePath = path.join(tempDir, 'room.png');
  const secondImagePath = path.join(tempDir, 'chair.jpg');
  const invalidPath = path.join(tempDir, 'notes.txt');

  try {
    fs.writeFileSync(firstImagePath, 'room-image');
    fs.writeFileSync(secondImagePath, 'chair-image');
    fs.writeFileSync(invalidPath, 'not an image');

    const parts = await buildRequestParts(
      [firstImagePath, secondImagePath],
      'Place the chair in the room',
    );

    expect(parts).toEqual([
      { text: 'Place the chair in the room' },
      {
        inlineData: {
          data: Buffer.from('room-image').toString('base64'),
          mimeType: 'image/png',
        },
      },
      {
        inlineData: {
          data: Buffer.from('chair-image').toString('base64'),
          mimeType: 'image/jpeg',
        },
      },
    ]);

    await expect(buildRequestParts([invalidPath], 'edit')).rejects.toThrow(
      /Unsupported image format/,
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
