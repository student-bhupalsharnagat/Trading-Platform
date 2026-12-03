/**
 * Asynchronous Internal Event Dispatcher
 *
 * Coordinates:
 * - Local EventQueue (in-memory buffering, retry backoff, dead-lettering)
 * - CircuitBreaker (fail-fast protection when Central Admin is down)
 * - CentralAdminEventClient (Phase 5B HMAC signed HTTP delivery)
 * - Non-blocking execution (trading never halts or rolls back on delivery failure)
 * - Margin breach state tracking and deduplication
 * - Audit logging with strict credential sanitization
 */

import crypto from 'crypto';
import {
  InternalEvent,
  InternalEventType,
  TradeExecutedPayload,
  ClientRegisteredPayload,
  BrokerAddedPayload,
  ClientActivatedPayload,
  LedgerUpdatedPayload,
  PositionUpdatedPayload,
  WalletUpdatedPayload,
  FundTransactionPayload,
  MarginBreachPayload,
  RiskAlertTriggeredPayload,
  ExecutionFailurePayload,
  EmergencyControlPayload,
  ReconciliationMismatchPayload,
  KycSubmittedPayload,
  SupportTicketPayload,
} from './types.ts';
import { IEventQueue, eventQueue as defaultEventQueue, QueuedEvent } from './EventQueue.ts';
import { CircuitBreaker } from './CircuitBreaker.ts';
import {
  CentralAdminEventClient,
  centralAdminEventClient as defaultClient,
} from './CentralAdminEventClient.ts';
import { auditService } from '../services/auditService.ts';
import { transactionalOutboxService } from '../services/TransactionalOutboxService.ts';
import { tradingWebSocketServer } from '../websocket/WebSocketServer.ts';
import { db } from '../db/database.ts';

export interface DispatcherHealthMetrics {
  queueSize: number;
  pendingEvents: number;
  failedEvents: number;
  deadLetterEvents: number;
  circuitState: string;
  lastSuccessfulDelivery: string | null;
  timestamp: string;
}

export class InternalEventDispatcher {
  private queue: IEventQueue;
  private client: CentralAdminEventClient;
  private circuitBreaker: CircuitBreaker;
  private lastSuccessfulDelivery: string | null = null;
  private drainInterval: NodeJS.Timeout | null = null;

  // Margin breach deduplication tracker: key = tenantId:userId
  private activeMarginBreaches = new Map<
    string,
    {
      usedMargin: number;
      availableMargin: number;
      exposure: number;
      reportedAt: number;
    }
  >();

  constructor(
    queue: IEventQueue = defaultEventQueue,
    client: CentralAdminEventClient = defaultClient,
    circuitBreaker: CircuitBreaker = new CircuitBreaker()
  ) {
    this.queue = queue;
    this.client = client;
    this.circuitBreaker = circuitBreaker;
  }

  public getQueue(): IEventQueue {
    return this.queue;
  }

  public getClient(): CentralAdminEventClient {
    return this.client;
  }

  public getCircuitBreaker(): CircuitBreaker {
    return this.circuitBreaker;
  }

  // Active Server-Sent Events (SSE) subscribers
  private sseClients = new Set<{
    res: any;
    tenantId?: string;
    userId?: string;
    masterId?: string;
    brokerId?: string;
    subBrokerId?: string;
    role?: string;
  }>();

  public registerSseClient(
    res: any,
    filter?: {
      tenantId?: string;
      userId?: string;
      masterId?: string;
      brokerId?: string;
      subBrokerId?: string;
      role?: string;
    }
  ): () => void {
    const client = {
      res,
      tenantId: filter?.tenantId,
      userId: filter?.userId,
      masterId: filter?.masterId,
      brokerId: filter?.brokerId,
      subBrokerId: filter?.subBrokerId,
      role: filter?.role,
    };
    this.sseClients.add(client);
    return () => {
      this.sseClients.delete(client);
    };
  }

  public getSseClientsCount(): number {
    return this.sseClients.size;
  }

