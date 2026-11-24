import { describe, expect, test } from 'bun:test';
import path from 'node:path';

import {
  DEFAULT_MODEL,
  DEFAULT_SVG_MODEL,
  parseRequest,
} from './gpt-image.ts';

function expectOk(argv: string[]) {
  const outcome = parseRequest(argv);
  expect(outcome.kind).toBe('ok');
  if (outcome.kind !== 'ok') {
    throw new Error(`Expected ok, got ${outcome.kind}`);
  }
  return outcome.plan;
}

function expectError(argv: string[], pattern: RegExp) {
  const outcome = parseRequest(argv);
  expect(outcome.kind).toBe('error');
  if (outcome.kind === 'error') {
    expect(outcome.error).toMatch(pattern);
  }
}

describe('parseRequest', () => {
  test('defaults to gpt-image-2.6-flare in generate mode', () => {
    const plan = expectOk(['an isometric ramen shop', 'ramen-shop.png']);
    expect(plan).toEqual({
      requestKind: 'generate',
      referenceImagePaths: [],
      outputPath: 'ramen-shop.png',
      body: {
        model: DEFAULT_MODEL,
        prompt: 'an isometric ramen shop',
        output_format: 'png',
      },
    });
  });

  test('parses short and long options into the wire payload for edit mode', () => {
    const plan = expectOk([
      '-m',
      'SUNBURST',
      '-r',
      'portrait.png',
      '--ref=logo.png',
      '-q',
      'xhigh',
      '--complexity=medium',
      '-s',
      'portrait',
      '-f',
      'webp',
      '--transparent',
      '-o',
      'badge.webp',
      'create a badge',
    ]);

    expect(plan).toEqual({
      requestKind: 'edit',
      referenceImagePaths: ['portrait.png', 'logo.png'],
      outputPath: 'badge.webp',
      body: {
        model: 'gpt-image-2.6-sunburst',
        prompt: 'create a badge',
        output_format: 'webp',
        background: 'transparent',
        quality: 'xhigh',
        complexity: 'medium',
        size: '1024x1536',
      },
    });
  });

  test('handles -h/--help and treats -- -h as a literal prompt', () => {
    expect(parseRequest(['--help'])).toEqual({ kind: 'help' });
    expect(parseRequest(['-h'])).toEqual({ kind: 'help' });

    const plan = expectOk(['-f', 'jpg', '--', '-h']);
    expect(plan.body.prompt).toBe('-h');
    expect(plan.body.output_format).toBe('jpeg');
  });

  test('handles SVG authoring model default, override, and none opt-out', () => {
    const defaultSvg = expectOk(['-f', 'svg', '--transparent', 'star icon']);
    expect(defaultSvg.body.svg).toEqual({ model: DEFAULT_SVG_MODEL });
    expect(defaultSvg.outputPath).toBe(path.join(process.cwd(), 'gpt-image.svg'));

    const customSvg = expectOk(['-f', 'svg', '--svg-model', 'gpt-6.1-sol', 'star icon']);
    expect(customSvg.body.svg).toEqual({ model: 'gpt-6.1-sol' });

    const omittedSvg = expectOk(['-f', 'svg', '--svg-model', 'none', 'star icon']);
    expect(omittedSvg.body.svg).toBeUndefined();
  });

  test('validates sizes against format-specific pixel budgets', () => {
    expect(expectOk(['-f', 'gif', '-s', '512x512', 'bouncing dot']).body.size).toBe('512x512');
    expect(expectOk(['-s', '1536X864', 'slide']).body.size).toBe('1536x864');

    expectError(['-s', '512x512', 'still image'], /pixel minimum/i);
    expectError(['-s', '3840x3840', 'huge image'], /pixel limit/i);
    expectError(['-s', '1000x1000', 'not multiple of 16'], /Invalid size/i);
    expectError(['-s', '3200x512', 'too wide'], /Invalid size/i);
  });

  test('infers format from recognized output extensions and preserves paths verbatim', () => {
    const webpPositional = expectOk(['a cat', 'out.webp']);
    expect(webpPositional.body.output_format).toBe('webp');
    expect(webpPositional.outputPath).toBe('out.webp');

    const jpgFlag = expectOk(['a cat', '-o', ' leading space.jpg']);
    expect(jpgFlag.body.output_format).toBe('jpeg');
    expect(jpgFlag.outputPath).toBe(' leading space.jpg');

    const svgInferred = expectOk(['minimalist logo', 'logo.svg']);
    expect(svgInferred.body.output_format).toBe('svg');
    expect(svgInferred.body.svg).toEqual({ model: DEFAULT_SVG_MODEL });

    expectError(['-r', 'base.png', 'vectorize', 'logo.svg'], /SVG output/);
    expectError(['-m', '2.5-flare', 'anim', 'loop.gif'], /Format "gif"/);
  });

  test('enforces model constraints, format compatibility, and boundary validation', () => {
    expectError(['--unknown', 'prompt'], /unknown option/i);
    expectError(['-o', 'a.png', 'prompt', 'b.png'], /not both/i);
    expectError(['-o', 'a.png', 'prompt', ''], /not both/i);
    expectError(['prompt', '   '], /Output path cannot be empty/i);
    expectError(['-o', '   ', 'prompt'], /Output path cannot be empty/i);
    expectError(['-r', 'anim.gif', 'prompt'], /Unsupported image format/i);
    expectError(['-m', 'gpt-image-1', 'prompt'], /Unsupported model/i);
    expectError(['-m', '2.5-flare', '--complexity', 'high', 'logo'], /--complexity/);
    expectError(['-m', '2.5-sunburst', '-f', 'svg', 'logo'], /Format "svg"/);
    expectError(['-m', '2.5-flare', '-f', 'gif', 'loop'], /Format "gif"/);
    expectError(['-r', 'base.png', '-f', 'svg', 'vectorize'], /SVG output/);
    expectError(['-f', 'jpeg', '--transparent', 'sticker'], /--transparent/);
    expectError(['-f', 'gif', '--transparent', 'sticker'], /--transparent/);
    expectError(['--svg-model', 'gpt-6.2-astra', 'logo'], /--svg-model/);
    expectError(['--svg-model=   ', '-f', 'svg', 'logo'], /cannot be empty/i);
    expectError(['-f', 'svg', 'logo', '-o', 'logo.png'], /conflicts with --format svg/);
    expectError(
      [...Array.from({ length: 17 }, (_, i) => ['-r', `img${i}.png`]).flat(), 'prompt'],
      /Maximum is 16/,
    );
  });
  test('derives default output paths from reference image and format', () => {
    expect(expectOk(['-r', '/tmp/portrait.jpg', 'enhance']).outputPath).toBe(
      path.join('/tmp', 'portrait_generated.png'),
    );
    expect(
      expectOk(['-r', '/tmp/portrait.jpg', '-f', 'webp', 'enhance']).outputPath,
    ).toBe(path.join('/tmp', 'portrait_generated.webp'));
    expect(expectOk(['-f', 'svg', 'logo']).outputPath).toBe(
      path.join(process.cwd(), 'gpt-image.svg'),
    );
  });
});
