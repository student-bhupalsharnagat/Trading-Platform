import { pgDb } from '../db/postgres.ts';
import { postgresOrderRepository } from '../repositories/trading/PostgresOrderRepository.ts';
import { postgresTradeRepository } from '../repositories/trading/PostgresTradeRepository.ts';
import { postgresPositionRepository } from '../repositories/trading/PostgresPositionRepository.ts';
import { postgresWalletRepository } from '../repositories/trading/PostgresWalletRepository.ts';
import { postgresMarginRepository } from '../repositories/trading/PostgresMarginRepository.ts';
import { postgresClientMappingRepository } from '../repositories/trading/PostgresClientMappingRepository.ts';
import { postgresFundTransactionRepository } from '../repositories/trading/PostgresFundTransactionRepository.ts';
import { postgresManualDepositRepository } from '../repositories/trading/PostgresManualDepositRepository.ts';
import type { TradingFundTransaction } from '../repositories/trading/ITradingFundTransactionRepository.ts';
import { postgresLedgerRepository } from '../repositories/trading/PostgresLedgerRepository.ts';
import { db } from '../db/database.ts';
import { emergencyStateCache } from '../cache/EmergencyStateCache.ts';
import { transactionalOutboxService } from './TransactionalOutboxService.ts';
import { internalEventDispatcher } from '../events/InternalEventDispatcher.ts';
import { auditService } from './auditService.ts';
import { tradingWebSocketServer } from '../websocket/WebSocketServer.ts';
import { marketDataGateway } from '../gateways/MarketDataGateway.ts';
import {
  findInstrument,
  getTenantWallet,
  setTenantWallet,
  getTenantPositions,
  setTenantPositions,
  getTenantOrders,
  addTenantOrder,
  getTenantTrades,
  addTenantTrade,
  getTenantFundTransactions,
  addTenantFundTransaction,
  getTenantLedger,
  addTenantLedgerEntry,
  getAllTenantOrders,
  getAllTenantPositions,
  getAllTenantTrades,
  getAllTenantFundTransactions,
  getAllTenantLedger,
  getAllTenantWallets,
} from '../trading/tradingStore.ts';
import { jsonLedgerRepository } from '../repositories/JsonLedgerRepository.ts';
import { cleanNumeric } from '../utils/cleanNumeric.ts';
import crypto from 'crypto';

export const DEFAULT_TENANTS = ['TNT-001', 'TNT-002', 'TNT-003', 'vertex-default', 'default'];

export function sanitizeTenant(raw?: string | string[] | null | unknown): string {
  if (!raw) return '';
  const str = Array.isArray(raw) ? raw[0] : String(raw);
  return str.split(',')[0].trim();
}

export function isDefaultTenant(tenantId?: string | null): boolean {
  if (!tenantId) return true;
  const t = sanitizeTenant(tenantId).toLowerCase();
  return (
    t === 'tnt-001' ||
    t === 'tnt-002' ||
    t === 'tnt-003' ||
    t === 'vertex-default' ||
    t === 'default' ||
    t === ''
  );
}

export function getSearchTenants(tenantId?: string | null): string[] {
  const norm = sanitizeTenant(tenantId);
  const list = [norm, ...DEFAULT_TENANTS].filter(Boolean);
  return Array.from(new Set(list));
}

function safeIso(value: unknown, fallback: string | null = new Date().toISOString()): string {
  if (value === null || value === undefined || value === '') {
    return fallback ?? new Date().toISOString();
  }
  try {
    const d = value instanceof Date ? value : new Date(value as any);
    if (isNaN(d.getTime())) return fallback ?? new Date().toISOString();
    return d.toISOString();
  } catch {
    return fallback ?? new Date().toISOString();
  }
}

function safeIsoOrNull(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  try {
    const d = value instanceof Date ? value : new Date(value as any);
    return isNaN(d.getTime()) ? null : d.toISOString();
  } catch {
    return null;
  }
}

function safeUpper(value: unknown, fallback = ''): string {
  if (value === null || value === undefined) return fallback;
  const s = String(value).trim();
  return s ? s.toUpperCase() : fallback;
}

export type TradingReadCacheScope = 'snapshot' | 'clients' | 'positions' | 'orders' | 'trades' | 'funds' | 'kyc';

export class AuthoritativeTradingDataService {
  private readonly READ_CACHE_TTL_MS = 3000;
  private readonly READ_CACHE_MAX_ENTRIES = 30;
  private readCache = new Map<string, { scope: TradingReadCacheScope; data: any; expiresAt: number }>();
  private readInFlight = new Map<string, Promise<any>>();
  private readCacheEpochs = new Map<TradingReadCacheScope, number>();

  /**
   * Coalesces concurrent identical reads via single-flight in-flight deduplication
   * and serves warm hits within a 3000ms TTL (capped at 30 entries).
   */
  private async withReadCache<T>(
    scope: TradingReadCacheScope,
    key: string,
    loader: () => Promise<T>
  ): Promise<T> {
    const fullKey = `${scope}:${key}`;
    const now = Date.now();
    const cached = this.readCache.get(fullKey);
    if (cached && cached.expiresAt > now) {
      return cached.data as T;
    }
    if (cached) {
      this.readCache.delete(fullKey);
    }

    const existing = this.readInFlight.get(fullKey);
    if (existing) {
      return existing as Promise<T>;
    }

    const epochBefore = this.readCacheEpochs.get(scope) || 0;
    const promise = Promise.resolve()
      .then(loader)
      .then((data) => {
        if ((this.readCacheEpochs.get(scope) || 0) === epochBefore) {
          this.readCache.delete(fullKey);
          if (this.readCache.size >= this.READ_CACHE_MAX_ENTRIES) {
            const ts = Date.now();
            for (const [k, entry] of this.readCache.entries()) {
              if (entry.expiresAt <= ts) this.readCache.delete(k);
            }
            while (this.readCache.size >= this.READ_CACHE_MAX_ENTRIES) {
              const oldestKey = this.readCache.keys().next().value;
              if (oldestKey === undefined) break;
              this.readCache.delete(oldestKey);
            }
          }
          this.readCache.set(fullKey, {
            scope,
            data,
            expiresAt: Date.now() + this.READ_CACHE_TTL_MS,
          });
        }
        return data;
      })
      .finally(() => {
        this.readInFlight.delete(fullKey);
      });

    this.readInFlight.set(fullKey, promise);
    return promise;
  }

  /**
   * Immediately evicts cached S2S read entries for the mutated scopes (and snapshot).
   */
  public clearReadCache(scopes?: TradingReadCacheScope | TradingReadCacheScope[]): void {
    if (!scopes || (Array.isArray(scopes) && scopes.length === 0)) {
      const allScopes: TradingReadCacheScope[] = ['snapshot', 'clients', 'positions', 'orders', 'trades', 'funds', 'kyc'];
      for (const s of allScopes) {
        this.readCacheEpochs.set(s, (this.readCacheEpochs.get(s) || 0) + 1);
      }
      this.readCache.clear();
      this.readInFlight.clear();
      return;
    }

    const targetSet = new Set<TradingReadCacheScope>(Array.isArray(scopes) ? scopes : [scopes]);
    targetSet.add('snapshot');
    for (const s of targetSet) {
      this.readCacheEpochs.set(s, (this.readCacheEpochs.get(s) || 0) + 1);
    }
    for (const [k, entry] of this.readCache.entries()) {
      if (targetSet.has(entry.scope)) {
        this.readCache.delete(k);
      }
    }
    for (const k of this.readInFlight.keys()) {
      const scope = k.split(':')[0] as TradingReadCacheScope;
      if (targetSet.has(scope)) {
        this.readInFlight.delete(k);
      }
    }
  }

  public getReadCacheStats(): { size: number; inFlight: number } {
    return { size: this.readCache.size, inFlight: this.readInFlight.size };
  }