  /**
   * Resolves authoritative 4-tier hierarchy links (masterId, brokerId, subBrokerId)
   * for any user, node, trade, fund, ledger, or risk payload.
   */
  public resolveHierarchyContext(entity: any): {
    masterId: string | null;
    brokerId: string | null;
    subBrokerId: string | null;
  } {
    if (!entity || typeof entity !== 'object') {
      return { masterId: null, brokerId: null, subBrokerId: null };
    }

    let masterId: string | null = entity.masterId ?? entity.master_id ?? null;
    let brokerId: string | null = entity.brokerId ?? entity.broker_id ?? null;
    let subBrokerId: string | null = entity.subBrokerId ?? entity.sub_broker_id ?? null;

    const rawRole = String(entity.role || '').toUpperCase();
    if (rawRole === 'MASTER') {
      return {
        masterId: masterId || entity.id || entity.userId || null,
        brokerId: null,
        subBrokerId: null,
      };
    }
    if (rawRole === 'BROKER') {
      return {
        masterId: masterId || entity.parentId || entity.parent_id || null,
        brokerId: brokerId || entity.id || entity.userId || null,
        subBrokerId: null,
      };
    }
    if (rawRole === 'SUB_BROKER') {
      const bId = brokerId || entity.parentId || entity.parent_id || null;
      let mId = masterId;
      if (!mId && bId) {
        const parentBroker = db.findUserById(bId) || db.findUserByUserId(bId);
        if (parentBroker?.parent_id) mId = parentBroker.parent_id;
      }
      return {
        masterId: mId,
        brokerId: bId,
        subBrokerId: subBrokerId || entity.id || entity.userId || null,
      };
    }

    const uid = entity.userId || entity.user_id || entity.tradingUserId || entity.trading_user_id || entity.clientId;
    const user = uid ? (db.findUserByUserId(uid) || db.findUserById(uid)) : null;

    if (user) {
      if (!brokerId && user.broker_id) brokerId = user.broker_id;
      if (!subBrokerId && (user as any).sub_broker_id) subBrokerId = (user as any).sub_broker_id;
      if (!masterId && (user as any).master_id) masterId = (user as any).master_id;

      const hPath = user.hierarchy_path || entity.hierarchyPath || entity.hierarchy_path || '';
      if (hPath && hPath.startsWith('root.')) {
        const parts = hPath.split('.');
        if (!masterId && parts.length >= 2 && parts[1] !== user.user_id) masterId = parts[1];
        if (!brokerId && parts.length >= 3 && parts[2] !== user.user_id) brokerId = parts[2];
        if (!subBrokerId && parts.length >= 4 && parts[3] !== user.user_id) subBrokerId = parts[3];
      }

      if (user.parent_id && (!masterId || !brokerId || !subBrokerId)) {
        const parent = db.findUserById(user.parent_id) || db.findUserByUserId(user.parent_id);
        if (parent) {
          if (parent.role === 'SUB_BROKER') {
            if (!subBrokerId) subBrokerId = parent.id;
            if (parent.parent_id) {
              const broker = db.findUserById(parent.parent_id) || db.findUserByUserId(parent.parent_id);
              if (broker) {
                if (!brokerId) brokerId = broker.id;
                if (!masterId && broker.parent_id) masterId = broker.parent_id;
              }
            }
          } else if (parent.role === 'BROKER') {
            if (!brokerId) brokerId = parent.id;
            if (!masterId && parent.parent_id) masterId = parent.parent_id;
          } else if (parent.role === 'MASTER') {
            if (!masterId) masterId = parent.id;
          }
        }
      }
    }

    if (!masterId && !brokerId && !subBrokerId) {
      masterId = 'master-node-0001';
      brokerId = 'BRK-001';
    }

    return { masterId, brokerId, subBrokerId };
  }

  public broadcastSse(
    event: string,
    payload: any,
    filter?: {
      tenantId?: string;
      userId?: string;
      masterId?: string | null;
      brokerId?: string | null;
      subBrokerId?: string | null;
      privilegedOnly?: boolean;
    }
  ): void {
    const data = JSON.stringify(payload);
    const message = `event: ${event}\ndata: ${data}\n\n`;
    const isPrivilegedRole = (role?: string) =>
      Boolean(role && ['SUPER_ADMIN', 'MASTER', 'BROKER', 'SUB_BROKER'].includes(role.toUpperCase()));

    const eventMasterId = filter?.masterId ?? payload?.masterId ?? null;
    const eventBrokerId = filter?.brokerId ?? payload?.brokerId ?? null;
    const eventSubBrokerId = filter?.subBrokerId ?? payload?.subBrokerId ?? null;

    this.sseClients.forEach((client) => {
      if (filter?.tenantId && client.tenantId && client.tenantId !== filter.tenantId && client.tenantId !== 'global') {
        return;
      }
      if (filter?.privilegedOnly && client.role && !isPrivilegedRole(client.role)) {
        return;
      }
      if (filter?.userId && client.userId && client.userId !== filter.userId && !isPrivilegedRole(client.role)) {
        return;
      }
      if (client.masterId && eventMasterId && client.masterId !== eventMasterId) {
        return;
      }
      if (client.brokerId && eventBrokerId && client.brokerId !== eventBrokerId) {
        return;
      }
      if (client.subBrokerId && eventSubBrokerId && client.subBrokerId !== eventSubBrokerId) {
        return;
      }
      try {
        client.res.write(message);
      } catch {
        this.sseClients.delete(client);
      }
    });
  }

