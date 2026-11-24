#!/usr/bin/env bun

import {
  GoogleGenAI,
  ThinkingLevel,
  type GenerateContentConfig,
  type Part,
} from "@google/genai";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

const ALL_SIZES = ["512", "1K", "2K", "4K"] as const;
const ALL_THINKING_OPTIONS = ["minimal", "medium", "high"] as const;

export type ImageResolution = (typeof ALL_SIZES)[number];
export type ThinkingOption = (typeof ALL_THINKING_OPTIONS)[number];
type SearchMode = "web" | "web-and-image";
type SearchSupport = "none" | "web" | "web-and-image";

const STANDARD_ASPECT_RATIOS = [
  "1:1",
  "2:3",
  "3:2",
  "3:4",
  "4:3",
  "4:5",
  "5:4",
  "9:16",
  "16:9",
  "21:9",
] as const;

const EXTENDED_ASPECT_RATIOS = [
  ...STANDARD_ASPECT_RATIOS,
  "1:4",
  "4:1",
  "1:8",
  "8:1",
] as const;

const ASPECT_RATIO_PRESETS = new Map<string, string>([
  ["square", "1:1"],
  ["landscape", "16:9"],
  ["portrait", "9:16"],
]);

interface ModelSpec {
  readonly aliases: readonly string[];
  readonly summary: string;
  readonly supportedSizes: readonly ImageResolution[];
  readonly supportedAspectRatios: readonly string[];
  readonly supportedThinkingLevels: readonly ThinkingOption[];
  readonly searchSupport: SearchSupport;
}

const MODEL_SPECS = {
  "gemini-nano-banana-2.1": {
    aliases: ["2.1", "nb2.1"],
    summary: "Fast workhorse (default; 1K-4K, 14 aspects, thinking, web+image search)",
    supportedSizes: ["1K", "2K", "4K"],
    supportedAspectRatios: EXTENDED_ASPECT_RATIOS,
    supportedThinkingLevels: ["minimal", "medium", "high"],
    searchSupport: "web-and-image",
  },
  "gemini-3.1-flash-lite-image": {
    aliases: ["lite", "2-lite", "flash-lite"],
    summary: "Ultra-fast, lowest cost (1K only, minimal/high thinking, no search)",
    supportedSizes: ["1K"],
    supportedAspectRatios: EXTENDED_ASPECT_RATIOS,
    supportedThinkingLevels: ["minimal", "high"],
    searchSupport: "none",
  },
  "gemini-3-pro-image": {
    aliases: ["pro"],
    summary: "Studio quality & complex text (1K-4K, 10 aspects, web search)",
    supportedSizes: ["1K", "2K", "4K"],
    supportedAspectRatios: STANDARD_ASPECT_RATIOS,
    supportedThinkingLevels: [],
    searchSupport: "web",
  },
  "gemini-3.1-flash-image": {
    aliases: ["2", "flash"],
    summary: "Previous workhorse; adds 512 (0.5K) output (512-4K, web+image search)",
    supportedSizes: ["512", "1K", "2K", "4K"],
    supportedAspectRatios: EXTENDED_ASPECT_RATIOS,
    supportedThinkingLevels: ["minimal", "high"],
    searchSupport: "web-and-image",
  },
} as const satisfies Record<string, ModelSpec>;

export type SupportedModel = keyof typeof MODEL_SPECS;

export const DEFAULT_MODEL: SupportedModel = "gemini-nano-banana-2.1";
const MAX_REFERENCE_IMAGES = 14;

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

const THINKING_LEVEL_MAP: Record<ThinkingOption, ThinkingLevel> = {
  minimal: ThinkingLevel.MINIMAL,
  medium: ThinkingLevel.MEDIUM,
  high: ThinkingLevel.HIGH,
};

const INPUT_MIME_TYPES_BY_EXTENSION = new Map<string, string>([
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".png", "image/png"],
  [".webp", "image/webp"],
  [".heic", "image/heic"],
  [".heif", "image/heif"],
]);

