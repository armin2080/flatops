// Types mirroring the backend endpoint payloads.

export type AllocationType = 'shared' | 'person_a' | 'person_b' | 'custom';

export interface Participant {
  id: number;
  tgId: number;
  displayName: string | null;
  role: string;
}

export interface ReceiptItem {
  id?: number;
  position: number;
  originalName: string;
  englishName: string;
  quantity: number | null;
  unit: string;
  unitPriceCents: number | null;
  lineTotalCents: number;
  category: string;
  confidence: number | null;
  isUncertain: boolean;
  allocationType: string;
  allocationACents: number | null;
  suggestedType: string;
  suggestedACents: number | null;
  splitA: number;
  splitB: number;
}

export interface Category {
  id: string;
  label: string;
  emoji: string;
}

export interface Adjustment {
  id?: number;
  position: number;
  kind: string;
  label: string;
  amountCents: number;
  allocationType: string;
  allocationACents: number | null;
  suggestedType: string;
  suggestedACents: number | null;
  splitA: number;
  splitB: number;
}

export interface Balance {
  netBalanceCents: number;
  aOwesBCents: number;
  bOwesACents: number;
  spentACents: number;
  spentBCents: number;
  sharedTotalCents: number;
}

export interface ReceiptView {
  receipt: {
    id: number;
    store: string | null;
    date: string | null;
    currency: string;
    printedTotalCents: number;
    calculatedTotalCents: number;
    discrepancyCents: number;
    status: string;
    payerId: number | null;
    submittedById: number | null;
    error: string | null;
    warnings: string[];
    extractionVersion: number | null;
    extractionStale: boolean;
    latestExtractionVersion: number;
  };
  items: ReceiptItem[];
  adjustments: Adjustment[];
  participants: Participant[];
  categories: Category[];
  totals: {
    respA: number;
    respB: number;
    total: number;
    itemsTotalCents: number;
    adjustmentsTotalCents: number;
    calculatedTotalCents: number;
    printedTotalCents: number;
    discrepancyCents: number;
    reconciled: boolean;
  };
  balance: Balance;
}

export interface BalanceViewPayload {
  participants: Participant[];
  nameA: string;
  nameB: string;
  balance: Balance;
}

export interface HistoryPayload {
  receipts: Array<{
    id: number;
    store: string | null;
    date: string | null;
    currency: string;
    printedTotalCents: number;
    status: string;
    payerId: number | null;
    payerName: string | null;
  }>;
  settlements: Array<{
    id: number;
    senderId: number;
    receiverId: number;
    senderName: string;
    receiverName: string;
    amountCents: number;
    note: string | null;
  }>;
}

export interface ShoppingItem {
  id: number;
  text: string;
  checked: boolean;
  addedBy: number | null;
  addedByName: string | null;
  checkedBy: number | null;
  checkedByName: string | null;
  position: number;
  createdAt: number;
  checkedAt: number | null;
}

export interface ShoppingListPayload {
  items: ShoppingItem[];
  remaining: number;
  done: number;
}

export interface AnalyticsPayload {
  categories: Category[];
  month: string | null;
  availableMonths: string[];
  totalCents: number;
  nameA: string;
  nameB: string;
  aShareCents: number;
  bShareCents: number;
  byCategory: Record<string, number>;
  aShareByCategory: Record<string, number>;
  bShareByCategory: Record<string, number>;
}

export interface Chore {
  id: number;
  name: string;
  description: string | null;
  frequencyDays: number;
  frequencyLabel: string;
  advanceDays: number;
  isActive: boolean;
  assigneeId: number | null;
  assigneeName: string | null;
  status: 'overdue' | 'due' | 'upcoming' | 'none';
  nextDueAt: number;
  lastCompletedAt: number | null;
  lastCompletedByName: string | null;
  completedCount: number;
}

export interface ChoresPayload {
  items: Chore[];
  frequencies: number[];
}