  /**
   * Broadcasts an authoritative hierarchy-tagged dashboard/KPI event over both /ws and SSE.
   */
  public broadcastRealtimeEvent<T extends Record<string, any>>(
    eventType: string,
    tenantId: string,
    payload: T,
    options?: { targetUserId?: string; privilegedOnly?: boolean; skipWs?: boolean }
  ): T & { tenantId: string; masterId: string | null; brokerId: string | null; subBrokerId: string | null } {
    const hierarchy = this.resolveHierarchyContext(payload);
    const enrichedPayload = {
      ...payload,
      tenantId: payload?.tenantId || tenantId,
      masterId: hierarchy.masterId,
      brokerId: hierarchy.brokerId,
      subBrokerId: hierarchy.subBrokerId,
    };

    const isPrivileged = (role: string) => ['SUPER_ADMIN', 'MASTER', 'BROKER', 'SUB_BROKER'].includes(role);
    const targetUserId = options?.targetUserId || enrichedPayload.userId || enrichedPayload.user_id;

    if (!options?.skipWs) {
      const wsFilter = options?.privilegedOnly
        ? (ws: any) => isPrivileged(ws.role)
        : targetUserId
          ? (ws: any) => ws.userId === targetUserId || isPrivileged(ws.role)
          : undefined;

      tradingWebSocketServer.broadcastToTenant(
        enrichedPayload.tenantId,
        eventType,
        enrichedPayload,
        wsFilter,
        false,
        targetUserId ? { targetUserId } : undefined
      );
    }

    this.broadcastSse(eventType, enrichedPayload, {
      tenantId: enrichedPayload.tenantId,
      userId: options?.privilegedOnly ? undefined : targetUserId,
      masterId: hierarchy.masterId,
      brokerId: hierarchy.brokerId,
      subBrokerId: hierarchy.subBrokerId,
      privilegedOnly: options?.privilegedOnly,
    });

    return enrichedPayload;
  }

  public broadcastRealtimeTick(tick: {
    symbol: string;
    ltp: number;
    change: number;
    changePercent: number;
  }): void {
    tradingWebSocketServer.broadcastToAll('market.tick', tick);
    this.broadcastSse('market.tick', tick);
  }

  public broadcastMtmBatch(
    deltas: Array<{
      positionId: string;
      clientId: string;
      symbol: string;
      ltp: number;
      unrealizedPnL: number;
    }>
  ): void {
    const payload = {
      deltas,
      count: deltas.length,
      timestamp: new Date().toISOString(),
    };
    tradingWebSocketServer.broadcastToAll('positions.mtm_batch', payload);
    this.broadcastSse('positions.mtm_batch', payload);
  }

  /**
   * Dispatches an event asynchronously.
   * Enqueues immediately and attempts delivery without blocking caller or failing caller.
   */
  public async dispatch<T = any>(event: InternalEvent<T>): Promise<void> {
    // 1. Enqueue locally first
    this.queue.enqueue(event);

    // 2. Persist to transactional outbox (PostgreSQL) asynchronously
    transactionalOutboxService
      .enqueue({
        eventId: event.eventId,
        tenantId: event.tenantId,
        eventType: event.eventType,
        payload: event.payload,
      })
      .catch((err) => {
        console.warn('[InternalEventDispatcher] Outbox persistence warning:', err);
      });

    // 3. Attempt delivery asynchronously (non-blocking)
    // Run attempt in next tick so caller function returns immediately
    setImmediate(() => {
      this.attemptDelivery(event.eventId).catch((err) => {
        console.error('[InternalEventDispatcher] Unhandled delivery error:', err);
      });
    });
  }