  /**
   * Resolves authoritative 4-tier hierarchy links (masterId, brokerId, subBrokerId) for any entity.
   */
  public resolveHierarchyLinks(entity: any): {
    masterId: string | null;
    brokerId: string | null;
    subBrokerId: string | null;
  } {
    if (!entity) return { masterId: null, brokerId: null, subBrokerId: null };

    let masterId: string | null =
      entity.masterId || entity.master_id || entity.cm_master_id || null;
    let brokerId: string | null =
      entity.brokerId || entity.broker_id || entity.cm_broker_id || null;
    let subBrokerId: string | null =
      entity.subBrokerId || entity.sub_broker_id || entity.cm_sub_broker_id || null;

    const uid = entity.user_id || entity.userId || entity.trading_user_id || entity.tradingUserId;
    const user = uid ? (db.findUserByUserId(uid) || db.findUserById(uid)) : null;

    if (user) {
      if (!brokerId && user.broker_id) brokerId = user.broker_id;
      if (!subBrokerId && (user as any).sub_broker_id) subBrokerId = (user as any).sub_broker_id;
      if (!masterId && (user as any).master_id) masterId = (user as any).master_id;

      const path = user.hierarchy_path || entity.hierarchy_path || entity.hierarchyPath || '';
      if (path && path.startsWith('root.')) {
        const parts = path.split('.');
        if (!masterId && parts.length >= 2 && parts[1] !== user.user_id) {
          masterId = parts[1];
        }
        if (!brokerId && parts.length >= 3 && parts[2] !== user.user_id) {
          brokerId = parts[2];
        }
        if (!subBrokerId && parts.length >= 4 && parts[3] !== user.user_id) {
          subBrokerId = parts[3];
        }
      }

      if (user.parent_id && (!masterId || !brokerId)) {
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

    if (!brokerId && !subBrokerId && !masterId) {
      brokerId = 'BRK-001';
      masterId = 'master-node-0001';
    }

    return { masterId, brokerId, subBrokerId };
  }

  /**
   * Resolves a clientId (could be trading_user_id, external_client_id, or external_client_code)
   * to the canonical trading_user_id across the tenant or default tenant fallbacks.
   */
  public async resolveTradingUserId(tenantId: string, clientIdOrCode: string): Promise<string> {
    if (!clientIdOrCode) return '';
    const trimmed = clientIdOrCode.trim();
    const cleanTenant = sanitizeTenant(tenantId) || 'TNT-001';
    const isDefault = isDefaultTenant(cleanTenant);
    const searchTenants = getSearchTenants(cleanTenant);

    // 1. Direct check in User table
    const directUser = db.findUserByUserId(trimmed) || db.findUserById(trimmed);
    if (directUser) {
      const uTenant = directUser.tenant_id || 'vertex-default';
      if (
        uTenant.toLowerCase() === cleanTenant.toLowerCase() ||
        isDefault ||
        isDefaultTenant(uTenant)
      ) {
        return directUser.user_id;
      }
    }

    // 2. Direct single fast SQL query against client_identity_mappings
    try {
      const res = await pgDb.query(
        `SELECT trading_user_id FROM client_identity_mappings
         WHERE (tenant_id = ANY($1) OR $2 = true)
           AND (LOWER(trading_user_id) = LOWER($3) OR LOWER(external_client_id) = LOWER($3) OR LOWER(external_client_code) = LOWER($3))
         LIMIT 1;`,
        [searchTenants, isDefault, trimmed]
      );
      if (res.rows && res.rows[0]?.trading_user_id) {
        return res.rows[0].trading_user_id;
      }
    } catch {
      // Degraded fallback
    }

    return trimmed;
  }

  /**
   * GET /trading/summary
   */
  public async getTradingSummary(tenantId: string) {
    const cleanTenant = sanitizeTenant(tenantId) || 'TNT-001';
    const isDefault = isDefaultTenant(cleanTenant);
    const searchTenants = isDefault ? getSearchTenants(cleanTenant) : [cleanTenant];

    // Single parallel batch with Promise.all
    const [ordersRes, tradesRes, positionsRes, userCountsRes] = await Promise.all([
      this.getOrders(cleanTenant, { limit: 1000 }),
      this.getTrades(cleanTenant, { limit: 1000 }),
      this.getPositions(cleanTenant, { limit: 1000 }),
      pgDb
        .query(
          `SELECT count(*) as count, count(*) FILTER (WHERE status = 'active' OR status = 'ACTIVE') as active_count
           FROM users WHERE tenant_id = ANY($1) OR $2 = true;`,
          [searchTenants, isDefault]
        )
        .catch(() => ({ rows: [] })),
    ]);

    const orders = ordersRes.orders;
    const trades = tradesRes.trades;
    const positions = positionsRes.positions;

    const pendingOrdersCount = orders.filter(
      (o: any) => o.status === 'PENDING' || (o.status as string) === 'SUBMITTED' || (o.status as string) === 'OPEN'
    ).length;
    const executedTradesCount = trades.length;
    const openPositions = positions.filter((p: any) => Number(p.quantity) !== 0);

    const todayStr = new Date().toISOString().split('T')[0];
    const todayTrades = trades.filter((t: any) => (t.executed_at || '').startsWith(todayStr));

    const todayTurnover = todayTrades.reduce((sum: number, t: any) => sum + Number(t.execution_value || 0), 0);
    const totalTurnover = trades.reduce((sum: number, t: any) => sum + Number(t.execution_value || 0), 0);

    const totalRealizedPnl = positions.reduce((sum: number, p: any) => sum + Number(p.realized_pnl || 0), 0);
    const totalUnrealizedPnl = positions.reduce((sum: number, p: any) => sum + Number(p.unrealized_pnl || 0), 0);
    const totalUsedMargin = positions.reduce((sum: number, p: any) => sum + Number(p.used_margin || 0), 0);

    let allUsers = db.getAllUsers();
    if (!isDefault) {
      const searchTenantsLower = searchTenants.map((t) => t.toLowerCase());
      allUsers = allUsers.filter((u) => searchTenantsLower.includes((u.tenant_id || 'vertex-default').toLowerCase()) || !u.tenant_id);
    }
    let totalUsers = allUsers.length;
    let activeUsers = allUsers.filter((u) => u.status === 'active' || u.status === 'ACTIVE').length;

    const pgCount = parseInt(userCountsRes.rows?.[0]?.count, 10);
    const pgActive = parseInt(userCountsRes.rows?.[0]?.active_count, 10);
    if (!isNaN(pgCount) && pgCount > totalUsers) {
      totalUsers = pgCount;
      activeUsers = !isNaN(pgActive) ? pgActive : pgCount;
    }

    const emergencyStatus = emergencyStateCache.get(cleanTenant);

    return {
      tenant_id: cleanTenant,
      data_state: 'authoritative',
      timestamp: new Date().toISOString(),
      trading_enabled: !emergencyStatus.tradingHalted,
      tenant_frozen: emergencyStatus.tenantFrozen,
      metrics: {
        total_users: totalUsers,
        active_users: activeUsers,
        pending_orders_count: pendingOrdersCount,
        executed_trades_count: executedTradesCount,
        open_positions_count: openPositions.length,
        today_turnover: todayTurnover,
        total_turnover: totalTurnover,
        realized_pnl: totalRealizedPnl,
        unrealized_pnl: totalUnrealizedPnl,
        total_pnl: totalRealizedPnl + totalUnrealizedPnl,
        total_used_margin: totalUsedMargin,
      },
    };
  }

  /**
   * GET /trading/orders
   */
  public async getOrders(tenantId: string, options: { userId?: string; status?: string; limit?: number } = {}) {
    const key = `${sanitizeTenant(tenantId) || 'TNT-001'}:${options.userId || ''}:${options.status || ''}:${options.limit || 500}`;
    return this.withReadCache('orders', key, () => this._getOrders(tenantId, options));
  }

  private async _getOrders(tenantId: string, options: { userId?: string; status?: string; limit?: number } = {}) {
    const cleanTenant = sanitizeTenant(tenantId) || 'TNT-001';
    const isDefault = isDefaultTenant(cleanTenant);
    const searchTenants = isDefault ? getSearchTenants(cleanTenant) : [cleanTenant];
    const resolvedUserId = options.userId ? await this.resolveTradingUserId(cleanTenant, options.userId) : undefined;
    const limit = options.limit ? Math.min(1000, Math.max(1, options.limit)) : 500;

    let orders: any[] = [];
    try {
      let sql = `
        SELECT 
          o.*,
          u.id AS user_pk_id,
          u.full_name AS client_name,
          u.email AS client_email,
          u.parent_id,
          u.broker_id,
          u.hierarchy_path,
          COALESCE(cm.master_id, u.parent_id) as cm_master_id,
          COALESCE(cm.broker_id, u.broker_id) as cm_broker_id,
          cm.sub_broker_id as cm_sub_broker_id,
          COALESCE(cm.client_id, cim.external_client_id, u.id, o.user_id) AS unified_client_id
        FROM trading_orders o
        LEFT JOIN LATERAL (
          SELECT id, full_name, email, parent_id, broker_id, hierarchy_path FROM users
          WHERE LOWER(user_id) = LOWER(o.user_id) OR id = o.user_id
          ORDER BY (CASE WHEN tenant_id = o.tenant_id THEN 0 ELSE 1 END), created_at DESC
          LIMIT 1
        ) u ON true
        LEFT JOIN LATERAL (
          SELECT client_id, master_id, broker_id, sub_broker_id FROM client_mappings
          WHERE LOWER(user_id) = LOWER(o.user_id)
          ORDER BY (CASE WHEN tenant_id = o.tenant_id THEN 0 ELSE 1 END), created_at DESC
          LIMIT 1
        ) cm ON true
        LEFT JOIN LATERAL (
          SELECT external_client_id FROM client_identity_mappings
          WHERE LOWER(trading_user_id) = LOWER(o.user_id)
          ORDER BY (CASE WHEN tenant_id = o.tenant_id THEN 0 ELSE 1 END), created_at DESC
          LIMIT 1
        ) cim ON true
        WHERE (o.tenant_id = ANY($1) OR $2 = true)
      `;
      const params: any[] = [searchTenants, isDefault];

      if (resolvedUserId) {
        params.push(resolvedUserId);
        sql += ` AND (o.user_id = $${params.length} OR u.id = $${params.length} OR cm.client_id = $${params.length} OR cim.external_client_id = $${params.length})`;
      }
      if (options.status) {
        params.push(options.status);
        sql += ` AND o.status = $${params.length}`;
      }

      sql += ` ORDER BY o.created_at DESC LIMIT $${params.length + 1};`;
      params.push(limit);

      const res = await pgDb.query(sql, params);
      for (const row of res.rows || []) {
        const uId = row.user_pk_id || row.user_id;
        const cId = row.unified_client_id || row.user_pk_id || row.user_id;
        const cName = row.client_name || '';
        const cEmail = row.client_email || '';
        const hLinks = this.resolveHierarchyLinks(row);

        orders.push({
          id: row.id,
          order_id: row.id,
          tenant_id: row.tenant_id || cleanTenant,
          user_id: uId,
          userId: uId,
          clientId: cId,
          client_id: cId,
          masterId: hLinks.masterId,
          master_id: hLinks.masterId,
          brokerId: hLinks.brokerId,
          broker_id: hLinks.brokerId,
          subBrokerId: hLinks.subBrokerId,
          sub_broker_id: hLinks.subBrokerId,
          clientName: cName,
          client_name: cName,
          clientEmail: cEmail,
          client_email: cEmail,
          tradingUserId: row.user_id,
          trading_user_id: row.user_id,
          client_order_id: row.client_order_id,
          symbol: row.instrument_id,
          instrument_id: row.instrument_id,
          side: row.side,
          order_type: row.order_type,
          quantity: Number(row.quantity),
          price: Number(row.price),
          trigger_price: row.trigger_price != null ? Number(row.trigger_price) : null,
          status: row.status,
          broker_order_id: row.broker_order_id || null,
          normalized_status: row.normalized_status || row.status,
          filled_quantity: Number(row.filled_quantity || 0),
          remaining_quantity: Number(row.remaining_quantity || 0),
          average_fill_price: Number(row.average_fill_price || 0),
          time_in_force: row.time_in_force || 'DAY',
          created_at: safeIso(row.created_at),
          updated_at: safeIso(row.updated_at),
          cancelled_at: safeIsoOrNull(row.cancelled_at),
        });
      }

      // Fallback: If 0 orders found and no userId filter, check across all tenants in PostgreSQL (only for default tenant)
      if (orders.length === 0 && !resolvedUserId && isDefault) {
        let fallbackSql = `
          SELECT 
            o.*,
            u.id AS user_pk_id,
            u.full_name AS client_name,
            u.email AS client_email,
            u.parent_id,
            u.broker_id,
            u.hierarchy_path,
            COALESCE(cm.master_id, u.parent_id) as cm_master_id,
            COALESCE(cm.broker_id, u.broker_id) as cm_broker_id,
            cm.sub_broker_id as cm_sub_broker_id,
            COALESCE(cm.client_id, cim.external_client_id, u.id, o.user_id) AS unified_client_id
          FROM trading_orders o
          LEFT JOIN LATERAL (
            SELECT id, full_name, email, parent_id, broker_id, hierarchy_path FROM users
            WHERE LOWER(user_id) = LOWER(o.user_id) OR id = o.user_id
            ORDER BY created_at DESC LIMIT 1
          ) u ON true
          LEFT JOIN LATERAL (
            SELECT client_id, master_id, broker_id, sub_broker_id FROM client_mappings
            WHERE LOWER(user_id) = LOWER(o.user_id)
            ORDER BY created_at DESC LIMIT 1
          ) cm ON true
          LEFT JOIN LATERAL (
            SELECT external_client_id FROM client_identity_mappings
            WHERE LOWER(trading_user_id) = LOWER(o.user_id)
            ORDER BY created_at DESC LIMIT 1
          ) cim ON true
        `;
        const fbParams: any[] = [];
        if (options.status) {
          fbParams.push(options.status);
          fallbackSql += ` WHERE o.status = $1`;
        }
        fallbackSql += ` ORDER BY o.created_at DESC LIMIT $${fbParams.length + 1};`;
        fbParams.push(limit);
        const fbRes = await pgDb.query(fallbackSql, fbParams);
        for (const row of fbRes.rows || []) {
          const uId = row.user_pk_id || row.user_id;
          const cId = row.unified_client_id || row.user_pk_id || row.user_id;
          const cName = row.client_name || '';
          const cEmail = row.client_email || '';
          const hLinks = this.resolveHierarchyLinks(row);

          orders.push({
            id: row.id,
            order_id: row.id,
            tenant_id: row.tenant_id || cleanTenant,
            user_id: uId,
            userId: uId,
            clientId: cId,
            client_id: cId,
            masterId: hLinks.masterId,
            master_id: hLinks.masterId,
            brokerId: hLinks.brokerId,
            broker_id: hLinks.brokerId,
            subBrokerId: hLinks.subBrokerId,
            sub_broker_id: hLinks.subBrokerId,
            clientName: cName,
            client_name: cName,
            clientEmail: cEmail,
            client_email: cEmail,
            tradingUserId: row.user_id,
            trading_user_id: row.user_id,
            client_order_id: row.client_order_id,
            symbol: row.instrument_id,
            instrument_id: row.instrument_id,
            side: row.side,
            order_type: row.order_type,
            quantity: Number(row.quantity),
            price: Number(row.price),
            trigger_price: row.trigger_price != null ? Number(row.trigger_price) : null,
            status: row.status,
            broker_order_id: row.broker_order_id || null,
            normalized_status: row.normalized_status || row.status,
            filled_quantity: Number(row.filled_quantity || 0),
            remaining_quantity: Number(row.remaining_quantity || 0),
            average_fill_price: Number(row.average_fill_price || 0),
            time_in_force: row.time_in_force || 'DAY',
            created_at: safeIso(row.created_at),
            updated_at: safeIso(row.updated_at),
            cancelled_at: safeIsoOrNull(row.cancelled_at),
          });
        }
      }
    } catch {
      // Degraded fallback
    }

    // MERGE with in-memory tradingStore orders
    const seenOrderIds = new Set(orders.map((o) => o.id));
    const allMemOrders = getAllTenantOrders();
    for (const item of allMemOrders) {
      if (!isDefault && item.tenantId.toLowerCase() !== cleanTenant.toLowerCase()) {
        continue;
      }
      const o = item.order;
      if (!seenOrderIds.has(o.id)) {
        if (resolvedUserId && o.userId && o.userId.toLowerCase() !== resolvedUserId.toLowerCase()) {
          continue;
        }
        if (options.status && o.status && o.status.toUpperCase() !== options.status.toUpperCase()) {
          continue;
        }
        seenOrderIds.add(o.id);
        const memUser = db.findUserByUserId(o.userId || '') || db.findUserById(o.userId || '');
        const uId = memUser?.id || o.userId || resolvedUserId || 'demo-trader';
        const cId = memUser?.id || o.userId || resolvedUserId || 'demo-trader';
        const cName = memUser?.full_name || '';
        const cEmail = memUser?.email || '';
        const hLinks = this.resolveHierarchyLinks(memUser || o);

        orders.push({
          id: o.id,
          order_id: o.id,
          tenant_id: item.tenantId || cleanTenant,
          user_id: uId,
          userId: uId,
          clientId: cId,
          client_id: cId,
          masterId: hLinks.masterId,
          master_id: hLinks.masterId,
          brokerId: hLinks.brokerId,
          broker_id: hLinks.brokerId,
          subBrokerId: hLinks.subBrokerId,
          sub_broker_id: hLinks.subBrokerId,
          clientName: cName,
          client_name: cName,
          clientEmail: cEmail,
          client_email: cEmail,
          tradingUserId: o.userId || resolvedUserId || 'demo-trader',
          trading_user_id: o.userId || resolvedUserId || 'demo-trader',
          client_order_id: (o as any).clientOrderId || null,
          symbol: o.symbol,
          instrument_id: o.symbol,
          side: o.type as string,
          order_type: o.orderType || 'MARKET',
          quantity: Number(o.qty || (o as any).quantity || 0),
          price: Number(o.price || 0),
          trigger_price: (o as any).triggerPrice || null,
          status: o.status || 'EXECUTED',
          broker_order_id: (o as any).brokerOrderId || null,
          normalized_status: o.status || 'EXECUTED',
          filled_quantity: o.status === 'EXECUTED' ? Number(o.qty || 0) : 0,
          remaining_quantity: o.status === 'EXECUTED' ? 0 : Number(o.qty || 0),
          average_fill_price: o.status === 'EXECUTED' ? Number(o.price || 0) : 0,
          time_in_force: 'DAY',
          created_at: (o as any).createdAt || new Date().toISOString(),
          updated_at: new Date().toISOString(),
          cancelled_at: o.status === 'CANCELLED' ? new Date().toISOString() : null,
        });
      }
    }

    return {
      tenant_id: cleanTenant,
      count: orders.length,
      total: orders.length,
      data_state: 'authoritative',
      orders: orders.slice(0, limit),
    };
  }

  /**
   * GET /trading/trades
   */
  public async getTrades(tenantId: string, options: { userId?: string; orderId?: string; limit?: number } = {}) {
    const key = `${sanitizeTenant(tenantId) || 'TNT-001'}:${options.userId || ''}:${options.orderId || ''}:${options.limit || 500}`;
    return this.withReadCache('trades', key, () => this._getTrades(tenantId, options));
  }

  private async _getTrades(tenantId: string, options: { userId?: string; orderId?: string; limit?: number } = {}) {
    const cleanTenant = sanitizeTenant(tenantId) || 'TNT-001';
    const isDefault = isDefaultTenant(cleanTenant);
    const searchTenants = isDefault ? getSearchTenants(cleanTenant) : [cleanTenant];
    const resolvedUserId = options.userId ? await this.resolveTradingUserId(cleanTenant, options.userId) : undefined;
    const limit = options.limit ? Math.min(1000, Math.max(1, options.limit)) : 500;

    let trades: any[] = [];
    try {
      let sql = `
        SELECT 
          t.*,
          u.id AS user_pk_id,
          u.full_name AS client_name,
          u.email AS client_email,
          COALESCE(cm.client_id, cim.external_client_id, u.id, t.user_id) AS unified_client_id
        FROM trading_trades t
        LEFT JOIN LATERAL (
          SELECT id, full_name, email FROM users
          WHERE LOWER(user_id) = LOWER(t.user_id) OR id = t.user_id
          ORDER BY (CASE WHEN tenant_id = t.tenant_id THEN 0 ELSE 1 END), created_at DESC
          LIMIT 1
        ) u ON true
        LEFT JOIN LATERAL (
          SELECT client_id FROM client_mappings
          WHERE LOWER(user_id) = LOWER(t.user_id)
          ORDER BY (CASE WHEN tenant_id = t.tenant_id THEN 0 ELSE 1 END), created_at DESC
          LIMIT 1
        ) cm ON true
        LEFT JOIN LATERAL (
          SELECT external_client_id FROM client_identity_mappings
          WHERE LOWER(trading_user_id) = LOWER(t.user_id)
          ORDER BY (CASE WHEN tenant_id = t.tenant_id THEN 0 ELSE 1 END), created_at DESC
          LIMIT 1
        ) cim ON true
        WHERE (t.tenant_id = ANY($1) OR $2 = true)
      `;
      const params: any[] = [searchTenants, isDefault];

      if (resolvedUserId) {
        params.push(resolvedUserId);
        sql += ` AND (t.user_id = $${params.length} OR u.id = $${params.length} OR cm.client_id = $${params.length} OR cim.external_client_id = $${params.length})`;
      }
      if (options.orderId) {
        params.push(options.orderId);
        sql += ` AND t.order_id = $${params.length}`;
      }

      sql += ` ORDER BY t.executed_at DESC LIMIT $${params.length + 1};`;
      params.push(limit);

      const res = await pgDb.query(sql, params);
      for (const t of res.rows || []) {
        const uId = t.user_pk_id || t.user_id;
        const cId = t.unified_client_id || t.user_pk_id || t.user_id;
        const cName = t.client_name || '';
        const cEmail = t.client_email || '';

        trades.push({
          id: t.id,
          trade_id: t.id,
          tenant_id: t.tenant_id || cleanTenant,
          user_id: uId,
          userId: uId,
          clientId: cId,
          client_id: cId,
          clientName: cName,
          client_name: cName,
          clientEmail: cEmail,
          client_email: cEmail,
          tradingUserId: t.user_id,
          trading_user_id: t.user_id,
          order_id: t.order_id,
          symbol: t.symbol || t.instrument_id,
          instrument_id: t.instrument_id,
          exchange: t.exchange || 'NSE',
          side: t.side,
          quantity: Number(t.quantity),
          price: Number(t.execution_price),
          execution_price: Number(t.execution_price),
          total_value: Number(t.execution_value),
          execution_value: Number(t.execution_value),
          fees: Number(t.fees || 0),
          commission: Number(t.commission || 0),
          realized_pnl: Number(t.realized_pnl || 0),
          status: t.status || 'EXECUTED',
          executed_at: t.executed_at ? new Date(t.executed_at).toISOString() : new Date().toISOString(),
          created_at: t.created_at ? new Date(t.created_at).toISOString() : new Date().toISOString(),
        });
      }

      // Fallback: If 0 trades and no userId filter, check across all tenants in PostgreSQL (only for default tenant)
      if (trades.length === 0 && !resolvedUserId && isDefault) {
        let fallbackSql = `
          SELECT 
            t.*,
            u.id AS user_pk_id,
            u.full_name AS client_name,
            u.email AS client_email,
            COALESCE(cm.client_id, cim.external_client_id, u.id, t.user_id) AS unified_client_id
          FROM trading_trades t
          LEFT JOIN LATERAL (
            SELECT id, full_name, email FROM users
            WHERE LOWER(user_id) = LOWER(t.user_id) OR id = t.user_id
            ORDER BY created_at DESC LIMIT 1
          ) u ON true
          LEFT JOIN LATERAL (
            SELECT client_id FROM client_mappings
            WHERE LOWER(user_id) = LOWER(t.user_id)
            ORDER BY created_at DESC LIMIT 1
          ) cm ON true
          LEFT JOIN LATERAL (
            SELECT external_client_id FROM client_identity_mappings
            WHERE LOWER(trading_user_id) = LOWER(t.user_id)
            ORDER BY created_at DESC LIMIT 1
          ) cim ON true
          ORDER BY t.executed_at DESC LIMIT $1;
        `;
        const fbRes = await pgDb.query(fallbackSql, [limit]);
        for (const t of fbRes.rows || []) {
          const uId = t.user_pk_id || t.user_id;
          const cId = t.unified_client_id || t.user_pk_id || t.user_id;
          const cName = t.client_name || '';
          const cEmail = t.client_email || '';

          trades.push({
            id: t.id,
            trade_id: t.id,
            tenant_id: t.tenant_id || cleanTenant,
            user_id: uId,
            userId: uId,
            clientId: cId,
            client_id: cId,
            clientName: cName,
            client_name: cName,
            clientEmail: cEmail,
            client_email: cEmail,
            tradingUserId: t.user_id,
            trading_user_id: t.user_id,
            order_id: t.order_id,
            symbol: t.symbol || t.instrument_id,
            instrument_id: t.instrument_id,
            exchange: t.exchange || 'NSE',
            side: t.side,
            quantity: Number(t.quantity),
            price: Number(t.execution_price),
            execution_price: Number(t.execution_price),
            total_value: Number(t.execution_value),
            execution_value: Number(t.execution_value),
            fees: Number(t.fees || 0),
            commission: Number(t.commission || 0),
            realized_pnl: Number(t.realized_pnl || 0),
            status: t.status || 'EXECUTED',
            executed_at: t.executed_at ? new Date(t.executed_at).toISOString() : new Date().toISOString(),
            created_at: t.created_at ? new Date(t.created_at).toISOString() : new Date().toISOString(),
          });
        }
      }
    } catch {
      // Degraded fallback
    }

    // MERGE with in-memory tradingStore trades
    const seenTradeIds = new Set(trades.map((t) => t.id));
    const allMemTrades = getAllTenantTrades();
    for (const item of allMemTrades) {
      if (!isDefault && item.tenantId.toLowerCase() !== cleanTenant.toLowerCase()) {
        continue;
      }
      const tr = item.trade;
      if (!seenTradeIds.has(tr.id)) {
        if (resolvedUserId && tr.user_id && tr.user_id.toLowerCase() !== resolvedUserId.toLowerCase()) {
          continue;
        }
        if (options.orderId && tr.order_id && tr.order_id !== options.orderId) {
          continue;
        }
        seenTradeIds.add(tr.id);
        const memUser = db.findUserByUserId(tr.user_id || '') || db.findUserById(tr.user_id || '');
        const uId = memUser?.id || tr.user_id || resolvedUserId || 'demo-trader';
        const cId = memUser?.id || tr.user_id || resolvedUserId || 'demo-trader';
        const cName = memUser?.full_name || '';
        const cEmail = memUser?.email || '';

        trades.push({
          id: tr.id,
          trade_id: tr.id,
          tenant_id: item.tenantId || cleanTenant,
          user_id: uId,
          userId: uId,
          clientId: cId,
          client_id: cId,
          clientName: cName,
          client_name: cName,
          clientEmail: cEmail,
          client_email: cEmail,
          tradingUserId: tr.user_id || resolvedUserId || 'demo-trader',
          trading_user_id: tr.user_id || resolvedUserId || 'demo-trader',
          order_id: tr.order_id || 'ORD-UNKNOWN',
          symbol: tr.symbol || tr.instrument_id,
          instrument_id: tr.instrument_id || tr.symbol,
          exchange: tr.exchange || 'NSE',
          side: tr.side,
          quantity: Number(tr.quantity),
          price: Number(tr.execution_price || tr.price || 0),
          execution_price: Number(tr.execution_price || tr.price || 0),
          total_value: Number(tr.execution_value || tr.total_value || 0),
          execution_value: Number(tr.execution_value || tr.total_value || 0),
          fees: Number(tr.fees || 0),
          commission: Number(tr.commission || 0),
          realized_pnl: Number(tr.realized_pnl || 0),
          status: tr.status || 'EXECUTED',
          executed_at: tr.executed_at || new Date().toISOString(),
          created_at: tr.created_at || new Date().toISOString(),
        });
      }
    }

    return {
      tenant_id: cleanTenant,
      count: trades.length,
      total: trades.length,
      data_state: 'authoritative',
      trades: trades.slice(0, limit),
    };
  }

  /**
   * GET /trading/positions
   */
  public async getPositions(tenantId: string, options: { userId?: string; status?: string; limit?: number } = {}) {
    const key = `${sanitizeTenant(tenantId) || 'TNT-001'}:${options.userId || ''}:${options.status || ''}:${options.limit || 500}`;
    return this.withReadCache('positions', key, () => this._getPositions(tenantId, options));
  }

  private async _getPositions(tenantId: string, options: { userId?: string; status?: string; limit?: number } = {}) {
    const cleanTenant = sanitizeTenant(tenantId) || 'TNT-001';
    const isDefault = isDefaultTenant(cleanTenant);
    const searchTenants = isDefault ? getSearchTenants(cleanTenant) : [cleanTenant];
    const resolvedUserId = options.userId ? await this.resolveTradingUserId(cleanTenant, options.userId) : undefined;
    const limit = options.limit ? Math.min(1000, Math.max(1, options.limit)) : 500;

    let positions: any[] = [];
    try {
      let sql = `
        SELECT 
          p.*,
          u.id AS user_pk_id,
          u.full_name AS client_name,
          u.email AS client_email,
          u.parent_id,
          u.broker_id,
          u.hierarchy_path,
          COALESCE(cm.master_id, u.parent_id) as cm_master_id,
          COALESCE(cm.broker_id, u.broker_id) as cm_broker_id,
          cm.sub_broker_id as cm_sub_broker_id,
          COALESCE(cm.client_id, cim.external_client_id, u.id, p.user_id) AS unified_client_id
        FROM trading_positions p
        LEFT JOIN LATERAL (
          SELECT id, full_name, email, parent_id, broker_id, hierarchy_path FROM users
          WHERE LOWER(user_id) = LOWER(p.user_id) OR id = p.user_id
          ORDER BY (CASE WHEN tenant_id = p.tenant_id THEN 0 ELSE 1 END), created_at DESC
          LIMIT 1
        ) u ON true
        LEFT JOIN LATERAL (
          SELECT client_id, master_id, broker_id, sub_broker_id FROM client_mappings
          WHERE LOWER(user_id) = LOWER(p.user_id)
          ORDER BY (CASE WHEN tenant_id = p.tenant_id THEN 0 ELSE 1 END), created_at DESC
          LIMIT 1
        ) cm ON true
        LEFT JOIN LATERAL (
          SELECT external_client_id FROM client_identity_mappings
          WHERE LOWER(trading_user_id) = LOWER(p.user_id)
          ORDER BY (CASE WHEN tenant_id = p.tenant_id THEN 0 ELSE 1 END), created_at DESC
          LIMIT 1
        ) cim ON true
        WHERE (p.tenant_id = ANY($1) OR $2 = true)
      `;
      const params: any[] = [searchTenants, isDefault];

      if (resolvedUserId) {
        params.push(resolvedUserId);
        sql += ` AND (p.user_id = $${params.length} OR u.id = $${params.length} OR cm.client_id = $${params.length} OR cim.external_client_id = $${params.length})`;
      }
      if (options.status === 'OPEN') {
        sql += ` AND p.quantity != 0`;
      } else if (options.status === 'CLOSED') {
        sql += ` AND p.quantity = 0`;
      }

      sql += ` ORDER BY p.updated_at DESC LIMIT $${params.length + 1};`;
      params.push(limit);

      const res = await pgDb.query(sql, params);
      for (const p of res.rows || []) {
        const uId = p.user_pk_id || p.user_id;
        const cId = p.unified_client_id || p.user_pk_id || p.user_id;
        const cName = p.client_name || '';
        const cEmail = p.client_email || '';

        const sym = p.symbol || p.instrument_id;
        const inst = findInstrument(sym);
        const qty = cleanNumeric(p.quantity);
        const side = qty > 0 ? 'BUY' : qty < 0 ? 'SELL' : 'CLOSED';
        const absQty = Math.abs(qty);

        let avgPrice = cleanNumeric(p.average_price);
        if (avgPrice === 0 && absQty > 0) {
          avgPrice = inst ? cleanNumeric(inst.lastPrice || inst.openPrice) : 1000;
        }

        const liveLtp = marketDataGateway.getLtp(sym);
        const ltp = liveLtp !== undefined ? cleanNumeric(liveLtp) : (inst ? cleanNumeric(inst.lastPrice) : avgPrice);
        const currentPrice = ltp;

        const unrealizedPnl = side === 'BUY'
          ? (currentPrice - avgPrice) * absQty
          : (avgPrice - currentPrice) * absQty;

        const realizedPnl = cleanNumeric(p.realized_pnl || 0);

        let usedMargin = cleanNumeric(p.margin_used || 0);
        if (usedMargin === 0 && absQty > 0) {
          usedMargin = inst?.intraday ? inst.intraday * absQty : (avgPrice * absQty * 0.2);
        }

        const totalInvested = avgPrice * absQty;
        const unrealizedPnlPct = totalInvested > 0 ? (unrealizedPnl / totalInvested) * 100 : 0;

        const hLinks = this.resolveHierarchyLinks(p);
        positions.push({
          id: p.id,
          position_id: p.id,
          tenant_id: p.tenant_id || cleanTenant,
          user_id: p.user_id,
          userId: p.user_id,
          user_pk_id: uId,
          clientId: cId,
          client_id: cId,
          masterId: hLinks.masterId,
          master_id: hLinks.masterId,
          brokerId: hLinks.brokerId,
          broker_id: hLinks.brokerId,
          subBrokerId: hLinks.subBrokerId,
          sub_broker_id: hLinks.subBrokerId,
          clientName: cName,
          client_name: cName,
          clientEmail: cEmail,
          client_email: cEmail,
          tradingUserId: p.user_id,
          trading_user_id: p.user_id,
          symbol: inst?.symbol || sym,
          instrument_id: p.instrument_id || sym,
          exchange: p.exchange || (inst as any)?.exchange || 'NSE',
          side,
          quantity: absQty,
          qty: absQty,
          raw_quantity: qty,
          avgPrice: Number(avgPrice.toFixed(2)),
          average_price: Number(avgPrice.toFixed(2)),
          averagePrice: Number(avgPrice.toFixed(2)),
          ltp: Number(currentPrice.toFixed(2)),
          current_price: Number(currentPrice.toFixed(2)),
          currentPrice: Number(currentPrice.toFixed(2)),
          used_margin: Number(usedMargin.toFixed(2)),
          margin_used: Number(usedMargin.toFixed(2)),
          usedMargin: Number(usedMargin.toFixed(2)),
          margin: Number(usedMargin.toFixed(2)),
          unrealized_pnl: Number(unrealizedPnl.toFixed(2)),
          unrealizedPnl: Number(unrealizedPnl.toFixed(2)),
          unrealizedPnL: Number(unrealizedPnl.toFixed(2)),
          mtmPnl: Number(unrealizedPnl.toFixed(2)),
          mtm_pnl: Number(unrealizedPnl.toFixed(2)),
          pnl: Number(unrealizedPnl.toFixed(2)),
          unrealized_pnl_percentage: Number(unrealizedPnlPct.toFixed(2)),
          realized_pnl: Number(realizedPnl.toFixed(2)),
          realizedPnl: Number(realizedPnl.toFixed(2)),
          status: qty !== 0 ? 'OPEN' : 'CLOSED',
          updated_at: p.updated_at ? new Date(p.updated_at).toISOString() : new Date().toISOString(),
        });
      }

      // Fallback: If 0 positions and no userId filter, check across all tenants in PostgreSQL (only for default tenant)
      if (positions.length === 0 && !resolvedUserId && isDefault) {
        let fallbackSql = `
          SELECT 
            p.*,
            u.id AS user_pk_id,
            u.full_name AS client_name,
            u.email AS client_email,
            u.parent_id,
            u.broker_id,
            u.hierarchy_path,
            COALESCE(cm.master_id, u.parent_id) as cm_master_id,
            COALESCE(cm.broker_id, u.broker_id) as cm_broker_id,
            cm.sub_broker_id as cm_sub_broker_id,
            COALESCE(cm.client_id, cim.external_client_id, u.id, p.user_id) AS unified_client_id
          FROM trading_positions p
          LEFT JOIN LATERAL (
            SELECT id, full_name, email, parent_id, broker_id, hierarchy_path FROM users
            WHERE LOWER(user_id) = LOWER(p.user_id) OR id = p.user_id
            ORDER BY created_at DESC LIMIT 1
          ) u ON true
          LEFT JOIN LATERAL (
            SELECT client_id, master_id, broker_id, sub_broker_id FROM client_mappings
            WHERE LOWER(user_id) = LOWER(p.user_id)
            ORDER BY created_at DESC LIMIT 1
          ) cm ON true
          LEFT JOIN LATERAL (
            SELECT external_client_id FROM client_identity_mappings
            WHERE LOWER(trading_user_id) = LOWER(p.user_id)
            ORDER BY created_at DESC LIMIT 1
          ) cim ON true
        `;
        const fbParams: any[] = [];
        if (options.status === 'OPEN') {
          fallbackSql += ` WHERE p.quantity != 0`;
        } else if (options.status === 'CLOSED') {
          fallbackSql += ` WHERE p.quantity = 0`;
        }
        fallbackSql += ` ORDER BY p.updated_at DESC LIMIT $${fbParams.length + 1};`;
        fbParams.push(limit);
        const fbRes = await pgDb.query(fallbackSql, fbParams);
        for (const p of fbRes.rows || []) {
          const uId = p.user_pk_id || p.user_id;
          const cId = p.unified_client_id || p.user_pk_id || p.user_id;
          const cName = p.client_name || '';
          const cEmail = p.client_email || '';

          const sym = p.symbol || p.instrument_id;
          const inst = findInstrument(sym);
          const qty = cleanNumeric(p.quantity);
          const side = qty > 0 ? 'BUY' : qty < 0 ? 'SELL' : 'CLOSED';
          const absQty = Math.abs(qty);

          let avgPrice = cleanNumeric(p.average_price);
          if (avgPrice === 0 && absQty > 0) {
            avgPrice = inst ? cleanNumeric(inst.lastPrice || inst.openPrice) : 1000;
          }

          const liveLtp = marketDataGateway.getLtp(sym);
          const ltp = liveLtp !== undefined ? cleanNumeric(liveLtp) : (inst ? cleanNumeric(inst.lastPrice) : avgPrice);
          const currentPrice = ltp;

          const unrealizedPnl = side === 'BUY'
            ? (currentPrice - avgPrice) * absQty
            : (avgPrice - currentPrice) * absQty;

          const realizedPnl = cleanNumeric(p.realized_pnl || 0);

          let usedMargin = cleanNumeric(p.margin_used || 0);
          if (usedMargin === 0 && absQty > 0) {
            usedMargin = inst?.intraday ? inst.intraday * absQty : (avgPrice * absQty * 0.2);
          }

          const totalInvested = avgPrice * absQty;
          const unrealizedPnlPct = totalInvested > 0 ? (unrealizedPnl / totalInvested) * 100 : 0;

          const hLinks = this.resolveHierarchyLinks(p);
          positions.push({
            id: p.id,
            position_id: p.id,
            tenant_id: p.tenant_id || cleanTenant,
            user_id: p.user_id,
            userId: p.user_id,
            user_pk_id: uId,
            clientId: cId,
            client_id: cId,
            masterId: hLinks.masterId,
            master_id: hLinks.masterId,
            brokerId: hLinks.brokerId,
            broker_id: hLinks.brokerId,
            subBrokerId: hLinks.subBrokerId,
            sub_broker_id: hLinks.subBrokerId,
            clientName: cName,
            client_name: cName,
            clientEmail: cEmail,
            client_email: cEmail,
            tradingUserId: p.user_id,
            trading_user_id: p.user_id,
            symbol: inst?.symbol || sym,
            instrument_id: p.instrument_id || sym,
            exchange: p.exchange || (inst as any)?.exchange || 'NSE',
            side,
            quantity: absQty,
            qty: absQty,
            raw_quantity: qty,
            avgPrice: Number(avgPrice.toFixed(2)),
            average_price: Number(avgPrice.toFixed(2)),
            averagePrice: Number(avgPrice.toFixed(2)),
            ltp: Number(currentPrice.toFixed(2)),
            current_price: Number(currentPrice.toFixed(2)),
            currentPrice: Number(currentPrice.toFixed(2)),
            used_margin: Number(usedMargin.toFixed(2)),
            margin_used: Number(usedMargin.toFixed(2)),
            usedMargin: Number(usedMargin.toFixed(2)),
            margin: Number(usedMargin.toFixed(2)),
            unrealized_pnl: Number(unrealizedPnl.toFixed(2)),
            unrealizedPnl: Number(unrealizedPnl.toFixed(2)),
            unrealizedPnL: Number(unrealizedPnl.toFixed(2)),
            mtmPnl: Number(unrealizedPnl.toFixed(2)),
            mtm_pnl: Number(unrealizedPnl.toFixed(2)),
            pnl: Number(unrealizedPnl.toFixed(2)),
            unrealized_pnl_percentage: Number(unrealizedPnlPct.toFixed(2)),
            realized_pnl: Number(realizedPnl.toFixed(2)),
            realizedPnl: Number(realizedPnl.toFixed(2)),
            status: qty !== 0 ? 'OPEN' : 'CLOSED',
            updated_at: p.updated_at ? new Date(p.updated_at).toISOString() : new Date().toISOString(),
          });
        }
      }
    } catch {
      // Degraded fallback
    }

    // MERGE with in-memory tradingStore positions
    const seenPosKeys = new Set(positions.map((p) => `${p.user_id}_${p.symbol || p.instrument_id}`));
    const seenPosIds = new Set(positions.map((p) => p.id));
    const allMemPositions = getAllTenantPositions();
    for (const item of allMemPositions) {
      if (!isDefault && item.tenantId.toLowerCase() !== cleanTenant.toLowerCase()) {
        continue;
      }
      const p = item.position;
      const key = `${p.userId || 'demo-trader'}_${p.symbol}`;
      if (!seenPosKeys.has(key) && !seenPosIds.has(p.id)) {
        if (resolvedUserId && p.userId && p.userId.toLowerCase() !== resolvedUserId.toLowerCase()) {
          continue;
        }
        const qty = Number(p.qty || (p as any).quantity || 0);
        const isOpen = qty !== 0;
        if (options.status === 'OPEN' && !isOpen) continue;
        if (options.status === 'CLOSED' && isOpen) continue;

        seenPosKeys.add(key);
        seenPosIds.add(p.id);

        const memUser = db.findUserByUserId(p.userId || '') || db.findUserById(p.userId || '');
        const uId = memUser?.id || p.userId || resolvedUserId || 'demo-trader';
        const cId = memUser?.id || p.userId || resolvedUserId || 'demo-trader';
        const cName = memUser?.full_name || '';
        const cEmail = memUser?.email || '';

        const inst = findInstrument(p.symbol);
        const avgPrice = cleanNumeric(p.avgPrice || (p as any).average_price || (p as any).averagePrice || (inst?.lastPrice || 1000));
        const liveLtp = marketDataGateway.getLtp(p.symbol);
        const ltp = liveLtp !== undefined ? cleanNumeric(liveLtp) : (inst ? cleanNumeric(inst.lastPrice) : cleanNumeric(p.ltp || (p as any).current_price || (p as any).currentPrice || avgPrice));
        const side = (p.type || (qty >= 0 ? 'BUY' : 'SELL')).toUpperCase() as 'BUY' | 'SELL';
        const absQty = Math.abs(qty);
        const pnl = Number(side === 'BUY' ? (ltp - avgPrice) * absQty : (avgPrice - ltp) * absQty);
        const totalInvested = avgPrice * absQty;
        const unrealizedPnlPct = totalInvested > 0 ? (pnl / totalInvested) * 100 : 0;
        const marginUsed = cleanNumeric((p as any).margin_used || (p as any).marginUsed || (p as any).usedMargin || ((inst?.intraday || 30000) * (p.lots || 1)));
        const hLinks = this.resolveHierarchyLinks(memUser || p);

        positions.push({
          id: p.id,
          position_id: p.id,
          tenant_id: item.tenantId || cleanTenant,
          user_id: uId,
          userId: uId,
          clientId: cId,
          client_id: cId,
          masterId: hLinks.masterId,
          master_id: hLinks.masterId,
          brokerId: hLinks.brokerId,
          broker_id: hLinks.brokerId,
          subBrokerId: hLinks.subBrokerId,
          sub_broker_id: hLinks.subBrokerId,
          clientName: cName,
          client_name: cName,
          clientEmail: cEmail,
          client_email: cEmail,
          tradingUserId: p.userId || resolvedUserId || 'demo-trader',
          trading_user_id: p.userId || resolvedUserId || 'demo-trader',
          symbol: inst?.symbol || p.symbol,
          instrument_id: p.symbol,
          exchange: (inst as any)?.exchange || 'NSE',
          side,
          quantity: absQty,
          qty: absQty,
          raw_quantity: side === 'BUY' ? absQty : -absQty,
          avgPrice: Number(avgPrice.toFixed(2)),
          average_price: Number(avgPrice.toFixed(2)),
          averagePrice: Number(avgPrice.toFixed(2)),
          ltp: Number(ltp.toFixed(2)),
          current_price: Number(ltp.toFixed(2)),
          currentPrice: Number(ltp.toFixed(2)),
          used_margin: Number(marginUsed.toFixed(2)),
          margin_used: Number(marginUsed.toFixed(2)),
          usedMargin: Number(marginUsed.toFixed(2)),
          margin: Number(marginUsed.toFixed(2)),
          unrealized_pnl: Number(pnl.toFixed(2)),
          unrealizedPnl: Number(pnl.toFixed(2)),
          unrealizedPnL: Number(pnl.toFixed(2)),
          mtmPnl: Number(pnl.toFixed(2)),
          mtm_pnl: Number(pnl.toFixed(2)),
          pnl: Number(pnl.toFixed(2)),
          unrealized_pnl_percentage: Number(unrealizedPnlPct.toFixed(2)),
          realized_pnl: 0,
          realizedPnl: 0,
          status: isOpen ? 'OPEN' : 'CLOSED',
          updated_at: (p as any).timestamp || new Date().toISOString(),
        });
      }
    }

    return {
      tenant_id: cleanTenant,
      count: positions.length,
      total: positions.length,
      data_state: 'authoritative',
      positions: positions.slice(0, limit),
    };
  }

  /**
   * GET /trading/risk-summary & GET /risk/summary
   */
  public async getRiskSummary(tenantId: string) {
    const cleanTenant = sanitizeTenant(tenantId) || 'TNT-001';
    const isDefault = isDefaultTenant(cleanTenant);
    const positionsRes = await this.getPositions(cleanTenant);
    const positions = positionsRes.positions;
    const openPositions = positions.filter((p: any) => Number(p.quantity) !== 0);

    const totalUsedMargin = openPositions.reduce((sum: number, p: any) => sum + Number(p.used_margin || 0), 0);
    const totalUnrealizedPnl = openPositions.reduce((sum: number, p: any) => sum + Number(p.unrealized_pnl || 0), 0);
    const totalExposure = openPositions.reduce(
      (sum: number, p: any) => sum + Math.abs(Number(p.quantity)) * Number(p.average_price),
      0
    );

    // Get all wallets for tenant and default fallbacks
    const searchTenants = getSearchTenants(cleanTenant);
    let walletsRes = await pgDb.query(
      `SELECT available_balance, blocked_balance, used_margin, user_id FROM trading_wallets WHERE tenant_id = ANY($1) OR $2 = true`,
      [searchTenants, isDefault]
    ).catch(() => ({ rows: [] }));

    if (walletsRes.rows.length === 0) {
      walletsRes = await pgDb.query(`SELECT available_balance, blocked_balance, used_margin, user_id FROM trading_wallets;`).catch(() => ({ rows: [] }));
    }

    const seenWallets = new Set<string>();
    let totalAvailableBalance = 0;
    let totalBlockedBalance = 0;
    for (const r of walletsRes.rows) {
      if (!seenWallets.has(r.user_id)) {
        seenWallets.add(r.user_id);
        totalAvailableBalance += Number(r.available_balance || 0);
        totalBlockedBalance += Number(r.blocked_balance || 0);
      }
    }

    if (totalAvailableBalance === 0) {
      const allMemWallets = getAllTenantWallets();
      for (const [tId, w] of Object.entries(allMemWallets)) {
        if (!seenWallets.has(tId)) {
          seenWallets.add(tId);
          totalAvailableBalance += Number(w.availableBalance || 0);
          totalBlockedBalance += Number(w.blockedBalance || 0);
        }
      }
      if (totalAvailableBalance === 0) {
        const allUsers = db.getAllUsers();
        for (const u of allUsers) {
          if (!seenWallets.has(u.user_id)) {
            seenWallets.add(u.user_id);
            totalAvailableBalance += Number(u.demo_balance !== undefined ? u.demo_balance : 0);
          }
        }
      }
    }

    const totalEquity = totalAvailableBalance + totalBlockedBalance + totalUsedMargin + totalUnrealizedPnl;
    const marginUtilization = totalEquity > 0 ? (totalUsedMargin / totalEquity) * 100 : 0;
    const emergencyStatus = emergencyStateCache.get(cleanTenant);

    return {
      tenant_id: cleanTenant,
      data_state: 'authoritative',
      timestamp: new Date().toISOString(),
      trading_halted: emergencyStatus.tradingHalted,
      tenant_frozen: emergencyStatus.tenantFrozen,
      total_equity: totalEquity,
      total_available_margin: totalAvailableBalance,
      total_used_margin: totalUsedMargin,
      total_blocked_balance: totalBlockedBalance,
      unrealized_pnl: totalUnrealizedPnl,
      total_exposure: totalExposure,
      margin_utilization: Number(marginUtilization.toFixed(2)),
      open_positions_count: openPositions.length,
      margin_breaches_count: marginUtilization > 100 ? 1 : 0,
      risk_level: marginUtilization > 90 ? 'CRITICAL' : marginUtilization > 75 ? 'WARNING' : 'NORMAL',
    };
  }

  /**
   * GET /trading/clients/:clientId/account
   */
  public async getClientAccount(tenantId: string, clientId: string) {
    const resolvedUserId = await this.resolveTradingUserId(tenantId, clientId);
    const user = db.findUserByUserId(resolvedUserId) || db.findUserById(resolvedUserId);

    if (!user) {
      const err = new Error(`Trading client '${clientId}' not found.`);
      (err as any).statusCode = 404;
      throw err;
    }

    const userTenant = user.tenant_id || 'vertex-default';
    if (
      userTenant.toLowerCase() !== tenantId.toLowerCase() &&
      !(isDefaultTenant(tenantId) && isDefaultTenant(userTenant))
    ) {
      const err = new Error(`Tenant mismatch: Client belongs to '${user.tenant_id}', not '${tenantId}'.`);
      (err as any).statusCode = 403;
      (err as any).code = 'TENANT_MISMATCH';
      throw err;
    }

    // Get mapping across search tenants
    let mapping = await postgresClientMappingRepository.findByTradingUserId(tenantId, resolvedUserId);
    if (!mapping && isDefaultTenant(tenantId)) {
      for (const st of getSearchTenants(tenantId)) {
        mapping = await postgresClientMappingRepository.findByTradingUserId(st, resolvedUserId);
        if (mapping) break;
      }
    }

    // Get wallet across search tenants
    let wallet = await postgresWalletRepository.getWallet(tenantId, resolvedUserId);
    if (!wallet && isDefaultTenant(tenantId)) {
      for (const st of getSearchTenants(tenantId)) {
        wallet = await postgresWalletRepository.getWallet(st, resolvedUserId);
        if (wallet) break;
      }
    }
    if (!wallet) {
      const isDemo = user.account_type === 'demo' || user.user_id.toLowerCase().includes('demo');
      const initialBal = isDemo ? (user.demo_balance !== undefined ? Number(user.demo_balance) : 1000000.0) : 0.0;
      wallet = await postgresWalletRepository.getOrCreateWallet(
        tenantId,
        resolvedUserId,
        initialBal
      );
    }

    // Get positions across search tenants
    const posRes = await this.getPositions(tenantId, { userId: resolvedUserId });
    const positions = posRes.positions;
    const openPositions = positions.filter((p: any) => Number(p.quantity) !== 0);

    // Get orders across search tenants
    const ordersRes = await this.getOrders(tenantId, { userId: resolvedUserId });
    const orders = ordersRes.orders;
    const pendingOrders = orders.filter((o: any) => o.status === 'PENDING' || (o.status as string) === 'SUBMITTED' || (o.status as string) === 'OPEN');

    // Get trades across search tenants
    const tradesRes = await this.getTrades(tenantId, { userId: resolvedUserId });
    const trades = tradesRes.trades;

    const realizedPnl = positions.reduce((sum: number, p: any) => sum + Number(p.realized_pnl || 0), 0);
    const unrealizedPnl = positions.reduce((sum: number, p: any) => sum + Number(p.unrealized_pnl || 0), 0);
    const usedMargin = openPositions.reduce((sum: number, p: any) => sum + Number(p.margin_used || 0), 0);

    const availableBalance = wallet.available_balance;
    const equity = availableBalance + usedMargin + unrealizedPnl;
    const availableMargin = Math.max(0, equity - usedMargin);
    const freeMargin = availableMargin;

    const totalTurnover = trades.reduce((sum: number, t: any) => sum + Number(t.execution_value || 0), 0);

    return {
      tenant_id: tenantId,
      trading_user_id: user.user_id,
      external_client_id: mapping?.external_client_id || null,
      external_client_code: mapping?.external_client_code || null,
      identity: {
        id: user.id,
        user_id: user.user_id,
        full_name: user.full_name,
        mobile: user.mobile,
        email: user.email || null,
        role: user.role,
        hierarchy_path: user.hierarchy_path,
        company: user.company || null,
        is_frozen: user.is_frozen || false,
        status: user.status,
        created_at: user.created_at,
        last_login_at: user.last_login_at || null,
      },
      account: {
        status: user.status,
        is_frozen: user.is_frozen || false,
        currency: 'INR',
        balance: availableBalance + usedMargin,
        wallet_available_balance: availableBalance,
        wallet_blocked_balance: wallet.blocked_balance,
        equity,
        available_margin: availableMargin,
        used_margin: usedMargin,
        free_margin: freeMargin,
        margin_utilization: equity > 0 ? Number(((usedMargin / equity) * 100).toFixed(2)) : 0,
        realized_pnl: realizedPnl,
        unrealized_pnl: unrealizedPnl,
        net_pnl: realizedPnl + unrealizedPnl,
        total_turnover: totalTurnover,
        open_positions_count: openPositions.length,
        pending_orders_count: pendingOrders.length,
        total_orders_count: orders.length,
        total_trades_count: trades.length,
        risk_status: usedMargin > equity ? 'BREACH' : usedMargin / (equity || 1) > 0.8 ? 'WARNING' : 'NORMAL',
      },
      data_state: 'authoritative',
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * GET /trading/clients/:clientId/ledger
   */
  public async getClientLedger(tenantId: string, clientId: string) {
    const resolvedUserId = await this.resolveTradingUserId(tenantId, clientId);
    let entries = await postgresLedgerRepository.getByUserId(resolvedUserId, tenantId);
    if (entries.length === 0 && isDefaultTenant(tenantId)) {
      for (const st of getSearchTenants(tenantId)) {
        const fb = await postgresLedgerRepository.getByUserId(resolvedUserId, st);
        if (fb.length > 0) {
          entries = fb;
          break;
        }
      }
    }
    if (entries.length === 0) {
      entries = await postgresLedgerRepository.getByUserId(resolvedUserId).catch(() => []);
    }

    // Merge with in-memory tenant ledger and JsonLedgerRepository
    const seenIds = new Set(entries.map((e) => e.id));
    const memEntries = getAllTenantLedger();
    for (const item of memEntries) {
      const e = item.entry;
      if (!seenIds.has(e.id) && e.user_id && e.user_id.toLowerCase() === resolvedUserId.toLowerCase()) {
        seenIds.add(e.id);
        entries.push(e);
      }
    }
    try {
      const jsonEntries = await jsonLedgerRepository.getByUserId(resolvedUserId);
      for (const je of jsonEntries) {
        if (!seenIds.has(je.id)) {
          seenIds.add(je.id);
          entries.push({ ...je, tenant_id: tenantId });
        }
      }
    } catch {}

    return {
      tenant_id: tenantId,
      user_id: resolvedUserId,
      count: entries.length,
      data_state: 'authoritative',
      ledger: entries,
    };
  }

  /**
   * GET /trading/clients/:clientId/funds
   */
  public async getClientFunds(tenantId: string, clientId: string) {
    const resolvedUserId = await this.resolveTradingUserId(tenantId, clientId);
    let transactions = await postgresFundTransactionRepository.getByTenant(tenantId, resolvedUserId);
    if (transactions.length === 0 && isDefaultTenant(tenantId)) {
      for (const st of getSearchTenants(tenantId)) {
        const fb = await postgresFundTransactionRepository.getByTenant(st, resolvedUserId);
        if (fb.length > 0) {
          transactions = fb;
          break;
        }
      }
    }
    if (transactions.length === 0) {
      transactions = await postgresFundTransactionRepository.getByTenant(undefined, resolvedUserId).catch(() => []);
    }

    // Merge with in-memory tenant fund transactions
    const seenTxIds = new Set(transactions.map((t) => t.id));
    const allMemFunds = getAllTenantFundTransactions();
    for (const item of allMemFunds) {
      const tx = item.tx;
      if (!seenTxIds.has(tx.id) && tx.userId && tx.userId.toLowerCase() === resolvedUserId.toLowerCase()) {
        seenTxIds.add(tx.id);
        transactions.push({
          id: tx.id,
          transactionId: tx.id,
          clientCode: (tx.userId || resolvedUserId).toUpperCase(),
          userId: tx.userId || resolvedUserId,
          tenantId: item.tenantId || tenantId,
          amount: Number(tx.amount),
          type: tx.type,
          method: tx.paymentMethod || 'BANK_TRANSFER',
          paymentMethod: tx.paymentMethod || 'BANK_TRANSFER',
          reference: tx.referenceId || tx.id,
          referenceId: tx.referenceId,
          status: tx.status,
          approvedBy: (tx as any).approvedBy || null,
          approvedAt: (tx as any).approvedAt || null,
          rejectedBy: (tx as any).rejectedBy || null,
          rejectedAt: (tx as any).rejectedAt || null,
          failureReason: (tx as any).failureReason || null,
          createdAt: tx.createdAt || new Date().toISOString(),
          updatedAt: (tx as any).updatedAt || new Date().toISOString(),
        } as any);
      }
    }

    return {
      tenant_id: tenantId,
      user_id: resolvedUserId,
      count: transactions.length,
      data_state: 'authoritative',
      transactions,
    };
  }

  /**
   * GET /trading/financial-summary
   * Canonical consolidated financial aggregator across the tenant.
   */
  public async getFinancialSummary(tenantId: string) {
    const cleanTenant = sanitizeTenant(tenantId) || 'TNT-001';
    const isDefault = isDefaultTenant(cleanTenant);
    let allUsers = db.getAllUsers();
    if (!isDefault) {
      const searchTenants = getSearchTenants(cleanTenant).map((t) => t.toLowerCase());
      allUsers = allUsers.filter((u) => searchTenants.includes((u.tenant_id || 'vertex-default').toLowerCase()) || !u.tenant_id);
    }
    let totalUsers = allUsers.length;
    let activeUsers = allUsers.filter((u) => u.status === 'active' || u.status === 'ACTIVE').length;
    try {
      const pgRes = await pgDb.query(`SELECT count(*) as count, count(*) FILTER (WHERE status = 'active' OR status = 'ACTIVE') as active_count FROM users;`);
      const pgCount = parseInt(pgRes.rows[0]?.count, 10);
      const pgActive = parseInt(pgRes.rows[0]?.active_count, 10);
      if (pgCount > totalUsers) {
        totalUsers = pgCount;
        activeUsers = pgActive || pgCount;
      }
    } catch {}

    const positionsRes = await this.getPositions(cleanTenant);
    const positions = positionsRes.positions;
    const openPositions = positions.filter((p: any) => Number(p.quantity) !== 0);

    const tradesRes = await this.getTrades(cleanTenant);
    const trades = tradesRes.trades;
    const totalTurnover = trades.reduce((sum: number, t: any) => sum + Number(t.execution_value || 0), 0);
    const commissionEarned = trades.reduce((sum: number, t: any) => sum + Number(t.commission || 0), 0);
    const feesEarned = trades.reduce((sum: number, t: any) => sum + Number(t.fees || 0), 0);

    const realizedPnl = positions.reduce((sum: number, p: any) => sum + Number(p.realized_pnl || 0), 0);
    const unrealizedPnl = positions.reduce((sum: number, p: any) => sum + Number(p.unrealized_pnl || 0), 0);
    const netPnl = realizedPnl + unrealizedPnl;

    let walletsRes = await pgDb.query(
      `SELECT available_balance, blocked_balance, used_margin, user_id FROM trading_wallets WHERE tenant_id = ANY($1) OR $2 = true`,
      [getSearchTenants(cleanTenant), isDefault]
    ).catch(() => ({ rows: [] }));

    if (walletsRes.rows.length === 0) {
      walletsRes = await pgDb.query(`SELECT available_balance, blocked_balance, used_margin, user_id FROM trading_wallets;`).catch(() => ({ rows: [] }));
    }

    const seenWallets = new Set<string>();
    let totalAvailableBalance = 0;
    let totalBlockedBalance = 0;
    for (const r of walletsRes.rows) {
      if (!seenWallets.has(r.user_id)) {
        seenWallets.add(r.user_id);
        totalAvailableBalance += Number(r.available_balance || 0);
        totalBlockedBalance += Number(r.blocked_balance || 0);
      }
    }
    if (totalAvailableBalance === 0) {
      const allMemWallets = getAllTenantWallets();
      for (const [tId, w] of Object.entries(allMemWallets)) {
        if (!seenWallets.has(tId)) {
          seenWallets.add(tId);
          totalAvailableBalance += Number(w.availableBalance || 0);
          totalBlockedBalance += Number(w.blockedBalance || 0);
        }
      }
      if (totalAvailableBalance === 0) {
        const allUsers = db.getAllUsers();
        for (const u of allUsers) {
          if (!seenWallets.has(u.user_id)) {
            seenWallets.add(u.user_id);
            totalAvailableBalance += Number(u.demo_balance !== undefined ? u.demo_balance : 0);
          }
        }
      }
    }
    const totalUsedMargin = openPositions.reduce((sum: number, p: any) => sum + Number(p.margin_used || 0), 0);
    const totalEquity = totalAvailableBalance + totalBlockedBalance + totalUsedMargin + unrealizedPnl;
    const totalAvailableMargin = Math.max(0, totalEquity - totalUsedMargin);

    // Fund transactions
    let pendingDeposits = await postgresFundTransactionRepository.getByTenant(cleanTenant, undefined, 'DEPOSIT', 'PENDING');
    let pendingWithdrawals = await postgresFundTransactionRepository.getByTenant(cleanTenant, undefined, 'WITHDRAWAL', 'PENDING');
    if (pendingDeposits.length === 0 && isDefault) {
      pendingDeposits = await postgresFundTransactionRepository.getByTenant(undefined, undefined, 'DEPOSIT', 'PENDING');
    }
    if (pendingWithdrawals.length === 0 && isDefault) {
      pendingWithdrawals = await postgresFundTransactionRepository.getByTenant(undefined, undefined, 'WITHDRAWAL', 'PENDING');
    }

    // Merge in-memory pending fund transactions
    const allMemFunds = getAllTenantFundTransactions();
    for (const item of allMemFunds) {
      const tx = item.tx;
      if (tx.status === 'PENDING') {
        if (tx.type === 'DEPOSIT' && !pendingDeposits.some((d) => d.id === tx.id)) {
          pendingDeposits.push(tx as any);
        } else if (tx.type === 'WITHDRAWAL' && !pendingWithdrawals.some((w) => w.id === tx.id)) {
          pendingWithdrawals.push(tx as any);
        }
      }
    }

    const pendingDepositAmount = pendingDeposits.reduce((sum, d) => sum + Number(d.amount || 0), 0);
    const pendingWithdrawalAmount = pendingWithdrawals.reduce((sum, w) => sum + Number(w.amount || 0), 0);

    return {
      tenant_id: cleanTenant,
      data_state: 'authoritative',
      timestamp: new Date().toISOString(),
      total_users: totalUsers,
      active_users: activeUsers,
      total_balance: totalAvailableBalance + totalUsedMargin,
      total_equity: totalEquity,
      total_used_margin: totalUsedMargin,
      total_available_margin: totalAvailableMargin,
      open_positions: openPositions.length,
      total_turnover: totalTurnover,
      realized_pnl: realizedPnl,
      unrealized_pnl: unrealizedPnl,
      net_pnl: netPnl,
      pending_deposit_count: pendingDeposits.length,
      pending_deposit_amount: pendingDepositAmount,
      pending_withdrawal_count: pendingWithdrawals.length,
      pending_withdrawal_amount: pendingWithdrawalAmount,
      commission_earned: commissionEarned,
      fees_earned: feesEarned,
    };
  }

  /**
   * Links or updates an external client identity mapping
   */
  public async linkClientIdentity(
    tenantId: string,
    tradingUserId: string,
    externalClientId?: string | null,
    externalClientCode?: string | null
  ) {
    const user = db.findUserByUserId(tradingUserId) || db.findUserById(tradingUserId);
    if (!user) {
      const err = new Error(`Trading user '${tradingUserId}' not found.`);
      (err as any).statusCode = 404;
      throw err;
    }

    const mapping = await postgresClientMappingRepository.createOrUpdate(
      tenantId,
      user.user_id,
      externalClientId,
      externalClientCode
    );

    auditService.logEmergencyEvent({
      action: 'CLIENT_IDENTITY_MAPPED',
      source: 'CENTRAL_ADMIN',
      tenantId,
      result: {
        tradingUserId: user.user_id,
        externalClientId,
        externalClientCode,
      },
    });

    this.clearReadCache(['clients', 'snapshot']);
    return mapping;
  }

  /**
   * Creates a deposit or withdrawal fund request
   */
  public async createFundTransaction(
    tenantId: string,
    userId: string,
    type: 'DEPOSIT' | 'WITHDRAWAL',
    amount: number,
    paymentMethod = 'BANK_TRANSFER',
    referenceId?: string
  ) {
    const resolvedUserId = await this.resolveTradingUserId(tenantId, userId);
    const txId = `tx-${Date.now()}-${crypto.randomUUID().substring(0, 8)}`;

    const tx = await postgresFundTransactionRepository.create({
      id: txId,
      tenant_id: tenantId,
      user_id: resolvedUserId,
      transaction_type: type,
      amount,
      status: 'PENDING',
      payment_method: paymentMethod,
      reference_id: referenceId,
    });

    const eventType = type === 'DEPOSIT' ? 'deposit.created' : 'withdrawal.created';
    const hLinks = this.resolveHierarchyLinks({ user_id: resolvedUserId });
    const currentWallet = await postgresWalletRepository.getOrCreateWallet(tenantId, resolvedUserId).catch(() => null);
    const curAvail = Number(currentWallet?.available_balance ?? 0);
    const fundPayload = {
      id: txId,
      transactionId: txId,
      clientCode: resolvedUserId.toUpperCase(),
      tenantId,
      masterId: hLinks.masterId,
      brokerId: hLinks.brokerId,
      subBrokerId: hLinks.subBrokerId,
      userId: resolvedUserId,
      clientId: resolvedUserId,
      tradingUserId: resolvedUserId,
      amount: Number(amount),
      balance: curAvail,
      availableBalance: curAvail,
      walletBalance: curAvail,
      ledgerBalance: curAvail,
      type,
      status: 'PENDING' as const,
      method: paymentMethod,
      paymentMethod,
      reference: referenceId || txId,
      referenceId,
      createdAt: tx.created_at || new Date().toISOString(),
      timestamp: new Date().toISOString(),
    };

    // Enqueue outbox event for durable delivery
    await transactionalOutboxService.enqueue({
      eventId: `evt-fund-${txId}`,
      eventType,
      tenantId,
      payload: fundPayload,
    });

    // In-memory dual-write to tradingStore
    const memTx = {
      id: txId,
      userId: resolvedUserId,
      type,
      amount: Number(amount),
      paymentMethod,
      referenceId,
      status: 'PENDING' as const,
      createdAt: tx.created_at || new Date().toISOString(),
    };
    addTenantFundTransaction(tenantId, memTx);
    if (tenantId !== 'TNT-001') {
      addTenantFundTransaction('TNT-001', memTx);
    }
    if (tenantId !== 'vertex-default') {
      addTenantFundTransaction('vertex-default', memTx);
    }

    // Dispatch asynchronous internal event for Central Admin
    internalEventDispatcher.dispatchFundTransaction(eventType, fundPayload).catch((e) =>
      console.warn(`[Event] ${eventType} dispatch warning:`, e)
    );

    // Real-time WebSocket delivery to client and broker panel
    tradingWebSocketServer.broadcastToTenant(
      tenantId,
      'fund.created',
      fundPayload,
      (ws) => ws.userId === resolvedUserId || ['SUPER_ADMIN', 'MASTER', 'BROKER', 'SUB_BROKER'].includes(ws.role)
    );
    tradingWebSocketServer.broadcastToTenant(
      tenantId,
      'fund.requested',
      fundPayload,
      (ws) => ws.userId === resolvedUserId || ['SUPER_ADMIN', 'MASTER', 'BROKER', 'SUB_BROKER'].includes(ws.role)
    );

    this.clearReadCache(['funds', 'clients', 'snapshot']);
    return tx;
  }

  /**
   * Approves or rejects a fund transaction and adjusts authoritative wallet & immutable ledger
   */
  public async processFundTransaction(
    tenantId: string,
    txId: string,
    action: 'APPROVE' | 'REJECT',
    adminId = 'CENTRAL_ADMIN',
    reason?: string
  ) {
    const tx = await postgresFundTransactionRepository.findById(tenantId, txId);
    if (!tx) {
      const manualReq = await postgresManualDepositRepository.getById(txId);
      if (manualReq) {
        const { manualDepositService } = await import('./ManualDepositService.ts');
        const effectiveTenant = manualReq.tenant_id || tenantId || 'vertex-default';
        const adminUserObj = { userId: adminId, role: 'SUPER_ADMIN', fullName: adminId };
        if (action === 'APPROVE') {
          const approved = await manualDepositService.approveRequest(effectiveTenant, txId, adminUserObj);
          this.clearReadCache(['funds', 'clients', 'snapshot']);
          return approved;
        } else {
          const rejected = await manualDepositService.rejectRequest(effectiveTenant, txId, adminUserObj, reason);
          this.clearReadCache(['funds', 'clients', 'snapshot']);
          return rejected;
        }
      }
      const err = new Error(`Fund transaction '${txId}' not found for tenant '${tenantId}'.`);
      (err as any).statusCode = 404;
      throw err;
    }

    if (tx.status !== 'PENDING') {
      const err = new Error(`Fund transaction '${txId}' is already in state '${tx.status}'.`);
      (err as any).statusCode = 400;
      throw err;
    }

    if (action === 'REJECT') {
      const updated = await postgresFundTransactionRepository.updateStatus(tenantId, txId, 'REJECTED', adminId, reason);

      // If this was a withdrawal that had margin blocked, refund it back to available_balance
      if (tx.transaction_type === 'WITHDRAWAL') {
        try {
          const currentW = await postgresWalletRepository.getOrCreateWallet(tenantId, tx.user_id);
          if ((currentW.blocked_balance || 0) >= Number(tx.amount)) {
            const refundAvail = Number((currentW.available_balance + Number(tx.amount)).toFixed(2));
            const refundBlock = Math.max(0, Number(((currentW.blocked_balance || 0) - Number(tx.amount)).toFixed(2)));
            await postgresWalletRepository.updateWallet(tenantId, tx.user_id, {
              available_balance: refundAvail,
              blocked_balance: refundBlock,
            });
            for (const t of [tenantId, 'TNT-001', 'vertex-default']) {
              const memW = getTenantWallet(t);
              memW.availableBalance = Number((memW.availableBalance + Number(tx.amount)).toFixed(2));
              if (memW.blockedBalance) {
                memW.blockedBalance = Math.max(0, Number((memW.blockedBalance - Number(tx.amount)).toFixed(2)));
              }
            }
          }
        } catch (unblockErr) {
          console.warn('[Funds] Failed to unblock rejected withdrawal margin:', unblockErr);
        }
      }

      const eventType = tx.transaction_type === 'DEPOSIT' ? 'deposit.rejected' : 'withdrawal.rejected';
      const hLinks = this.resolveHierarchyLinks({ user_id: tx.user_id });
      const currentWallet = await postgresWalletRepository.getOrCreateWallet(tenantId, tx.user_id).catch(() => null);
      const curAvail = Number(currentWallet?.available_balance ?? 0);
      const rejectPayload = {
        id: txId,
        transactionId: txId,
        clientCode: tx.user_id.toUpperCase(),
        tenantId,
        masterId: hLinks.masterId,
        brokerId: hLinks.brokerId,
        subBrokerId: hLinks.subBrokerId,
        userId: tx.user_id,
        clientId: tx.user_id,
        tradingUserId: tx.user_id,
        amount: Number(tx.amount),
        balance: curAvail,
        availableBalance: curAvail,
        walletBalance: curAvail,
        ledgerBalance: curAvail,
        type: tx.transaction_type,
        status: 'REJECTED' as const,
        method: tx.payment_method || 'BANK_TRANSFER',
        paymentMethod: tx.payment_method || 'BANK_TRANSFER',
        reference: tx.reference_id || txId,
        referenceId: tx.reference_id,
        reason,
        createdAt: tx.created_at || new Date().toISOString(),
        timestamp: new Date().toISOString(),
      };

      await transactionalOutboxService.enqueue({
        eventId: `evt-fund-rej-${txId}`,
        eventType,
        tenantId,
        payload: rejectPayload,
      });

      internalEventDispatcher.dispatchFundTransaction(eventType, rejectPayload).catch((e) =>
        console.warn(`[Event] ${eventType} dispatch warning:`, e)
      );

      // In-memory update for fund transaction
      for (const t of [tenantId, 'TNT-001', 'vertex-default']) {
        const memTxs = getTenantFundTransactions(t);
        const existingMemTx = memTxs.find((it) => it.id === txId);
        if (existingMemTx) {
          existingMemTx.status = 'REJECTED';
          (existingMemTx as any).rejectedBy = adminId;
          (existingMemTx as any).failureReason = reason;
        }
      }

      // Real-time WebSocket delivery to client and broker panel
      tradingWebSocketServer.broadcastToTenant(
        tenantId,
        'fund.updated',
        rejectPayload,
        (ws) => ws.userId === tx.user_id || ['SUPER_ADMIN', 'MASTER', 'BROKER', 'SUB_BROKER'].includes(ws.role)
      );
      tradingWebSocketServer.broadcastToTenant(
        tenantId,
        'fund.processed',
        rejectPayload,
        (ws) => ws.userId === tx.user_id || ['SUPER_ADMIN', 'MASTER', 'BROKER', 'SUB_BROKER'].includes(ws.role)
      );

      this.clearReadCache(['funds', 'clients', 'snapshot']);
      return updated;
    }

    // Process approval with atomic database transaction
    const approvalResult = await pgDb.transaction(async (client) => {
      const lockedWallet = await postgresWalletRepository.lockWalletForUpdate(tenantId, tx.user_id, client);
      const currentBal = Number(lockedWallet.available_balance);

      let newBal = currentBal;
      let newBlocked = Number(lockedWallet.blocked_balance || 0);
      let ledgerType: 'CREDIT' | 'DEBIT' = 'CREDIT';
      let balanceBefore = currentBal;

      if (tx.transaction_type === 'DEPOSIT') {
        newBal = currentBal + Number(tx.amount);
        ledgerType = 'CREDIT';
        balanceBefore = currentBal;
      } else if (tx.transaction_type === 'WITHDRAWAL') {
        if (newBlocked >= Number(tx.amount)) {
          // Margin was pre-locked upon request submission
          newBlocked = Math.max(0, Number((newBlocked - Number(tx.amount)).toFixed(2)));
          newBal = currentBal; // already deducted from available balance
          balanceBefore = currentBal + Number(tx.amount);
        } else {
          // Direct/legacy approval where margin was not pre-locked
          if (currentBal < Number(tx.amount)) {
            throw new Error(`Insufficient wallet balance for withdrawal. Current balance: ${currentBal}, requested: ${tx.amount}`);
          }
          newBal = currentBal - Number(tx.amount);
          balanceBefore = currentBal;
        }
        ledgerType = 'DEBIT';
      }

      // Update wallet balance
      const updatedWallet = await postgresWalletRepository.updateWallet(
        tenantId,
        tx.user_id,
        { available_balance: newBal, blocked_balance: newBlocked },
        client
      );

      // Create immutable ledger entry
      await postgresLedgerRepository.createEntry(
        {
          tenant_id: tenantId,
          user_id: tx.user_id,
          transaction_id: tx.id,
          type: ledgerType,
          category: tx.transaction_type,
          amount: Number(tx.amount),
          balance_before: balanceBefore,
          balance_after: newBal,
          reference: `Admin Approved ${tx.transaction_type} [${tx.reference_id || tx.id}]`,
          created_by: adminId,
        },
        client
      );

      // Update transaction status
      const updatedTx = await postgresFundTransactionRepository.updateStatus(
        tenantId,
        txId,
        'APPROVED',
        adminId,
        undefined,
        client
      );

      const eventType = tx.transaction_type === 'DEPOSIT' ? 'deposit.approved' : 'withdrawal.approved';
      const hLinks = this.resolveHierarchyLinks({ user_id: tx.user_id });
      const nowIso = new Date().toISOString();
      const approvePayload = {
        id: txId,
        transactionId: txId,
        clientCode: tx.user_id.toUpperCase(),
        tenantId,
        masterId: hLinks.masterId,
        brokerId: hLinks.brokerId,
        subBrokerId: hLinks.subBrokerId,
        userId: tx.user_id,
        clientId: tx.user_id,
        tradingUserId: tx.user_id,
        amount: Number(tx.amount),
        type: tx.transaction_type,
        status: 'APPROVED' as const,
        method: tx.payment_method || 'BANK_TRANSFER',
        paymentMethod: tx.payment_method || 'BANK_TRANSFER',
        reference: tx.reference_id || txId,
        referenceId: tx.reference_id,
        balanceBefore,
        balanceAfter: newBal,
        balance: newBal,
        availableBalance: newBal,
        walletBalance: newBal,
        ledgerBalance: newBal,
        approvedBy: adminId,
        createdAt: tx.created_at || nowIso,
        timestamp: nowIso,
      };

      await transactionalOutboxService.enqueue(
        {
          eventId: `evt-fund-app-${txId}`,
          eventType,
          tenantId,
          payload: approvePayload,
        },
        client
      );

      const walletPayload = {
        tenantId,
        masterId: hLinks.masterId,
        brokerId: hLinks.brokerId,
        subBrokerId: hLinks.subBrokerId,
        userId: tx.user_id,
        clientId: tx.user_id,
        tradingUserId: tx.user_id,
        balance: Number((updatedWallet.available_balance + (updatedWallet.blocked_balance || 0)).toFixed(2)),
        available: Number(updatedWallet.available_balance),
        availableBalance: Number(updatedWallet.available_balance),
        blocked: Number(updatedWallet.blocked_balance || 0),
        blockedBalance: Number(updatedWallet.blocked_balance || 0),
        usedMargin: Number(updatedWallet.used_margin),
        realizedPnl: Number(updatedWallet.realized_pnl || 0),
        equity: Number((updatedWallet.available_balance + updatedWallet.used_margin).toFixed(2)),
        updatedAt: nowIso,
      };

      await transactionalOutboxService.enqueue(
        {
          eventId: `evt-wallet-fund-${txId}`,
          tenantId,
          eventType: 'wallet.updated',
          payload: walletPayload,
        },
        client
      );

      const ledgerPayload = {
        tenantId,
        entryId: `ledger-${tx.id}`,
        transactionId: tx.id,
        userId: tx.user_id,
        clientId: tx.user_id,
        type: ledgerType,
        category: tx.transaction_type,
        amount: Number(tx.amount),
        balanceBefore,
        balanceAfter: newBal,
        balance: newBal,
        availableBalance: newBal,
        walletBalance: newBal,
        ledgerBalance: newBal,
        reference: `Admin Approved ${tx.transaction_type} [${tx.reference_id || tx.id}]`,
        createdBy: adminId,
        masterId: hLinks.masterId,
        brokerId: hLinks.brokerId,
        subBrokerId: hLinks.subBrokerId,
        updatedAt: nowIso,
      };

      await transactionalOutboxService.enqueue(
        {
          eventId: `evt-ledger-fund-${txId}`,
          tenantId,
          eventType: 'ledger.updated',
          payload: ledgerPayload,
        },
        client
      );

      return { updatedTx, approvePayload, walletPayload, ledgerPayload, eventType };
    });

    // In-memory dual write for wallet, fund transaction, and ledger
    for (const t of [tenantId, 'TNT-001', 'vertex-default']) {
      const memWallet = getTenantWallet(t);
      if (tx.transaction_type === 'DEPOSIT') {
        memWallet.availableBalance = Number((memWallet.availableBalance + Number(tx.amount)).toFixed(2));
        memWallet.deposited = Number(((memWallet.deposited || 0) + Number(tx.amount)).toFixed(2));
      } else if (tx.transaction_type === 'WITHDRAWAL') {
        if ((memWallet.blockedBalance || 0) >= Number(tx.amount)) {
          memWallet.blockedBalance = Math.max(0, Number(((memWallet.blockedBalance || 0) - Number(tx.amount)).toFixed(2)));
        } else {
          memWallet.availableBalance = Math.max(0, Number((memWallet.availableBalance - Number(tx.amount)).toFixed(2)));
        }
        memWallet.withdrawn = Number(((memWallet.withdrawn || 0) + Number(tx.amount)).toFixed(2));
      }

      const memTxs = getTenantFundTransactions(t);
      const existingMemTx = memTxs.find((it) => it.id === txId);
      if (existingMemTx) {
        existingMemTx.status = 'APPROVED';
        (existingMemTx as any).approvedBy = adminId;
        (existingMemTx as any).approvedAt = new Date().toISOString();
      }

      const memLedgerEntry = {
        id: `LED-${Date.now()}-${crypto.randomUUID().substring(0, 6)}`,
        tenant_id: t,
        user_id: tx.user_id,
        transaction_id: tx.id,
        type: tx.transaction_type === 'DEPOSIT' ? ('CREDIT' as const) : ('DEBIT' as const),
        category: tx.transaction_type,
        amount: Number(tx.amount),
        balance_before: approvalResult.approvePayload.balanceBefore,
        balance_after: approvalResult.approvePayload.balanceAfter,
        reference: `Admin Approved ${tx.transaction_type} [${tx.reference_id || tx.id}]`,
        created_by: adminId,
        created_at: new Date().toISOString(),
      };
      addTenantLedgerEntry(t, memLedgerEntry);
    }

    try {
      jsonLedgerRepository.createEntry({
        user_id: tx.user_id,
        transaction_id: tx.id,
        type: tx.transaction_type === 'DEPOSIT' ? 'CREDIT' : 'DEBIT',
        category: tx.transaction_type,
        amount: Number(tx.amount),
        balance_before: approvalResult.approvePayload.balanceBefore,
        balance_after: approvalResult.approvePayload.balanceAfter,
        reference: `Admin Approved ${tx.transaction_type} [${tx.reference_id || tx.id}]`,
        created_by: adminId,
      });
    } catch {}

    // Dispatch post-commit events
    internalEventDispatcher.dispatchFundTransaction(approvalResult.eventType, approvalResult.approvePayload).catch((e) =>
      console.warn(`[Event] ${approvalResult.eventType} dispatch warning:`, e)
    );

    internalEventDispatcher.dispatchWalletUpdated(approvalResult.walletPayload).catch((e) =>
      console.warn('[Event] wallet.updated dispatch warning:', e)
    );

    internalEventDispatcher.dispatchLedgerUpdated(approvalResult.ledgerPayload).catch((e) =>
      console.warn('[Event] ledger.updated dispatch warning:', e)
    );

    // Real-time WebSocket delivery to client and broker panel
    tradingWebSocketServer.broadcastToTenant(
      tenantId,
      'wallet.updated',
      approvalResult.walletPayload,
      (ws) => ws.userId === tx.user_id || ['SUPER_ADMIN', 'MASTER', 'BROKER', 'SUB_BROKER'].includes(ws.role)
    );
    tradingWebSocketServer.broadcastToTenant(
      tenantId,
      'fund.updated',
      approvalResult.approvePayload,
      (ws) => ws.userId === tx.user_id || ['SUPER_ADMIN', 'MASTER', 'BROKER', 'SUB_BROKER'].includes(ws.role)
    );
    tradingWebSocketServer.broadcastToTenant(
      tenantId,
      'fund.processed',
      approvalResult.approvePayload,
      (ws) => ws.userId === tx.user_id || ['SUPER_ADMIN', 'MASTER', 'BROKER', 'SUB_BROKER'].includes(ws.role)
    );

    this.clearReadCache(['funds', 'clients', 'snapshot']);
    return approvalResult.updatedTx;
  }

  /**
   * Paged, tenant-scoped, read-only query for clients backfill.
   */
  public async getClientsPaged(
    tenantId: string,
    options: {
      page?: number;
      limit?: number;
      search?: string;
      masterId?: string;
      brokerId?: string;
      subBrokerId?: string;
    } = {}
  ) {
    const key = `${sanitizeTenant(tenantId) || 'TNT-001'}:${options.page || 1}:${options.limit || 250}:${options.search || ''}:${options.masterId || ''}:${options.brokerId || ''}:${options.subBrokerId || ''}`;
    return this.withReadCache('clients', key, () => this._getClientsPaged(tenantId, options));
  }

  private async _getClientsPaged(
    tenantId: string,
    options: {
      page?: number;
      limit?: number;
      search?: string;
      masterId?: string;
      brokerId?: string;
      subBrokerId?: string;
    } = {}
  ) {
    const cleanTenant = sanitizeTenant(tenantId) || 'TNT-001';
    const isDefault = isDefaultTenant(cleanTenant);
    const page = Math.max(1, Number(options.page || 1));
    const limit = Math.min(1000, Math.max(1, Number(options.limit || 250)));
    const offset = (page - 1) * limit;
    const searchTenants = getSearchTenants(cleanTenant);

    // 1. Direct fast single SQL query against PostgreSQL users & trading_wallets
    try {
      const params: any[] = [searchTenants, isDefault];
      let sql = `
        SELECT 
          u.id,
          u.user_id,
          u.full_name,
          u.email,
          u.mobile,
          u.country_code,
          u.role,
          u.status,
          u.is_verified,
          u.tenant_id,
          u.created_at,
          u.demo_balance,
          u.parent_id,
          u.broker_id,
          u.master_id,
          u.sub_broker_id,
          u.hierarchy_path,
          COALESCE(cm.master_id, u.master_id, u.parent_id) as cm_master_id,
          COALESCE(cm.broker_id, u.broker_id) as cm_broker_id,
          COALESCE(cm.sub_broker_id, u.sub_broker_id) as cm_sub_broker_id,
          COALESCE(w.available_balance, CASE WHEN u.account_type = 'demo' THEN COALESCE(u.demo_balance, 1000000.00) ELSE 0.00 END) as available_balance,
          COALESCE(w.blocked_balance, 0) as blocked_balance,
          COALESCE(w.used_margin, 0) as used_margin,
          COALESCE(w.realized_pnl, 0) as realized_pnl,
          COUNT(*) OVER() as total_count
        FROM users u
        LEFT JOIN client_mappings cm ON (cm.user_id = u.user_id OR cm.client_id = u.id)
        LEFT JOIN trading_wallets w ON (
          (LOWER(w.user_id) = LOWER(u.user_id) OR LOWER(w.user_id) = LOWER(u.id))
          AND (w.tenant_id = u.tenant_id OR w.tenant_id = ANY($1) OR w.tenant_id = 'TNT-001' OR w.tenant_id = 'vertex-default')
        )
        WHERE (u.role = 'CLIENT' OR u.role IS NULL OR u.role = 'USER')
          AND (u.tenant_id = ANY($1) OR $2 = true OR u.tenant_id IS NULL)
      `;

      if (options.search && options.search.trim().length > 0) {
        const q = `%${options.search.trim().toLowerCase()}%`;
        params.push(q);
        sql += ` AND (LOWER(u.user_id) LIKE $${params.length} OR LOWER(u.full_name) LIKE $${params.length} OR LOWER(COALESCE(u.email, '')) LIKE $${params.length} OR u.mobile LIKE $${params.length})`;
      }

      if (options.masterId && options.masterId.trim().length > 0) {
        const mId = options.masterId.trim();
        params.push(mId);
        params.push(`%.${mId}.%`);
        sql += ` AND (u.master_id = $${params.length - 1} OR cm.master_id = $${params.length - 1} OR u.parent_id = $${params.length - 1} OR u.hierarchy_path LIKE $${params.length})`;
      }
      if (options.brokerId && options.brokerId.trim().length > 0) {
        const bId = options.brokerId.trim();
        params.push(bId);
        params.push(`%.${bId}.%`);
        sql += ` AND (u.broker_id = $${params.length - 1} OR cm.broker_id = $${params.length - 1} OR u.parent_id = $${params.length - 1} OR u.hierarchy_path LIKE $${params.length})`;
      }
      if (options.subBrokerId && options.subBrokerId.trim().length > 0) {
        const sbId = options.subBrokerId.trim();
        params.push(sbId);
        params.push(`%.${sbId}.%`);
        sql += ` AND (u.sub_broker_id = $${params.length - 1} OR cm.sub_broker_id = $${params.length - 1} OR u.parent_id = $${params.length - 1} OR u.hierarchy_path LIKE $${params.length})`;
      }

      sql += ` ORDER BY u.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2};`;
      params.push(limit, offset);

      const res = await pgDb.query(sql, params);

      if (res.rows && res.rows.length > 0) {
        const total = parseInt(res.rows[0].total_count, 10) || res.rows.length;

        // Compute aggregated live unrealized PnL and used margin per client from open positions
        const openPositionsRes = await this.getPositions(cleanTenant, { status: 'OPEN', limit: 1000 }).catch(() => ({ positions: [] }));
        const clientPnlMap = new Map<string, number>();
        const clientMarginMap = new Map<string, number>();

        for (const pos of (openPositionsRes.positions || [])) {
          const uId = String(pos.user_id || pos.userId || '').toLowerCase();
          const cId = String(pos.clientId || pos.client_id || '').toLowerCase();
          const pnl = Number(pos.unrealizedPnL ?? pos.unrealized_pnl ?? pos.pnl ?? 0);
          const margin = Number(pos.usedMargin ?? pos.margin_used ?? 0);

          if (uId) {
            clientPnlMap.set(uId, (clientPnlMap.get(uId) || 0) + pnl);
            clientMarginMap.set(uId, (clientMarginMap.get(uId) || 0) + margin);
          }
          if (cId && cId !== uId) {
            clientPnlMap.set(cId, (clientPnlMap.get(cId) || 0) + pnl);
            clientMarginMap.set(cId, (clientMarginMap.get(cId) || 0) + margin);
          }
        }

        const pagedClients = res.rows.map((row: any) => {
          const availBal = Number(row.available_balance || 0);
          const blockedBal = Number(row.blocked_balance || 0);
          const rowUid = String(row.user_id || '').toLowerCase();
          const rowId = String(row.id || '').toLowerCase();
          const usedMargin = clientMarginMap.get(rowUid) ?? clientMarginMap.get(rowId) ?? Number(row.used_margin || 0);
          const unrealizedPnL = Number((clientPnlMap.get(rowUid) ?? clientPnlMap.get(rowId) ?? 0).toFixed(2));
          const walletBalance = availBal;
          const totalEquity = Number((walletBalance + unrealizedPnL).toFixed(2));
          const hLinks = this.resolveHierarchyLinks(row);

          return {
            id: row.id,
            userId: row.user_id || row.id,
            clientCode: safeUpper(row.user_id || row.id, 'CLIENT'),
            masterId: hLinks.masterId,
            master_id: hLinks.masterId,
            brokerId: hLinks.brokerId,
            broker_id: hLinks.brokerId,
            subBrokerId: hLinks.subBrokerId,
            sub_broker_id: hLinks.subBrokerId,
            parentId: row.parent_id || hLinks.subBrokerId || hLinks.brokerId || hLinks.masterId,
            hierarchyPath: row.hierarchy_path || `root.${hLinks.masterId || 'master_alpha'}.${hLinks.brokerId || 'broker_metro'}.${row.user_id}`,
            name: row.full_name,
            fullName: row.full_name,
            email: row.email || `${row.user_id}@client.com`,
            phone: row.mobile || '+91 9876543210',
            kycStatus: row.is_verified ? 'VERIFIED' : 'PENDING',
            accountStatus: row.status,
            status: row.status,
            role: row.role || 'CLIENT',
            tenantId: row.tenant_id || cleanTenant,
            createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
            balance: availBal,
            availableBalance: availBal,
            ledgerBalance: availBal,
            available_balance: availBal,
            walletBalance,
            wallet_balance: walletBalance,
            blocked_balance: blockedBal,
            used_margin: usedMargin,
            marginUsed: usedMargin,
            unrealizedPnL,
            unrealized_pnl: unrealizedPnL,
            openPnL: unrealizedPnL,
            mtmPnl: unrealizedPnL,
            totalEquity,
            total_equity: totalEquity,
            marginAvailable: totalEquity,
            equity: totalEquity,
          };
        });

        return {
          tenant_id: cleanTenant,
          data_state: 'authoritative',
          page,
          limit,
          total,
          clients: pagedClients,
          items: pagedClients,
        };
      }
    } catch {
      // Degraded fallback
    }

    // 2. In-memory fallback if PostgreSQL has 0 rows or is in degraded mode
    const searchTenantsLower = searchTenants.map((t) => t.toLowerCase());
    const allDbUsers = db.getAllUsers();
    let clients = allDbUsers.filter((u) => {
      const uTenant = (u.tenant_id || 'vertex-default').toLowerCase();
      const tenantMatch = isDefault || searchTenantsLower.includes(uTenant) || !u.tenant_id;
      return tenantMatch && (u.role === 'CLIENT' || !u.role || (u.role as string) === 'USER');
    });

    if (clients.length === 0) {
      clients = allDbUsers.filter((u) => u.role === 'CLIENT' || !u.role || (u.role as string) === 'USER');
    }

    if (options.search) {
      const q = options.search.toLowerCase();
      clients = clients.filter(
        (c) =>
          c.user_id.toLowerCase().includes(q) ||
          c.full_name.toLowerCase().includes(q) ||
          (c.email && c.email.toLowerCase().includes(q)) ||
          (c.mobile && c.mobile.includes(q))
      );
    }

    if (options.masterId) {
      const mId = options.masterId.toLowerCase();
      clients = clients.filter((c) => {
        const h = this.resolveHierarchyLinks(c);
        return (
          (h.masterId && h.masterId.toLowerCase() === mId) ||
          ((c as any).master_id && String((c as any).master_id).toLowerCase() === mId) ||
          (c.parent_id && String(c.parent_id).toLowerCase() === mId) ||
          (c.hierarchy_path && c.hierarchy_path.toLowerCase().includes(`.${mId}.`))
        );
      });
    }
    if (options.brokerId) {
      const bId = options.brokerId.toLowerCase();
      clients = clients.filter((c) => {
        const h = this.resolveHierarchyLinks(c);
        return (
          (h.brokerId && h.brokerId.toLowerCase() === bId) ||
          (c.broker_id && String(c.broker_id).toLowerCase() === bId) ||
          (c.parent_id && String(c.parent_id).toLowerCase() === bId) ||
          (c.hierarchy_path && c.hierarchy_path.toLowerCase().includes(`.${bId}.`))
        );
      });
    }
    if (options.subBrokerId) {
      const sbId = options.subBrokerId.toLowerCase();
      clients = clients.filter((c) => {
        const h = this.resolveHierarchyLinks(c);
        return (
          (h.subBrokerId && h.subBrokerId.toLowerCase() === sbId) ||
          ((c as any).sub_broker_id && String((c as any).sub_broker_id).toLowerCase() === sbId) ||
          (c.parent_id && String(c.parent_id).toLowerCase() === sbId) ||
          (c.hierarchy_path && c.hierarchy_path.toLowerCase().includes(`.${sbId}.`))
        );
      });
    }

    const total = clients.length;
    const allMemPos = getAllTenantPositions();
    const memClientPnlMap = new Map<string, number>();
    for (const item of allMemPos) {
      const p = item.position;
      const uId = String(p.userId || '').toLowerCase();
      const qty = Math.abs(cleanNumeric(p.qty || (p as any).quantity || 0));
      if (qty === 0) continue;
      const livePrice = marketDataGateway.getPrice(p.symbol);
      const inst = findInstrument(p.symbol);
      const avgPrice = cleanNumeric(p.avgPrice || (p as any).average_price || 0);
      const ltp = livePrice?.ltp ?? (inst ? cleanNumeric(inst.lastPrice) : avgPrice);
      const side = (p.type || (qty >= 0 ? 'BUY' : 'SELL')).toUpperCase();
      const pnl = side === 'BUY' ? (ltp - avgPrice) * qty : (avgPrice - ltp) * qty;
      if (uId) {
        memClientPnlMap.set(uId, (memClientPnlMap.get(uId) || 0) + pnl);
      }
    }

    const pagedClients = clients.slice(offset, offset + limit).map((c) => {
      const isDemo = c.account_type === 'demo' || c.user_id.toLowerCase().includes('demo');
      const memWallet = getTenantWallet(cleanTenant);
      const availBal = (c as any).available_balance !== undefined
        ? Number((c as any).available_balance)
        : ((c as any).balance !== undefined
          ? Number((c as any).balance)
          : (isDemo ? Number(c.demo_balance ?? 1000000) : 0));
      const blockedBal = 0;
      const usedMargin = 0;
      const cUid = String(c.user_id || '').toLowerCase();
      const cId = String(c.id || '').toLowerCase();
      const unrealizedPnL = Number((memClientPnlMap.get(cUid) ?? memClientPnlMap.get(cId) ?? 0).toFixed(2));
      const walletBalance = availBal;
      const totalEquity = Number((walletBalance + unrealizedPnL).toFixed(2));
      const hLinks = this.resolveHierarchyLinks(c);

      return {
        id: c.id,
        userId: c.user_id || c.id,
        clientCode: safeUpper(c.user_id || c.id, 'CLIENT'),
        masterId: hLinks.masterId,
        master_id: hLinks.masterId,
        brokerId: hLinks.brokerId,
        broker_id: hLinks.brokerId,
        subBrokerId: hLinks.subBrokerId,
        sub_broker_id: hLinks.subBrokerId,
        parentId: c.parent_id || hLinks.subBrokerId || hLinks.brokerId || hLinks.masterId,
        hierarchyPath: c.hierarchy_path || `root.${hLinks.masterId || 'master_alpha'}.${hLinks.brokerId || 'broker_metro'}.${c.user_id}`,
        name: c.full_name,
        fullName: c.full_name,
        email: c.email || `${c.user_id}@client.com`,
        phone: c.phone_e164 || c.mobile || '+91 9876543210',
        kycStatus: c.is_verified ? 'VERIFIED' : 'PENDING',
        accountStatus: c.status,
        status: c.status,
        role: c.role || 'CLIENT',
        tenantId: c.tenant_id || cleanTenant,
        createdAt: c.created_at,
        balance: availBal,
        availableBalance: availBal,
        ledgerBalance: availBal,
        available_balance: availBal,
        walletBalance,
        wallet_balance: walletBalance,
        blocked_balance: blockedBal,
        used_margin: usedMargin,
        marginUsed: usedMargin,
        unrealizedPnL,
        unrealized_pnl: unrealizedPnL,
        openPnL: unrealizedPnL,
        mtmPnl: unrealizedPnL,
        totalEquity,
        total_equity: totalEquity,
        marginAvailable: totalEquity,
        equity: totalEquity,
      };
    });

    return {
      tenant_id: cleanTenant,
      data_state: 'authoritative',
      page,
      limit,
      total,
      clients: pagedClients,
      items: pagedClients,
    };
  }

  /**
   * Paged, tenant-scoped, read-only query for immutable ledger entries backfill.
   */
  public async getLedgerPaged(
    tenantId: string,
    options: { page?: number; limit?: number; userId?: string } = {}
  ) {
    const cleanTenant = sanitizeTenant(tenantId) || 'TNT-001';
    const isDefault = isDefaultTenant(cleanTenant);
    const searchTenants = isDefault ? getSearchTenants(cleanTenant) : [cleanTenant];
    const page = Math.max(1, Number(options.page || 1));
    const limit = Math.min(1000, Math.max(1, Number(options.limit || 250)));
    const offset = (page - 1) * limit;

    let resolvedUserId: string | undefined = undefined;
    if (options.userId) {
      resolvedUserId = await this.resolveTradingUserId(cleanTenant, options.userId);
    }

    let ledger: any[] = [];
    try {
      let sql = `
        SELECT 
          l.*,
          u.id AS user_pk_id,
          u.full_name AS client_name,
          u.email AS client_email,
          COALESCE(cm.client_id, cim.external_client_id, u.id, l.user_id) AS unified_client_id
        FROM trading_ledger_entries l
        LEFT JOIN LATERAL (
          SELECT id, full_name, email FROM users
          WHERE LOWER(user_id) = LOWER(l.user_id) OR id = l.user_id
          ORDER BY (CASE WHEN tenant_id = l.tenant_id THEN 0 ELSE 1 END), created_at DESC
          LIMIT 1
        ) u ON true
        LEFT JOIN LATERAL (
          SELECT client_id FROM client_mappings
          WHERE LOWER(user_id) = LOWER(l.user_id)
          ORDER BY (CASE WHEN tenant_id = l.tenant_id THEN 0 ELSE 1 END), created_at DESC
          LIMIT 1
        ) cm ON true
        LEFT JOIN LATERAL (
          SELECT external_client_id FROM client_identity_mappings
          WHERE LOWER(trading_user_id) = LOWER(l.user_id)
          ORDER BY (CASE WHEN tenant_id = l.tenant_id THEN 0 ELSE 1 END), created_at DESC
          LIMIT 1
        ) cim ON true
        WHERE (l.tenant_id = ANY($1) OR $2 = true)
      `;
      const params: any[] = [searchTenants, isDefault];

      if (resolvedUserId) {
        params.push(resolvedUserId);
        sql += ` AND (l.user_id = $${params.length} OR u.id = $${params.length} OR cm.client_id = $${params.length} OR cim.external_client_id = $${params.length})`;
      }

      sql += ` ORDER BY l.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2};`;
      params.push(limit, offset);

      const res = await pgDb.query(sql, params);
      for (const row of res.rows || []) {
        const uId = row.user_pk_id || row.user_id;
        const cId = row.unified_client_id || row.user_pk_id || row.user_id;
        const cName = row.client_name || '';
        const cEmail = row.client_email || '';

        ledger.push({
          id: row.id,
          tenant_id: row.tenant_id || cleanTenant,
          user_id: uId,
          userId: uId,
          clientId: cId,
          client_id: cId,
          clientName: cName,
          client_name: cName,
          clientEmail: cEmail,
          client_email: cEmail,
          tradingUserId: row.user_id,
          trading_user_id: row.user_id,
          transaction_id: row.transaction_id,
          type: row.type,
          category: row.category,
          amount: Number(row.amount),
          balance_before: Number(row.balance_before),
          balance_after: Number(row.balance_after),
          reference: row.reference || '',
          created_by: row.created_by || 'SYSTEM',
          created_at: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
        });
      }

      // Fallback: If 0 ledger entries found and no userId filter, check across all tenants in PostgreSQL
      if (ledger.length === 0 && !resolvedUserId) {
        const fbRes = await pgDb.query(
          `SELECT 
            l.*,
            u.id AS user_pk_id,
            u.full_name AS client_name,
            u.email AS client_email,
            COALESCE(cm.client_id, cim.external_client_id, u.id, l.user_id) AS unified_client_id
          FROM trading_ledger_entries l
          LEFT JOIN LATERAL (
            SELECT id, full_name, email FROM users
            WHERE LOWER(user_id) = LOWER(l.user_id) OR id = l.user_id
            ORDER BY created_at DESC LIMIT 1
          ) u ON true
          LEFT JOIN LATERAL (
            SELECT client_id FROM client_mappings
            WHERE LOWER(user_id) = LOWER(l.user_id)
            ORDER BY created_at DESC LIMIT 1
          ) cm ON true
          LEFT JOIN LATERAL (
            SELECT external_client_id FROM client_identity_mappings
            WHERE LOWER(trading_user_id) = LOWER(l.user_id)
            ORDER BY created_at DESC LIMIT 1
          ) cim ON true
          ORDER BY l.created_at DESC LIMIT $1;`,
          [limit]
        );
        for (const row of fbRes.rows || []) {
          const uId = row.user_pk_id || row.user_id;
          const cId = row.unified_client_id || row.user_pk_id || row.user_id;
          const cName = row.client_name || '';
          const cEmail = row.client_email || '';

          ledger.push({
            id: row.id,
            tenant_id: row.tenant_id || cleanTenant,
            user_id: uId,
            userId: uId,
            clientId: cId,
            client_id: cId,
            clientName: cName,
            client_name: cName,
            clientEmail: cEmail,
            client_email: cEmail,
            tradingUserId: row.user_id,
            trading_user_id: row.user_id,
            transaction_id: row.transaction_id,
            type: row.type,
            category: row.category,
            amount: Number(row.amount),
            balance_before: Number(row.balance_before),
            balance_after: Number(row.balance_after),
            reference: row.reference || '',
            created_by: row.created_by || 'SYSTEM',
            created_at: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
          });
        }
      }
    } catch {
      // Degraded fallback
    }

    // Merge with in-memory tenant ledger
    const seenIds = new Set(ledger.map((l) => l.id));
    const allMemLedger = getAllTenantLedger();
    for (const item of allMemLedger) {
      const entry = item.entry;
      if (!seenIds.has(entry.id)) {
        if (resolvedUserId && entry.user_id && entry.user_id.toLowerCase() !== resolvedUserId.toLowerCase()) continue;
        seenIds.add(entry.id);
        const memUser = db.findUserByUserId(entry.user_id || '') || db.findUserById(entry.user_id || '');
        const uId = memUser?.id || entry.user_id || resolvedUserId || 'demo-trader';
        const cId = memUser?.id || entry.user_id || resolvedUserId || 'demo-trader';
        const cName = memUser?.full_name || '';
        const cEmail = memUser?.email || '';

        ledger.push({
          ...entry,
          user_id: uId,
          userId: uId,
          clientId: cId,
          client_id: cId,
          clientName: cName,
          client_name: cName,
          clientEmail: cEmail,
          client_email: cEmail,
          tradingUserId: entry.user_id || resolvedUserId || 'demo-trader',
          trading_user_id: entry.user_id || resolvedUserId || 'demo-trader',
        });
      }
    }

    // Merge with JsonLedgerRepository
    try {
      const jsonEntries = await jsonLedgerRepository.getAll();
      for (const je of jsonEntries) {
        if (!seenIds.has(je.id)) {
          if (resolvedUserId && je.user_id && je.user_id.toLowerCase() !== resolvedUserId.toLowerCase()) continue;
          seenIds.add(je.id);
          const memUser = db.findUserByUserId(je.user_id || '') || db.findUserById(je.user_id || '');
          const uId = memUser?.id || je.user_id || resolvedUserId || 'demo-trader';
          const cId = memUser?.id || je.user_id || resolvedUserId || 'demo-trader';
          const cName = memUser?.full_name || '';
          const cEmail = memUser?.email || '';

          ledger.push({
            ...je,
            tenant_id: cleanTenant,
            user_id: uId,
            userId: uId,
            clientId: cId,
            client_id: cId,
            clientName: cName,
            client_name: cName,
            clientEmail: cEmail,
            client_email: cEmail,
            tradingUserId: je.user_id || resolvedUserId || 'demo-trader',
            trading_user_id: je.user_id || resolvedUserId || 'demo-trader',
          });
        }
      }
    } catch {}

    const total = ledger.length;
    const pagedLedger = ledger.slice(offset, offset + limit);

    return {
      tenant_id: cleanTenant,
      data_state: 'authoritative',
      page,
      limit,
      total,
      ledger: pagedLedger,
      items: pagedLedger,
    };
  }

  /**
   * Paged, tenant-scoped, read-only query for fund transactions backfill.
   */
  public async getFundsPaged(
    tenantId: string,
    options: {
      page?: number;
      limit?: number;
      userId?: string;
      type?: 'DEPOSIT' | 'WITHDRAWAL';
      status?: string;
    } = {}
  ) {
    const key = `${sanitizeTenant(tenantId) || 'TNT-001'}:${options.page || 1}:${options.limit || 250}:${options.userId || ''}:${options.type || ''}:${options.status || ''}`;
    return this.withReadCache('funds', key, () => this._getFundsPaged(tenantId, options));
  }

  private async _getFundsPaged(
    tenantId: string,
    options: {
      page?: number;
      limit?: number;
      userId?: string;
      type?: 'DEPOSIT' | 'WITHDRAWAL';
      status?: string;
    } = {}
  ) {
    const cleanTenant = sanitizeTenant(tenantId) || 'TNT-001';
    const isDefault = isDefaultTenant(cleanTenant);
    const searchTenants = isDefault ? getSearchTenants(cleanTenant) : [cleanTenant];
    const page = Math.max(1, Number(options.page || 1));
    const limit = Math.min(1000, Math.max(1, Number(options.limit || 250)));
    const offset = (page - 1) * limit;

    let resolvedUserId: string | undefined = undefined;
    if (options.userId) {
      resolvedUserId = await this.resolveTradingUserId(cleanTenant, options.userId);
    }

    let transactions: any[] = [];
    try {
      let sql = `
        SELECT 
          tx.*,
          u.id AS user_pk_id,
          u.full_name AS client_name,
          u.email AS client_email,
          COALESCE(cm.client_id, cim.external_client_id, u.id, tx.user_id) AS unified_client_id
        FROM trading_fund_transactions tx
        LEFT JOIN LATERAL (
          SELECT id, full_name, email FROM users
          WHERE LOWER(user_id) = LOWER(tx.user_id) OR id = tx.user_id
          ORDER BY (CASE WHEN tenant_id = tx.tenant_id THEN 0 ELSE 1 END), created_at DESC
          LIMIT 1
        ) u ON true
        LEFT JOIN LATERAL (
          SELECT client_id FROM client_mappings
          WHERE LOWER(user_id) = LOWER(tx.user_id)
          ORDER BY (CASE WHEN tenant_id = tx.tenant_id THEN 0 ELSE 1 END), created_at DESC
          LIMIT 1
        ) cm ON true
        LEFT JOIN LATERAL (
          SELECT external_client_id FROM client_identity_mappings
          WHERE LOWER(trading_user_id) = LOWER(tx.user_id)
          ORDER BY (CASE WHEN tenant_id = tx.tenant_id THEN 0 ELSE 1 END), created_at DESC
          LIMIT 1
        ) cim ON true
        WHERE (tx.tenant_id = ANY($1) OR $2 = true)
      `;
      const params: any[] = [searchTenants, isDefault];

      if (resolvedUserId) {
        params.push(resolvedUserId);
        sql += ` AND (tx.user_id = $${params.length} OR u.id = $${params.length} OR cm.client_id = $${params.length} OR cim.external_client_id = $${params.length})`;
      }
      if (options.type) {
        params.push(options.type);
        sql += ` AND tx.transaction_type = $${params.length}`;
      }
      if (options.status) {
        params.push(options.status);
        sql += ` AND tx.status = $${params.length}`;
      }

      sql += ` ORDER BY tx.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2};`;
      params.push(limit, offset);

      const res = await pgDb.query(sql, params);
      for (const tx of res.rows || []) {
        const uId = tx.user_pk_id || tx.user_id;
        const cId = tx.unified_client_id || tx.user_pk_id || tx.user_id;
        const cName = tx.client_name || '';
        const cEmail = tx.client_email || '';

        transactions.push({
          id: tx.id,
          transactionId: tx.id,
          clientCode: safeUpper(tx.user_id || tx.id, 'CLIENT'),
          userId: uId,
          clientId: cId,
          client_id: cId,
          clientName: cName,
          client_name: cName,
          clientEmail: cEmail,
          client_email: cEmail,
          tradingUserId: tx.user_id,
          trading_user_id: tx.user_id,
          tenantId: tx.tenant_id || cleanTenant,
          amount: Number(tx.amount),
          type: tx.transaction_type,
          method: tx.payment_method || 'BANK_TRANSFER',
          paymentMethod: tx.payment_method || 'BANK_TRANSFER',
          reference: tx.reference_id || tx.id,
          referenceId: tx.reference_id,
          status: tx.status,
          approvedBy: tx.approved_by,
          approvedAt: tx.approved_at ? new Date(tx.approved_at).toISOString() : null,
          rejectedBy: tx.rejected_by,
          rejectedAt: tx.rejected_at ? new Date(tx.rejected_at).toISOString() : null,
          failureReason: tx.failure_reason,
          createdAt: tx.created_at ? new Date(tx.created_at).toISOString() : new Date().toISOString(),
          updatedAt: tx.updated_at ? new Date(tx.updated_at).toISOString() : new Date().toISOString(),
        });
      }

      // Fallback: If 0 transactions found and no userId filter, check across all tenants in PostgreSQL
      if (transactions.length === 0 && !resolvedUserId) {
        let fallbackSql = `
          SELECT 
            tx.*,
            u.id AS user_pk_id,
            u.full_name AS client_name,
            u.email AS client_email,
            COALESCE(cm.client_id, cim.external_client_id, u.id, tx.user_id) AS unified_client_id
          FROM trading_fund_transactions tx
          LEFT JOIN LATERAL (
            SELECT id, full_name, email FROM users
            WHERE LOWER(user_id) = LOWER(tx.user_id) OR id = tx.user_id
            ORDER BY created_at DESC LIMIT 1
          ) u ON true
          LEFT JOIN LATERAL (
            SELECT client_id FROM client_mappings
            WHERE LOWER(user_id) = LOWER(tx.user_id)
            ORDER BY created_at DESC LIMIT 1
          ) cm ON true
          LEFT JOIN LATERAL (
            SELECT external_client_id FROM client_identity_mappings
            WHERE LOWER(trading_user_id) = LOWER(tx.user_id)
            ORDER BY created_at DESC LIMIT 1
          ) cim ON true
        `;
        const fbParams: any[] = [];
        if (options.type) {
          fbParams.push(options.type);
          fallbackSql += ` WHERE tx.transaction_type = $1`;
        }
        if (options.status) {
          fbParams.push(options.status);
          fallbackSql += `${fbParams.length === 1 ? ' WHERE' : ' AND'} tx.status = $${fbParams.length}`;
        }
        fallbackSql += ` ORDER BY tx.created_at DESC LIMIT $${fbParams.length + 1};`;
        fbParams.push(limit);
        const fbRes = await pgDb.query(fallbackSql, fbParams);
        for (const tx of fbRes.rows || []) {
          const uId = tx.user_pk_id || tx.user_id;
          const cId = tx.unified_client_id || tx.user_pk_id || tx.user_id;
          const cName = tx.client_name || '';
          const cEmail = tx.client_email || '';

          transactions.push({
            id: tx.id,
            transactionId: tx.id,
            clientCode: safeUpper(tx.user_id || tx.id, 'CLIENT'),
            userId: uId,
            clientId: cId,
            client_id: cId,
            clientName: cName,
            client_name: cName,
            clientEmail: cEmail,
            client_email: cEmail,
            tradingUserId: tx.user_id,
            trading_user_id: tx.user_id,
            tenantId: tx.tenant_id || cleanTenant,
            amount: Number(tx.amount),
            type: tx.transaction_type,
            method: tx.payment_method || 'BANK_TRANSFER',
            paymentMethod: tx.payment_method || 'BANK_TRANSFER',
            reference: tx.reference_id || tx.id,
            referenceId: tx.reference_id,
            status: tx.status,
            approvedBy: tx.approved_by,
            approvedAt: tx.approved_at ? new Date(tx.approved_at).toISOString() : null,
            rejectedBy: tx.rejected_by,
            rejectedAt: tx.rejected_at ? new Date(tx.rejected_at).toISOString() : null,
            failureReason: tx.failure_reason,
            createdAt: tx.created_at ? new Date(tx.created_at).toISOString() : new Date().toISOString(),
            updatedAt: tx.updated_at ? new Date(tx.updated_at).toISOString() : new Date().toISOString(),
          });
        }
      }
    } catch {
      // Degraded fallback
    }

    // Merge with in-memory tenant fund transactions
    const seenTxIds = new Set(transactions.map((tx) => tx.id));
    const allMemFunds = getAllTenantFundTransactions();
    for (const item of allMemFunds) {
      const tx = item.tx;
      if (!seenTxIds.has(tx.id)) {
        if (resolvedUserId && tx.userId && tx.userId.toLowerCase() !== resolvedUserId.toLowerCase()) continue;
        if (options.type && tx.type !== options.type) continue;
        if (options.status && tx.status !== options.status) continue;
        seenTxIds.add(tx.id);
        const memUser = db.findUserByUserId(tx.userId || '') || db.findUserById(tx.userId || '');
        const uId = memUser?.id || tx.userId || resolvedUserId || 'demo-trader';
        const cId = memUser?.id || tx.userId || resolvedUserId || 'demo-trader';
        const cName = memUser?.full_name || '';
        const cEmail = memUser?.email || '';

        transactions.push({
          id: tx.id,
          transactionId: tx.id,
          clientCode: (tx.userId || 'demo-trader').toUpperCase(),
          userId: uId,
          clientId: cId,
          client_id: cId,
          clientName: cName,
          client_name: cName,
          clientEmail: cEmail,
          client_email: cEmail,
          tradingUserId: tx.userId || resolvedUserId || 'demo-trader',
          trading_user_id: tx.userId || resolvedUserId || 'demo-trader',
          tenantId: item.tenantId || cleanTenant,
          amount: Number(tx.amount),
          type: tx.type,
          method: tx.paymentMethod || 'BANK_TRANSFER',
          paymentMethod: tx.paymentMethod || 'BANK_TRANSFER',
          reference: tx.referenceId || tx.id,
          referenceId: tx.referenceId,
          status: tx.status,
          approvedBy: (tx as any).approvedBy || null,
          approvedAt: (tx as any).approvedAt || null,
          rejectedBy: (tx as any).rejectedBy || null,
          rejectedAt: (tx as any).rejectedAt || null,
          failureReason: (tx as any).failureReason || null,
          createdAt: tx.createdAt || new Date().toISOString(),
          updatedAt: (tx as any).updatedAt || new Date().toISOString(),
        });
      }
    }

    // Merge manual deposit requests
    try {
      if (!options.type || options.type === 'DEPOSIT') {
        const manualDepositsRes = await pgDb.query(
          `SELECT * FROM manual_deposit_requests 
           WHERE (tenant_id = ANY($1) OR $2 = true)
           ${options.status ? 'AND status = $3' : ''}
           ORDER BY created_at DESC LIMIT $${options.status ? 4 : 3}`,
          options.status ? [searchTenants, isDefault, options.status, limit] : [searchTenants, isDefault, limit]
        ).catch(() => ({ rows: [] }));

        for (const m of manualDepositsRes.rows || []) {
          if (!seenTxIds.has(m.id)) {
            seenTxIds.add(m.id);
            transactions.push({
              id: m.id,
              transactionId: m.id,
              clientCode: (m.user_id || '').toUpperCase(),
              userId: m.user_id,
              clientId: m.user_id,
              client_id: m.user_id,
              clientName: m.user_name || m.user_id,
              client_name: m.user_name || m.user_id,
              tradingUserId: m.user_id,
              trading_user_id: m.user_id,
              tenantId: m.tenant_id || cleanTenant,
              amount: Number(m.amount),
              type: 'DEPOSIT',
              method: m.payment_method || 'BANK_TRANSFER',
              paymentMethod: m.payment_method || 'BANK_TRANSFER',
              reference: m.utr_number || m.id,
              referenceId: m.utr_number || m.id,
              utr: m.utr_number,
              utr_number: m.utr_number,
              payment_method: m.payment_method || 'BANK_TRANSFER',
              proof_image_url: m.proof_image_url || null,
              status: m.status,
              approvedBy: m.approved_by,
              rejectionReason: m.rejection_reason,
              createdAt: m.created_at ? new Date(m.created_at).toISOString() : new Date().toISOString(),
              updatedAt: m.updated_at ? new Date(m.updated_at).toISOString() : new Date().toISOString(),
            });
          }
        }
      }
    } catch {}

    const total = transactions.length;
    const pagedTxs = transactions.slice(offset, offset + limit);

    return {
      tenant_id: cleanTenant,
      data_state: 'authoritative',
      page,
      limit,
      total,
      funds: pagedTxs,
      transactions: pagedTxs,
      items: pagedTxs,
    };
  }

  /**
   * Authoritative list of tenant trading wallets.
   */
  public async getWallets(tenantId: string) {
    const cleanTenant = sanitizeTenant(tenantId) || 'TNT-001';
    const isDefault = isDefaultTenant(cleanTenant);
    const searchTenants = isDefault ? getSearchTenants(cleanTenant) : [cleanTenant];

    try {
      let res = await pgDb.query(
        `SELECT id, tenant_id, user_id, available_balance, blocked_balance, used_margin, realized_pnl, updated_at
         FROM trading_wallets
         WHERE tenant_id = ANY($1) OR $2 = true
         ORDER BY updated_at DESC;`,
        [searchTenants, isDefault]
      );
      if (res.rows.length === 0) {
        res = await pgDb.query(
          `SELECT id, tenant_id, user_id, available_balance, blocked_balance, used_margin, realized_pnl, updated_at
           FROM trading_wallets
           ORDER BY updated_at DESC;`
        );
      }
      const seenUsers = new Set<string>();
      const wallets: any[] = [];
      for (const r of res.rows || []) {
        if (!seenUsers.has(r.user_id)) {
          seenUsers.add(r.user_id);
          wallets.push({
            id: r.id,
            tenant_id: r.tenant_id || cleanTenant,
            user_id: r.user_id,
            available_balance: Number(r.available_balance || 0),
            blocked_balance: Number(r.blocked_balance || 0),
            used_margin: Number(r.used_margin || 0),
            realized_pnl: Number(r.realized_pnl || 0),
            updated_at: r.updated_at,
          });
        }
      }

      if (wallets.length === 0) {
        const allUsers = db.getAllUsers().filter((u) => u.role === 'CLIENT' || !u.role || (u.role as string) === 'USER');
        for (const u of allUsers) {
          if (!seenUsers.has(u.user_id)) {
            seenUsers.add(u.user_id);
            wallets.push({
              id: `wal-${u.user_id}`,
              tenant_id: cleanTenant,
              user_id: u.user_id,
              available_balance: Number(u.demo_balance !== undefined ? u.demo_balance : 0),
              blocked_balance: 0,
              used_margin: 0,
              realized_pnl: 0,
              updated_at: new Date().toISOString(),
            });
          }
        }
      }

      return {
        tenant_id: cleanTenant,
        count: wallets.length,
        total: wallets.length,
        data_state: 'authoritative',
        wallets,
      };
    } catch {
      return {
        tenant_id: cleanTenant,
        count: 0,
        total: 0,
        data_state: 'authoritative',
        wallets: [],
      };
    }
  }

  private cachedOpenPositions = new Map<string, any>();

  public async refreshActivePositionsCache(): Promise<void> {
    try {
      const res = await pgDb.query(
        `SELECT id, tenant_id, user_id, symbol, instrument_id, quantity, average_price, side FROM trading_positions WHERE quantity != 0 LIMIT 1000;`
      );
      this.cachedOpenPositions.clear();
      for (const row of res.rows || []) {
        this.cachedOpenPositions.set(row.id, row);
      }
    } catch {}
  }

  /**
   * GET /trading/kyc
   * Paged, tenant-scoped KYC submissions & client verification status.
   */
  public async getKycPaged(
    tenantId: string,
    options: { page?: number; limit?: number; status?: string; search?: string } = {}
  ) {
    const key = `${sanitizeTenant(tenantId) || 'TNT-001'}:${options.page || 1}:${options.limit || 250}:${options.status || ''}:${options.search || ''}`;
    return this.withReadCache('kyc', key, () => this._getKycPaged(tenantId, options));
  }

  private async _getKycPaged(
    tenantId: string,
    options: { page?: number; limit?: number; status?: string; search?: string } = {}
  ) {
    const cleanTenant = sanitizeTenant(tenantId) || 'TNT-001';
    const page = Math.max(1, Number(options.page || 1));
    const limit = Math.min(1000, Math.max(1, Number(options.limit || 250)));
    const offset = (page - 1) * limit;

    const records: any[] = [];
    const seenKeys = new Set<string>();

    // 1. Query PostgreSQL kyc_records table if present
    try {
      const kycRes = await pgDb.query(
        `SELECT * FROM kyc_records ORDER BY created_at DESC LIMIT 1000;`
      ).catch(() => ({ rows: [] }));
      for (const r of kycRes.rows || []) {
        const key = String(r.client_id || r.user_id || r.id || '').toLowerCase();
        if (key && seenKeys.has(key)) continue;
        if (key) seenKeys.add(key);
        const rawStatus = safeUpper(r.kyc_status || r.status || 'PENDING', 'PENDING');
        const normalizedStatus = rawStatus === 'VERIFIED' ? 'APPROVED' : rawStatus;
        records.push({
          id: r.id || `KYC-${r.client_id || r.user_id}`,
          kyc_id: r.id || `KYC-${r.client_id || r.user_id}`,
          userId: r.user_id || r.client_id,
          user_id: r.user_id || r.client_id,
          clientId: r.client_id || r.user_id,
          client_id: r.client_id || r.user_id,
          clientCode: safeUpper(r.client_code || r.client_id || r.user_id, 'CLIENT'),
          client_code: safeUpper(r.client_code || r.client_id || r.user_id, 'CLIENT'),
          clientName: r.client_name || r.full_name || 'Trading Client',
          client_name: r.client_name || r.full_name || 'Trading Client',
          email: r.email || '',
          phone: r.phone || r.mobile || '',
          kycStatus: normalizedStatus,
          kyc_status: normalizedStatus,
          status: normalizedStatus,
          documentType: r.document_type || 'PAN_CARD',
          document_type: r.document_type || 'PAN_CARD',
          idNumber: r.pan_number || r.aadhaar_number || null,
          id_number: r.pan_number || r.aadhaar_number || null,
          tenantId: r.tenant_id || cleanTenant,
          tenant_id: r.tenant_id || cleanTenant,
          submittedAt: safeIso(r.submitted_at || r.created_at),
          submitted_date: safeIso(r.submitted_at || r.created_at),
          notes: r.notes || null,
        });
      }
    } catch {}

    // 2. Merge live clients from getClientsPaged so every client has an authoritative KYC dossier
    try {
      const clientsRes = await this.getClientsPaged(cleanTenant, { page: 1, limit: 1000, search: options.search }).catch(() => ({ clients: [] }));
      for (const c of clientsRes.clients || []) {
        const uidKey = String(c.userId || '').toLowerCase();
        const idKey = String(c.id || '').toLowerCase();
        if ((uidKey && seenKeys.has(uidKey)) || (idKey && seenKeys.has(idKey))) continue;
        if (uidKey) seenKeys.add(uidKey);
        if (idKey) seenKeys.add(idKey);
        const rawStatus = safeUpper(c.kycStatus || 'PENDING', 'PENDING');
        const normalizedStatus = rawStatus === 'VERIFIED' ? 'APPROVED' : rawStatus;
        records.push({
          id: `KYC-${c.clientCode || c.userId || c.id}`,
          kyc_id: `KYC-${c.clientCode || c.userId || c.id}`,
          userId: c.userId || c.id,
          user_id: c.userId || c.id,
          clientId: c.id || c.userId,
          client_id: c.id || c.userId,
          clientCode: safeUpper(c.clientCode || c.userId || c.id, 'CLIENT'),
          client_code: safeUpper(c.clientCode || c.userId || c.id, 'CLIENT'),
          clientName: c.fullName || c.name || c.userId || 'Trading Client',
          client_name: c.fullName || c.name || c.userId || 'Trading Client',
          email: c.email || '',
          phone: c.phone || '',
          kycStatus: normalizedStatus,
          kyc_status: normalizedStatus,
          status: normalizedStatus,
          documentType: 'PAN_AADHAAR',
          document_type: 'PAN_AADHAAR',
          idNumber: null,
          id_number: null,
          tenantId: c.tenantId || cleanTenant,
          tenant_id: c.tenantId || cleanTenant,
          submittedAt: safeIso(c.createdAt),
          submitted_date: safeIso(c.createdAt),
          notes: 'Live Trading Platform client KYC',
        });
      }
    } catch {}

    let filtered = records;
    if (options.status && !['ALL', 'ALL STATUS'].includes(safeUpper(options.status))) {
      const target = safeUpper(options.status) === 'VERIFIED' ? 'APPROVED' : safeUpper(options.status);
      filtered = filtered.filter((r) => safeUpper(r.kyc_status) === target);
    }
    if (options.search && options.search.trim()) {
      const q = options.search.trim().toLowerCase();
      filtered = filtered.filter(
        (r) =>
          String(r.clientName || '').toLowerCase().includes(q) ||
          String(r.clientCode || '').toLowerCase().includes(q) ||
          String(r.email || '').toLowerCase().includes(q) ||
          String(r.id || '').toLowerCase().includes(q)
      );
    }

    const total = filtered.length;
    const paged = filtered.slice(offset, offset + limit);
    return {
      tenant_id: cleanTenant,
      data_state: 'authoritative',
      page,
      limit,
      total,
      count: paged.length,
      kyc: paged,
      records: paged,
      items: paged,
      data: paged,
    };
  }

  /**
   * GET /trading/snapshot
   * Authoritative real-time tick-driven snapshot of active positions, client equity, and live prices.
   */
  public async getSnapshot(tenantId: string, options: { userId?: string } = {}) {
    const key = `${sanitizeTenant(tenantId) || 'TNT-001'}:${options.userId || ''}`;
    return this.withReadCache('snapshot', key, () => this._getSnapshot(tenantId, options));
  }

  private async _getSnapshot(tenantId: string, options: { userId?: string } = {}) {
    const cleanTenant = sanitizeTenant(tenantId) || 'TNT-001';
    const [positionsRes, clientsRes] = await Promise.all([
      this.getPositions(cleanTenant, { userId: options.userId, status: 'OPEN', limit: 500 }).catch(() => ({ positions: [] })),
      this.getClientsPaged(cleanTenant, { limit: 100 }).catch(() => ({ clients: [] })),
    ]);

    let singleClientAccount: any = null;
    if (options.userId) {
      try {
        const rawAccount = await this.getClientAccount(cleanTenant, options.userId);
        if (rawAccount) {
          const uId = rawAccount.trading_user_id || rawAccount.identity?.user_id || options.userId;
          const userObj = db.findUserByUserId(uId) || db.findUserById(uId);
          const hLinks = this.resolveHierarchyLinks(userObj || rawAccount);
          const isDemo = (userObj as any)?.account_type === 'demo' || uId.toLowerCase().includes('demo');
          const availBal = Number(rawAccount.account?.wallet_available_balance ?? rawAccount.account?.balance ?? (isDemo ? 1000000 : 0));
          const usedMargin = Number(rawAccount.account?.used_margin ?? 0);
          const unrealizedPnL = Number(rawAccount.account?.unrealized_pnl ?? 0);
          const totalEquity = Number(rawAccount.account?.equity ?? (availBal + unrealizedPnL));

          singleClientAccount = {
            id: userObj?.id || rawAccount.identity?.id || uId,
            userId: uId,
            clientCode: safeUpper(uId, 'CLIENT'),
            masterId: hLinks.masterId,
            master_id: hLinks.masterId,
            brokerId: hLinks.brokerId,
            broker_id: hLinks.brokerId,
            subBrokerId: hLinks.subBrokerId,
            sub_broker_id: hLinks.subBrokerId,
            name: userObj?.full_name || rawAccount.identity?.full_name || uId,
            fullName: userObj?.full_name || rawAccount.identity?.full_name || uId,
            email: userObj?.email || rawAccount.identity?.email,
            phone: userObj?.mobile || rawAccount.identity?.mobile,
            balance: availBal,
            availableBalance: availBal,
            ledgerBalance: availBal,
            available_balance: availBal,
            walletBalance: availBal,
            wallet_balance: availBal,
            marginUsed: usedMargin,
            used_margin: usedMargin,
            openPnL: unrealizedPnL,
            unrealizedPnL,
            unrealized_pnl: unrealizedPnL,
            totalEquity,
            total_equity: totalEquity,
            equity: totalEquity,
            marginAvailable: totalEquity,
            ...rawAccount,
          };
        }
      } catch {}
    }

    const positions = Array.isArray(positionsRes?.positions) ? positionsRes.positions : [];
    const clients = Array.isArray(clientsRes?.clients) ? clientsRes.clients : [];
    const totalUnrealizedPnL = positions.reduce((sum: number, p: any) => sum + Number(p.unrealizedPnL ?? p.unrealized_pnl ?? 0), 0);
    const totalUsedMargin = positions.reduce((sum: number, p: any) => sum + Number(p.usedMargin ?? p.margin_used ?? 0), 0);
    const prices = marketDataGateway.getLivePriceSnapshot();

    return {
      success: true,
      tenant_id: cleanTenant,
      tenantId: cleanTenant,
      data_state: 'authoritative',
      timestamp: new Date().toISOString(),
      prices,
      quotes: prices,
      positions,
      clients: singleClientAccount ? [singleClientAccount] : clients,
      client: singleClientAccount || undefined,
      metrics: {
        totalUnrealizedPnL: Number(totalUnrealizedPnL.toFixed(2)),
        totalEquity: Number((((singleClientAccount?.account?.equity ?? singleClientAccount?.totalEquity) ?? (clients[0]?.totalEquity ?? 0)) + totalUnrealizedPnL).toFixed(2)),
        totalUsedMargin: Number(totalUsedMargin.toFixed(2)),
        openPositionsCount: positions.length,
        timestamp: Date.now(),
      },
    };
  }

  /**
   * Computes lightweight active position MTM deltas across all tenants
   * using the in-memory live tick price map without heavy DB queries.
   */
  public computeActivePositionsMtmDeltas(): Array<{
    positionId: string;
    clientId: string;
    symbol: string;
    ltp: number;
    unrealizedPnL: number;
  }> {
    const deltas: Array<{
      positionId: string;
      clientId: string;
      symbol: string;
      ltp: number;
      unrealizedPnL: number;
    }> = [];

    const seenIds = new Set<string>();

    // 1. In-memory store active positions
    const allMem = getAllTenantPositions();
    for (const item of allMem) {
      const p = item.position;
      const qty = Math.abs(cleanNumeric(p.qty || (p as any).quantity || 0));
      if (qty === 0 || seenIds.has(p.id)) continue;
      seenIds.add(p.id);

      const sym = p.symbol;
      const livePrice = marketDataGateway.getPrice(sym);
      const inst = findInstrument(sym);
      const avgPrice = cleanNumeric(p.avgPrice || (p as any).average_price || 0);
      const ltp = livePrice?.ltp ?? (inst ? cleanNumeric(inst.lastPrice) : avgPrice);
      const side = (p.type || (qty >= 0 ? 'BUY' : 'SELL')).toUpperCase();
      const pnl = side === 'BUY' ? (ltp - avgPrice) * qty : (avgPrice - ltp) * qty;

      deltas.push({
        positionId: p.id,
        clientId: p.userId || 'demo-trader',
        symbol: sym,
        ltp: Number(ltp.toFixed(2)),
        unrealizedPnL: Number(pnl.toFixed(2)),
      });
    }

    // 2. Tracked cached PostgreSQL open positions
    for (const p of this.cachedOpenPositions.values()) {
      if (seenIds.has(p.id)) continue;
      const qty = Math.abs(cleanNumeric(p.quantity || p.qty || 0));
      if (qty === 0) continue;
      seenIds.add(p.id);

      const sym = p.symbol || p.instrument_id;
      const livePrice = marketDataGateway.getPrice(sym);
      const inst = findInstrument(sym);
      const avgPrice = cleanNumeric(p.average_price || p.avgPrice || 0);
      const ltp = livePrice?.ltp ?? (inst ? cleanNumeric(inst.lastPrice) : avgPrice);
      const side = (p.side || (qty >= 0 ? 'BUY' : 'SELL')).toUpperCase();
      const pnl = side === 'BUY' ? (ltp - avgPrice) * qty : (avgPrice - ltp) * qty;

      deltas.push({
        positionId: p.id,
        clientId: p.user_id || p.userId,
        symbol: sym,
        ltp: Number(ltp.toFixed(2)),
        unrealizedPnL: Number(pnl.toFixed(2)),
      });
    }

    return deltas;
  }
}

export const authoritativeTradingDataService = new AuthoritativeTradingDataService();
