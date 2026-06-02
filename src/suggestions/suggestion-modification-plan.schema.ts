import { z } from 'zod';
import { taskSuggestions, type NormalizedTaskPriority } from '../database/schema';

const PRIORITY_VALUES: [NormalizedTaskPriority, ...NormalizedTaskPriority[]] = [
  'NONE',
  'LOW',
  'MEDIUM',
  'HIGH',
  'URGENT',
];

const TitleOperationSchema = z.union([
  z.object({ op: z.literal('keep') }),
  z.object({ op: z.literal('set'), value: z.string().trim().min(1) }),
]);

const DescriptionOperationSchema = z.union([
  z.object({ op: z.literal('keep') }),
  z.object({ op: z.literal('clear') }),
  z.object({ op: z.literal('set'), value: z.string().trim().min(1) }),
]);

const PriorityOperationSchema = z.union([
  z.object({ op: z.literal('keep') }),
  z.object({ op: z.literal('set'), value: z.enum(PRIORITY_VALUES) }),
]);

const DueDateOperationSchema = z.union([
  z.object({ op: z.literal('keep') }),
  z.object({ op: z.literal('clear') }),
  z.object({
    op: z.literal('set'),
    value: z.string(),
    expression: z.string(),
  }),
]);

const AssigneeOperationSchema = z.union([
  z.object({ op: z.literal('keep') }),
  z.object({ op: z.literal('clear') }),
  z.object({ op: z.literal('self') }),
  z.object({ op: z.literal('set'), linearUserId: z.string().trim().min(1) }),
  z.object({
    op: z.literal('unresolved'),
    requestedName: z.string().trim().min(1),
    message: z.string().trim().min(1),
  }),
]);

export const SuggestionModificationPlanSchema = z.object({
  title: TitleOperationSchema,
  description: DescriptionOperationSchema,
  priority: PriorityOperationSchema,
  dueDate: DueDateOperationSchema,
  assignee: AssigneeOperationSchema,
});

export type SuggestionModificationPlan = z.infer<typeof SuggestionModificationPlanSchema>;

export type EditableSuggestionRecord = Pick<
  typeof taskSuggestions.$inferSelect,
  | 'suggestedAssigneeId'
  | 'suggestedTitle'
  | 'suggestedDescription'
  | 'suggestedPriority'
  | 'suggestedDueDate'
  | 'suggestedAssigneeLinearId'
  | 'suggestedAssigneeName'
  | 'rawDueDateExpression'
>;

export type AssigneeNotInLinearClarification = {
  type: 'assignee_not_in_linear';
  requestedName: string;
  message: string;
};

export type SuggestionModificationApplyResult =
  | { kind: 'fields'; fields: EditableSuggestionRecord }
  | { kind: 'clarification'; clarification: AssigneeNotInLinearClarification };