const OUTPUT_EXTENSION_BY_MIME = new Map<string, string>([
  ["image/png", ".png"],
  ["image/jpeg", ".jpg"],
  ["image/webp", ".webp"],
  ["image/gif", ".gif"],
]);

const OUTPUT_MIME_BY_EXTENSION = new Map<string, string>([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
]);

const CLI_OPTIONS = {
  model: { type: "string", short: "m" },
  ref: { type: "string", short: "r", multiple: true },
  output: { type: "string", short: "o" },
  aspect: { type: "string", short: "a" },
  size: { type: "string", short: "s" },
  thinking: { type: "string", short: "t" },
  search: { type: "boolean" },
  "image-search": { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

function modelsMatching(predicate: (spec: ModelSpec) => boolean): string {
  return MODEL_ENTRIES.filter(([, spec]) => predicate(spec))
    .map(([, spec]) => spec.aliases[0])
    .join(", ");
}

const MODELS_HELP_LINES = MODEL_ENTRIES.map(
  ([id, spec]) =>
    `  ${spec.aliases[0].padEnd(8)} ${id.padEnd(28)} ${spec.summary}`,
).join("\n");

const USAGE = `nanobanana - Image generation and editing with Gemini's Nano Banana API
Usage:
  nanobanana [options] "<prompt>" [output-path]
  nanobanana [options] <image-path> "<prompt>" [output-path]

Models (-m, --model):
${MODELS_HELP_LINES}

Options:
  -m, --model <model>       Model alias or full ID (default: 2.1 / ${DEFAULT_MODEL})
  -r, --ref <path>          Reference/input image (repeatable, max ${MAX_REFERENCE_IMAGES})
  -o, --output <path>       Output file path (alternative to positional [output-path])
  -a, --aspect <ratio>      ${[...ASPECT_RATIO_PRESETS.keys()].join(", ")}, or ratio (${STANDARD_ASPECT_RATIOS.join(", ")}; + 1:4, 4:1, 1:8, 8:1 on ${modelsMatching((s) => s.supportedAspectRatios.length > STANDARD_ASPECT_RATIOS.length)})
  -s, --size <res>          1K (default), 2K, 4K, or 512 (512 on ${modelsMatching((s) => s.supportedSizes.includes("512"))}; 1K-only on ${modelsMatching((s) => s.supportedSizes.length === 1)})
  -t, --thinking <level>    ${ALL_THINKING_OPTIONS.join(", ")} (medium on ${modelsMatching((s) => s.supportedThinkingLevels.includes("medium"))}; configurable on ${modelsMatching((s) => s.supportedThinkingLevels.length > 0)})
  --search                  Enable Google Web Search grounding (${modelsMatching((s) => s.searchSupport !== "none")})
  --image-search            Enable Google Web + Image Search grounding (${modelsMatching((s) => s.searchSupport === "web-and-image")})
  -h, --help                Show this help message

Examples:
  nanobanana "a neon ramen shop in Kyoto at night" -a 16:9 -s 2K -o kyoto.png
  nanobanana -m pro -s 4K "minimalist coffee shop logo 'The Daily Grind'" logo.png
  nanobanana -m lite "kawaii red panda sticker on white background"
  nanobanana photo.jpg "remove the people in the background"
  nanobanana -r room.png -r chair.png "place this chair next to the window" -o staged.png
  nanobanana --search "5-day weather infographic for San Francisco" weather.png

Requires: GEMINI_API_KEY environment variable`;

export interface NanobananaRequestPlan {
  model: SupportedModel;
  imagePaths: string[];
  prompt: string;
  explicitOutputPath?: string;
  config: GenerateContentConfig;
}

export type ParseOutcome =
  | { kind: "help" }
  | { kind: "ok"; plan: NanobananaRequestPlan }
  | { kind: "error"; error: string };

function parseCli(args: string[]) {
  return parseArgs({
    args,
    options: CLI_OPTIONS,
    allowPositionals: true,
    strict: true,
  });
}

function parseChoice<T extends string>(
  raw: string,
  allowed: readonly T[],
): T | null {
  const normalized = raw.trim().toLowerCase();
  return (allowed as readonly string[]).includes(normalized)
    ? (normalized as T)
    : null;
}

function resolveModel(value: string): SupportedModel | null {
  return MODEL_ID_BY_KEY.get(value.trim().toLowerCase()) ?? null;
}

function normalizeAspectRatio(value: string): string | null {
  const normalized = value.trim().toLowerCase();
  return (
    ASPECT_RATIO_PRESETS.get(normalized) ??
    parseChoice(normalized, EXTENDED_ASPECT_RATIOS)
  );
}

function normalizeImageSize(value: string): ImageResolution | null {
  switch (value.trim().toLowerCase()) {
    case "512":
    case "512px":
    case "0.5k":
      return "512";
    case "1k":
    case "1024":
    case "1024px":
      return "1K";
    case "2k":
      return "2K";
    case "4k":
      return "4K";
    default:
      return null;
  }
}

const EXPLICIT_PATH_PREFIX = /^(?:\.\.?[\\/]|[\\/]|~[\\/]|[a-zA-Z]:[\\/])/;

function isLikelyImagePath(
  value: string,
  pathExists: (p: string) => boolean,
): boolean {
  const ext = path.extname(value).toLowerCase();
  if (
    !INPUT_MIME_TYPES_BY_EXTENSION.has(ext) ||
    path.basename(value, ext).length === 0
  ) {
    return false;
  }
  // Reject prose containing whitespace unless the path is explicitly path-prefixed
  // or exists on disk so prompts ending in ".png" are not misread as legacy inputs.
  return !/\s/.test(value) || EXPLICIT_PATH_PREFIX.test(value) || pathExists(value);
}

function unsupportedImageFormatError(filePath: string): string {
  return `Unsupported image format: ${filePath}. Use png, jpg, webp, or heic`;
}

function hasOutputImageExtension(value: string): boolean {
  const ext = path.extname(value).toLowerCase();
  return (
    OUTPUT_MIME_BY_EXTENSION.has(ext) && path.basename(value, ext).length > 0
  );
}

function mimeTypeFor(filePath: string): string {
  const mimeType = INPUT_MIME_TYPES_BY_EXTENSION.get(
    path.extname(filePath).toLowerCase(),
  );
  if (!mimeType) {
    throw new Error(unsupportedImageFormatError(filePath));
  }
  return mimeType;
}

export function outputPathFor(
  imagePaths: string[],
  explicitOutputPath: string | undefined,
  outputExtension: string,
): string {
  if (explicitOutputPath) {
    return explicitOutputPath;
  }

  const primaryImagePath = imagePaths[0];
  if (!primaryImagePath) {
    return path.join(process.cwd(), `nanobanana${outputExtension}`);
  }

  const parsed = path.parse(primaryImagePath);
  return path.join(parsed.dir, `${parsed.name}_edited${outputExtension}`);
}

function extensionForMimeType(
  mimeType: string | undefined,
  fallbackPath?: string,
): string {
  const mapped = mimeType ? OUTPUT_EXTENSION_BY_MIME.get(mimeType) : undefined;
  if (mapped) {
    return mapped;
  }
  const fallbackExtension = fallbackPath ? path.extname(fallbackPath) : "";
  return fallbackExtension || ".png";
}

export function parseRequest(
  argv: string[],
  pathExists: (p: string) => boolean = existsSync,
): ParseOutcome {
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

  const refImagePaths: string[] = [];
  for (const rawRef of values.ref ?? []) {
    if (!rawRef.trim()) {
      return { kind: "error", error: "Reference image path cannot be empty." };
    }
    refImagePaths.push(rawRef);
  }

  let flagOutputPath: string | undefined;
  if (values.output !== undefined) {
    if (!values.output.trim()) {
      return { kind: "error", error: "Output path cannot be empty." };
    }
    flagOutputPath = values.output;
  }

  let aspectRatio: string | undefined;
  if (values.aspect !== undefined) {
    const parsedAspect = normalizeAspectRatio(values.aspect);
    if (!parsedAspect) {
      return {
        kind: "error",
        error: `Unsupported aspect ratio "${values.aspect}". Use ${[...ASPECT_RATIO_PRESETS.keys()].join(", ")}, or one of: ${EXTENDED_ASPECT_RATIOS.join(", ")}`,
      };
    }
    aspectRatio = parsedAspect;
  }

  let imageSize: ImageResolution | undefined;
  if (values.size !== undefined) {
    const parsedSize = normalizeImageSize(values.size);
    if (!parsedSize) {
      return {
        kind: "error",
        error: `Unsupported size "${values.size}". Use: ${ALL_SIZES.join(", ")}`,
      };
    }
    imageSize = parsedSize;
  }

  let thinkingLevel: ThinkingOption | undefined;
  if (values.thinking !== undefined) {
    const parsedThinking = parseChoice(values.thinking, ALL_THINKING_OPTIONS);
    if (!parsedThinking) {
      return {
        kind: "error",
        error: `Unsupported thinking level "${values.thinking}". Use: ${ALL_THINKING_OPTIONS.join(", ")}`,
      };
    }
    thinkingLevel = parsedThinking;
  }

  let searchMode: SearchMode | undefined;
  if (values.search) {
    searchMode = "web";
  }
  if (values["image-search"]) {
    searchMode = "web-and-image";
  }

  let primaryImagePath: string | undefined;
  let rawPrompt: string | undefined;
  let positionalOutputPath: string | undefined;

  if (positionals.length === 0) {
    return { kind: "error", error: "Missing prompt." };
  } else if (positionals.length === 1) {
    rawPrompt = positionals[0];
  } else if (positionals.length === 2) {
    const [first, second] = positionals;
    if (flagOutputPath !== undefined) {
      if (
        !isLikelyImagePath(first, pathExists) ||
        isLikelyImagePath(second, pathExists)
      ) {
        return {
          kind: "error",
          error:
            "Unexpected positional arguments with -o/--output. Use -r/--ref for input images.",
        };
      }
      primaryImagePath = first;
      rawPrompt = second;
    } else if (isLikelyImagePath(first, pathExists)) {
      if (isLikelyImagePath(second, pathExists)) {
        return {
          kind: "error",
          error:
            "Ambiguous image arguments with no prompt. Use -r/--ref for input images and -o/--output for the output file.",
        };
      }
      primaryImagePath = first;
      rawPrompt = second;
    } else {
      if (!hasOutputImageExtension(second)) {
        return {
          kind: "error",
          error:
            "Ambiguous positional arguments. Use -r/--ref <image> for editing or -o/--output <path> for the output file.",
        };
      }
      rawPrompt = first;
      positionalOutputPath = second;
    }
  } else if (positionals.length === 3) {
    if (flagOutputPath !== undefined) {
      return {
        kind: "error",
        error:
          "Specify output path either with -o/--output or as a positional argument, not both.",
      };
    }
    const [first, second, third] = positionals;
    if (!isLikelyImagePath(first, pathExists)) {
      return {
        kind: "error",
        error:
          "With three positional arguments the first must be an input image. Use -r/--ref and -o/--output.",
      };
    }
    if (isLikelyImagePath(second, pathExists)) {
      return {
        kind: "error",
        error:
          "Ambiguous image arguments with no prompt. Use -r/--ref for input images and -o/--output for the output file.",
      };
    }
    primaryImagePath = first;
    rawPrompt = second;
    positionalOutputPath = third;
  } else {
    return {
      kind: "error",
      error: `Too many positional arguments: ${positionals.slice(3).join(" ")}`,
    };
  }

  if (positionalOutputPath !== undefined && !positionalOutputPath.trim()) {
    return { kind: "error", error: "Output path cannot be empty." };
  }

  const prompt = rawPrompt?.trim();
  if (!prompt) {
    return { kind: "error", error: "Missing prompt." };
  }

  const imagePaths = primaryImagePath
    ? [primaryImagePath, ...refImagePaths]
    : refImagePaths;
  if (imagePaths.length > MAX_REFERENCE_IMAGES) {
    return {
      kind: "error",
      error: `Too many reference images (${imagePaths.length}). Maximum is ${MAX_REFERENCE_IMAGES}.`,
    };
  }

  for (const imagePath of imagePaths) {
    if (
      !INPUT_MIME_TYPES_BY_EXTENSION.has(path.extname(imagePath).toLowerCase())
    ) {
      return {
        kind: "error",
        error: unsupportedImageFormatError(imagePath),
      };
    }
  }

  const spec: ModelSpec = MODEL_SPECS[model];

  if (imageSize && !spec.supportedSizes.includes(imageSize)) {
    return {
      kind: "error",
      error: `Size "${imageSize}" is not supported by ${model}. Supported sizes: ${spec.supportedSizes.join(", ")}.`,
    };
  }

  if (aspectRatio && !spec.supportedAspectRatios.includes(aspectRatio)) {
    return {
      kind: "error",
      error: `Aspect ratio "${aspectRatio}" is not supported by ${model}. Supported: ${spec.supportedAspectRatios.join(", ")}.`,
    };
  }

  if (thinkingLevel) {
    if (spec.supportedThinkingLevels.length === 0) {
      return {
        kind: "error",
        error: `--thinking is not configurable on ${model}. Configurable models: ${modelsMatching((s) => s.supportedThinkingLevels.length > 0)}.`,
      };
    }
    if (!spec.supportedThinkingLevels.includes(thinkingLevel)) {
      return {
        kind: "error",
        error: `Thinking level "${thinkingLevel}" is not supported by ${model}. Supported: ${spec.supportedThinkingLevels.join(", ")}.`,
      };
    }
  }

  if (searchMode === "web" && spec.searchSupport === "none") {
    return {
      kind: "error",
      error: `--search is not supported by ${model}. Supported models: ${modelsMatching((s) => s.searchSupport !== "none")}.`,
    };
  }

  if (searchMode === "web-and-image" && spec.searchSupport !== "web-and-image") {
    return {
      kind: "error",
      error: `--image-search is only supported by models: ${modelsMatching((s) => s.searchSupport === "web-and-image")} (not ${model}).`,
    };
  }

  const config: GenerateContentConfig = {
    responseModalities: ["TEXT", "IMAGE"],
  };

  if (aspectRatio || imageSize) {
    config.imageConfig = {
      ...(aspectRatio ? { aspectRatio } : {}),
      ...(imageSize ? { imageSize } : {}),
    };
  }

  if (thinkingLevel) {
    config.thinkingConfig = {
      thinkingLevel: THINKING_LEVEL_MAP[thinkingLevel],
    };
  }

  if (searchMode === "web") {
    config.tools = [{ googleSearch: {} }];
  } else if (searchMode === "web-and-image") {
    config.tools = [
      {
        googleSearch: {
          searchTypes: {
            webSearch: {},
            imageSearch: {},
          },
        },
      },
    ];
  }

  return {
    kind: "ok",
    plan: {
      model,
      imagePaths,
      prompt,
      explicitOutputPath: flagOutputPath ?? positionalOutputPath,
      config,
    },
  };
}

export async function buildRequestParts(
  imagePaths: string[],
  prompt: string,
): Promise<Part[]> {
  const imageParts = await Promise.all(
    imagePaths.map(async (imagePath) => {
      const mimeType = mimeTypeFor(imagePath);
      const imageBytes = await readFile(imagePath);
      return {
        inlineData: {
          data: imageBytes.toString("base64"),
          mimeType,
        },
      };
    }),
  );

  return [{ text: prompt }, ...imageParts];
}

export function extractFinalResponseParts(parts: readonly Part[]): {
  texts: string[];
  image?: { data: string; mimeType?: string };
} {
  const texts: string[] = [];
  let image: { data: string; mimeType?: string } | undefined;

  for (const part of parts) {
    // Gemini 3 image models may emit interim thinking text/images marked thought=true.
    if (part.thought) {
      continue;
    }
    if (part.text) {
      texts.push(part.text);
    }
    if (!image && part.inlineData?.data) {
      image = {
        data: part.inlineData.data,
        mimeType: part.inlineData.mimeType,
      };
    }
  }

  return { texts, image };
}

function formatPlanOptions(config: GenerateContentConfig): string {
  const parts: string[] = [];
  if (config.imageConfig?.aspectRatio) {
    parts.push(`aspect=${config.imageConfig.aspectRatio}`);
  }
  if (config.imageConfig?.imageSize) {
    parts.push(`size=${config.imageConfig.imageSize}`);
  }
  if (config.thinkingConfig?.thinkingLevel) {
    parts.push(`thinking=${config.thinkingConfig.thinkingLevel.toLowerCase()}`);
  }
  const googleSearch = config.tools?.find((t) => "googleSearch" in t && t.googleSearch);
  if (googleSearch && "googleSearch" in googleSearch && googleSearch.googleSearch) {
    parts.push(
      googleSearch.googleSearch.searchTypes?.imageSearch
        ? "search=web-and-image"
        : "search=web",
    );
  }
  return parts.join(", ");
}

async function generateImage(plan: NanobananaRequestPlan): Promise<string> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY environment variable not set");
  }

  const ai = new GoogleGenAI({ apiKey });
  const contents = await buildRequestParts(plan.imagePaths, plan.prompt);

  if (plan.imagePaths.length > 0) {
    console.log(`📷 Loading: ${plan.imagePaths.join(", ")}`);
  } else {
    console.log("📷 Generating from prompt only");
  }
  console.log("🍌 Sending to Nano Banana...");
  console.log(`   Prompt: ${plan.prompt}`);
  console.log(`   Model: ${plan.model}`);
  const optionsText = formatPlanOptions(plan.config);
  if (optionsText) {
    console.log(`   Options: ${optionsText}`);
  }

  const response = await ai.models.generateContent({
    model: plan.model,
    contents,
    config: plan.config,
  });

  const parts = response.candidates?.[0]?.content?.parts ?? [];
  const { texts, image } = extractFinalResponseParts(parts);

  for (const text of texts) {
    console.log(`💬 Response: ${text}`);
  }

  if (!image) {
    throw new Error("No image in response");
  }

  const outputExtension = extensionForMimeType(
    image.mimeType,
    plan.imagePaths[0],
  );
  const outputPath = outputPathFor(
    plan.imagePaths,
    plan.explicitOutputPath,
    outputExtension,
  );
  await writeFile(outputPath, Buffer.from(image.data, "base64"));
  if (plan.explicitOutputPath && image.mimeType) {
    const explicitExt = path.extname(plan.explicitOutputPath).toLowerCase();
    const expectedMime = OUTPUT_MIME_BY_EXTENSION.get(explicitExt);
    if (expectedMime && expectedMime !== image.mimeType) {
      console.warn(
        `⚠️ Note: API returned ${image.mimeType}; saved bytes to ${outputPath} without transcoding.`,
      );
    }
  }
  console.log(`✅ Saved: ${outputPath}`);
  return outputPath;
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

  for (const imagePath of outcome.plan.imagePaths) {
    if (!existsSync(imagePath)) {
      console.error(`Error: Image not found: ${imagePath}`);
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
