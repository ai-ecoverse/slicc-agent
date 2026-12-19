import type { Context } from '@earendil-works/chord/context';
import {
  defineExtension,
  type Extension,
  type ToolRegistration,
  wrapTool,
} from '@earendil-works/pi-durable';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { fitted, MAX_BASE64, MAX_WIDTH, mimeOf, type Shrink, shrink } from './fit.ts';
import { imageMarkers } from './markers.ts';

export { base64, type Image, MAX_BASE64, MAX_WIDTH, mimeOf, type Shrink, shrink } from './fit.ts';

type Result = Awaited<ReturnType<ToolRegistration['execute']>>;

function unsupportedImage(result: Result): boolean {
  const diagnostics = (result as { diagnostics?: { code?: string }[] }).diagnostics ?? [];
  return diagnostics.some((diagnostic) => diagnostic.code === 'unsupported_image');
}

type Block = { type: string; data?: string; mimeType?: string };

export function decodedBytes(data: string): number {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return Math.floor((data.length * 3) / 4) - padding;
}

export function labeled(result: Result, path: string): Result {
  const output = (result as { output?: readonly Block[] }).output;
  if (!output?.length || output.some((block) => block.type === 'text')) return result;
  return {
    ...result,
    output: output.flatMap((block) =>
      block.type === 'image'
        ? [
            {
              type: 'text',
              text: `${path} (${block.mimeType}, ${decodedBytes(block.data ?? '')} bytes)`,
            },
            block,
          ]
        : [block]
    ),
  } as Result;
}

function refuse(text: string): Result {
  return { output: [{ type: 'text', text }], isError: true } as Result;
}

const bash = (CodingTools.tools as readonly ToolRegistration[]).find(
  (tool) => tool.name === 'bash'
) as ToolRegistration;

export function imageReads(read: ToolRegistration, fit: Shrink = shrink): Extension {
  return defineExtension({
    name: 'slicc-images',
    wraps: [
      wrapTool(read, (inner) => ({
        ...inner,
        async execute(args, api, context: Context) {
          const result = await inner.execute(args, api, context);
          const path = String((args as { path: unknown }).path);
          if (!unsupportedImage(result) || !api.env) return labeled(result, path);
          const read = await api.env.readBinaryFile(path, context);
          const mimeType = read.ok ? mimeOf(read.value) : undefined;
          if (!read.ok || !mimeType) return result;
          const { image, data } = await fitted({ bytes: read.value, mimeType }, fit);
          if (data.length > MAX_BASE64)
            return refuse(
              `${path} is too large to read as an image (${image.bytes.length} bytes after fitting it to ${MAX_WIDTH} px). Take a smaller screenshot, for example with --max-width ${MAX_WIDTH}.`
            );
          const block = { type: 'image' as const, data, mimeType: image.mimeType };
          return {
            output: [
              { type: 'text', text: `${path} (${image.mimeType}, ${image.bytes.length} bytes)` },
              block,
            ],
            structuredOutput: block,
          } as Result;
        },
      })),
      imageMarkers(bash, fit),
    ],
  });
}