  /**
   * Synchronous-style attempt for a single event (used by background drain or direct test runner).
   * Returns true if delivered or acknowledged, false if failed/queued.
   */
  public async attemptDelivery(eventId: string): Promise<boolean> {
    const item = this.queue.getEvent(eventId);
    if (!item || item.status === 'DEAD_LETTER' || item.status === 'COMPLETED') {
      return false;
    }

    // Check circuit breaker
    if (!this.circuitBreaker.canExecute()) {
      // Circuit is OPEN, skip HTTP attempt and keep in queue
      return false;
    }

    const event: InternalEvent = {
      eventId: item.eventId,
      eventType: item.eventType,
      tenantId: item.tenantId,
      timestamp: item.timestamp,
      version: item.version,
      payload: item.payload,
    };

    try {
      const result = await this.client.sendEvent(event);

      if (result.success || result.data?.alreadyProcessed === true) {
        this.circuitBreaker.recordSuccess();
        this.queue.markSuccess(eventId);
        this.lastSuccessfulDelivery = new Date().toISOString();

        auditService.logEmergencyEvent({
          action: 'EVENT_DELIVERY_SUCCESS',
          source: 'TRADING_PLATFORM_EVENT_DISPATCHER',
          tenantId: event.tenantId,
          reason: `Event ${event.eventType} delivered successfully`,
          result: {
            eventId: event.eventId,
            eventType: event.eventType,
            attempts: item.attempts + 1,
            alreadyProcessed: Boolean(result.data?.alreadyProcessed),
          },
        });

        return true;
      } else {
        this.circuitBreaker.recordFailure();
        const failure = this.queue.markFailure(
          eventId,
          result.error || `HTTP status ${result.statusCode}`
        );

        auditService.logEmergencyEvent({
          action: failure.deadLetter ? 'EVENT_DEAD_LETTER' : 'EVENT_DELIVERY_FAILURE',
          source: 'TRADING_PLATFORM_EVENT_DISPATCHER',
          tenantId: event.tenantId,
          reason: `Event ${event.eventType} delivery failed: ${result.error}`,
          result: {
            eventId: event.eventId,
            eventType: event.eventType,
            attempts: failure.event.attempts,
            maxAttempts: failure.event.maxAttempts,
            deadLetter: failure.deadLetter,
            category: result.code || 'DELIVERY_FAILURE',
          },
        });

        return false;
      }
    } catch (err: any) {
      this.circuitBreaker.recordFailure();
      const failure = this.queue.markFailure(
        eventId,
        err.message || 'Unknown network error'
      );

      auditService.logEmergencyEvent({
        action: failure.deadLetter ? 'EVENT_DEAD_LETTER' : 'EVENT_DELIVERY_FAILURE',
        source: 'TRADING_PLATFORM_EVENT_DISPATCHER',
        tenantId: event.tenantId,
        reason: `Event delivery exception: ${err.message}`,
        result: {
          eventId: event.eventId,
          eventType: event.eventType,
          attempts: failure.event.attempts,
          deadLetter: failure.deadLetter,
          category: 'EXCEPTION',
        },
      });

      return false;
    }
  }

  /**
   * Helper: Dispatches a Trade Executed event.
   * Only authoritative operational details are included; no secrets or tokens.
   */
  public async dispatchTradeExecuted(
    params: TradeExecutedPayload & { tenantId: string },
    options?: { skipWs?: boolean }
  ): Promise<InternalEvent<TradeExecutedPayload>> {
    const tradeId = params.tradeId || params.id || `TRD-${Date.now()}`;
    const qty = Number(params.quantity);
    const price = Number(params.executionPrice);
    const val = Number(params.executionValue ?? params.execution_value ?? params.totalValue ?? (qty * price));
    const executedAt = params.executedAt || params.executed_at || new Date().toISOString();
    const hierarchy = this.resolveHierarchyContext(params);
    const bal = params.balance ?? params.availableBalance ?? params.walletBalance ?? params.ledgerBalance;
    const numBal = bal !== undefined ? Number(bal) : undefined;

    const payload: TradeExecutedPayload = {
      id: tradeId,
      tenantId: params.tenantId,
      masterId: hierarchy.masterId,
      brokerId: hierarchy.brokerId,
      subBrokerId: hierarchy.subBrokerId,
      userId: params.userId,
      user_id: params.user_id || params.userId,
      clientId: params.clientId || params.tradingUserId || params.userId,
      tradingUserId: params.tradingUserId || params.clientId || params.userId,
      clientCode: params.clientCode || (params.userId ? params.userId.toUpperCase() : 'CLIENT'),
      clientName: params.clientName || params.userId || 'Client',
      orderId: params.orderId,
      order_id: params.order_id || params.orderId,
      tradeId,
      symbol: params.symbol,
      instrument_id: params.instrument_id || params.symbol,
      exchange: params.exchange || 'NSE',
      side: params.side,
      quantity: qty,
      qty,
      price,
      executionPrice: price,
      execution_price: price,
      executionValue: val,
      execution_value: val,
      totalValue: val,
      turnover: val,
      fees: Number(params.fees ?? 0),
      commission: Number(params.commission ?? 0),
      realizedPnl: Number(params.realizedPnl ?? params.realized_pnl ?? 0),
      realized_pnl: Number(params.realized_pnl ?? params.realizedPnl ?? 0),
      executedAt,
      executed_at: executedAt,
      balance: numBal,
      availableBalance: numBal,
      walletBalance: numBal,
      ledgerBalance: numBal,
    };

    this.broadcastRealtimeEvent('trade.executed', params.tenantId, payload, {
      targetUserId: params.userId,
      skipWs: options?.skipWs,
    });

    const event: InternalEvent<TradeExecutedPayload> = {
      eventId: `evt-trade-${tradeId}`,
      eventType: 'trade.executed',
      tenantId: params.tenantId,
      timestamp: new Date().toISOString(),
      version: 1,
      payload,
    };

    await this.dispatch(event);
    return event;
  }

