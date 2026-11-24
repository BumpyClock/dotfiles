#!/usr/bin/env bun

import OpenAI, { toFile } from "openai";
import type {
  ImageEditParamsNonStreaming,
  ImageGenerateParamsNonStreaming,
} from "openai/resources/images";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

const ALL_QUALITIES = [
  "auto",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
const ALL_COMPLEXITIES = ["low", "medium", "high"] as const;
const RASTER_FORMATS = ["png", "jpeg", "webp"] as const;
const ALL_FORMATS = ["png", "jpeg", "webp", "svg", "gif"] as const;

export type QualityLevel = (typeof ALL_QUALITIES)[number];
export type ComplexityLevel = (typeof ALL_COMPLEXITIES)[number];
export type OutputFormat = (typeof ALL_FORMATS)[number];
export type RequestKind = "generate" | "edit";

const TRANSPARENT_FORMATS: readonly OutputFormat[] = ["png", "webp", "svg"];

interface ModelSpec {
  readonly aliases: readonly string[];
  readonly summary: string;
  readonly supportsComplexity: boolean;
  readonly supportedFormats: readonly OutputFormat[];
}

const MODEL_SPECS = {
  "gpt-image-2.6-flare": {
    aliases: ["flare", "2.6-flare"],
    summary: "Fast everyday generation & editing (default; complexity, SVG, GIF)",
    supportsComplexity: true,
    supportedFormats: ALL_FORMATS,
  },
  "gpt-image-2.6-sunburst": {
    aliases: ["sunburst", "2.6-sunburst"],
    summary: "Highest detail & precise edits (complexity, SVG, GIF)",
    supportsComplexity: true,
    supportedFormats: ALL_FORMATS,
  },
  "gpt-image-2.5-flare": {
    aliases: ["2.5-flare"],
    summary: "Previous-gen fast model (png, jpeg, webp)",
    supportsComplexity: false,
    supportedFormats: RASTER_FORMATS,
  },
  "gpt-image-2.5-sunburst": {
    aliases: ["2.5-sunburst"],
    summary: "Previous-gen detailed model (png, jpeg, webp)",
    supportsComplexity: false,
    supportedFormats: RASTER_FORMATS,
  },
} as const satisfies Record<string, ModelSpec>;

export type SupportedModel = keyof typeof MODEL_SPECS;

export const DEFAULT_MODEL: SupportedModel = "gpt-image-2.6-flare";
export const DEFAULT_SVG_MODEL = "gpt-6.2-astra";

const MODEL_ENTRIES = Object.entries(MODEL_SPECS) as [
  SupportedModel,
  ModelSpec,
][];

const MODEL_ID_BY_KEY = new Map<string, SupportedModel>();
for (const [id, spec] of MODEL_ENTRIES) {
  MODEL_ID_BY_KEY.set(id, id);
  for (const alias of spec.aliases) {
    MODEL_ID_BY_KEY.set(alias, id);
  }
}

const MAX_REFERENCE_IMAGES = 16;
const MAX_CUSTOM_EDGE_PX = 3840;
const MAX_ASPECT_RATIO = 3;
const MIN_RASTER_PIXELS = 655_360;
const MAX_RASTER_PIXELS = 8_294_400;

const SIZE_PRESETS = new Map<string, string>([
  ["auto", "auto"],
  ["square", "1024x1024"],
  ["landscape", "1536x1024"],
  ["portrait", "1024x1536"],
  ["2k", "2048x2048"],
  ["2k-landscape", "2048x1152"],
  ["4k", "3840x2160"],
  ["4k-portrait", "2160x3840"],
]);

const OUTPUT_EXTENSION_BY_FORMAT: Record<OutputFormat, string> = {
  png: ".png",
  jpeg: ".jpg",
  webp: ".webp",
  svg: ".svg",
  gif: ".gif",
};

const FORMAT_BY_EXTENSION = new Map<string, OutputFormat>([
  [".png", "png"],
  [".jpg", "jpeg"],
  [".jpeg", "jpeg"],
  [".webp", "webp"],
  [".svg", "svg"],
  [".gif", "gif"],
]);

const SUPPORTED_INPUT_MIME_TYPES = new Map<string, string>([
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".png", "image/png"],
  [".webp", "image/webp"],
]);

