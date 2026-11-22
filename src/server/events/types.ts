/**
 * Internal Asynchronous Event Types & Definitions
 *
 * Constraints:
 * - Never include passwords, JWTs, cookies, HMAC secrets, or private credentials.
 * - Tenant-scoped structure.
 */

export type InternalEventType =
  | 'client.registered'
  | 'client.activated'
  | 'broker.added'
  | 'kyc.submitted'
  | 'support.ticket_created'
  | 'support.ticket_updated'
  | 'trade.executed'
  | 'ledger.updated'
  | 'position.updated'
  | 'wallet.updated'
  | 'fund.transaction_updated'
  | 'deposit.created'
  | 'deposit.updated'
  | 'deposit.approved'
  | 'deposit.rejected'
  | 'withdrawal.created'
  | 'withdrawal.updated'
  | 'withdrawal.approved'
  | 'withdrawal.rejected'
  | 'risk.margin_breach'
  | 'risk.alert_triggered'
  | 'execution.failure'
  | 'emergency.control_activated'
  | 'reconciliation.mismatch'
  | 'manual_deposit.created'
  | 'manual_deposit.approved'
  | 'manual_deposit.rejected'
  | string;

export interface HierarchyEventScope {
  tenantId?: string;
  masterId?: string | null;
  brokerId?: string | null;
  subBrokerId?: string | null;
}

export interface InternalEvent<T = any> {
  eventId: string;
  eventType: InternalEventType;
  tenantId: string;
  timestamp: string;
  version: number;
  payload: T;
}

export interface ClientRegisteredPayload extends HierarchyEventScope {
  tenantId: string;
  tradingUserId: string;
  userId: string;
  clientId?: string;
  clientCode: string;
  name: string;
  email?: string;
  phone: string;
  status: string;
  kycStatus?: string;
  accountStatus?: string;
  createdAt: string;
}

export interface BrokerAddedPayload extends HierarchyEventScope {
  tenantId: string;
  id: string;
  userId: string;
  name: string;
  fullName?: string;
  email?: string;
  phone?: string;
  role: 'MASTER' | 'BROKER' | 'SUB_BROKER';
  parentId?: string | null;
  commissionRate?: number;
  status: string;
  createdAt: string;
}

export interface ClientActivatedPayload extends HierarchyEventScope {
  tenantId: string;
  tradingUserId: string;
  userId: string;
  clientId: string;
  clientCode: string;
  name: string;
  email?: string;
  phone: string;
  status: string;
  kycStatus?: string;
  accountStatus?: string;
  createdAt: string;
}

export interface TradeExecutedPayload extends HierarchyEventScope {
  id?: string;
  tenantId?: string;
  userId: string;
  user_id?: string;
  clientId?: string;
  tradingUserId?: string;
  clientCode?: string;
  clientName?: string;
  orderId: string;
  order_id?: string;
  tradeId?: string;
  symbol: string;
  instrument_id?: string;
  exchange?: string;
  side: 'BUY' | 'SELL';
  quantity: number;
  qty?: number;
  price?: number;
  executionPrice: number;
  execution_price?: number;
  executionValue?: number;
  execution_value?: number;
  totalValue?: number;
  turnover?: number;
  fees?: number;
  commission?: number;
  realizedPnl?: number;
  realized_pnl?: number;
  executedAt?: string;
  executed_at?: string;
  balance?: number;
  availableBalance?: number;
  walletBalance?: number;
  ledgerBalance?: number;
}

export interface LedgerUpdatedPayload extends HierarchyEventScope {
  tenantId: string;
  entryId?: string;
  transactionId?: string;
  userId: string;
  clientId?: string;
  type: 'CREDIT' | 'DEBIT';
  category: string;
  amount: number;
  balanceBefore: number;
  balanceAfter: number;
  balance?: number;
  availableBalance?: number;
  walletBalance?: number;
  ledgerBalance?: number;
  reference?: string;
  createdBy?: string;
  updatedAt?: string;
}

export interface PositionUpdatedPayload extends HierarchyEventScope {
  tenantId: string;
  userId: string;
  clientId: string;
  tradingUserId: string;
  positionId: string;
  symbol: string;
  quantity: number;
  qty?: number;
  averagePrice: number;
  avgPrice?: number;
  buyPrice: number;
  currentPrice: number;
  ltp?: number;
  realizedPnl: number;
  unrealizedPnl: number;
  marginUsed: number;
  status: 'OPEN' | 'CLOSED';
  updatedAt: string;
}

export interface WalletUpdatedPayload extends HierarchyEventScope {
  tenantId: string;
  userId: string;
  clientId: string;
  tradingUserId: string;
  balance?: number;
  available?: number;
  availableBalance: number;
  blocked?: number;
  blockedBalance: number;
  usedMargin: number;
  realizedPnl: number;
  equity: number;
  updatedAt: string;
}

export interface FundTransactionPayload extends HierarchyEventScope {
  id?: string;
  depositId?: string;
  transactionId: string;
  clientCode?: string;
  tenantId: string;
  userId: string;
  clientId: string;
  tradingUserId: string;
  userName?: string;
  amount: number;
  type: 'DEPOSIT' | 'WITHDRAWAL';
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  method?: string;
  paymentMethod?: string;
  reference?: string;
  referenceId?: string;
  balanceBefore?: number;
  balanceAfter?: number;
  balance?: number;
  availableBalance?: number;
  walletBalance?: number;
  ledgerBalance?: number;
  approvedBy?: string;
  reason?: string;
  createdAt?: string;
  timestamp: string;
  utr?: string;
  utr_number?: string;
  payment_method?: string;
  proof_image_url?: string | null;
}

export interface KycSubmittedPayload {
  tenantId: string;
  userId: string;
  clientCode: string;
  name: string;
  email?: string;
  phone?: string;
  kycStatus: string;
  accountStatus?: string;
  createdAt?: string;
  submittedAt: string;
}

export interface SupportTicketPayload {
  tenantId: string;
  ticketId: string;
  userId: string;
  clientCode?: string;
  subject: string;
  category?: string;
  status: string;
  priority?: string;
  createdAt: string;
  updatedAt: string;
}

export interface MarginBreachPayload extends HierarchyEventScope {
  userId: string;
  usedMargin: number;
  availableMargin: number;
  exposure: number;
  threshold: number;
  detectedAt: string;
}

export interface RiskAlertTriggeredPayload extends HierarchyEventScope {
  tenantId: string;
  userId: string;
  clientId?: string;
  alertType: 'MARGIN_SHORTFALL' | 'ORDER_BLOCKED' | 'MARGIN_BREACH' | 'USER_FROZEN' | 'TRADING_HALTED' | string;
  severity: 'WARNING' | 'CRITICAL';
  reason: string;
  orderId?: string;
  symbol?: string;
  side?: 'BUY' | 'SELL';
  requiredMargin?: number;
  availableMargin?: number;
  usedMargin?: number;
  exposure?: number;
  threshold?: number;
  triggeredAt?: string;
}

export interface ExecutionFailurePayload {
  orderId: string;
  userId: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  quantity: number;
  reason: string;
  failedAt: string;
}

export interface EmergencyControlPayload {
  action: string;
  scope: string;
  targetId?: string;
  reason?: string;
  triggeredAt: string;
}

export interface ReconciliationMismatchPayload {
  tenantId: string;
  mismatchType: string;
  discrepancyDetails: Record<string, any>;
  detectedAt: string;
}