  /**
   * Helper: Dispatches a Ledger Updated event over /ws, SSE, and Outbox/S2S
   * so turnover & ledger balance KPIs recalculate in real time.
   */
  public async dispatchLedgerUpdated(
    params: LedgerUpdatedPayload
  ): Promise<InternalEvent<LedgerUpdatedPayload>> {
    const hierarchy = this.resolveHierarchyContext(params);
    const updatedAt = params.updatedAt || new Date().toISOString();
    const entryId = params.entryId || params.transactionId || `LED-${Date.now()}`;
    const bal = params.balance ?? params.availableBalance ?? params.walletBalance ?? params.ledgerBalance ?? (Number.isFinite(Number(params.balanceAfter)) ? Number(params.balanceAfter) : undefined);
    const numBal = bal !== undefined ? Number(bal) : undefined;

    const payload: LedgerUpdatedPayload = {
      ...params,
      entryId,
      tenantId: params.tenantId,
      clientId: params.clientId || params.userId,
      masterId: hierarchy.masterId,
      brokerId: hierarchy.brokerId,
      subBrokerId: hierarchy.subBrokerId,
      amount: Number(params.amount),
      balanceBefore: Number(params.balanceBefore),
      balanceAfter: Number(params.balanceAfter),
      balance: numBal,
      availableBalance: numBal,
      walletBalance: numBal,
      ledgerBalance: numBal,
      updatedAt,
    };

    this.broadcastRealtimeEvent('ledger.updated', params.tenantId, payload, {
      targetUserId: params.userId,
    });

    const event: InternalEvent<LedgerUpdatedPayload> = {
      eventId: `evt-ledger-${entryId}-${Date.now()}`,
      eventType: 'ledger.updated',
      tenantId: params.tenantId,
      timestamp: updatedAt,
      version: 1,
      payload,
    };

    await this.dispatch(event);
    return event;
  }

  /**
   * Helper: Dispatches a Margin Breach event with state tracking & deduplication.
   * If the breach state is unchanged within cooldown window (60s), suppresses duplicate.
   * Also emits risk.alert_triggered over /ws and SSE for dashboard risk KPI updates.
   */
  public async dispatchMarginBreach(params: {
    tenantId: string;
    userId: string;
    usedMargin: number;
    availableMargin: number;
    exposure: number;
    threshold?: number;
    detectedAt?: string;
    force?: boolean;
    orderId?: string;
    symbol?: string;
    side?: 'BUY' | 'SELL';
    requiredMargin?: number;
    reason?: string;
    masterId?: string | null;
    brokerId?: string | null;
    subBrokerId?: string | null;
  }): Promise<InternalEvent<MarginBreachPayload> | null> {
    const dedupKey = `${params.tenantId}:${params.userId}`;
    const existing = this.activeMarginBreaches.get(dedupKey);
    const now = Date.now();

    if (!params.force && existing) {
      const isSameMetrics =
        existing.usedMargin === params.usedMargin &&
        existing.availableMargin === params.availableMargin &&
        existing.exposure === params.exposure;

      const isWithinCooldown = now - existing.reportedAt < 60000; // 60s cooldown

      if (isSameMetrics && isWithinCooldown) {
        // Suppress duplicate event
        return null;
      }
    }

    // Record breach state
    this.activeMarginBreaches.set(dedupKey, {
      usedMargin: params.usedMargin,
      availableMargin: params.availableMargin,
      exposure: params.exposure,
      reportedAt: now,
    });

    const detectedAt = params.detectedAt || new Date().toISOString();
    const hierarchy = this.resolveHierarchyContext(params);

    const breachPayload: MarginBreachPayload = {
      tenantId: params.tenantId,
      masterId: hierarchy.masterId,
      brokerId: hierarchy.brokerId,
      subBrokerId: hierarchy.subBrokerId,
      userId: params.userId,
      usedMargin: params.usedMargin,
      availableMargin: params.availableMargin,
      exposure: params.exposure,
      threshold: params.threshold ?? 0.8,
      detectedAt,
    };

    this.broadcastRealtimeEvent('risk.margin_breach', params.tenantId, breachPayload, {
      targetUserId: params.userId,
    });

    this.broadcastRealtimeEvent(
      'risk.alert_triggered',
      params.tenantId,
      {
        tenantId: params.tenantId,
        userId: params.userId,
        clientId: params.userId,
        alertType: 'MARGIN_SHORTFALL',
        severity: 'CRITICAL',
        reason: params.reason || 'Insufficient margin for order execution',
        orderId: params.orderId,
        symbol: params.symbol,
        side: params.side,
        requiredMargin: params.requiredMargin,
        availableMargin: params.availableMargin,
        usedMargin: params.usedMargin,
        exposure: params.exposure,
        threshold: params.threshold ?? 0.8,
        triggeredAt: detectedAt,
        masterId: hierarchy.masterId,
        brokerId: hierarchy.brokerId,
        subBrokerId: hierarchy.subBrokerId,
      },
      { targetUserId: params.userId }
    );

    const event: InternalEvent<MarginBreachPayload> = {
      eventId: `evt-risk-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
      eventType: 'risk.margin_breach',
      tenantId: params.tenantId,
      timestamp: detectedAt,
      version: 1,
      payload: breachPayload,
    };

    await this.dispatch(event);
    return event;
  }

  /**
   * Helper: Dispatches a Risk Alert Triggered event for margin shortfalls or blocked orders.
   */
  public async dispatchRiskAlertTriggered(
    params: RiskAlertTriggeredPayload
  ): Promise<InternalEvent<RiskAlertTriggeredPayload>> {
    const hierarchy = this.resolveHierarchyContext(params);
    const triggeredAt = params.triggeredAt || new Date().toISOString();

    const payload: RiskAlertTriggeredPayload = {
      ...params,
      tenantId: params.tenantId,
      clientId: params.clientId || params.userId,
      masterId: hierarchy.masterId,
      brokerId: hierarchy.brokerId,
      subBrokerId: hierarchy.subBrokerId,
      triggeredAt,
    };

    this.broadcastRealtimeEvent('risk.alert_triggered', params.tenantId, payload, {
      targetUserId: params.userId,
    });

    const event: InternalEvent<RiskAlertTriggeredPayload> = {
      eventId: `evt-risk-alert-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
      eventType: 'risk.alert_triggered',
      tenantId: params.tenantId,
      timestamp: triggeredAt,
      version: 1,
      payload,
    };

    await this.dispatch(event);
    return event;
  }

