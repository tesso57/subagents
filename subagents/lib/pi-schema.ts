import { Type, type TSchema } from 'typebox';
import { z } from 'zod';

export function toToolParameters<Schema extends z.ZodObject>(schema: Schema) {
  const { $schema, ...parameters } = z.toJSONSchema(schema, { target: 'draft-07', io: 'input' });
  return Type.Unsafe<z.infer<Schema>>(parameters as TSchema);
}
