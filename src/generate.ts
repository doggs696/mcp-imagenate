/**
 * The end-to-end "prompt in, files on disk out" flow, shared by the standalone
 * MCP server (src/index.ts) and by embedders that use this package as a library.
 *
 * Keeping this here rather than in the tool handler means input validation,
 * the MIME allowlist, the 20 MB input cap and the output naming scheme all stay
 * in one place instead of being reimplemented per host.
 */

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import type { ImageRegistry } from "./providers/registry.js";
import { MAX_INPUT_IMAGE_SIZE, resolveInputImagePath, resolveOutputDir } from "./sandbox.js";

/** Output MIME -> file extension. Anything unlisted is saved as .png. */
const MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

/** Accepted input image extensions -> the MIME we declare to the provider. */
const EXT_TO_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

export type Resolution = "1K" | "2K" | "4K";
export type AspectRatio = "1:1" | "2:3" | "3:2" | "3:4" | "4:3" | "9:16" | "16:9" | "21:9";
export type GenerationMode = "image" | "image_and_text";
export type Thinking = "none" | "auto";
export type ImageQuality = "auto" | "low" | "medium" | "high";
export type ImageBackground = "auto" | "transparent" | "opaque";

export const RESOLUTIONS: Resolution[] = ["1K", "2K", "4K"];
export const IMAGE_QUALITIES: ImageQuality[] = ["auto", "low", "medium", "high"];
export const IMAGE_BACKGROUNDS: ImageBackground[] = ["auto", "transparent", "opaque"];
export const ASPECT_RATIOS: AspectRatio[] = [
  "1:1",
  "2:3",
  "3:2",
  "3:4",
  "4:3",
  "9:16",
  "16:9",
  "21:9",
];

/**
 * Check an exact "WIDTHxHEIGHT" against OpenAI's documented limits for custom
 * gpt-image sizes: both edges multiples of 16, neither edge over 3840, long to
 * short side at most 3:1, and 655,360 to 8,294,400 pixels in total. Rejecting
 * here costs nothing; letting the API reject it costs a round trip.
 */