const CLI_OPTIONS = {
  model: { type: "string", short: "m" },
  ref: { type: "string", short: "r", multiple: true },
  output: { type: "string", short: "o" },
  quality: { type: "string", short: "q" },
  complexity: { type: "string" },
  size: { type: "string", short: "s" },
  format: { type: "string", short: "f" },
  "svg-model": { type: "string" },
  transparent: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

function modelsMatching(predicate: (spec: ModelSpec) => boolean): string {
  return MODEL_ENTRIES.filter(([, spec]) => predicate(spec))
    .map(([, spec]) => spec.aliases[0])
    .join(", ");
}

const MODELS_HELP_LINES = MODEL_ENTRIES.map(
  ([id, spec]) =>
    `  ${spec.aliases[0].padEnd(13)} ${id.padEnd(23)} ${spec.summary}`,
).join("\n");

const USAGE = `gpt-image - Image generation and editing with OpenAI's GPT Image API
Usage:
  gpt-image [options] "<prompt>" [output-path]

Models (-m, --model):
${MODELS_HELP_LINES}

Options:
  -m, --model <model>       Model alias or full ID (default: flare / ${DEFAULT_MODEL})
  -r, --ref <path>          Reference image for editing (repeatable, max ${MAX_REFERENCE_IMAGES})
  -o, --output <path>       Output file path (alternative to positional [output-path])
  -q, --quality <level>     ${ALL_QUALITIES.join(", ")}
  --complexity <level>      ${ALL_COMPLEXITIES.join(", ")} (models: ${modelsMatching((s) => s.supportsComplexity)})
  -s, --size <size>         ${[...SIZE_PRESETS.keys()].join(", ")}, or WxH
  -f, --format <fmt>        ${ALL_FORMATS.join(", ")} (default: inferred from output extension, or png; svg is prompt-only)
  --svg-model <model|none>  Authoring model for SVG output (default: ${DEFAULT_SVG_MODEL}; "none" omits svg)
  --transparent             Request transparent background (${TRANSPARENT_FORMATS.join(", ")})
  -h, --help                Show this help message

Examples:
  gpt-image "an isometric miniature ramen shop at dusk"
  gpt-image -m sunburst -q high -s landscape "a retro travel poster for Kyoto" -o kyoto.png
  gpt-image -r mug.png "place this mug on a wooden desk in morning light" mug-scene.png
  gpt-image -r portrait.png -r logo.png "create a conference badge" -o badge.png
  gpt-image -f svg --transparent "minimalist coffee bean emblem" logo.svg
  gpt-image -m sunburst -f gif -s 512x512 "a lantern swaying in snow, smooth loop" lantern.gif

Requires: OPENAI_API_KEY environment variable`;

// Wire fields for GPT-Image-2.5/2.6 (complexity, xhigh/max quality, svg/gif,
// svg.model, custom WxH size) passed through by openai@6.34 without stripping.
export interface GptImageRequestBody {
  model: SupportedModel;
  prompt: string;
  output_format: OutputFormat;
  background?: "transparent";
  quality?: QualityLevel;
  complexity?: ComplexityLevel;
  size?: string;
  svg?: { model: string };
}

export interface GptImageRequestPlan {
  requestKind: RequestKind;
  referenceImagePaths: string[];
  outputPath: string;
  body: GptImageRequestBody;
}

export type ParseOutcome =
  | { kind: "help" }
  | { kind: "ok"; plan: GptImageRequestPlan }
  | { kind: "error"; error: string };

function parseChoice<T extends string>(
  raw: string,
  allowed: readonly T[],
): T | null {
  const normalized = raw.trim().toLowerCase();
  return (allowed as readonly string[]).includes(normalized)
    ? (normalized as T)
    : null;
}

function parseCli(args: string[]) {
  return parseArgs({
    args,
    options: CLI_OPTIONS,
    allowPositionals: true,
    strict: true,
  });
}

function resolveModel(value: string): SupportedModel | null {
  return MODEL_ID_BY_KEY.get(value.trim().toLowerCase()) ?? null;
}

function normalizeOutputFormat(value: string): OutputFormat | null {
  const normalized = value.trim().toLowerCase();
  if (normalized === "jpg") {
    return "jpeg";
  }
  return parseChoice(normalized, ALL_FORMATS);
}

type ParsedSize =
  | { kind: "auto"; value: "auto" }
  | { kind: "dims"; value: string; pixels: number };

function parseSize(value: string): ParsedSize | { kind: "error"; error: string } {
  const normalized = value.trim().toLowerCase();
  const resolved = SIZE_PRESETS.get(normalized) ?? normalized;
  if (resolved === "auto") {
    return { kind: "auto", value: "auto" };
  }

  const invalidSizeError = `Invalid size "${value}". Use ${[...SIZE_PRESETS.keys()].join(", ")}, or WxH (multiples of 16, <= ${MAX_CUSTOM_EDGE_PX}px, max ${MAX_ASPECT_RATIO}:1 ratio).`;
  const match = /^(\d+)x(\d+)$/.exec(resolved);
  if (!match) {
    return { kind: "error", error: invalidSizeError };
  }

  const width = Number(match[1]);
  const height = Number(match[2]);
  if (
    width <= 0 ||
    height <= 0 ||
    width > MAX_CUSTOM_EDGE_PX ||
    height > MAX_CUSTOM_EDGE_PX ||
    width % 16 !== 0 ||
    height % 16 !== 0 ||
    Math.max(width, height) / Math.min(width, height) > MAX_ASPECT_RATIO
  ) {
    return { kind: "error", error: invalidSizeError };
  }

  const pixels = width * height;
  if (pixels > MAX_RASTER_PIXELS) {
    return {
      kind: "error",
      error: `Size "${width}x${height}" exceeds the ${MAX_RASTER_PIXELS.toLocaleString()} pixel limit.`,
    };
  }

  return { kind: "dims", value: `${width}x${height}`, pixels };
}

function unsupportedImageFormatError(filePath: string): string {
  return `Unsupported image format: ${filePath}. Use png, jpg, or webp`;
}

function outputPathFor(
  referenceImagePaths: string[],
  explicitOutputPath: string | undefined,
  outputFormat: OutputFormat,
): string {
  if (explicitOutputPath) {
    return explicitOutputPath;
  }

  const ext = OUTPUT_EXTENSION_BY_FORMAT[outputFormat];
  const primaryReferenceImage = referenceImagePaths[0];
  if (!primaryReferenceImage) {
    return path.join(process.cwd(), `gpt-image${ext}`);
  }

  const parsed = path.parse(primaryReferenceImage);
  return path.join(parsed.dir, `${parsed.name}_generated${ext}`);
}

export function parseRequest(argv: string[]): ParseOutcome {
  let parsed: ReturnType<typeof parseCli>;
  try {
    parsed = parseCli(argv);
  } catch (error) {
    return {
      kind: "error",
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const { values, positionals } = parsed;
  if (values.help) {
    return { kind: "help" };
  }

  let model: SupportedModel = DEFAULT_MODEL;
  if (values.model !== undefined) {
    const resolved = resolveModel(values.model);
    if (!resolved) {
      const valid = MODEL_ENTRIES.map(
        ([id, spec]) => `${spec.aliases[0]} (${id})`,
      ).join(", ");
      return {
        kind: "error",
        error: `Unsupported model "${values.model}". Choose one of: ${valid}`,
      };
    }
    model = resolved;
  }

  const referenceImagePaths: string[] = [];
  for (const rawRef of values.ref ?? []) {
    if (!rawRef.trim()) {
      return { kind: "error", error: "Reference image path cannot be empty." };
    }
    if (!SUPPORTED_INPUT_MIME_TYPES.has(path.extname(rawRef).toLowerCase())) {
      return {
        kind: "error",
        error: unsupportedImageFormatError(rawRef),
      };
    }
    referenceImagePaths.push(rawRef);
  }
  if (referenceImagePaths.length > MAX_REFERENCE_IMAGES) {
    return {
      kind: "error",
      error: `Too many reference images (${referenceImagePaths.length}). Maximum is ${MAX_REFERENCE_IMAGES}.`,
    };
  }

  let quality: QualityLevel | undefined;
  if (values.quality !== undefined) {
    const parsedQuality = parseChoice(values.quality, ALL_QUALITIES);
    if (!parsedQuality) {
      return {
        kind: "error",
        error: `Unsupported quality "${values.quality}". Use: ${ALL_QUALITIES.join(", ")}`,
      };
    }
    quality = parsedQuality;
  }

  let complexity: ComplexityLevel | undefined;
  if (values.complexity !== undefined) {
    const parsedComplexity = parseChoice(values.complexity, ALL_COMPLEXITIES);
    if (!parsedComplexity) {
      return {
        kind: "error",
        error: `Unsupported complexity "${values.complexity}". Use: ${ALL_COMPLEXITIES.join(", ")}`,
      };
    }
    complexity = parsedComplexity;
  }

  let parsedSize: ParsedSize | undefined;
  if (values.size !== undefined) {
    const result = parseSize(values.size);
    if (result.kind === "error") {
      return result;
    }
    parsedSize = result;
  }

  let explicitFormat: OutputFormat | undefined;
  if (values.format !== undefined) {
    const parsedFormat = normalizeOutputFormat(values.format);
    if (!parsedFormat) {
      return {
        kind: "error",
        error: `Unsupported format "${values.format}". Use: ${ALL_FORMATS.join(", ")}`,
      };
    }
    explicitFormat = parsedFormat;
  }

  let rawSvgModel: string | undefined;
  if (values["svg-model"] !== undefined) {
    const trimmed = values["svg-model"].trim();
    if (!trimmed) {
      return { kind: "error", error: "--svg-model cannot be empty." };
    }
    rawSvgModel = trimmed;
  }

  let flagOutputPath: string | undefined;
  if (values.output !== undefined) {
    if (!values.output.trim()) {
      return { kind: "error", error: "Output path cannot be empty." };
    }
    flagOutputPath = values.output;
  }

  const [rawPrompt, positionalOutputPath, ...extraPositionals] = positionals;
  const prompt = rawPrompt?.trim();
  if (!prompt) {
    return { kind: "error", error: "Missing prompt." };
  }
  if (extraPositionals.length > 0) {
    return {
      kind: "error",
      error: `Unexpected extra arguments: ${extraPositionals.join(" ")}`,
    };
  }
  if (flagOutputPath !== undefined && positionalOutputPath !== undefined) {
    return {
      kind: "error",
      error:
        "Specify output path either with -o/--output or as a positional argument, not both.",
    };
  }
  if (positionalOutputPath !== undefined && !positionalOutputPath.trim()) {
    return { kind: "error", error: "Output path cannot be empty." };
  }

  const explicitOutputPath = flagOutputPath ?? positionalOutputPath;
  const extFormat = explicitOutputPath
    ? FORMAT_BY_EXTENSION.get(path.extname(explicitOutputPath).toLowerCase())
    : undefined;
  if (explicitFormat && extFormat && extFormat !== explicitFormat) {
    return {
      kind: "error",
      error: `Output path "${explicitOutputPath}" conflicts with --format ${explicitFormat}.`,
    };
  }

  const spec: ModelSpec = MODEL_SPECS[model];
  const requestKind: RequestKind =
    referenceImagePaths.length > 0 ? "edit" : "generate";
  const outputFormat: OutputFormat = explicitFormat ?? extFormat ?? "png";

  if (!spec.supportedFormats.includes(outputFormat)) {
    return {
      kind: "error",
      error: `Format "${outputFormat}" is not supported by ${model}. Supported formats: ${spec.supportedFormats.join(", ")}.`,
    };
  }

  if (outputFormat === "svg" && requestKind === "edit") {
    return {
      kind: "error",
      error:
        "SVG output is only supported for prompt-only generation (cannot be combined with --ref).",
    };
  }

  if (complexity && !spec.supportsComplexity) {
    return {
      kind: "error",
      error: `--complexity is only supported by models: ${modelsMatching((s) => s.supportsComplexity)} (not ${model}).`,
    };
  }

  if (rawSvgModel && outputFormat !== "svg") {
    return {
      kind: "error",
      error: "--svg-model can only be used with --format svg.",
    };
  }

  if (values.transparent && !TRANSPARENT_FORMATS.includes(outputFormat)) {
    return {
      kind: "error",
      error: `--transparent is not supported with ${outputFormat} output. Use ${TRANSPARENT_FORMATS.join(", ")}.`,
    };
  }

  if (
    parsedSize?.kind === "dims" &&
    outputFormat !== "gif" &&
    parsedSize.pixels < MIN_RASTER_PIXELS
  ) {
    return {
      kind: "error",
      error: `Size "${parsedSize.value}" is below the ${MIN_RASTER_PIXELS.toLocaleString()} pixel minimum for ${outputFormat} output (smaller sizes like 512x512 require --format gif).`,
    };
  }

  let svgModel: string | undefined;
  if (outputFormat === "svg") {
    svgModel =
      rawSvgModel?.toLowerCase() === "none"
        ? undefined
        : (rawSvgModel ?? DEFAULT_SVG_MODEL);
  }

  const body: GptImageRequestBody = {
    model,
    prompt,
    output_format: outputFormat,
    ...(values.transparent ? { background: "transparent" } : {}),
    ...(quality ? { quality } : {}),
    ...(complexity ? { complexity } : {}),
    ...(parsedSize ? { size: parsedSize.value } : {}),
    ...(svgModel ? { svg: { model: svgModel } } : {}),
  };

  return {
    kind: "ok",
    plan: {
      requestKind,
      referenceImagePaths,
      outputPath: outputPathFor(
        referenceImagePaths,
        explicitOutputPath,
        outputFormat,
      ),
      body,
    },
  };
}

function mimeTypeFor(filePath: string): string {
  const mimeType = SUPPORTED_INPUT_MIME_TYPES.get(
    path.extname(filePath).toLowerCase(),
  );
  if (!mimeType) {
    throw new Error(unsupportedImageFormatError(filePath));
  }
  return mimeType;
}

async function loadReferenceImages(imagePaths: string[]) {
  return Promise.all(
    imagePaths.map(async (imagePath) => {
      const type = mimeTypeFor(imagePath);
      return toFile(await readFile(imagePath), path.basename(imagePath), {
        type,
      });
    }),
  );
}

function formatPlanOptions(body: GptImageRequestBody): string {
  const parts = [`format=${body.output_format}`];
  if (body.quality) parts.push(`quality=${body.quality}`);
  if (body.complexity) parts.push(`complexity=${body.complexity}`);
  if (body.size) parts.push(`size=${body.size}`);
  if (body.background) parts.push(`background=${body.background}`);
  if (body.svg) parts.push(`svgModel=${body.svg.model}`);
  return parts.join(", ");
}

async function generateImage(plan: GptImageRequestPlan): Promise<string> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY environment variable not set");
  }

  const client = new OpenAI({ apiKey });

  if (plan.requestKind === "edit") {
    console.log(`🖼️ Loading: ${plan.referenceImagePaths.join(", ")}`);
  } else {
    console.log("🖼️ Generating from prompt only");
  }
  console.log("✨ Sending to GPT Image...");
  console.log(`   Prompt: ${plan.body.prompt}`);
  console.log(`   Model: ${plan.body.model}`);
  console.log(`   Options: ${formatPlanOptions(plan.body)}`);

  const response =
    plan.requestKind === "edit"
      ? await client.images.edit({
          ...plan.body,
          image: await loadReferenceImages(plan.referenceImagePaths),
        } as unknown as ImageEditParamsNonStreaming)
      : await client.images.generate(
          plan.body as unknown as ImageGenerateParamsNonStreaming,
        );

  const b64 = response.data?.[0]?.b64_json;
  if (!b64) {
    throw new Error("No image in response");
  }

  await writeFile(plan.outputPath, Buffer.from(b64, "base64"));
  console.log(`✅ Saved: ${plan.outputPath}`);
  return plan.outputPath;
}

async function main(): Promise<void> {
  const outcome = parseRequest(process.argv.slice(2));
  if (outcome.kind === "help") {
    console.log(USAGE);
    process.exit(0);
  }
  if (outcome.kind === "error") {
    console.error(`Error: ${outcome.error}\n\nRun with --help for usage.`);
    process.exit(1);
  }

  for (const referenceImagePath of outcome.plan.referenceImagePaths) {
    if (!existsSync(referenceImagePath)) {
      console.error(`Error: Image not found: ${referenceImagePath}`);
      process.exit(1);
    }
  }

  try {
    await generateImage(outcome.plan);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Error: ${message}`);
    process.exit(1);
  }
}

if (import.meta.main) {
  await main();
}
