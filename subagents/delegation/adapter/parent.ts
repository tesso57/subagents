import { getAgentDir, loadProjectContextFiles, type BeforeAgentStartEvent, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { git, repositoryRoot } from '../../lib/git.ts';
import { StructuredParentPrompt, type LaunchInput, type ParentSkill, type Workspace } from '../model/launch.ts';
import type { StartParameters } from '../model/tools.ts';
import { loadAgent } from './agents.ts';
import { isMcpTool } from './child.ts';
import {
  cliDisabled, explicitExtensions, explicitSkills, runtimeApiKeyForChild, snapshotDiscoveredSystemPrompts, snapshotSystemPrompts,
} from './inheritance.ts';
import {
  assertEffectiveParentPrompt, assertParentPrompts, captureCustomPromptSections, hasOpaqueSystemContent, replayPromptSections,
} from './parent-prompts.ts';
import { configuredProjectExtensions, snapshotProjectExtensions } from './resources.ts';
import { captureRuntimeSkills, inferBaselineSkillVisibility, inferParentSkillVisibility } from './skills.ts';
import { checkProjectResources } from './worktree.ts';

export function mcpFingerprint(cwd:string,agentDir:string):string {
  const digest=createHash('sha256');
  for (const path of [join(agentDir,'mcp.json'),join(cwd,'.pi','mcp.json')]) {
    try {const data=readFileSync(path);digest.update('present:').update(String(data.length)).update(':').update(data);}
    catch(error) {if ((error as NodeJS.ErrnoException).code==='ENOENT') digest.update('missing');else throw new Error('Cannot read MCP configuration');}
    digest.update('\0');
  }
  for (const path of [join(agentDir,'settings.json'),join(cwd,'.pi','settings.json')]) {
    try {
      const settings=JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));
      digest.update(JSON.stringify(settings?.extensions ?? []));
    } catch(error) {
      if ((error as NodeJS.ErrnoException).code==='ENOENT') digest.update('[]');
      else throw new Error('Cannot read MCP-related settings');
    }
    digest.update('\0');
  }
  return digest.digest('hex');
}

