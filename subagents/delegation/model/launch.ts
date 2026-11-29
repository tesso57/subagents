import type { ExtensionContext, Skill } from '@earendil-works/pi-coding-agent';
import { z } from 'zod';
import { Request } from '../domain/delegation.ts';

const Agent = z.object({
  name: z.string(),
  description: z.string(),
  prompt: z.string(),
  model: z.string().refine(model => model.trim().length > 0).optional(),
  tools: z.array(z.string()).optional(),
  path: z.string(),
  relativePath: z.string(),
  contents: z.string(),
});
export type Agent = z.infer<typeof Agent>;
export const AgentFrontmatter = Agent.pick({ name: true, description: true, model: true, tools: true }).extend({
  tools: z.union([Agent.shape.tools.unwrap(), z.string().transform(tools => tools.split(','))])
    .transform(tools => tools.map(tool => tool.trim()).filter(Boolean)).optional(),
});

const ContextFile = z.object({ path: z.string(), content: z.string() });
export type ContextFile = z.infer<typeof ContextFile>;
export const StructuredParentPrompt = z.object({
  customPrompt: z.string().optional(),
  appendSystemPrompt: z.string(),
  contextFiles: z.array(ContextFile),
}).transform(({ customPrompt, appendSystemPrompt, contextFiles }) => ({
  systemPrompt: customPrompt || undefined,
  appendSystemPrompts: appendSystemPrompt ? [appendSystemPrompt] : [],
  contextFiles,
}));
const ParentSkill = z.object({ name: z.string(), description: z.string(), path: z.string(), visible: z.boolean().optional() });
export type ParentSkill = z.infer<typeof ParentSkill>;

const GraphFile = z.object({ path: z.string(), hash: z.string(), mode: z.int() });
const GraphEdge = z.object({
  from: z.string(),
  specifier: z.string(),
  to: z.string().optional(),
  mode: z.enum(['import', 'require']).optional(),
  local: z.boolean().optional(),
  external: z.object({ hash: z.string().optional(), mode: z.int().optional() }).optional(),
});
const ExtensionGraph = z.object({ files: z.array(GraphFile), edges: z.array(GraphEdge) });
export type ExtensionGraph = z.infer<typeof ExtensionGraph>;

const isObject = (value: unknown) => typeof value === 'object' && value !== null && !Array.isArray(value);
type ProviderConfig = NonNullable<ReturnType<ExtensionContext['modelRegistry']['getRegisteredProviderConfig']>>;
type NativeProvider = NonNullable<ReturnType<ExtensionContext['modelRegistry']['getRegisteredNativeProvider']>>;

const ChildLaunch = z.object({
  cwd: z.string(),
  agentDir: z.string().optional(),
  prompt: z.string(),
  model: z.custom<NonNullable<ExtensionContext['model']>>(isObject).optional(),
  thinkingLevel: z.custom<NonNullable<ExtensionContext['thinkingLevel']>>(value => typeof value === 'string').optional(),
  tools: z.array(z.string()).optional(),
  requiredTools: z.array(z.string()).optional(),
  extraExtensions: z.array(z.string()).optional(),
  extraSkills: z.array(z.string()).optional(),
  providerConfig: z.custom<ProviderConfig>(isObject).optional(),
  nativeProvider: z.custom<NativeProvider>(isObject).optional(),
  runtimeApiKey: z.string().optional(),
  shutdownTimeoutMs: z.number().optional(),
  noExtensions: z.boolean().optional(),
  noSkills: z.boolean().optional(),
  noMcp: z.boolean().optional(),
  noContextFiles: z.boolean().optional(),
  parentSystemPrompt: z.string().optional(),
  parentPreamble: z.string().optional(),
  parentAppendSystemPrompts: z.array(z.string()).optional(),
  parentCustomSections: z.record(z.string(), z.string()).optional(),
  parentRuntimeSkills: z.array(z.custom<Skill>(isObject)).optional(),
  freezeParentSystemPrompt: z.boolean().optional(),
  parentContextFiles: z.array(ContextFile).optional(),
  expectedSkills: z.array(ParentSkill).optional(),
  projectTrusted: z.boolean().optional(),
});

export type ChildSessionOptions = z.infer<typeof ChildLaunch> & {
  ask(message: string): Promise<string>;
  signal?: AbortSignal;
};

export const WorkspaceMode = z.enum(['shared', 'worktree']);
const Workspace = z.discriminatedUnion('workspace', [
  z.object({ workspace: z.literal(WorkspaceMode.enum.shared) }),
  z.object({
    workspace: z.literal(WorkspaceMode.enum.worktree),
    root: z.string(),
    base: z.string(),
    definition: Agent.pick({ path: true, relativePath: true, contents: true }),
    configuredExtensions: z.array(z.string()),
    extensionGraph: ExtensionGraph,
  }),
]);
export type Workspace = z.infer<typeof Workspace>;

const LaunchInput = Request.extend({ child: ChildLaunch, mcpSnapshot: z.string().optional() }).and(Workspace);
export type LaunchInput = z.infer<typeof LaunchInput>;
