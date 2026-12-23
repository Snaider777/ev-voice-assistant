export const MemoryCategoryValues = [
  "USER_PREFERENCE",
  "PROJECT_CONTEXT",
  "WORKFLOW",
  "CONTACT",
  "REMINDER",
  "CONVERSATION_SUMMARY",
  "SYSTEM_SETTING",
  "SHARED_MEMORY",
] as const;
export type MemoryCategory = (typeof MemoryCategoryValues)[number];

export const OwnerTypeValues = ["USER", "SHARED", "SYSTEM"] as const;
export type OwnerType = (typeof OwnerTypeValues)[number];

export interface OwnedData {
  ownerType: OwnerType;
  ownerId?: string; // required when ownerType === USER; in SHARED, who wrote it (older entries do not say)
}

export interface MemoryEntry extends OwnedData {
  id: string;
  category: MemoryCategory;
  content: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface MemoryQuery {
  ownerType?: OwnerType;
  ownerId?: string;
  category?: MemoryCategory;
  textContains?: string;
}
