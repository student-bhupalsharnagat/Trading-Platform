import { pgDb, DbClient } from '../db/postgres.ts';
import { postgresOrderRepository } from '../repositories/trading/PostgresOrderRepository.ts';
import { postgresTradeRepository } from '../repositories/trading/PostgresTradeRepository.ts';
import { postgresPositionRepository } from '../repositories/trading/PostgresPositionRepository.ts';
import { postgresWalletRepository } from '../repositories/trading/PostgresWalletRepository.ts';
import { postgresOrderEventRepository } from '../repositories/trading/PostgresOrderEventRepository.ts';
import { postgresMarginRepository } from '../repositories/trading/PostgresMarginRepository.ts';
import { postgresClientMappingRepository } from '../repositories/trading/PostgresClientMappingRepository.ts';
import { db } from '../db/database.ts';
import { tradingWebSocketServer } from '../websocket/WebSocketServer.ts';
import { transactionalOutboxService } from './TransactionalOutboxService.ts';
import { internalEventDispatcher } from '../events/InternalEventDispatcher.ts';
import { tenantConfigCache } from '../cache/TenantConfigCache.ts';
import { emergencyStateCache } from '../cache/EmergencyStateCache.ts';
import {
  INSTRUMENTS,
  findInstrument,
  getTenantWallet,
  setTenantWallet,
  getTenantPositions,
  setTenantPositions,
  getTenantOrders,
  addTenantOrder,
  addTenantTrade,
  addTenantLedgerEntry,
  closeSinglePosition,
} from '../trading/tradingStore.ts';
import { postgresLedgerRepository } from '../repositories/trading/PostgresLedgerRepository.ts';
import { jsonLedgerRepository } from '../repositories/JsonLedgerRepository.ts';
import { TradingOrder } from '../repositories/trading/ITradingOrderRepository.ts';
import { TradingTrade } from '../repositories/trading/ITradingTradeRepository.ts';
import { TradingPosition } from '../repositories/trading/ITradingPositionRepository.ts';
import { TradingWallet } from '../repositories/trading/ITradingWalletRepository.ts';
import { executionGateway } from '../gateways/ExecutionGateway.ts';
import { GatewayOrderResult } from '../gateways/types.ts';
import { cleanNumeric } from '../utils/cleanNumeric.ts';
import { authoritativeTradingDataService } from './authoritativeTradingDataService.ts';

export interface PlaceOrderInput {
  tenantId: string;
  userId: string;
  clientOrderId?: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  orderType?: string; // 'MARKET' | 'LIMIT' | 'SL' | 'SL-M'
  product?: string;   // 'INTRADAY' | 'HOLDING'
  lots: number;
  quantity?: number;
  price?: number;
  triggerPrice?: number;
  stopLoss?: number;
  target?: number;
  timeInForce?: string;
}

export interface PlaceOrderResult {
  success: boolean;
  isDuplicate?: boolean;
  order: TradingOrder;
  trade?: TradingTrade;
  position?: TradingPosition;
  wallet: TradingWallet;
  message: string;
}