export function validateImageSize(size: string): void {
  const match = /^(\d+)x(\d+)$/.exec(size);
  if (!match) {
    throw new Error(`size must look like "WIDTHxHEIGHT" (e.g. "1536x864"), got "${size}"`);
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  const problems: string[] = [];
  if (width % 16 !== 0 || height % 16 !== 0) {
    problems.push("both edges must be multiples of 16");
  }
  if (width > 3840 || height > 3840) {
    problems.push("neither edge may exceed 3840");
  }
  if (Math.max(width, height) > 3 * Math.min(width, height)) {
    problems.push("the aspect ratio must be between 1:3 and 3:1");
  }
  const pixels = width * height;
  if (pixels < 655_360 || pixels > 8_294_400) {
    problems.push(`total pixels must be 655,360-8,294,400 (got ${pixels.toLocaleString("en-US")})`);
  }
  if (problems.length > 0) {
    throw new Error(`Invalid size "${size}": ${problems.join("; ")}`);
  }
}

export interface GenerateImageOptions {
  /** Registry to resolve `model` against. */
  registry: ImageRegistry;
  prompt: string;
  /** Friendly model name (e.g. "gpt-image-2"). */
  model: string;
  resolution?: Resolution;
  aspectRatio?: AspectRatio;
  /**
   * OpenAI gpt-image models only; ignored elsewhere. Left unset, the provider
   * derives a quality from `resolution` as it always has.
   */
  quality?: ImageQuality;
  /**
   * OpenAI gpt-image models only; ignored elsewhere. "transparent" returns a
   * real alpha channel; "auto" leaves the choice to the model.
   */
  background?: ImageBackground;
  /**
   * OpenAI gpt-image models only; ignored elsewhere. An exact "WIDTHxHEIGHT"
   * that overrides the size derived from `resolution` and `aspectRatio`.
   */
  size?: string;
  /** Google models only; ignored elsewhere. */
  mode?: GenerationMode;
  /** Google models only; ignored elsewhere. */
  thinking?: Thinking;
  /**
   * Where to write the generated files. Relative paths resolve against
   * `outputBaseDir` when one is set, otherwise against process.cwd().
   */
  outputDir?: string;
  /**
   * Sandbox root. When set, output and input paths must stay inside it
   * (symlinks are resolved and re-checked). Pass `null` — the default — for no
   * path restriction, which is the right choice when the caller already
   * controls which paths reach this function.
   */
  outputBaseDir?: string | null;
  /** Paths of images to send alongside the prompt. */
  inputImages?: string[];
}

export interface GenerateImageOutcome {
  /** The provider-level model id that actually ran. */
  model: string;
  /** Absolute paths of the files written. */
  savedFiles: string[];
  /** Text returned alongside the image (Google models in image_and_text mode). */
  description?: string;
  settings: {
    resolution: Resolution;
    aspectRatio: AspectRatio;
    mode: GenerationMode;
    /** The quality that actually ran, for providers that have the notion. */
    quality?: ImageQuality;
    /** The background that actually ran, for providers that have the notion. */
    background?: ImageBackground;
    /** The exact size that actually ran, for providers that have the notion. */
    size?: string;
  };
}

/** Read, validate and buffer the input images for a request. */
async function readInputImages(
  inputImages: string[],
  outputBaseDir: string | null,
): Promise<{ buffers: Buffer[]; mimeTypes: string[] }> {
  const buffers: Buffer[] = [];
  const mimeTypes: string[] = [];

  for (const imagePath of inputImages) {
    const resolvedPath = resolveInputImagePath(imagePath, outputBaseDir);
    const ext = path.extname(resolvedPath).toLowerCase().slice(1);
    const mimeType = EXT_TO_MIME[ext];
    if (!mimeType) {
      throw new Error(
        `Unsupported input image format: .${ext}. Supported: png, jpg, jpeg, webp, gif`,
      );
    }

    const stat = await fs.promises.stat(resolvedPath);
    if (!stat.isFile()) {
      throw new Error(`Input image path is not a file: ${imagePath}`);
    }
    if (stat.size > MAX_INPUT_IMAGE_SIZE) {
      throw new Error(
        `Input image exceeds 20 MB limit: ${imagePath} (${(stat.size / 1024 / 1024).toFixed(1)} MB)`,
      );
    }

    let imageData: Buffer;
    try {
      imageData = await fs.promises.readFile(resolvedPath);
    } catch {
      throw new Error(`Could not read input image: ${imagePath}`);
    }
    buffers.push(imageData);
    mimeTypes.push(mimeType);
  }

  return { buffers, mimeTypes };
}

/** Generate images and write them to disk, returning the paths written. */
export async function generateImageToDisk(
  options: GenerateImageOptions,
): Promise<GenerateImageOutcome> {
  const {
    registry,
    prompt,
    model,
    resolution = "1K",
    aspectRatio = "1:1",
    quality,
    background,
    size,
    mode = "image",
    thinking = "auto",
    outputDir = ".",
    outputBaseDir = null,
    inputImages,
  } = options;

  if (size !== undefined) {
    validateImageSize(size);
  }

  const resolvedDir = resolveOutputDir(outputDir, outputBaseDir);

  // Resolve model -> provider first: the provider's input-image limit has to be
  // enforced before anything is read, or a caller could exhaust memory with a
  // long list of paths and only hit the limit once every file is already
  // buffered.
  const { modelId, generate, maxInputImages } = registry.resolve(model);

  if (
    maxInputImages !== undefined &&
    inputImages !== undefined &&
    inputImages.length > maxInputImages
  ) {
    throw new Error(
      `${model} accepts at most ${maxInputImages} input images (got ${inputImages.length}).`,
    );
  }

  const { buffers, mimeTypes } =
    inputImages && inputImages.length > 0
      ? await readInputImages(inputImages, outputBaseDir)
      : { buffers: [], mimeTypes: [] };

  const result = await generate({
    prompt,
    modelId,
    resolution,
    aspectRatio,
    quality,
    background,
    size,
    mode,
    thinking,
    inputImages: buffers.length > 0 ? buffers : undefined,
    inputImageMimeTypes: mimeTypes.length > 0 ? mimeTypes : undefined,
  });

  await fs.promises.mkdir(resolvedDir, { recursive: true });

  const savedFiles: string[] = [];
  const ext = MIME_TO_EXT[result.mimeType] ?? "png";

  for (const imageBuffer of result.images) {
    const uid = crypto.randomUUID().slice(0, 8);
    const filename = `${Date.now()}-${uid}.${ext}`;
    const filePath = path.join(resolvedDir, filename);
    await fs.promises.writeFile(filePath, imageBuffer);
    savedFiles.push(filePath);
  }

  const outcome: GenerateImageOutcome = {
    model: modelId,
    savedFiles,
    settings: { resolution, aspectRatio, mode },
  };
  // Providers report back the quality they settled on, so a caller that left
  // `quality` unset still sees what ran rather than having to infer it.
  const effectiveQuality = result.quality ?? quality;
  if (effectiveQuality) {
    outcome.settings.quality = effectiveQuality;
  }
  const effectiveBackground = result.background ?? background;
  if (effectiveBackground) {
    outcome.settings.background = effectiveBackground;
  }
  if (result.size) {
    outcome.settings.size = result.size;
  }
  if (result.description) {
    outcome.description = result.description;
  }
  return outcome;
}