  /**
   * Publishes an execution.failure event when an order cannot be processed by the gateway.
   */
  public async publishExecutionFailure(params: {
    tenantId: string;
    orderId: string;
    userId: string;
    symbol: string;
    side: 'BUY' | 'SELL';
    quantity: number;
    reason: string;
    failedAt?: string;
  }): Promise<InternalEvent<ExecutionFailurePayload>> {
    const event: InternalEvent<ExecutionFailurePayload> = {
      eventId: `evt-fail-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
      eventType: 'execution.failure',
      tenantId: params.tenantId,
      timestamp: new Date().toISOString(),
      version: 1,
      payload: {
        orderId: params.orderId,
        userId: params.userId,
        symbol: params.symbol,
        side: params.side,
        quantity: params.quantity,
        reason: params.reason,
        failedAt: params.failedAt || new Date().toISOString(),
      },
    };

    await this.dispatch(event);
    return event;
  }

  /**
   * Publishes an emergency.control_activated event when an emergency action is executed.
   */
  public async publishEmergencyControl(params: {
    tenantId: string;
    action: string;
    scope: string;
    targetId?: string;
    reason?: string;
    triggeredAt?: string;
  }): Promise<InternalEvent<EmergencyControlPayload>> {
    const event: InternalEvent<EmergencyControlPayload> = {
      eventId: `evt-emg-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
      eventType: 'emergency.control_activated',
      tenantId: params.tenantId,
      timestamp: new Date().toISOString(),
      version: 1,
      payload: {
        action: params.action,
        scope: params.scope,
        targetId: params.targetId,
        reason: params.reason,
        triggeredAt: params.triggeredAt || new Date().toISOString(),
      },
    };

    await this.dispatch(event);
    return event;
  }

