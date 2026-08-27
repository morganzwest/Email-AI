/**
 * Zod schemas for every Graph payload (manifest 7.4).
 * `.passthrough()` appears nowhere: unknown fields are dropped deliberately so
 * a Graph change cannot silently alter behaviour.
 */
import { z } from 'zod';

const EmailAddress = z.object({
  name: z.string().optional(),
  address: z.string().optional(),
});
const Recipient = z.object({ emailAddress: EmailAddress.optional() });

export const GraphErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    innerError: z
      .object({
        'request-id': z.string().optional(),
        date: z.string().optional(),
      })
      .optional(),
  }),
});
export type GraphError = z.infer<typeof GraphErrorSchema>;

export const UserSchema = z.object({
  id: z.string(),
  displayName: z.string().nullable().optional(),
  userPrincipalName: z.string(),
  mail: z.string().nullable().optional(),
});
export type GraphUser = z.infer<typeof UserSchema>;

export const MailboxSettingsSchema = z.object({
  timeZone: z.string().optional(),
  language: z.object({ locale: z.string().optional() }).optional(),
  automaticRepliesSetting: z.object({ status: z.string().optional() }).optional(),
});
export type MailboxSettings = z.infer<typeof MailboxSettingsSchema>;

export const MailFolderSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  parentFolderId: z.string().nullable().optional(),
  childFolderCount: z.number().int().optional(),
  totalItemCount: z.number().int().optional(),
  wellKnownName: z.string().nullable().optional(),
});
export type GraphMailFolder = z.infer<typeof MailFolderSchema>;

export const OutlookCategorySchema = z.object({
  id: z.string(),
  displayName: z.string(),
  color: z.string().nullable().optional(),
});
export type GraphOutlookCategory = z.infer<typeof OutlookCategorySchema>;

export const MessageListItemSchema = z.object({
  id: z.string(),
  changeKey: z.string().optional(),
  internetMessageId: z.string().optional(),
  conversationId: z.string().nullable().optional(),
  conversationIndex: z.string().nullable().optional(),
  subject: z.string().nullable().optional(),
  from: Recipient.nullable().optional(),
  sender: Recipient.nullable().optional(),
  toRecipients: z.array(Recipient).optional(),
  ccRecipients: z.array(Recipient).optional(),
  receivedDateTime: z.string().optional(),
  sentDateTime: z.string().optional(),
  isRead: z.boolean().optional(),
  isDraft: z.boolean().optional(),
  hasAttachments: z.boolean().optional(),
  importance: z.string().optional(),
  categories: z.array(z.string()).optional(),
  inferenceClassification: z.string().optional(),
  flag: z.object({ flagStatus: z.string().optional() }).nullable().optional(),
  webLink: z.string().optional(),
  parentFolderId: z.string().optional(),
});
export type GraphMessageListItem = z.infer<typeof MessageListItemSchema>;

export const InternetMessageHeaderSchema = z.object({
  name: z.string(),
  value: z.string().nullable().optional(),
});

export const MessageFullSchema = MessageListItemSchema.extend({
  body: z
    .object({ contentType: z.string().optional(), content: z.string().nullable().optional() })
    .nullable()
    .optional(),
  bodyPreview: z.string().nullable().optional(),
  internetMessageHeaders: z.array(InternetMessageHeaderSchema).nullable().optional(),
});
export type GraphMessageFull = z.infer<typeof MessageFullSchema>;

/** A delta page item may be a tombstone rather than a message. */
export const DeltaMessageSchema = MessageListItemSchema.extend({
  '@removed': z.object({ reason: z.string().optional() }).optional(),
});
export type DeltaMessage = z.infer<typeof DeltaMessageSchema>;

export function collectionOf<T extends z.ZodTypeAny>(item: T) {
  return z.object({
    value: z.array(item),
    '@odata.nextLink': z.string().optional(),
    '@odata.deltaLink': z.string().optional(),
  });
}

export const SubscriptionSchema = z.object({
  id: z.string(),
  resource: z.string(),
  changeType: z.string(),
  notificationUrl: z.string(),
  expirationDateTime: z.string(),
  clientState: z.string().nullable().optional(),
});
export type GraphSubscription = z.infer<typeof SubscriptionSchema>;

export const NotificationSchema = z.object({
  subscriptionId: z.string(),
  clientState: z.string().nullable().optional(),
  changeType: z.string(),
  resource: z.string(),
  resourceData: z.object({ id: z.string().optional() }).nullable().optional(),
  subscriptionExpirationDateTime: z.string().optional(),
  tenantId: z.string().optional(),
});
export type GraphNotification = z.infer<typeof NotificationSchema>;

export const NotificationEnvelopeSchema = z.object({ value: z.array(NotificationSchema) });

export const LifecycleNotificationSchema = z.object({
  subscriptionId: z.string(),
  clientState: z.string().nullable().optional(),
  lifecycleEvent: z.enum(['reauthorizationRequired', 'subscriptionRemoved', 'missed']),
  resource: z.string().optional(),
  subscriptionExpirationDateTime: z.string().optional(),
});
export const LifecycleEnvelopeSchema = z.object({ value: z.array(LifecycleNotificationSchema) });
export type LifecycleNotification = z.infer<typeof LifecycleNotificationSchema>;

export const BatchResponseItemSchema = z.object({
  id: z.string(),
  status: z.number().int(),
  headers: z.record(z.string()).optional(),
  // Sub-response bodies vary by sub-request; each caller parses its own shape.
  body: z.unknown().optional(),
});
export const BatchResponseSchema = z.object({ responses: z.array(BatchResponseItemSchema) });
export type BatchResponseItem = z.infer<typeof BatchResponseItemSchema>;

export interface BatchRequest {
  readonly id: string;
  readonly method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  readonly url: string;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}

/** Manifest 7.5. Defined once, never inlined. */
export const MESSAGE_LIST_SELECT = [
  'id',
  'internetMessageId',
  'conversationId',
  'conversationIndex',
  'subject',
  'from',
  'toRecipients',
  'ccRecipients',
  'receivedDateTime',
  'sentDateTime',
  'isRead',
  'isDraft',
  'hasAttachments',
  'importance',
  'categories',
  'inferenceClassification',
  'flag',
  'webLink',
  'parentFolderId',
  'changeKey',
].join(',');

export const MESSAGE_FULL_SELECT = `${MESSAGE_LIST_SELECT},body,internetMessageHeaders`;