export function captureParentSession(pi: ExtensionAPI) {
  let cliParentPrompts: ReturnType<typeof snapshotSystemPrompts> | undefined = snapshotSystemPrompts(process.argv);
  let parentPrompts: ReturnType<typeof captureParentPrompts> | undefined;
  let parentObservedSystemMessages:Parameters<typeof replayPromptSections>[0] | undefined;
  let parentRunPromptOptions: BeforeAgentStartEvent['systemPromptOptions'] | undefined;
  let parentBaselineSkills:ParentSkill[] | undefined;
  let parentExtensionSnapshot:Promise<{value?:Awaited<ReturnType<typeof snapshotProjectExtensions>>;error?:unknown}> | undefined;
  let parentMcpSnapshot:{cwd:string;value?:string} | undefined;
  const captureExtensions=async (cwd:string,trusted:boolean):Promise<{value?:Awaited<ReturnType<typeof snapshotProjectExtensions>>;error?:unknown}> => {
    const agentDir=getAgentDir(),explicit=explicitExtensions(process.argv,process.cwd()),includeConfigured=!cliDisabled(process.argv,'--no-extensions');
    try {const root=await repositoryRoot(cwd);return {value:await snapshotProjectExtensions(cwd,agentDir,trusted,root,explicit,includeConfigured)};}
    catch(error) {return {error};}
  };
  function requireOpen() {
    if (cliParentPrompts === undefined) throw new Error('coordinator is closed');
    return cliParentPrompts;
  }

  function captureParentPrompts(ctx: ExtensionContext) {
    const agentDir = getAgentDir();
    return {
      ...snapshotDiscoveredSystemPrompts(ctx.cwd, agentDir, ctx.isProjectTrusted(), requireOpen()),
      contextFiles: cliDisabled(process.argv, '--no-context-files') ? [] : loadProjectContextFiles({ cwd: ctx.cwd, agentDir }),
    };
  }

  pi.on('session_start',async (_event,ctx)=>{
    if (cliParentPrompts === undefined) return;
    try {parentMcpSnapshot={cwd:ctx.cwd,value:mcpFingerprint(ctx.cwd,getAgentDir())};} catch {parentMcpSnapshot={cwd:ctx.cwd};}
    parentPrompts=captureParentPrompts(ctx);parentObservedSystemMessages=undefined;parentRunPromptOptions=undefined;
    parentBaselineSkills=undefined;
    try {
      if (typeof pi.getCommands==='function' && typeof ctx.getSystemPrompt==='function') {
        const skills=pi.getCommands().filter(command=>command.source==='skill').map(command=>({name:command.name.slice('skill:'.length),description:command.description ?? '',path:command.sourceInfo.path}));
        parentBaselineSkills=inferBaselineSkillVisibility(skills,ctx.getSystemPrompt(),pi.getActiveTools(),ctx.cwd,parentPrompts.systemPrompt);
      }
    } catch {   }
    parentExtensionSnapshot=ctx.isProjectTrusted() ? captureExtensions(ctx.cwd,true) : undefined;
    if (parentExtensionSnapshot) await parentExtensionSnapshot;
  });
  pi.on('context_with_system', event => {
    if (cliParentPrompts !== undefined) parentObservedSystemMessages = event.messages.filter(message => message.role === 'system');
  });
  pi.on('before_agent_start', event => {
    if (cliParentPrompts !== undefined) parentRunPromptOptions = event.systemPromptOptions;
  });

  async function prepareLaunch(p: StartParameters, signal: AbortSignal | undefined, ctx: ExtensionContext) {
    if (signal?.aborted) throw new Error('Subagent start aborted');
    requireOpen();
    if (!ctx.isProjectTrusted()) throw new Error('Project is not trusted; project agent definitions cannot be run');
    const promptOptions = parentRunPromptOptions;
    let prompts: ReturnType<typeof captureParentPrompts>;
    if (promptOptions) {
      const parsed = StructuredParentPrompt.safeParse(promptOptions);
      if (!parsed.success) throw new Error('Parent system prompt cannot be safely inherited; structured prompt options are invalid');
      prompts = parsed.data;
    } else {
      prompts = parentPrompts ?? captureParentPrompts(ctx);
    }
    const parentPromptSections = parentObservedSystemMessages && replayPromptSections(parentObservedSystemMessages);
    if (parentObservedSystemMessages && hasOpaqueSystemContent(parentObservedSystemMessages)) {
      throw new Error('Parent system prompt cannot be safely inherited; an extension changed system message content');
    }
    if (parentPromptSections) {
      assertParentPrompts(prompts, parentPromptSections);
      if (typeof ctx.getSystemPrompt === 'function') assertEffectiveParentPrompt(parentPromptSections, ctx.getSystemPrompt());
    } else if (prompts.systemPrompt || prompts.appendSystemPrompts.some(Boolean) || prompts.contextFiles.length) {
      throw new Error('Parent system prompt cannot be verified before starting a child');
    }
    const customSections = parentPromptSections ? captureCustomPromptSections(promptOptions?.sections, parentPromptSections) : {};

    const root = await repositoryRoot(ctx.cwd);
    const definition = loadAgent(root, p.agent);
    let model = ctx.model;
    if (definition.model) {
      const matches = ctx.modelRegistry.getAll().filter(m => `${m.provider}/${m.id}` === definition.model || m.id === definition.model);
      if (matches.length !== 1) throw new Error(`Model ${definition.model} not found or ambiguous`);
      model = matches[0];
    }
    const noExtensions = cliDisabled(process.argv, '--no-extensions');
    let workspace: Workspace = { workspace: 'shared' };
    let warning: string | undefined;
    if (p.workspace === 'worktree') {
      const base = await git(root, 'rev-parse', 'HEAD');
      const dirty = await git(root, 'status', '--short', '--untracked-files=all');
      if (dirty) warning = `Uncommitted changes are not included in the worktree base:\n${dirty.slice(0, 4000)}`;
      await checkProjectResources(root);
      const fromBase = await git(root, 'show', `${base}:${relative(root, definition.path)}`);
      if (fromBase.trimEnd() !== definition.contents.trimEnd()) throw new Error('Agent definition differs from committed base');
      const snapshot = await (parentExtensionSnapshot ?? captureExtensions(ctx.cwd, ctx.isProjectTrusted()));
      if (snapshot.error || !snapshot.value) throw new Error(`Cannot verify parent extensions: ${String(snapshot.error)}`);
      const configuredExtensions = noExtensions ? [] : await configuredProjectExtensions(ctx.cwd, getAgentDir(), ctx.isProjectTrusted());
      const before = [...snapshot.value.paths].sort();
      const now = [...configuredExtensions].sort();
      if (JSON.stringify(before) !== JSON.stringify(now)) {
        throw new Error('Configured project extensions changed since parent startup; reload before starting a worktree child');
      }
      const { path, relativePath, contents } = definition;
      workspace = {
        workspace: 'worktree', root, base, configuredExtensions, extensionGraph: snapshot.value.graph,
        definition: { path, relativePath, contents },
      };
    }

    requireOpen();
    if (signal?.aborted) throw new Error('Subagent start aborted');
    const runtimeApiKey = await runtimeApiKeyForChild(process.argv, model?.provider, provider => ctx.modelRegistry.getApiKeyForProvider(provider));
    requireOpen();
    const parentTools = pi.getActiveTools().filter(name => !name.startsWith('subagent_'));
    const extraExtensions = [...new Set([
      ...explicitExtensions(process.argv, process.cwd()),
      ...pi.getAllTools()
        .filter(tool => parentTools.includes(tool.name) && tool.sourceInfo?.scope === 'temporary')
        .map(tool => tool.sourceInfo.path)
        .filter(path => path && !path.startsWith('builtin:') && !path.startsWith('<')),
    ])];
    const supportedBuiltins = new Set(['builtin:codemode', 'builtin:tool-search', 'builtin:mcp']);
    const unsupportedBuiltins = extraExtensions.filter(path => path.startsWith('builtin:') && !supportedBuiltins.has(path));
    if (unsupportedBuiltins.length) throw new Error(`Cannot inherit explicit built-in extensions: ${unsupportedBuiltins.join(', ')}`);
    const commands = typeof pi.getCommands === 'function' ? pi.getCommands() : undefined;
    const parentHasMcp = commands ? commands.some(command => command.source === 'extension' && command.name === 'mcp') : !noExtensions;
    const noMcp = cliDisabled(process.argv, '--no-mcp') || (!parentHasMcp && !parentTools.some(isMcpTool) && !extraExtensions.includes('builtin:mcp'));
    const usesMcp = !noMcp && (
      extraExtensions.includes('builtin:mcp') ||
      (definition.tools ?? parentTools).some(name => isMcpTool(name) || (parentHasMcp && (name === 'codemode' || name === 'tool_search')))
    );
    if (usesMcp && (!parentMcpSnapshot?.value || parentMcpSnapshot.cwd !== ctx.cwd || mcpFingerprint(ctx.cwd, getAgentDir()) !== parentMcpSnapshot.value)) {
      throw new Error('Parent MCP configuration changed or cannot be verified; reload before starting a child');
    }
    const commandSkills = commands?.filter(command => command.source === 'skill').map(command => ({
      name: command.name.slice('skill:'.length), description: command.description ?? '', path: command.sourceInfo.path,
    }));
    const runtimeSkills = promptOptions ? captureRuntimeSkills(promptOptions.skills, parentPromptSections?.skills, parentTools) : undefined;
    const parentSkills = commandSkills && (runtimeSkills
      ? commandSkills.map(skill => {
        const initial = parentBaselineSkills?.find(item => item.name === skill.name && item.path === skill.path);
        return initial ? { ...skill, visible: initial.visible } : skill;
      })
      : inferParentSkillVisibility(commandSkills, parentPromptSections?.skills, parentTools));
    if (signal?.aborted) throw new Error('Subagent start aborted');

    const input: LaunchInput = {
      ...workspace,
      agent: p.agent,
      task: p.task,
      mcpSnapshot: usesMcp ? parentMcpSnapshot?.value : undefined,
      child: {
        cwd: ctx.cwd,
        prompt: definition.prompt,
        tools: definition.tools,
        model,
        thinkingLevel: ctx.thinkingLevel,
        requiredTools: parentTools,
        extraExtensions,
        extraSkills: explicitSkills(process.argv, process.cwd()),
        nativeProvider: model ? ctx.modelRegistry.getRegisteredNativeProvider?.(model.provider) : undefined,
        providerConfig: model ? ctx.modelRegistry.getRegisteredProviderConfig(model.provider) : undefined,
        runtimeApiKey,
        noExtensions,
        noSkills: cliDisabled(process.argv, '--no-skills'),
        noMcp,
        noContextFiles: cliDisabled(process.argv, '--no-context-files'),
        parentSystemPrompt: prompts.systemPrompt,
        parentPreamble: parentPromptSections?.preamble,
        parentAppendSystemPrompts: prompts.appendSystemPrompts,
        parentCustomSections: customSections,
        parentContextFiles: prompts.contextFiles,
        parentRuntimeSkills: runtimeSkills,
        expectedSkills: parentSkills,
        freezeParentSystemPrompt: true,
        projectTrusted: ctx.isProjectTrusted(),
      },
    };
    return { input, warning };
  }

  return {
    prepareLaunch,
    get isClosed() { return cliParentPrompts === undefined; },
    close() {
      cliParentPrompts = undefined;
      parentPrompts = undefined;
      parentObservedSystemMessages = undefined;
      parentRunPromptOptions = undefined;
      parentBaselineSkills = undefined;
      parentExtensionSnapshot = undefined;
      parentMcpSnapshot = undefined;
    },
  };
}
