import { z } from 'zod';
import { Request } from '../domain/delegation.ts';
import { WorkspaceMode } from './launch.ts';

export const StartParameters = Request.extend({
  mode: z.enum(['background', 'wait']),
  workspace: WorkspaceMode,
});
export type StartParameters = z.infer<typeof StartParameters>;

export const WaitParameters = z.object({
  ids: z.array(z.string()).min(1),
  cursor: z.int().nonnegative().optional(),
});
export const StatusParameters = z.object({});
export const ChildIdParameters = z.object({ id: z.string() });
export const ResultParameters = ChildIdParameters.extend({
  offset: z.int().nonnegative().optional(),
  limit: z.int().min(1).max(10000).optional(),
});
export const ContactParentParameters = z.object({ message: z.string() });
export const SteerParameters = ChildIdParameters.extend(ContactParentParameters.shape);
export const ReplyParameters = ChildIdParameters.extend({ requestId: z.string(), answer: z.string() });