  /**
   * Publishes a reconciliation.mismatch event when discrepancies are detected.
   */
  public async publishReconciliationMismatch(params: {
    tenantId: string;
    mismatchType: string;
    discrepancyDetails: Record<string, any>;
    detectedAt?: string;
  }): Promise<InternalEvent<ReconciliationMismatchPayload>> {
    const event: InternalEvent<ReconciliationMismatchPayload> = {
      eventId: `evt-recon-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
      eventType: 'reconciliation.mismatch',
      tenantId: params.tenantId,
      timestamp: new Date().toISOString(),
      version: 1,
      payload: {
        tenantId: params.tenantId,
        mismatchType: params.mismatchType,
        discrepancyDetails: params.discrepancyDetails,
        detectedAt: params.detectedAt || new Date().toISOString(),
      },
    };

    await this.dispatch(event);
    return event;
  }

  /**
   * Publishes a client.registered event upon B2C customer registration.
   */
  public async dispatchClientRegistered(
    payload: ClientRegisteredPayload
  ): Promise<InternalEvent<ClientRegisteredPayload>> {
    const hierarchy = this.resolveHierarchyContext(payload);
    const enrichedPayload: ClientRegisteredPayload = {
      ...payload,
      tenantId: payload.tenantId,
      masterId: hierarchy.masterId,
      brokerId: hierarchy.brokerId,
      subBrokerId: hierarchy.subBrokerId,
    };

    this.broadcastRealtimeEvent('client.registered', payload.tenantId, enrichedPayload, {
      targetUserId: payload.userId,
    });

    const event: InternalEvent<ClientRegisteredPayload> = {
      eventId: `evt-client-${payload.userId}-${Date.now()}`,
      eventType: 'client.registered',
      tenantId: payload.tenantId,
      timestamp: new Date().toISOString(),
      version: 1,
      payload: enrichedPayload,
    };

    await this.dispatch(event);
    return event;
  }

  /**
   * Publishes a broker.added event whenever a Master, Broker, or Sub-Broker is created.
   */
  public async dispatchBrokerAdded(
    payload: BrokerAddedPayload
  ): Promise<InternalEvent<BrokerAddedPayload>> {
    const hierarchy = this.resolveHierarchyContext(payload);
    const enrichedPayload: BrokerAddedPayload = {
      ...payload,
      tenantId: payload.tenantId,
      masterId: hierarchy.masterId,
      brokerId: hierarchy.brokerId,
      subBrokerId: hierarchy.subBrokerId,
    };

    this.broadcastRealtimeEvent('broker.added', payload.tenantId, enrichedPayload, {
      privilegedOnly: true,
    });

    const event: InternalEvent<BrokerAddedPayload> = {
      eventId: `evt-broker-${payload.id}-${Date.now()}`,
      eventType: 'broker.added',
      tenantId: payload.tenantId,
      timestamp: new Date().toISOString(),
      version: 1,
      payload: enrichedPayload,
    };

    await this.dispatch(event);
    return event;
  }

  /**
   * Publishes a client.activated event upon OTP verification and account activation.
   */
  public async dispatchClientActivated(
    payload: ClientActivatedPayload,
    customEventId?: string
  ): Promise<InternalEvent<ClientActivatedPayload>> {
    const event: InternalEvent<ClientActivatedPayload> = {
      eventId: customEventId || `evt-act-${payload.tradingUserId || payload.userId}-${Date.now()}`,
      eventType: 'client.activated',
      tenantId: payload.tenantId,
      timestamp: new Date().toISOString(),
      version: 1,
      payload,
    };

    await this.dispatch(event);
    return event;
  }

  /**
   * Publishes a position.updated event when positions change.
   */
  public async dispatchPositionUpdated(
    payload: PositionUpdatedPayload
  ): Promise<InternalEvent<PositionUpdatedPayload>> {
    const hierarchy = this.resolveHierarchyContext(payload);
    const enrichedPayload: PositionUpdatedPayload = {
      ...payload,
      masterId: hierarchy.masterId,
      brokerId: hierarchy.brokerId,
      subBrokerId: hierarchy.subBrokerId,
      qty: payload.qty ?? Number(payload.quantity),
      avgPrice: payload.avgPrice ?? Number(payload.averagePrice),
      ltp: payload.ltp ?? Number(payload.currentPrice),
    };
    const event: InternalEvent<PositionUpdatedPayload> = {
      eventId: `evt-pos-${payload.positionId}-${Date.now()}`,
      eventType: 'position.updated',
      tenantId: payload.tenantId,
      timestamp: new Date().toISOString(),
      version: 1,
      payload: enrichedPayload,
    };

    await this.dispatch(event);
    return event;
  }

  /**
   * Publishes a wallet.updated event when balances/margins change.
   */
  public async dispatchWalletUpdated(
    payload: WalletUpdatedPayload
  ): Promise<InternalEvent<WalletUpdatedPayload>> {
    const enrichedPayload: WalletUpdatedPayload = {
      ...payload,
      balance: payload.balance ?? Number((payload.availableBalance + payload.blockedBalance).toFixed(2)),
      available: payload.available ?? Number(payload.availableBalance),
      blocked: payload.blocked ?? Number(payload.blockedBalance),
    };
    const event: InternalEvent<WalletUpdatedPayload> = {
      eventId: `evt-wallet-${payload.userId}-${Date.now()}`,
      eventType: 'wallet.updated',
      tenantId: payload.tenantId,
      timestamp: new Date().toISOString(),
      version: 1,
      payload: enrichedPayload,
    };

    await this.dispatch(event);
    return event;
  }

  /**
   * Publishes a deposit or withdrawal fund event and broadcasts fund.transaction_updated over /ws & SSE.
   */
  public async dispatchFundTransaction(
    eventType: InternalEventType,
    payload: FundTransactionPayload
  ): Promise<InternalEvent<FundTransactionPayload>> {
    const hierarchy = this.resolveHierarchyContext(payload);
    const bal = payload.balance ?? payload.availableBalance ?? payload.walletBalance ?? payload.ledgerBalance ?? (Number.isFinite(Number(payload.balanceAfter)) ? Number(payload.balanceAfter) : undefined);
    const numBal = bal !== undefined ? Number(bal) : undefined;
    const enrichedPayload: FundTransactionPayload = {
      ...payload,
      id: payload.id || payload.transactionId,
      clientCode: payload.clientCode || payload.userId?.toUpperCase(),
      method: payload.method || payload.paymentMethod || 'BANK_TRANSFER',
      reference: payload.reference || payload.referenceId || payload.transactionId,
      createdAt: payload.createdAt || payload.timestamp,
      masterId: hierarchy.masterId,
      brokerId: hierarchy.brokerId,
      subBrokerId: hierarchy.subBrokerId,
      balance: numBal,
      availableBalance: numBal,
      walletBalance: numBal,
      ledgerBalance: numBal,
    };

    this.broadcastRealtimeEvent('fund.transaction_updated', payload.tenantId, enrichedPayload, {
      targetUserId: payload.userId,
    });

    const event: InternalEvent<FundTransactionPayload> = {
      eventId: `evt-fund-${payload.transactionId}-${Date.now()}`,
      eventType,
      tenantId: payload.tenantId,
      timestamp: new Date().toISOString(),
      version: 1,
      payload: enrichedPayload,
    };

    await this.dispatch(event);

    if (eventType !== 'fund.transaction_updated') {
      const updatedEvent: InternalEvent<FundTransactionPayload> = {
        eventId: `evt-fund-upd-${payload.transactionId}-${Date.now()}`,
        eventType: 'fund.transaction_updated',
        tenantId: payload.tenantId,
        timestamp: new Date().toISOString(),
        version: 1,
        payload: enrichedPayload,
      };
      await this.dispatch(updatedEvent);
    }

    return event;
  }

  /**
   * Publishes a kyc.submitted event upon client KYC verification submission.
   */
  public async dispatchKycSubmitted(
    payload: KycSubmittedPayload
  ): Promise<InternalEvent<KycSubmittedPayload>> {
    const event: InternalEvent<KycSubmittedPayload> = {
      eventId: `evt-kyc-${payload.userId}-${Date.now()}`,
      eventType: 'kyc.submitted',
      tenantId: payload.tenantId,
      timestamp: new Date().toISOString(),
      version: 1,
      payload,
    };

    await this.dispatch(event);
    return event;
  }

  /**
   * Publishes a support.ticket_created event.
   */
  public async dispatchSupportTicketCreated(
    payload: SupportTicketPayload
  ): Promise<InternalEvent<SupportTicketPayload>> {
    const event: InternalEvent<SupportTicketPayload> = {
      eventId: `evt-ticket-${payload.ticketId}-${Date.now()}`,
      eventType: 'support.ticket_created',
      tenantId: payload.tenantId,
      timestamp: new Date().toISOString(),
      version: 1,
      payload,
    };

    await this.dispatch(event);
    return event;
  }

  /**
   * Publishes a support.ticket_updated event.
   */
  public async dispatchSupportTicketUpdated(
    payload: SupportTicketPayload
  ): Promise<InternalEvent<SupportTicketPayload>> {
    const event: InternalEvent<SupportTicketPayload> = {
      eventId: `evt-ticket-upd-${payload.ticketId}-${Date.now()}`,
      eventType: 'support.ticket_updated',
      tenantId: payload.tenantId,
      timestamp: new Date().toISOString(),
      version: 1,
      payload,
    };

    await this.dispatch(event);
    return event;
  }

  /**
   * Resets active margin breach deduplication tracker (for testing).
   */
  public resetMarginBreachTracking(): void {
    this.activeMarginBreaches.clear();
  }

  /**
   * Drains all pending events currently ready in queue.
   */
  public async drainQueue(): Promise<{ attempted: number; succeeded: number }> {
    const pending = this.queue.getPending();
    let succeeded = 0;

    for (const item of pending) {
      const ok = await this.attemptDelivery(item.eventId);
      if (ok) succeeded += 1;
    }

    return { attempted: pending.length, succeeded };
  }

  /**
   * Returns current health and queue metrics.
   */
  public getHealth(): DispatcherHealthMetrics {
    const stats = this.queue.getStats();
    return {
      queueSize: stats.queueSize,
      pendingEvents: stats.pendingEvents,
      failedEvents: stats.failedEvents,
      deadLetterEvents: stats.deadLetterEvents,
      circuitState: this.circuitBreaker.getState(),
      lastSuccessfulDelivery: this.lastSuccessfulDelivery,
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Clears queue and resets circuit breaker state (for testing).
   */
  public reset(): void {
    this.queue.clear();
    this.circuitBreaker.reset();
    this.lastSuccessfulDelivery = null;
    this.activeMarginBreaches.clear();
  }
}

export const internalEventDispatcher = new InternalEventDispatcher();