export class TradingExecutionService {
  /**
   * Transaction-safe order placement and simulated execution lifecycle.
   * Step 1: Validate input and check idempotency (client_order_id)
   * Step 2: Acquire row locks on wallet and position inside a BEGIN ... COMMIT block
   * Step 3: Validate available margin, execute order, update position, update wallet, record event
   * Step 4: Commit database transaction
   * Step 5: Asynchronously dispatch WebSocket notifications and Central Admin webhooks
   */
  public async placeOrder(input: PlaceOrderInput): Promise<PlaceOrderResult> {
    const { tenantId, userId, clientOrderId, symbol, side, lots } = input;

    if (!tenantId) {
      const err = new Error('Tenant context is required for order execution.');
      (err as any).statusCode = 400;
      throw err;
    }

    if (!userId) {
      const err = new Error('User identity is required for order execution.');
      (err as any).statusCode = 401;
      throw err;
    }

    if (!lots || lots <= 0 || !Number.isFinite(lots)) {
      const err = new Error('Order quantity (lots) must be greater than zero.');
      (err as any).statusCode = 400;
      throw err;
    }

    if (input.price !== undefined && (!Number.isFinite(input.price) || input.price <= 0)) {
      const err = new Error('Order price must be a positive number.');
      (err as any).statusCode = 400;
      throw err;
    }

    // Check emergency trading halt in tenant cache
    const emergencyState = emergencyStateCache.get(tenantId);
    const cachedConfig = tenantConfigCache.get(tenantId);
    if (emergencyState.tradingHalted || cachedConfig?.tradingEnabled === false) {
      const reason = 'Trading is temporarily halted by Central Admin emergency control.';
      internalEventDispatcher.dispatchRiskAlertTriggered({
        tenantId,
        userId,
        alertType: 'TRADING_HALTED',
        severity: 'CRITICAL',
        reason,
        symbol,
        side,
      }).catch((e) => console.error('[Event] risk.alert_triggered dispatch error:', e));

      const err = new Error(reason);
      (err as any).statusCode = 403;
      (err as any).code = 'TRADING_HALTED';
      throw err;
    }

    // Check idempotency if clientOrderId is provided
    if (clientOrderId && clientOrderId.trim()) {
      const existing = await postgresOrderRepository.findByClientOrderId(tenantId, userId, clientOrderId.trim());
      if (existing) {
        const wallet = await postgresWalletRepository.getOrCreateWallet(tenantId, userId);
        const positions = await postgresPositionRepository.getPositions(tenantId, userId);
        return {
          success: true,
          isDuplicate: true,
          order: existing,
          wallet,
          message: `Idempotent acknowledgment: Order with client_order_id '${clientOrderId}' was already executed.`,
        };
      }
    }

    // Find instrument and calculate margin
    const inst = findInstrument(symbol) || INSTRUMENTS.find((i) => i.symbol === symbol);
    if (!inst) {
      const err = new Error(`Instrument '${symbol}' not found.`);
      (err as any).statusCode = 404;
      throw err;
    }

    const execPrice = input.price && input.price > 0 ? input.price : inst.lastPrice;
    const lotSize = inst.lotSize || 1;
    const prodUpper = (input.product || '').toUpperCase();
    const isHolding = prodUpper === 'HOLDING' || prodUpper === 'CNC' || prodUpper === 'DELIVERY' || prodUpper === 'NRML';
    const marginPerLot = isHolding
      ? (inst.holding || (inst.lastPrice * lotSize))
      : (inst.intraday || Math.round(inst.lastPrice * lotSize * 0.2));
    const requiredMargin = marginPerLot * lots;
    const qty = lotSize > 1 ? (lots * lotSize) : (input.quantity && input.quantity > 0 ? input.quantity : lots * lotSize);
    const rawOrderType = (input.orderType || 'MARKET').toUpperCase();
    const effectiveOrderType = rawOrderType === 'SL-M' ? 'SL-M' : rawOrderType === 'SL' ? 'SL' : rawOrderType === 'LIMIT' ? 'LIMIT' : 'MARKET';

    // Bug #27: SL-M orders execute immediately when trigger is crossed
    const isSlmTriggered = rawOrderType === 'SL-M' && input.triggerPrice != null &&
      ((side === 'BUY' && inst.lastPrice >= input.triggerPrice) || (side === 'SELL' && inst.lastPrice <= input.triggerPrice));

    const orderId = `ORD-${Math.floor(10000 + Math.random() * 90000)}`;

    // Bug #31: Unfillable IOC limit orders cancel immediately
    const isUnfillableIOC = input.timeInForce === 'IOC' && (
      rawOrderType === 'SL' || rawOrderType === 'SL-M' ||
      (rawOrderType === 'LIMIT' && input.price != null && (
        (side === 'BUY' && input.price < inst.lastPrice) ||
        (side === 'SELL' && input.price > inst.lastPrice)
      ))
    );

    if (isUnfillableIOC) {
      const cancelledOrder = await postgresOrderRepository.create({
        id: orderId,
        tenant_id: tenantId,
        user_id: userId,
        client_order_id: clientOrderId ? clientOrderId.trim() : null,
        instrument_id: inst.symbol,
        side,
        order_type: effectiveOrderType,
        quantity: qty,
        price: execPrice,
        trigger_price: input.triggerPrice != null ? input.triggerPrice : null,
        status: 'CANCELLED',
        broker_order_id: `ioc-cncl-${Date.now()}`,
        normalized_status: 'CANCELLED',
        filled_quantity: 0,
        remaining_quantity: qty,
        average_fill_price: null,
        time_in_force: 'IOC',
      });
      const isPrivileged = (role: string) => ['SUPER_ADMIN', 'MASTER', 'BROKER', 'SUB_BROKER'].includes(role);
      const userFilter = (ws: any) => ws.userId === userId || isPrivileged(ws.role);
      tradingWebSocketServer.broadcastToTenant(tenantId, 'order.cancelled', cancelledOrder, userFilter);
      const wallet = await postgresWalletRepository.getWallet(tenantId, userId);
      return {
        success: false,
        order: cancelledOrder,
        wallet,
        message: `IOC limit order for ${inst.symbol} cancelled immediately as price could not be filled.`,
      };
    }

    const isPendingOrder = !isSlmTriggered && (rawOrderType === 'LIMIT' || rawOrderType === 'SL' || rawOrderType === 'SL-M');

    // Communicate through Execution Gateway
    const gatewayResult = await executionGateway.placeOrder({
      tenantId,
      userId,
      orderId,
      clientOrderId: clientOrderId ? clientOrderId.trim() : undefined,
      symbol: inst.symbol,
      side,
      orderType: isPendingOrder ? effectiveOrderType : 'MARKET',
      quantity: qty,
      price: execPrice,
      timeInForce: input.timeInForce || 'DAY',
    });

    if (isPendingOrder) {
      const pendingResult = await pgDb.transaction(async (client: DbClient) => {
        const wallet = await postgresWalletRepository.lockWalletForUpdate(tenantId, userId, client);
        if (wallet.available_balance < requiredMargin) {
          const reason = `Insufficient margin. Required ₹${requiredMargin.toLocaleString('en-IN')}, available ₹${wallet.available_balance.toLocaleString('en-IN')}.`;
          internalEventDispatcher.dispatchRiskAlertTriggered({
            tenantId,
            userId,
            alertType: 'MARGIN_SHORTFALL',
            severity: 'CRITICAL',
            reason,
            orderId,
            symbol: inst.symbol,
            side,
            requiredMargin,
            availableMargin: wallet.available_balance,
            usedMargin: wallet.used_margin,
            exposure: wallet.used_margin + requiredMargin,
          }).catch((e) => console.error('[Event] risk.alert_triggered dispatch error:', e));

          const err = new Error(reason);
          (err as any).statusCode = 400;
          (err as any).code = 'INSUFFICIENT_MARGIN';
          throw err;
        }

        const newAvailable = Math.max(0, wallet.available_balance - requiredMargin);
        const newBlocked = wallet.blocked_balance + requiredMargin;
        const updatedWallet = await postgresWalletRepository.updateWallet(
          tenantId,
          userId,
          {
            available_balance: newAvailable,
            blocked_balance: newBlocked,
          },
          client
        );

        const newOrder = await postgresOrderRepository.create(
          {
            id: orderId,
            tenant_id: tenantId,
            user_id: userId,
            client_order_id: clientOrderId ? clientOrderId.trim() : null,
            instrument_id: inst.symbol,
            side,
            order_type: effectiveOrderType,
            quantity: qty,
            price: execPrice,
            trigger_price: input.triggerPrice != null ? input.triggerPrice : null,
            status: 'PENDING',
            broker_order_id: gatewayResult.brokerOrderId,
            normalized_status: gatewayResult.status,
            filled_quantity: 0,
            remaining_quantity: qty,
            average_fill_price: null,
            time_in_force: input.timeInForce || 'DAY',
          },
          client
        );

        await postgresOrderEventRepository.recordEvent(
          {
            id: `evt-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
            tenant_id: tenantId,
            order_id: newOrder.id,
            event_type: 'ORDER_CREATED',
            event_payload: { orderId: newOrder.id, userId, status: 'PENDING', price: execPrice, quantity: qty, triggerPrice: input.triggerPrice },
          },
          client
        );

        return { newOrder, updatedWallet };
      });

      // Synchronize in-memory fallback store for pending orders
      try {
        const memWallet = getTenantWallet(tenantId);
        memWallet.availableBalance = pendingResult.updatedWallet.available_balance;
        memWallet.blockedBalance = pendingResult.updatedWallet.blocked_balance;

        const memOrder = {
          id: pendingResult.newOrder.id,
          symbol: pendingResult.newOrder.instrument_id,
          type: pendingResult.newOrder.side as 'BUY' | 'SELL',
          orderType: effectiveOrderType as any,
          product: (input.product as any) || 'INTRADAY',
          lots,
          qty,
          lotSize: inst.lotSize,
          price: pendingResult.newOrder.price,
          status: 'PENDING' as any,
          time: new Date().toTimeString().split(' ')[0],
          date: new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }),
          userId,
          tenantId,
        };
        addTenantOrder(tenantId, memOrder);
        if (tenantId !== 'TNT-001') {
          addTenantOrder('TNT-001', memOrder);
        }
      } catch {
        // Ignore fallback errors
      }

      const isPrivileged = (role: string) => ['SUPER_ADMIN', 'MASTER', 'BROKER', 'SUB_BROKER'].includes(role);
      const userFilter = (ws: any) => ws.userId === userId || isPrivileged(ws.role);
      tradingWebSocketServer.broadcastToTenant(tenantId, 'order.created', pendingResult.newOrder, userFilter);
      tradingWebSocketServer.broadcastToTenant(tenantId, 'wallet.updated', pendingResult.updatedWallet, userFilter);

      authoritativeTradingDataService.clearReadCache(['orders', 'clients', 'snapshot']);

      return {
        success: true,
        order: pendingResult.newOrder,
        wallet: pendingResult.updatedWallet,
        message: `${effectiveOrderType} order for ${lots} lot(s) of ${inst.symbol} placed in PENDING status.`,
      };
    }

    // Database ACID Transaction for Market / Fillable Orders
    const result = await pgDb.transaction(async (client: DbClient) => {
      // 1. Lock wallet row FOR UPDATE
      const wallet = await postgresWalletRepository.lockWalletForUpdate(tenantId, userId, client);

      // 2. Lock and fetch existing position FOR UPDATE
      const existingPos = await postgresPositionRepository.lockPositionForUpdate(
        tenantId,
        userId,
        inst.symbol,
        client
      );

      const posQuantity = existingPos ? existingPos.quantity : 0;
      const isOpposite = existingPos && ((posQuantity > 0 && side === 'SELL') || (posQuantity < 0 && side === 'BUY'));

      let updatedWallet: TradingWallet;
      let updatedPosition: TradingPosition;
      let realizedPnL = 0;

      if (isOpposite && existingPos) {
        // Reducing, closing, or flipping an existing position
        const currentLots = Math.abs(posQuantity) / inst.lotSize;
        const closedLots = Math.min(currentLots, lots);
        const closedQty = closedLots * inst.lotSize;
        const marginReleased = (existingPos.margin_used / currentLots) * closedLots;
        realizedPnL = posQuantity > 0
          ? (execPrice - existingPos.average_price) * closedQty
          : (existingPos.average_price - execPrice) * closedQty;

        const excessLots = Math.max(0, lots - closedLots);
        const excessMargin = excessLots * (requiredMargin / lots);

        if (wallet.available_balance + marginReleased + realizedPnL < excessMargin) {
          const reason = `Insufficient margin for reversed position.`;
          internalEventDispatcher.dispatchRiskAlertTriggered({
            tenantId,
            userId,
            alertType: 'MARGIN_SHORTFALL',
            severity: 'CRITICAL',
            reason,
            orderId,
            symbol: inst.symbol,
            side,
            requiredMargin: excessMargin,
            availableMargin: wallet.available_balance + marginReleased + realizedPnL,
            usedMargin: wallet.used_margin,
            exposure: wallet.used_margin + excessMargin,
          }).catch((e) => console.error('[Event] risk.alert_triggered dispatch error:', e));

          const err = new Error(reason);
          (err as any).statusCode = 400;
          (err as any).code = 'INSUFFICIENT_MARGIN';
          throw err;
        }

        const newAvailable = Number((wallet.available_balance + marginReleased + realizedPnL - excessMargin).toFixed(2));
        const newUsedMargin = Number(Math.max(0, wallet.used_margin - marginReleased + excessMargin).toFixed(2));
        const newRealized = Number((wallet.realized_pnl + realizedPnL).toFixed(2));

        updatedWallet = await postgresWalletRepository.updateWallet(
          tenantId,
          userId,
          {
            available_balance: newAvailable,
            used_margin: newUsedMargin,
            realized_pnl: newRealized,
          },
          client
        );

        if (currentLots <= lots) {
          if (excessLots === 0) {
            await postgresPositionRepository.deletePosition(tenantId, existingPos.id, client);
            updatedPosition = {
              ...existingPos,
              quantity: 0,
              margin_used: 0,
              realized_pnl: Number((existingPos.realized_pnl + realizedPnL).toFixed(2)),
            };
          } else {
            const flippedQty = side === 'BUY' ? excessLots * inst.lotSize : -(excessLots * inst.lotSize);
            updatedPosition = await postgresPositionRepository.upsertPosition(
              {
                id: existingPos.id,
                tenant_id: tenantId,
                user_id: userId,
                instrument_id: inst.symbol,
                quantity: flippedQty,
                average_price: execPrice,
                realized_pnl: Number((existingPos.realized_pnl + realizedPnL).toFixed(2)),
                unrealized_pnl: 0,
                margin_used: excessMargin,
              },
              client
            );
          }
        } else {
          const remainingLots = currentLots - closedLots;
          const remainingQty = (posQuantity > 0 ? 1 : -1) * (remainingLots * inst.lotSize);
          const remainingMargin = Math.max(0, existingPos.margin_used - marginReleased);

          updatedPosition = await postgresPositionRepository.upsertPosition(
            {
              id: existingPos.id,
              tenant_id: tenantId,
              user_id: userId,
              instrument_id: inst.symbol,
              quantity: remainingQty,
              average_price: existingPos.average_price,
              realized_pnl: Number((existingPos.realized_pnl + realizedPnL).toFixed(2)),
              unrealized_pnl: 0,
              margin_used: remainingMargin,
            },
            client
          );
        }
      } else {
        // Opening or adding to position
        if (wallet.available_balance < requiredMargin) {
          const reason = `Insufficient margin. Required ₹${requiredMargin.toLocaleString('en-IN')}, available ₹${wallet.available_balance.toLocaleString('en-IN')}.`;
          internalEventDispatcher.dispatchMarginBreach({
            tenantId,
            userId,
            usedMargin: wallet.used_margin,
            availableMargin: wallet.available_balance,
            exposure: wallet.used_margin + requiredMargin,
            threshold: 1.0,
            orderId,
            symbol: inst.symbol,
            side,
            requiredMargin,
            reason,
          }).catch((e) => console.error('[Event] Margin breach dispatch error:', e));

          const err = new Error(reason);
          (err as any).statusCode = 400;
          (err as any).code = 'INSUFFICIENT_MARGIN';
          throw err;
        }

        const newAvailable = Math.max(0, wallet.available_balance - requiredMargin);
        const newUsedMargin = wallet.used_margin + requiredMargin;
        updatedWallet = await postgresWalletRepository.updateWallet(
          tenantId,
          userId,
          {
            available_balance: newAvailable,
            used_margin: newUsedMargin,
          },
          client
        );

        if (existingPos) {
          const totalQty = posQuantity + (side === 'BUY' ? qty : -qty);
          const totalCost = Math.abs(posQuantity) * existingPos.average_price + qty * execPrice;
          const newAvgPrice = Number((totalCost / Math.abs(totalQty)).toFixed(2));
          const newMargin = existingPos.margin_used + requiredMargin;

          updatedPosition = await postgresPositionRepository.upsertPosition(
            {
              id: existingPos.id,
              tenant_id: tenantId,
              user_id: userId,
              instrument_id: inst.symbol,
              quantity: totalQty,
              average_price: newAvgPrice,
              realized_pnl: existingPos.realized_pnl,
              unrealized_pnl: 0,
              margin_used: newMargin,
            },
            client
          );
        } else {
          const posId = `POS-${Math.floor(1000 + Math.random() * 9000)}`;
          const signedQty = side === 'BUY' ? qty : -qty;

          updatedPosition = await postgresPositionRepository.upsertPosition(
            {
              id: posId,
              tenant_id: tenantId,
              user_id: userId,
              instrument_id: inst.symbol,
              quantity: signedQty,
              average_price: execPrice,
              realized_pnl: 0,
              unrealized_pnl: 0,
              margin_used: requiredMargin,
            },
            client
          );
        }
      }

      // 3. Create order record
      const newOrder = await postgresOrderRepository.create(
        {
          id: orderId,
          tenant_id: tenantId,
          user_id: userId,
          client_order_id: clientOrderId ? clientOrderId.trim() : null,
          instrument_id: inst.symbol,
          side,
          order_type: input.orderType || 'MARKET',
          quantity: qty,
          price: execPrice,
          trigger_price: null,
          status: 'EXECUTED',
          broker_order_id: gatewayResult.brokerOrderId,
          normalized_status: gatewayResult.status,
          filled_quantity: qty,
          remaining_quantity: 0,
          average_fill_price: execPrice,
          time_in_force: input.timeInForce || 'DAY',
        },
        client
      );

      // 4. Create trade execution record
      const tradeId = `TRD-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
      const executionValue = qty * execPrice;
      const newTrade = await postgresTradeRepository.create(
        {
          id: tradeId,
          tenant_id: tenantId,
          order_id: newOrder.id,
          user_id: userId,
          instrument_id: inst.symbol,
          side,
          quantity: qty,
          execution_price: execPrice,
          execution_value: executionValue,
          realized_pnl: realizedPnL,
          executed_at: new Date().toISOString(),
        },
        client
      );

      // 5. Create immutable ledger entry for realized PnL if any
      if (realizedPnL !== 0) {
        await postgresLedgerRepository.createEntry(
          {
            tenant_id: tenantId,
            user_id: userId,
            transaction_id: newTrade.id,
            type: realizedPnL >= 0 ? 'CREDIT' : 'DEBIT',
            category: 'TRADE_PNL',
            amount: Math.abs(realizedPnL),
            balance_before: wallet.available_balance,
            balance_after: updatedWallet.available_balance,
            reference: `Trade PnL for ${inst.symbol}`,
            created_by: 'SYSTEM',
          },
          client
        );
      }

      // 6. Record order event
      await postgresOrderEventRepository.recordEvent(
        {
          id: `evt-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
          tenant_id: tenantId,
          order_id: newOrder.id,
          event_type: 'ORDER_FILLED',
          event_payload: {
            orderId: newOrder.id,
            tradeId: newTrade.id,
            symbol: inst.symbol,
            side,
            quantity: qty,
            price: execPrice,
            requiredMargin,
            remainingAvailable: updatedWallet.available_balance,
          },
        },
        client
      );

      // 7. Record margin snapshot
      await postgresMarginRepository.recordSnapshot(
        {
          id: `ms-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
          tenant_id: tenantId,
          user_id: userId,
          equity: updatedWallet.available_balance + updatedWallet.used_margin,
          available_margin: updatedWallet.available_balance,
          used_margin: updatedWallet.used_margin,
          margin_level: updatedWallet.used_margin > 0 ? (updatedWallet.available_balance / updatedWallet.used_margin) * 100 : 999,
          unrealized_pnl: 0,
        },
        client
      );

      // 8. Transactional Outbox: Persist outbound event atomically in the same ACID transaction
      const clientMapping = await postgresClientMappingRepository.findByTradingUserId(tenantId, userId, client);
      const userRecord = db.findUserByUserId(userId) || db.findUserById(userId);
      const cmRow = await client
        .query(`SELECT master_id, broker_id, sub_broker_id FROM client_mappings WHERE LOWER(user_id) = LOWER($1) LIMIT 1;`, [userId])
        .then((r) => r.rows?.[0])
        .catch(() => null);
      const clientCode = clientMapping?.external_client_code || userRecord?.user_id.toUpperCase() || userId.toUpperCase();
      const clientName = userRecord?.full_name || userId;
      const hierarchy = internalEventDispatcher.resolveHierarchyContext({
        userId,
        masterId: cmRow?.master_id ?? userRecord?.master_id,
        brokerId: cmRow?.broker_id ?? userRecord?.broker_id,
        subBrokerId: cmRow?.sub_broker_id ?? userRecord?.sub_broker_id,
      });

      const tradePayload = {
        id: newTrade.id,
        tenantId,
        masterId: hierarchy.masterId,
        brokerId: hierarchy.brokerId,
        subBrokerId: hierarchy.subBrokerId,
        userId,
        user_id: userId,
        clientId: userId,
        tradingUserId: userId,
        clientCode,
        clientName,
        orderId: newOrder.id,
        order_id: newOrder.id,
        tradeId: newTrade.id,
        symbol: inst.symbol,
        instrument_id: inst.symbol,
        exchange: (inst as any).exchange || 'NSE',
        side: newOrder.side,
        quantity: Math.abs(cleanNumeric(newOrder.quantity)),
        qty: Math.abs(cleanNumeric(newOrder.quantity)),
        price: cleanNumeric(newOrder.price),
        executionPrice: cleanNumeric(newOrder.price),
        execution_price: cleanNumeric(newOrder.price),
        ltp: cleanNumeric(newOrder.price),
        currentPrice: cleanNumeric(newOrder.price),
        current_price: cleanNumeric(newOrder.price),
        executionValue: cleanNumeric(executionValue),
        execution_value: cleanNumeric(executionValue),
        totalValue: cleanNumeric(executionValue),
        turnover: cleanNumeric(executionValue),
        fees: Number((executionValue * 0.0003).toFixed(2)),
        commission: cleanNumeric((inst as any).commission || 0),
        realizedPnl: cleanNumeric(newTrade.realized_pnl || 0),
        realized_pnl: cleanNumeric(newTrade.realized_pnl || 0),
        executedAt: newTrade.executed_at,
        executed_at: newTrade.executed_at,
        balance: cleanNumeric(updatedWallet.available_balance),
        availableBalance: cleanNumeric(updatedWallet.available_balance),
        walletBalance: cleanNumeric(updatedWallet.available_balance),
        ledgerBalance: cleanNumeric(updatedWallet.available_balance),
      };

      await transactionalOutboxService.enqueue(
        {
          eventId: `evt-trade-${newTrade.id}`,
          tenantId,
          eventType: 'trade.executed',
          payload: tradePayload,
        },
        client
      );

      const posQty = cleanNumeric(updatedPosition.quantity);
      const absPosQty = Math.abs(posQty);
      const posAvg = cleanNumeric(updatedPosition.average_price);
      const posLtp = cleanNumeric(execPrice);
      const posSide = newOrder.side || (posQty >= 0 ? 'BUY' : 'SELL');
      const posUnrealized = posSide === 'BUY'
        ? (posLtp - posAvg) * absPosQty
        : (posAvg - posLtp) * absPosQty;
      const posRealized = cleanNumeric(updatedPosition.realized_pnl);
      const posMargin = cleanNumeric(updatedPosition.margin_used);

      const positionPayload = {
        tenantId,
        userId,
        clientId: userId,
        tradingUserId: userId,
        masterId: hierarchy.masterId,
        brokerId: hierarchy.brokerId,
        subBrokerId: hierarchy.subBrokerId,
        positionId: updatedPosition.id,
        symbol: inst.symbol,
        instrumentId: inst.id,
        quantity: absPosQty,
        qty: absPosQty,
        rawQuantity: posQty,
        side: posSide,
        type: posSide,
        averagePrice: posAvg,
        avgPrice: posAvg,
        average_price: posAvg,
        buyPrice: posAvg,
        currentPrice: posLtp,
        current_price: posLtp,
        ltp: posLtp,
        realizedPnl: posRealized,
        realized_pnl: posRealized,
        unrealizedPnl: posUnrealized,
        unrealized_pnl: posUnrealized,
        pnl: posUnrealized,
        marginUsed: posMargin,
        usedMargin: posMargin,
        margin: posMargin,
        margin_used: posMargin,
        status: updatedPosition.quantity === 0 ? ('CLOSED' as const) : ('OPEN' as const),
        updatedAt: new Date().toISOString(),
      };

      await transactionalOutboxService.enqueue(
        {
          eventId: `evt-pos-${updatedPosition.id}-${Date.now()}`,
          tenantId,
          eventType: 'position.updated',
          payload: positionPayload,
        },
        client
      );

      const walletPayload = {
        tenantId,
        userId,
        clientId: userId,
        tradingUserId: userId,
        balance: Number((updatedWallet.available_balance + (updatedWallet.blocked_balance || 0)).toFixed(2)),
        available: Number(updatedWallet.available_balance),
        availableBalance: Number(updatedWallet.available_balance),
        blocked: Number(updatedWallet.blocked_balance || 0),
        blockedBalance: Number(updatedWallet.blocked_balance || 0),
        usedMargin: Number(updatedWallet.used_margin),
        realizedPnl: Number(updatedWallet.realized_pnl || 0),
        equity: Number((updatedWallet.available_balance + updatedWallet.used_margin).toFixed(2)),
        updatedAt: new Date().toISOString(),
      };

      await transactionalOutboxService.enqueue(
        {
          eventId: `evt-wallet-${userId}-${Date.now()}`,
          tenantId,
          eventType: 'wallet.updated',
          payload: walletPayload,
        },
        client
      );

      const ledgerPayload = {
        tenantId,
        entryId: `ledger-${newTrade.id}`,
        transactionId: newTrade.id,
        userId,
        clientId: userId,
        type: (realizedPnL !== 0 ? (realizedPnL >= 0 ? 'CREDIT' : 'DEBIT') : 'DEBIT') as 'CREDIT' | 'DEBIT',
        category: realizedPnL !== 0 ? 'TRADE_PNL' : 'TRADE_MARGIN',
        amount: realizedPnL !== 0 ? Math.abs(realizedPnL) : requiredMargin,
        balanceBefore: wallet.available_balance,
        balanceAfter: updatedWallet.available_balance,
        balance: cleanNumeric(updatedWallet.available_balance),
        availableBalance: cleanNumeric(updatedWallet.available_balance),
        walletBalance: cleanNumeric(updatedWallet.available_balance),
        ledgerBalance: cleanNumeric(updatedWallet.available_balance),
        reference: realizedPnL !== 0 ? `Trade PnL for ${inst.symbol}` : `Trade execution margin for ${inst.symbol}`,
        createdBy: 'SYSTEM',
        masterId: hierarchy.masterId,
        brokerId: hierarchy.brokerId,
        subBrokerId: hierarchy.subBrokerId,
        updatedAt: new Date().toISOString(),
      };

      await transactionalOutboxService.enqueue(
        {
          eventId: `evt-ledger-${newTrade.id}`,
          tenantId,
          eventType: 'ledger.updated',
          payload: ledgerPayload,
        },
        client
      );

      return {
        newOrder,
        newTrade,
        updatedPosition,
        updatedWallet,
        tradePayload,
        positionPayload,
        walletPayload,
        ledgerPayload,
      };
    });

    // Transaction committed successfully! Now perform post-commit asynchronous side-effects.

    // Synchronize in-memory fallback store for legacy simulation compatibility
    try {
      const memWallet = getTenantWallet(tenantId);
      memWallet.availableBalance = result.updatedWallet.available_balance;
      memWallet.usedMargin = result.updatedWallet.used_margin;
      memWallet.totalPnL = result.updatedWallet.realized_pnl;

      const memOrder = {
        id: result.newOrder.id,
        symbol: result.newOrder.instrument_id,
        type: result.newOrder.side as 'BUY' | 'SELL',
        orderType: result.newOrder.order_type as any,
        product: (input.product as any) || 'INTRADAY',
        lots,
        qty,
        lotSize: inst.lotSize,
        price: result.newOrder.price,
        status: 'EXECUTED' as any,
        time: new Date().toTimeString().split(' ')[0],
        date: new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }),
        userId,
        tenantId,
      };
      addTenantOrder(tenantId, memOrder);
      if (tenantId !== 'TNT-001') {
        addTenantOrder('TNT-001', memOrder);
      }

      // Synchronize in-memory trade
      if (result.newTrade) {
        addTenantTrade(tenantId, result.newTrade);
        if (tenantId !== 'TNT-001') {
          addTenantTrade('TNT-001', result.newTrade);
        }
      }

      // Synchronize in-memory ledger entry for realized PnL
      if (result.newTrade?.realized_pnl && Number(result.newTrade.realized_pnl) !== 0) {
        const pnlNum = Number(result.newTrade.realized_pnl);
        const ledgerItem: any = {
          id: `ledger-${result.newTrade.id}`,
          tenant_id: tenantId,
          user_id: userId,
          transaction_id: result.newTrade.id,
          type: (pnlNum >= 0 ? 'CREDIT' : 'DEBIT') as 'CREDIT' | 'DEBIT',
          category: 'TRADE_PNL',
          amount: Math.abs(pnlNum),
          balance_before: result.updatedWallet.available_balance - pnlNum,
          balance_after: result.updatedWallet.available_balance,
          reference: `Trade PnL for ${inst.symbol}`,
          created_by: 'SYSTEM',
        };
        addTenantLedgerEntry(tenantId, ledgerItem);
        jsonLedgerRepository.createEntry(ledgerItem).catch(() => {});
      }

      // Synchronize in-memory positions list
      const memPositions = getTenantPositions(tenantId);
      const existingPosIdx = memPositions.findIndex((p) => p.symbol === inst.symbol);

      if (result.updatedPosition) {
        if (result.updatedPosition.quantity === 0) {
          // Position squared off
          if (existingPosIdx !== -1) {
            memPositions.splice(existingPosIdx, 1);
          }
        } else {
          const posType: 'BUY' | 'SELL' = result.updatedPosition.quantity >= 0 ? 'BUY' : 'SELL';
          const posQty = Math.abs(result.updatedPosition.quantity);
          const lotSize = inst.lotSize || 1;
          const posLots = Math.max(1, Math.round(posQty / lotSize));
          const avgPrice = Number(result.updatedPosition.average_price);
          const ltp = inst.lastPrice;
          const pnl = posType === 'BUY'
            ? (ltp - avgPrice) * posQty
            : (avgPrice - ltp) * posQty;
          const pnlPercent = (avgPrice * posQty) > 0
            ? Number(((pnl / (avgPrice * posQty)) * 100).toFixed(2))
            : 0;

          const updatedPosItem = {
            id: result.updatedPosition.id || `POS-${Date.now()}`,
            symbol: inst.symbol,
            category: inst.category,
            type: posType,
            product: (input.product as any) || 'INTRADAY',
            qty: posQty,
            lots: posLots,
            lotSize,
            avgPrice,
            ltp,
            pnl: Number(pnl.toFixed(2)),
            pnlPercent,
            timestamp: new Date().toISOString(),
            userId,
            tenantId,
          };

          if (existingPosIdx !== -1) {
            memPositions[existingPosIdx] = updatedPosItem;
          } else {
            memPositions.unshift(updatedPosItem);
          }
        }
      }
    } catch {
      // Ignore memory sync issues
    }

    // Broadcast Real-time WebSocket events strictly within tenant scope and user-isolation via Redis Pub/Sub
    try {
      const isPrivileged = (role: string) => ['SUPER_ADMIN', 'MASTER', 'BROKER', 'SUB_BROKER'].includes(role);
      const userFilter = (ws: any) => ws.userId === userId || isPrivileged(ws.role);
      const target = { targetUserId: userId };
      tradingWebSocketServer.broadcastToTenant(tenantId, 'order.created', result.newOrder, userFilter, false, target);

      const normalizedPositionPayload = {
        ...result.updatedPosition,
        ...result.positionPayload,
        symbol: inst.symbol,
        instrument_id: inst.symbol,
        qty: Math.abs(Number(result.updatedPosition.quantity)),
        quantity: Number(result.updatedPosition.quantity),
        avgPrice: Number(result.updatedPosition.average_price),
        average_price: Number(result.updatedPosition.average_price),
        type: Number(result.updatedPosition.quantity) >= 0 ? 'BUY' : 'SELL',
        product: input.product || 'INTRADAY',
        ltp: execPrice,
      };
      tradingWebSocketServer.broadcastToTenant(tenantId, 'position.updated', normalizedPositionPayload, userFilter, false, target);

      const normalizedWalletPayload = {
        ...result.updatedWallet,
        availableBalance: Number(result.updatedWallet.available_balance),
        available_balance: Number(result.updatedWallet.available_balance),
        usedMargin: Number(result.updatedWallet.used_margin),
        used_margin: Number(result.updatedWallet.used_margin),
        totalPnL: Number(result.updatedWallet.realized_pnl),
        todayPnL: Number(result.updatedWallet.realized_pnl),
      };
      tradingWebSocketServer.broadcastToTenant(tenantId, 'wallet.updated', normalizedWalletPayload, userFilter, false, target);
    } catch (wsErr) {
      console.error('[WebSocket] Broadcast error:', wsErr);
    }

    // Dispatch events to Central Admin + real-time /ws & SSE asynchronously (non-blocking)
    internalEventDispatcher.dispatchTradeExecuted(result.tradePayload).catch((e) =>
      console.error('[Event] trade.executed dispatch error:', e)
    );

    internalEventDispatcher.dispatchLedgerUpdated(result.ledgerPayload).catch((e) =>
      console.error('[Event] ledger.updated dispatch error:', e)
    );

    internalEventDispatcher.dispatchPositionUpdated(result.positionPayload).catch((e) =>
      console.error('[Event] position.updated dispatch error:', e)
    );

    internalEventDispatcher.dispatchWalletUpdated(result.walletPayload).catch((e) =>
      console.error('[Event] wallet.updated dispatch error:', e)
    );

    // Bug #03: Create GTT OCO bracket stop-loss and target child orders upon primary buy execution
    if (result.newOrder && side === 'BUY') {
      const isPrivileged = (role: string) => ['SUPER_ADMIN', 'MASTER', 'BROKER', 'SUB_BROKER'].includes(role);
      const userFilter = (ws: any) => ws.userId === userId || isPrivileged(ws.role);
      if (input.stopLoss && input.stopLoss > 0) {
        try {
          const slChild = await postgresOrderRepository.create({
            id: `ORD-SL-${Math.floor(10000 + Math.random() * 90000)}`,
            tenant_id: tenantId,
            user_id: userId,
            client_order_id: `gtt-sl-${result.newOrder.id}`,
            instrument_id: inst.symbol,
            side: 'SELL',
            order_type: 'SL-M',
            quantity: qty,
            price: input.stopLoss,
            trigger_price: input.stopLoss,
            status: 'PENDING',
            broker_order_id: `gtt-sl-${Date.now()}`,
            normalized_status: 'NEW',
            filled_quantity: 0,
            remaining_quantity: qty,
            average_fill_price: null,
            time_in_force: 'GTC',
          });
          tradingWebSocketServer.broadcastToTenant(tenantId, 'order.created', slChild, userFilter);
        } catch (e) {
          console.error('[GTT] Failed to create stop-loss child order:', e);
        }
      }
      if (input.target && input.target > 0) {
        try {
          const tgtChild = await postgresOrderRepository.create({
            id: `ORD-TGT-${Math.floor(10000 + Math.random() * 90000)}`,
            tenant_id: tenantId,
            user_id: userId,
            client_order_id: `gtt-tgt-${result.newOrder.id}`,
            instrument_id: inst.symbol,
            side: 'SELL',
            order_type: 'LIMIT',
            quantity: qty,
            price: input.target,
            trigger_price: null,
            status: 'PENDING',
            broker_order_id: `gtt-tgt-${Date.now()}`,
            normalized_status: 'NEW',
            filled_quantity: 0,
            remaining_quantity: qty,
            average_fill_price: null,
            time_in_force: 'GTC',
          });
          tradingWebSocketServer.broadcastToTenant(tenantId, 'order.created', tgtChild, userFilter);
        } catch (e) {
          console.error('[GTT] Failed to create target child order:', e);
        }
      }
    }

    authoritativeTradingDataService.clearReadCache(['orders', 'trades', 'positions', 'clients', 'snapshot']);

    return {
      success: true,
      order: result.newOrder,
      trade: result.newTrade,
      position: result.updatedPosition,
      wallet: result.updatedWallet,
      message: `${side} order for ${lots} lot(s) of ${inst.symbol} executed successfully!`,
    };
  }

  /**
   * Closes a position inside a PostgreSQL ACID transaction.
   */
  public async closePosition(
    tenantId: string,
    userId: string,
    positionId: string,
    exitPriceOverride?: number
  ): Promise<{ success: boolean; position: TradingPosition; wallet: TradingWallet; message: string }> {
    const result = await pgDb.transaction(async (client: DbClient) => {
      // Lock wallet
      const wallet = await postgresWalletRepository.lockWalletForUpdate(tenantId, userId, client);

      // Find position
      const positions = await postgresPositionRepository.getPositions(tenantId, userId, client);
      const pos = positions.find((p) => p.id === positionId || p.instrument_id === positionId);

      if (!pos) {
        const err = new Error(`Position '${positionId}' not found.`);
        (err as any).statusCode = 404;
        throw err;
      }

      const inst = findInstrument(pos.instrument_id);
      const releasedMargin = Number(pos.margin_used) || (inst?.intraday || 30000);
      const posQty = Number(pos.quantity);
      const entryAvg = Number(pos.average_price);
      let exitPrice = exitPriceOverride !== undefined
        ? Number(exitPriceOverride)
        : (inst?.lastPrice ? Number(inst.lastPrice) : entryAvg);

      // Guard against unscaled/mismatched mock instrument prices (>1.5x or <0.67x deviation from entryAvg beyond exchange circuit limits)
      // Bug #17: Exempt options from circuit breaker ratio clamp so market exits calculate realized PnL using current option LTP
      const isOption = inst?.category === 'OPTIONS' || /-(?:CE|PE)$/i.test(pos.instrument_id) || /\s(?:CE|PE)$/i.test(pos.instrument_id);
      if (!isOption && exitPriceOverride === undefined && inst?.lastPrice && entryAvg > 0) {
        const ratio = Number(inst.lastPrice) / entryAvg;
        if (ratio < 0.67 || ratio > 1.5) {
          exitPrice = entryAvg;
        }
      }

      // QA-037: calculate trade exit PnL for current closing quantity
      const tradeExitPnL = posQty > 0
        ? (exitPrice - entryAvg) * Math.abs(posQty)
        : (entryAvg - exitPrice) * Math.abs(posQty);
      const totalRealizedPnL = Number(((pos.realized_pnl || 0) + tradeExitPnL).toFixed(2));

      // Credit wallet: release blocked margin and permanently add/deduct tradeExitPnL (avoid double-crediting pos.realized_pnl)
      const newAvailable = Number((wallet.available_balance + releasedMargin + tradeExitPnL).toFixed(2));
      const calculatedUsed = Math.max(0, Number((wallet.used_margin - releasedMargin).toFixed(2)));
      const newUsed = calculatedUsed < 0.05 ? 0 : calculatedUsed;
      const newRealized = Number((wallet.realized_pnl + tradeExitPnL).toFixed(2));

      // Delete position
      await postgresPositionRepository.deletePosition(tenantId, pos.id, client);
      const remainingPositions = await postgresPositionRepository.getPositions(tenantId, userId, client);
      const finalUsed = (!remainingPositions || remainingPositions.length === 0) ? 0 : newUsed;

      const updatedWallet = await postgresWalletRepository.updateWallet(
        tenantId,
        userId,
        {
          available_balance: newAvailable,
          used_margin: finalUsed,
          realized_pnl: newRealized,
        },
        client
      );

      const closeUserRecord = db.findUserByUserId(userId) || db.findUserById(userId);
      const closeCmRow = await client
        .query(`SELECT master_id, broker_id, sub_broker_id FROM client_mappings WHERE LOWER(user_id) = LOWER($1) LIMIT 1;`, [userId])
        .then((r) => r.rows?.[0])
        .catch(() => null);
      const closeHierarchy = internalEventDispatcher.resolveHierarchyContext({
        userId,
        masterId: closeCmRow?.master_id ?? closeUserRecord?.master_id,
        brokerId: closeCmRow?.broker_id ?? closeUserRecord?.broker_id,
        subBrokerId: closeCmRow?.sub_broker_id ?? closeUserRecord?.sub_broker_id,
      });

      const closedPositionPayload = {
        tenantId,
        userId,
        clientId: userId,
        tradingUserId: userId,
        masterId: closeHierarchy.masterId,
        brokerId: closeHierarchy.brokerId,
        subBrokerId: closeHierarchy.subBrokerId,
        positionId: pos.id,
        symbol: pos.instrument_id,
        quantity: 0,
        averagePrice: Number(pos.average_price),
        buyPrice: Number(pos.average_price),
        currentPrice: Number(exitPrice),
        realizedPnl: Number(totalRealizedPnL),
        unrealizedPnl: 0,
        marginUsed: 0,
        status: 'CLOSED' as const,
        updatedAt: new Date().toISOString(),
      };

      await transactionalOutboxService.enqueue(
        {
          eventId: `evt-pos-close-${pos.id}-${Date.now()}`,
          tenantId,
          eventType: 'position.updated',
          payload: closedPositionPayload,
        },
        client
      );

      const walletPayload = {
        tenantId,
        userId,
        clientId: userId,
        tradingUserId: userId,
        availableBalance: Number(updatedWallet.available_balance),
        usedMargin: Number(updatedWallet.used_margin),
        blockedBalance: Number(updatedWallet.blocked_balance || 0),
        realizedPnl: Number(updatedWallet.realized_pnl || 0),
        equity: Number((updatedWallet.available_balance + updatedWallet.used_margin).toFixed(2)),
        updatedAt: new Date().toISOString(),
      };

      await transactionalOutboxService.enqueue(
        {
          eventId: `evt-wallet-close-${userId}-${Date.now()}`,
          tenantId,
          eventType: 'wallet.updated',
          payload: walletPayload,
        },
        client
      );

      // Create square-off order and trade records
      const soOrderId = `ORD-SO-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
      const soSide = (pos.quantity > 0 ? 'SELL' : 'BUY') as 'BUY' | 'SELL';
      const soQty = Math.abs(pos.quantity);
      const soPrice = exitPrice;

      const closeOrder = await postgresOrderRepository.create(
        {
          id: soOrderId,
          tenant_id: tenantId,
          user_id: userId,
          instrument_id: pos.instrument_id,
          side: soSide,
          order_type: 'MARKET',
          quantity: soQty,
          price: soPrice,
          trigger_price: null,
          status: 'EXECUTED',
          filled_quantity: soQty,
          remaining_quantity: 0,
          average_fill_price: soPrice,
          time_in_force: 'DAY',
        },
        client
      );

      const soTradeId = `TRD-SO-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
      const closeTrade = await postgresTradeRepository.create(
        {
          id: soTradeId,
          tenant_id: tenantId,
          order_id: closeOrder.id,
          user_id: userId,
          instrument_id: pos.instrument_id,
          side: soSide,
          quantity: soQty,
          execution_price: soPrice,
          execution_value: soQty * soPrice,
          realized_pnl: tradeExitPnL,
          executed_at: new Date().toISOString(),
        },
        client
      );

      // Record immutable ledger entry for closing PnL if any
      if (tradeExitPnL !== 0) {
        await postgresLedgerRepository.createEntry(
          {
            tenant_id: tenantId,
            user_id: userId,
            transaction_id: closeTrade.id,
            type: tradeExitPnL >= 0 ? 'CREDIT' : 'DEBIT',
            category: 'TRADE_PNL',
            amount: Math.abs(tradeExitPnL),
            balance_before: wallet.available_balance,
            balance_after: updatedWallet.available_balance,
            reference: `Position square-off ${pos.instrument_id} PnL`,
            created_by: 'SYSTEM',
          },
          client
        );
      }

      const closeExecutionValue = Number((soQty * soPrice).toFixed(2));
      const closeTradePayload = {
        id: closeTrade.id,
        tenantId,
        masterId: closeHierarchy.masterId,
        brokerId: closeHierarchy.brokerId,
        subBrokerId: closeHierarchy.subBrokerId,
        userId,
        user_id: userId,
        clientId: userId,
        tradingUserId: userId,
        clientCode: userId.toUpperCase(),
        clientName: closeUserRecord?.full_name || userId,
        orderId: closeOrder.id,
        order_id: closeOrder.id,
        tradeId: closeTrade.id,
        symbol: pos.instrument_id,
        instrument_id: pos.instrument_id,
        exchange: (inst as any)?.exchange || 'NSE',
        side: soSide,
        quantity: soQty,
        qty: soQty,
        price: soPrice,
        executionPrice: soPrice,
        execution_price: soPrice,
        executionValue: closeExecutionValue,
        execution_value: closeExecutionValue,
        totalValue: closeExecutionValue,
        turnover: closeExecutionValue,
        fees: Number((closeExecutionValue * 0.0003).toFixed(2)),
        commission: 0,
        realizedPnl: Number(tradeExitPnL),
        realized_pnl: Number(tradeExitPnL),
        executedAt: closeTrade.executed_at,
        executed_at: closeTrade.executed_at,
        balance: cleanNumeric(updatedWallet.available_balance),
        availableBalance: cleanNumeric(updatedWallet.available_balance),
        walletBalance: cleanNumeric(updatedWallet.available_balance),
        ledgerBalance: cleanNumeric(updatedWallet.available_balance),
      };

      await transactionalOutboxService.enqueue(
        {
          eventId: `evt-trade-close-${closeTrade.id}`,
          tenantId,
          eventType: 'trade.executed',
          payload: closeTradePayload,
        },
        client
      );

      const closeLedgerPayload = {
        tenantId,
        entryId: `ledger-${closeTrade.id}`,
        transactionId: closeTrade.id,
        userId,
        clientId: userId,
        type: (tradeExitPnL >= 0 ? 'CREDIT' : 'DEBIT') as 'CREDIT' | 'DEBIT',
        category: tradeExitPnL !== 0 ? 'TRADE_PNL' : 'MARGIN_RELEASE',
        amount: tradeExitPnL !== 0 ? Math.abs(tradeExitPnL) : releasedMargin,
        balanceBefore: wallet.available_balance,
        balanceAfter: updatedWallet.available_balance,
        balance: cleanNumeric(updatedWallet.available_balance),
        availableBalance: cleanNumeric(updatedWallet.available_balance),
        walletBalance: cleanNumeric(updatedWallet.available_balance),
        ledgerBalance: cleanNumeric(updatedWallet.available_balance),
        reference: `Position square-off ${pos.instrument_id}`,
        createdBy: 'SYSTEM',
        masterId: closeHierarchy.masterId,
        brokerId: closeHierarchy.brokerId,
        subBrokerId: closeHierarchy.subBrokerId,
        updatedAt: new Date().toISOString(),
      };

      await transactionalOutboxService.enqueue(
        {
          eventId: `evt-ledger-close-${closeTrade.id}`,
          tenantId,
          eventType: 'ledger.updated',
          payload: closeLedgerPayload,
        },
        client
      );

      return {
        pos,
        updatedWallet,
        closeOrder,
        closeTrade,
        closedPositionPayload,
        walletPayload,
        closeTradePayload,
        closeLedgerPayload,
      };
    });

    // Post-commit side effects: Synchronize in-memory tradingStore
    try {
      closeSinglePosition(tenantId, positionId);
      if (tenantId !== 'TNT-001') {
        closeSinglePosition('TNT-001', positionId);
      }

      for (const t of [tenantId, 'TNT-001', 'vertex-default']) {
        const memW = getTenantWallet(t);
        memW.availableBalance = Number(result.updatedWallet.available_balance);
        memW.usedMargin = Number(result.updatedWallet.used_margin);
        memW.todayPnL = Number(result.updatedWallet.realized_pnl);
        memW.totalPnL = Number(result.updatedWallet.realized_pnl);
        (memW as any).realizedPnL = Number(result.updatedWallet.realized_pnl);
      }

      const inst = findInstrument(result.pos.instrument_id);
      const posProduct = (result.pos as any).product || 'HOLDING';
      const memOrder = {
        id: result.closeOrder.id,
        symbol: result.pos.instrument_id,
        type: (result.pos.quantity > 0 ? 'SELL' : 'BUY') as 'BUY' | 'SELL',
        orderType: 'MARKET' as any,
        product: posProduct as any,
        lots: Math.max(1, Math.round(Math.abs(result.pos.quantity) / (inst?.lotSize || 1))),
        qty: Math.abs(result.pos.quantity),
        lotSize: inst?.lotSize || 1,
        price: inst?.lastPrice || result.pos.average_price,
        status: 'EXECUTED' as any,
        time: new Date().toTimeString().split(' ')[0],
        date: new Date().toLocaleDateString('en-GB'),
        userId,
        tenantId,
      };
      addTenantOrder(tenantId, memOrder);
      if (tenantId !== 'TNT-001') {
        addTenantOrder('TNT-001', memOrder);
      }

      // Automatically cancel associated pending OCO/GTT trigger orders at mock broker level
      try {
        const pgOrders = await postgresOrderRepository.getOrders(tenantId, userId, 'PENDING');
        for (const ord of pgOrders) {
          if (ord.instrument_id === result.pos.instrument_id) {
            await postgresOrderRepository.update(tenantId, ord.id, {
              status: 'CANCELLED',
              cancelled_at: new Date().toISOString()
            });
          }
        }
      } catch {}

      for (const t of [tenantId, 'TNT-001', 'vertex-default']) {
        const memOrders = getTenantOrders(t);
        for (const mo of memOrders) {
          if (mo.userId === userId && mo.symbol === result.pos.instrument_id && (mo.status === 'PENDING' || (mo.status as string) === 'OPEN')) {
            mo.status = 'CANCELLED' as any;
          }
        }
      }

      if (result.closeTrade) {
        addTenantTrade(tenantId, result.closeTrade);
        if (tenantId !== 'TNT-001') {
          addTenantTrade('TNT-001', result.closeTrade);
        }
      }

      const pnlNum = Number(result.closeTrade?.realized_pnl || 0);
      if (pnlNum !== 0) {
        const ledgerItem: any = {
          id: `ledger-${result.closeTrade.id}`,
          tenant_id: tenantId,
          user_id: userId,
          transaction_id: result.closeTrade.id,
          type: (pnlNum >= 0 ? 'CREDIT' : 'DEBIT') as 'CREDIT' | 'DEBIT',
          category: 'TRADE_PNL',
          amount: Math.abs(pnlNum),
          balance_before: result.updatedWallet.available_balance - pnlNum,
          balance_after: result.updatedWallet.available_balance,
          reference: `Position square-off ${result.pos.instrument_id} PnL`,
          created_by: 'SYSTEM',
        };
        addTenantLedgerEntry(tenantId, ledgerItem);
        jsonLedgerRepository.createEntry(ledgerItem).catch(() => {});
      }
    } catch {}

    // Broadcast WebSocket events
    const isPrivileged = (role: string) => ['SUPER_ADMIN', 'MASTER', 'BROKER', 'SUB_BROKER'].includes(role);
    const target = { targetUserId: userId };
    const normalizedClosePos = {
      ...result.pos,
      symbol: result.pos.instrument_id || (result.pos as any).symbol,
      instrument_id: result.pos.instrument_id || (result.pos as any).symbol,
      quantity: 0,
      qty: 0,
    };
    tradingWebSocketServer.broadcastToTenant(tenantId, 'position.updated', normalizedClosePos, (ws) => ws.userId === userId || isPrivileged(ws.role), false, target);
    
    const normalizedCloseWallet = {
      ...result.updatedWallet,
      availableBalance: Number(result.updatedWallet.available_balance),
      available_balance: Number(result.updatedWallet.available_balance),
      usedMargin: Number(result.updatedWallet.used_margin),
      used_margin: Number(result.updatedWallet.used_margin),
      totalPnL: Number(result.updatedWallet.realized_pnl),
      todayPnL: Number(result.updatedWallet.realized_pnl),
    };
    tradingWebSocketServer.broadcastToTenant(tenantId, 'wallet.updated', normalizedCloseWallet, (ws) => ws.userId === userId || isPrivileged(ws.role), false, target);
    tradingWebSocketServer.broadcastToTenant(tenantId, 'order.created', result.closeOrder, (ws) => ws.userId === userId || isPrivileged(ws.role), false, target);

    // Dispatch Central Admin + real-time /ws & SSE events
    internalEventDispatcher.dispatchTradeExecuted(result.closeTradePayload).catch((e) =>
      console.error('[Event] trade.executed dispatch error on close:', e)
    );

    internalEventDispatcher.dispatchLedgerUpdated(result.closeLedgerPayload).catch((e) =>
      console.error('[Event] ledger.updated dispatch error on close:', e)
    );

    internalEventDispatcher.dispatchPositionUpdated(result.closedPositionPayload).catch((e) =>
      console.error('[Event] position.updated dispatch error on close:', e)
    );

    internalEventDispatcher.dispatchWalletUpdated(result.walletPayload).catch((e) =>
      console.error('[Event] wallet.updated dispatch error on close:', e)
    );

    authoritativeTradingDataService.clearReadCache(['orders', 'trades', 'positions', 'clients', 'snapshot']);

    return {
      success: true,
      position: { ...result.pos, quantity: 0 },
      wallet: result.updatedWallet,
      message: `Position for ${result.pos.instrument_id} squared off successfully.`,
    };
  }

  /**
   * Cancel an open/pending order inside a transaction
   */
  public async cancelOrder(
    tenantId: string,
    userId: string,
    orderId: string
  ): Promise<{ success: boolean; order: TradingOrder; message: string }> {
    const result = await pgDb.transaction(async (client: DbClient) => {
      const order = await postgresOrderRepository.findById(tenantId, orderId, client);
      if (!order) {
        const err = new Error(`Order '${orderId}' not found.`);
        (err as any).statusCode = 404;
        throw err;
      }

      if (order.user_id !== userId) {
        const err = new Error('You cannot cancel another user\'s order.');
        (err as any).statusCode = 403;
        throw err;
      }

      if (order.status !== 'PENDING') {
        const err = new Error(`Cannot cancel order with status '${order.status}'. Only PENDING orders may be cancelled.`);
        (err as any).statusCode = 400;
        throw err;
      }

      // Delegate cancellation to Execution Gateway
      await executionGateway.cancelOrder({
        tenantId,
        userId,
        orderId,
        brokerOrderId: order.broker_order_id || undefined,
        symbol: order.instrument_id,
      });

      const updated = await postgresOrderRepository.update(
        tenantId,
        orderId,
        {
          status: 'CANCELLED',
          normalized_status: 'CANCELLED',
          cancelled_at: new Date().toISOString(),
        },
        client
      );

      // Release blocked margin for the cancelled pending order
      const inst = findInstrument(order.instrument_id);
      const marginToRelease = (inst?.intraday || 30000) * Math.ceil(order.quantity / (inst?.lotSize || 1));
      const wallet = await postgresWalletRepository.lockWalletForUpdate(tenantId, userId, client);
      let updatedWallet: TradingWallet | null = null;
      if (wallet && wallet.blocked_balance > 0) {
        const releasedAmount = Math.min(wallet.blocked_balance, marginToRelease);
        const newBlocked = Math.max(0, wallet.blocked_balance - releasedAmount);
        const newAvail = wallet.available_balance + releasedAmount;
        updatedWallet = await postgresWalletRepository.updateWallet(
          tenantId,
          userId,
          {
            blocked_balance: newBlocked,
            available_balance: newAvail,
          },
          client
        );
      }

      await postgresOrderEventRepository.recordEvent(
        {
          id: `evt-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
          tenant_id: tenantId,
          order_id: orderId,
          event_type: 'ORDER_CANCELLED',
          event_payload: { orderId, userId, reason: 'Client requested cancellation' },
        },
        client
      );

      return { order: updated!, updatedWallet };
    });

    // Synchronize in-memory tradingStore order cancellation
    try {
      const memOrders = getTenantOrders(tenantId);
      const ord = memOrders.find((o) => o.id === orderId);
      if (ord) {
        ord.status = 'CANCELLED' as any;
      }
      if (tenantId !== 'TNT-001') {
        const tntOrders = getTenantOrders('TNT-001');
        const tntOrd = tntOrders.find((o) => o.id === orderId);
        if (tntOrd) {
          tntOrd.status = 'CANCELLED' as any;
        }
      }
    } catch {}

    const isPrivileged = (role: string) => ['SUPER_ADMIN', 'MASTER', 'BROKER', 'SUB_BROKER'].includes(role);
    tradingWebSocketServer.broadcastToTenant(tenantId, 'order.cancelled', result.order, (ws) => ws.userId === userId || isPrivileged(ws.role));
    if (result.updatedWallet) {
      tradingWebSocketServer.broadcastToTenant(tenantId, 'wallet.updated', result.updatedWallet, (ws) => ws.userId === userId || isPrivileged(ws.role));
    }

    authoritativeTradingDataService.clearReadCache(['orders', 'clients', 'snapshot']);

    return {
      success: true,
      order: result.order,
      message: `Order '${orderId}' cancelled successfully.`,
    };
  }

  /**
   * Modify an open/pending order through Execution Gateway
   */
  public async modifyOrder(
    tenantId: string,
    userId: string,
    orderId: string,
    updates: { price?: number; quantity?: number }
  ): Promise<{ success: boolean; order: TradingOrder; message: string }> {
    const result = await pgDb.transaction(async (client: DbClient) => {
      const order = await postgresOrderRepository.findById(tenantId, orderId, client);
      if (!order) {
        const err = new Error(`Order '${orderId}' not found.`);
        (err as any).statusCode = 404;
        throw err;
      }

      if (order.user_id !== userId) {
        const err = new Error("You cannot modify another user's order.");
        (err as any).statusCode = 403;
        throw err;
      }

      if (order.status !== 'PENDING') {
        const err = new Error(`Cannot modify order with status '${order.status}'. Only PENDING orders may be modified.`);
        (err as any).statusCode = 400;
        throw err;
      }

      if (updates.price !== undefined && (!Number.isFinite(updates.price) || updates.price <= 0)) {
        const err = new Error('Modified price must be a positive number.');
        (err as any).statusCode = 400;
        throw err;
      }

      if (updates.quantity !== undefined && (!Number.isFinite(updates.quantity) || updates.quantity <= 0)) {
        const err = new Error('Modified quantity must be a positive number.');
        (err as any).statusCode = 400;
        throw err;
      }

      // Delegate modification to Execution Gateway
      const gatewayResult = await executionGateway.modifyOrder({
        tenantId,
        userId,
        orderId,
        brokerOrderId: order.broker_order_id || undefined,
        price: updates.price,
        quantity: updates.quantity,
      });

      const updated = await postgresOrderRepository.update(
        tenantId,
        orderId,
        {
          price: updates.price !== undefined ? updates.price : order.price,
          quantity: updates.quantity !== undefined ? updates.quantity : order.quantity,
          normalized_status: gatewayResult.status,
        },
        client
      );

      await postgresOrderEventRepository.recordEvent(
        {
          id: `evt-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
          tenant_id: tenantId,
          order_id: orderId,
          event_type: 'ORDER_MODIFIED',
          event_payload: { orderId, userId, updates, gatewayResult },
        },
        client
      );

      return updated!;
    });

    tradingWebSocketServer.broadcastToTenant(tenantId, 'order.modified', result, (ws) => ws.userId === userId || ws.role === 'SUPER_ADMIN');

    return {
      success: true,
      order: result,
      message: `Order '${orderId}' modified successfully.`,
    };
  }

  /**
   * Fetch current order status from Execution Gateway and sync with database
   */
  public async getOrderStatus(
    tenantId: string,
    userId: string,
    orderId: string
  ): Promise<{ success: boolean; order: TradingOrder; brokerStatus: GatewayOrderResult }> {
    const order = await postgresOrderRepository.findById(tenantId, orderId);
    if (!order) {
      const err = new Error(`Order '${orderId}' not found.`);
      (err as any).statusCode = 404;
      throw err;
    }

    if (order.user_id !== userId) {
      const err = new Error("You cannot inspect another user's order.");
      (err as any).statusCode = 403;
      throw err;
    }

    const brokerStatus = await executionGateway.getOrderStatus({
      tenantId,
      userId,
      orderId,
      brokerOrderId: order.broker_order_id || undefined,
    });

    return {
      success: true,
      order,
      brokerStatus,
    };
  }
}

export const tradingExecutionService = new TradingExecutionService();
