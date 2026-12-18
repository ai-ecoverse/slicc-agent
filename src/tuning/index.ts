import {
  defineExtension,
  type Extension,
  hook,
  type ToolRegistration,
  ToolTask,
  type Wrap,
} from '@earendil-works/pi-durable';
import { argumentAliases, explained } from './aliases.ts';
import { described } from './descriptions.ts';
import { editResult, writeResult } from './edits.ts';
import { shellOutput } from './shell.ts';

export const TUNING = 'slicc-tuning';

const RESULTS: Readonly<Record<string, (tool: ToolRegistration) => Wrap>> = {
  bash: shellOutput,
  edit: editResult,
  write: writeResult,
};

export function toolTuning(tools: readonly ToolRegistration[]): Extension {
  const wraps = tools.flatMap((tool) => {
    const result = RESULTS[tool.name];
    return [...(result ? [result(tool)] : []), argumentAliases(tool), ...described(tool)];
  });
  const schemas = new Map(tools.map((tool) => [tool.name, tool.parameters]));
  return defineExtension({
    name: TUNING,
    wraps,
    hooks: [
      hook(ToolTask, {
        afterTool: (call, result) => {
          const schema = schemas.get(call.name);
          return schema ? explained(result, call.name, schema) : result;
        },
      }),
    ],
  });
}
