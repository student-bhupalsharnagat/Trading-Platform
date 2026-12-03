/**
 * Trading Platform -> Central Admin Integration Test Suite
 * Tests all 5 integration areas:
 * 1. CLIENT Signup & Verification -> admin event (client.registered, client.activated)
 * 2. Trade Execution -> admin event (trade.executed with full authoritative data)
 * 3. Position/P&L -> admin event (position.updated with price, qty, P&L, status)
 * 4. Wallet -> admin event (wallet.updated with balances, margin, equity)
 * 5. Customer Deposit & Withdrawal -> PostgreSQL flow + admin events (deposit.created, deposit.approved, withdrawal.created)
 */

import express from 'express';
import http from 'http';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import cookieParser from 'cookie-parser';
import { db } from '../src/server/db/database.ts';
import { authService } from '../src/server/services/authService.ts';
import { tradingExecutionService } from '../src/server/services/TradingExecutionService.ts';
import { authoritativeTradingDataService } from '../src/server/services/authoritativeTradingDataService.ts';
import { postgresWalletRepository } from '../src/server/repositories/trading/PostgresWalletRepository.ts';
import { postgresPositionRepository } from '../src/server/repositories/trading/PostgresPositionRepository.ts';
import { postgresTradeRepository } from '../src/server/repositories/trading/PostgresTradeRepository.ts';
import { postgresOrderRepository } from '../src/server/repositories/trading/PostgresOrderRepository.ts';
import { internalEventDispatcher } from '../src/server/events/InternalEventDispatcher.ts';
import { centralAdminEventClient } from '../src/server/events/CentralAdminEventClient.ts';
import { transactionalOutboxService } from '../src/server/services/TransactionalOutboxService.ts';
import { resolveTenantMiddleware } from '../src/server/middleware/tenantMiddleware.ts';
import { errorHandler } from '../src/server/middleware/errorMiddleware.ts';
import authRoutes from '../src/server/routes/authRoutes.ts';
import tradingRoutes from '../src/server/routes/tradingRoutes.ts';
import { pgDb } from '../src/server/db/postgres.ts';
import { runMigrations } from '../src/server/db/migrationRunner.ts';

let passed = 0;
let failed = 0;

function assert(condition: boolean, title: string, details?: string) {
  if (condition) {
    console.log(`  ✓ PASS: ${title}`);
    passed++;
  } else {
    console.error(`  ✗ FAIL: ${title}${details ? ` -> ${details}` : ''}`);
    failed++;
  }
}

async function runTests() {
  console.log('\n================================================================');
  console.log('   TRADING PLATFORM -> CENTRAL ADMIN INTEGRATION TEST SUITE');
  console.log('================================================================\n');

  await runMigrations();

  const tenantId = 'vertex-default';
  const testUserId = `admin_sync_${Date.now()}`;
  const testPhone = `+1415555${Math.floor(1000 + Math.random() * 9000)}`;

  // Capture dispatched events locally from event queue
  const queue = internalEventDispatcher.getQueue();

  // -----------------------------------------------------------------
  // 1. CLIENT Signup -> Admin Event
  // -----------------------------------------------------------------
  console.log('--- TEST 1: CLIENT Signup & Activation -> Central Admin Event ---');
  const signupResult = await authService.register({
    fullName: 'Integration Trader',
    userId: testUserId,
    phone: testPhone,
    password: 'SecurePassword@2026',
    confirmPassword: 'SecurePassword@2026',
  }, tenantId);

  assert(signupResult.user.userId === testUserId, 'CLIENT registered in PENDING status');

  const pendingEvents = queue.getPending();
  const regEvent = pendingEvents.find((e) => e.eventType === 'client.registered' && e.payload?.userId === testUserId);
  assert(Boolean(regEvent), 'client.registered event enqueued for Central Admin');
  assert(regEvent?.payload?.tradingUserId === testUserId, 'Event contains canonical tradingUserId');
  assert(regEvent?.payload?.phone !== undefined, 'Event contains phone without exposing password');
  assert(regEvent?.payload?.password === undefined, 'Event strictly DOES NOT expose password');

  // Activate via OTP if OTP was generated, or verify activation event
  const latestOtp = db.getLatestActiveOtp(testUserId, 'registration');
  if (latestOtp?.dev_otp_preview) {
    await authService.verifyRegistrationOtp(testUserId, latestOtp.dev_otp_preview);
  }

  const actEvent = queue.getPending().find((e) => e.eventType === 'client.activated' && e.payload?.userId === testUserId);
  assert(Boolean(actEvent), 'client.activated event enqueued for Central Admin');
  assert(actEvent?.payload?.status === 'ACTIVE', 'Activated event reports status ACTIVE');

  // -----------------------------------------------------------------
  // 2. Trade Execution -> Authoritative Trade Event
  // -----------------------------------------------------------------
  console.log('\n--- TEST 2: Trade Execution -> Authoritative Trade Event ---');
  // Seed wallet for trading
  await postgresWalletRepository.upsertWallet({
    tenant_id: tenantId,
    user_id: testUserId,
    available_balance: 500000,
    used_margin: 0,
    blocked_balance: 0,
    realized_pnl: 0,
  });

  const orderResult = await tradingExecutionService.placeOrder({
    tenantId,
    userId: testUserId,
    symbol: 'RELIANCE',
    side: 'BUY',
    lots: 1,
    orderType: 'MARKET',
  });

  assert(orderResult.success === true, 'Market BUY order executed');
  assert(Boolean(orderResult.trade), 'Trade record generated');

  const allQueued = queue.getPending();
  const tradeEvent = allQueued.find((e) => e.eventType === 'trade.executed' && e.payload?.tradeId === orderResult.trade?.id);
  assert(Boolean(tradeEvent), 'Authoritative trade.executed event enqueued for Central Admin');
  assert(tradeEvent?.payload?.symbol === 'RELIANCE', 'Trade event includes correct symbol');
  assert(tradeEvent?.payload?.side === 'BUY', 'Trade event includes side BUY');
  assert(Number(tradeEvent?.payload?.executionPrice) > 0, 'Trade event includes real execution price');
  assert(Number(tradeEvent?.payload?.executionValue) > 0, 'Trade event includes execution value');
  assert(tradeEvent?.payload?.tradingUserId === testUserId, 'Trade event maps to tradingUserId');

  // -----------------------------------------------------------------
  // 3. Position/P&L Synchronization -> Admin Event
  // -----------------------------------------------------------------
  console.log('\n--- TEST 3: Position & P&L Synchronization -> Central Admin Event ---');
  const posEvent = allQueued.find((e) => e.eventType === 'position.updated' && e.payload?.userId === testUserId);
  assert(Boolean(posEvent), 'position.updated event enqueued for Central Admin');
  assert(posEvent?.payload?.symbol === 'RELIANCE', 'Position event has symbol RELIANCE');
  assert(Number(posEvent?.payload?.quantity) > 0, 'Position event reports open quantity');
  assert(posEvent?.payload?.status === 'OPEN', 'Position event reports status OPEN');

  // Close the position
  const closeResult = await tradingExecutionService.closePosition(tenantId, testUserId, orderResult.position?.id || 'RELIANCE');
  assert(closeResult.success === true, 'Position closed successfully');

  const closedPosEvents = queue.getPending().filter((e) => e.eventType === 'position.updated' && e.payload?.userId === testUserId && e.payload?.status === 'CLOSED');
  assert(closedPosEvents.length > 0, 'position.updated (CLOSED) event enqueued for Central Admin');

  // -----------------------------------------------------------------
  // 4. Wallet Synchronization -> Admin Event
  // -----------------------------------------------------------------
  console.log('\n--- TEST 4: Wallet Synchronization -> Central Admin Event ---');
  const walletEvents = queue.getPending().filter((e) => e.eventType === 'wallet.updated' && e.payload?.userId === testUserId);
  assert(walletEvents.length > 0, 'wallet.updated event enqueued for Central Admin');
  const latestWallet = walletEvents[walletEvents.length - 1];
  assert(Number(latestWallet?.payload?.availableBalance) > 0, 'Wallet event contains authoritative availableBalance');
  assert(Number(latestWallet?.payload?.equity) > 0, 'Wallet event contains authoritative equity');

  // -----------------------------------------------------------------
  // 5. Customer Deposit & Withdrawal -> PostgreSQL Flow + Admin Events
  // -----------------------------------------------------------------
  console.log('\n--- TEST 5: Deposit & Withdrawal Flow + Admin Events ---');
  // 5a. Create Deposit
  const depositTx = await authoritativeTradingDataService.createFundTransaction(
    tenantId,
    testUserId,
    'DEPOSIT',
    50000,
    'UPI Instant',
    `DEP-${Date.now()}`
  );
  assert(depositTx.status === 'PENDING', 'Deposit transaction created in PENDING state');

  const depCreatedEvent = queue.getPending().find((e) => e.eventType === 'deposit.created' && e.payload?.transactionId === depositTx.id);
  assert(Boolean(depCreatedEvent), 'deposit.created event enqueued for Central Admin');

  // 5b. Approve Deposit
  await authoritativeTradingDataService.processFundTransaction(tenantId, depositTx.id, 'APPROVE', 'ADMIN_USER');
  const depApprovedEvent = queue.getPending().find((e) => e.eventType === 'deposit.approved' && e.payload?.transactionId === depositTx.id);
  assert(Boolean(depApprovedEvent), 'deposit.approved event enqueued for Central Admin');

  // 5c. Create Withdrawal
  const withdrawTx = await authoritativeTradingDataService.createFundTransaction(
    tenantId,
    testUserId,
    'WITHDRAWAL',
    10000,
    'HDFC Bank',
    `WDR-${Date.now()}`
  );
  assert(withdrawTx.status === 'PENDING', 'Withdrawal transaction created in PENDING state');

  const withCreatedEvent = queue.getPending().find((e) => e.eventType === 'withdrawal.created' && e.payload?.transactionId === withdrawTx.id);
  assert(Boolean(withCreatedEvent), 'withdrawal.created event enqueued for Central Admin');

  // 5d. Reject Withdrawal
  await authoritativeTradingDataService.processFundTransaction(tenantId, withdrawTx.id, 'REJECT', 'ADMIN_USER', 'KYC Document Incomplete');
  const withRejectedEvent = queue.getPending().find((e) => e.eventType === 'withdrawal.rejected' && e.payload?.transactionId === withdrawTx.id);
  assert(Boolean(withRejectedEvent), 'withdrawal.rejected event enqueued for Central Admin');
  assert(withRejectedEvent?.payload?.reason === 'KYC Document Incomplete', 'withdrawal.rejected contains rejection reason');

  // 5e. Create & Approve 2nd Withdrawal
  const withdrawTx2 = await authoritativeTradingDataService.createFundTransaction(
    tenantId,
    testUserId,
    'WITHDRAWAL',
    5000,
    'ICICI Bank',
    `WDR-${Date.now()}-2`
  );
  await authoritativeTradingDataService.processFundTransaction(tenantId, withdrawTx2.id, 'APPROVE', 'ADMIN_USER');
  const withApprovedEvent = queue.getPending().find((e) => e.eventType === 'withdrawal.approved' && e.payload?.transactionId === withdrawTx2.id);
  assert(Boolean(withApprovedEvent), 'withdrawal.approved event enqueued for Central Admin');

  // -----------------------------------------------------------------
  // 6. Startup Export Reconciliation, HTTP Register/Login, JIT & S2S Dual Delivery
  // -----------------------------------------------------------------
  console.log('\n--- TEST 6: Startup Reconciliation + Register/Login + JIT + Live Orders/Wallet + S2S ---');

  const adminS2SEvents: Array<{ path: string; body: any }> = [];
  const userPanelS2SEvents: Array<{ path: string; body: any }> = [];
  const reconEmail = `recon_${Date.now()}@Example.COM`;
  const reconUserId = `recon_u_${Date.now()}`;
  const reconPhone = `+9198${Math.floor(10000000 + Math.random() * 89999999)}`;
  const reconPass = 'ReconPass@2026';
  const reconHash = await bcrypt.hash(reconPass, 10);

  const jitEmail = `jit_${Date.now()}@example.com`;
  const jitUserId = `jit_u_${Date.now()}`;
  const jitPhone = `+9197${Math.floor(10000000 + Math.random() * 89999999)}`;
  const jitPass = 'JitRecover@2026';
  const jitHash = await bcrypt.hash(jitPass, 10);

  let lastReconLimit = 0;
  const mockAdminApp = express();
  mockAdminApp.use(express.json());
  mockAdminApp.get('/api/internal/v1/auth/export-clients', (req, res) => {
    const sig = req.headers['x-internal-signature'];
    if (!sig) return res.status(401).json({ success: false });
    const limit = Number(req.query.limit || 200);
    lastReconLimit = limit;
    const offset = Number(req.query.offset || 0);
    if (offset === 0) {
      return res.json({
        success: true,
        clients: [
          {
            id: `cli-${reconUserId}`,
            userId: reconUserId,
            clientCode: reconUserId.toUpperCase(),
            name: 'Reconciled Admin Client',
            email: reconEmail,
            phone: reconPhone,
            passwordHash: reconHash,
            status: 'ACTIVE',
            balance: 75000,
            masterId: 'master-node-0001',
            brokerId: 'broker-node-0001',
            subBrokerId: 'subbroker-node-0001',
            tenantId: 'vertex-default',
          },
        ],
        total: 1,
        limit,
        offset,
        hasMore: false,
      });
    }
    return res.json({ success: true, clients: [], total: 1, limit, offset, hasMore: false });
  });
  mockAdminApp.post('/api/internal/v1/auth/lookup-credential', (req, res) => {
    const id = String(req.body?.identifier || '').trim().toLowerCase();
    if (id === jitEmail.toLowerCase() || id === jitUserId.toLowerCase() || id.endsWith(jitPhone.slice(-10))) {
      return res.json({
        found: true,
        user: {
          id: `cli-${jitUserId}`,
          userId: jitUserId,
          name: 'JIT Recovered Trader',
          email: jitEmail,
          phone: jitPhone,
          passwordHash: jitHash,
          role: 'CLIENT',
          status: 'ACTIVE',
          balance: 42000,
          masterId: 'master-node-0001',
          brokerId: 'broker-node-0001',
          tenantId: 'vertex-default',
        },
      });
    }
    return res.status(404).json({ found: false });
  });
  mockAdminApp.post('/api/internal/v1/*', (req, res) => {
    adminS2SEvents.push({ path: req.originalUrl, body: req.body });
    res.json({ success: true });
  });

  const mockUserPanelApp = express();
  mockUserPanelApp.use(express.json());
  mockUserPanelApp.post('/api/internal/v1/*', (req, res) => {
    userPanelS2SEvents.push({ path: req.originalUrl, body: req.body });
    res.json({ success: true });
  });

  const apiApp = express();
  apiApp.use(express.json({ verify: (req: any, _res, buf) => { req.rawBody = buf.toString('utf8'); } }));
  apiApp.use(cookieParser());
  apiApp.use(resolveTenantMiddleware);
  apiApp.use('/api/auth', authRoutes);
  apiApp.use('/api/trading', tradingRoutes);
  apiApp.use('/api/wallet', tradingRoutes);
  apiApp.use('/api', tradingRoutes);
  apiApp.use(errorHandler);

  const mockAdminServer = http.createServer(mockAdminApp);
  const mockUserPanelServer = http.createServer(mockUserPanelApp);
  const apiServer = http.createServer(apiApp);

  await Promise.all([
    new Promise<void>((r) => mockAdminServer.listen(0, '127.0.0.1', r)),
    new Promise<void>((r) => mockUserPanelServer.listen(0, '127.0.0.1', r)),
    new Promise<void>((r) => apiServer.listen(0, '127.0.0.1', r)),
  ]);

  const mockAdminUrl = `http://127.0.0.1:${(mockAdminServer.address() as any).port}`;
  const mockUserPanelUrl = `http://127.0.0.1:${(mockUserPanelServer.address() as any).port}`;
  const apiBaseUrl = `http://127.0.0.1:${(apiServer.address() as any).port}`;

  const prevEnv = {
    ADMIN_PANEL_URL: process.env.ADMIN_PANEL_URL,
    CENTRAL_ADMIN_URL: process.env.CENTRAL_ADMIN_URL,
    CENTRAL_ADMIN_BASE_URL: process.env.CENTRAL_ADMIN_BASE_URL,
    USER_PANEL_URL: process.env.USER_PANEL_URL,
    USER_PANEL_INTERNAL_URL: process.env.USER_PANEL_INTERNAL_URL,
  };
  process.env.ADMIN_PANEL_URL = mockAdminUrl;
  process.env.CENTRAL_ADMIN_URL = mockAdminUrl;
  process.env.CENTRAL_ADMIN_BASE_URL = mockAdminUrl;
  process.env.USER_PANEL_URL = mockUserPanelUrl;
  process.env.USER_PANEL_INTERNAL_URL = mockUserPanelUrl;
  centralAdminEventClient.setBaseUrl(mockAdminUrl);

  try {
    // 6a. Startup background reconciliation
    const reconSummary = await authService.reconcileClientsFromAdmin({ adminUrl: mockAdminUrl });
    assert(reconSummary.upserted >= 1 && (reconSummary.pagesProcessed || 0) <= 5 && lastReconLimit <= 25, 'Startup reconciliation upserts missing clients in throttled <=25-client batches');
    const pgReconUser = await pgDb.query(`SELECT email, master_id, broker_id, sub_broker_id, is_verified FROM users WHERE LOWER(user_id) = LOWER($1) LIMIT 1;`, [reconUserId]);
    assert(pgReconUser.rows[0]?.email === reconEmail.toLowerCase(), 'Reconciled client email normalized in PostgreSQL');
    assert(pgReconUser.rows[0]?.is_verified === true, 'Reconciled client marked is_verified = true');
    assert(pgReconUser.rows[0]?.sub_broker_id === 'subbroker-node-0001', 'Reconciled client preserves hierarchy IDs');
    const reconWallet = await postgresWalletRepository.getWallet(tenantId, reconUserId);
    assert(reconWallet?.available_balance === 75000, 'Reconciled client wallet seeded with Admin balance');

    // Login reconciled client by email (upper/mixed case) + phone
    const reconLoginEmail = await fetch(`${apiBaseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: reconEmail, password: reconPass }),
    });
    assert(reconLoginEmail.status === 200, 'Reconciled client logs in via email without Account not found');
    const reconLoginPhone = await fetch(`${apiBaseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: reconPhone.slice(-10), password: reconPass }),
    });
    assert(reconLoginPhone.status === 200, 'Reconciled client logs in via 10-digit phone number');

    // 6b. Hardened POST /api/auth/register + S2S UPSERT to both Admin-Dashbord & User-Panel-Dashbord
    const regUserId = `http_trd_${Date.now()}`;
    const regRawEmail = `  HTTP_${Date.now()}@Example.COM `;
    const regPhone = `+9196${Math.floor(10000000 + Math.random() * 89999999)}`;
    const regPass = 'HttpSecure@2026';
    const regResp = await fetch(`${apiBaseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'HTTP Persistence Trader',
        userId: regUserId,
        email: regRawEmail,
        phone: regPhone,
        password: regPass,
        confirmPassword: regPass,
      }),
    });
    const regData: any = await regResp.json();
    assert(regResp.status === 201 && Boolean(regData.token), 'POST /api/auth/register creates user & issues token');
    const pgReg = await pgDb.query(`SELECT email, password_hash FROM users WHERE LOWER(user_id) = LOWER($1) LIMIT 1;`, [regUserId]);
    assert(pgReg.rows[0]?.email === regRawEmail.trim().toLowerCase(), 'Registered email normalized and committed to PostgreSQL');
    assert(String(pgReg.rows[0]?.password_hash || '').startsWith('$2'), 'Registered password hashed with bcrypt');
    assert(Boolean(db.findUserByEmail(regRawEmail)), 'Registered user mirrored to .vertex_db_store.json');

    await new Promise((r) => setTimeout(r, 350));
    const adminUpsert = adminS2SEvents.find((e) => e.path === '/api/internal/v1/hierarchy/sync' && e.body?.userId === regUserId);
    const panelUpsert = userPanelS2SEvents.find((e) => e.path === '/api/internal/v1/hierarchy/sync' && e.body?.userId === regUserId);
    assert(Boolean(adminUpsert) && adminUpsert?.body?.action === 'UPSERT', 'Admin-Dashbord receives S2S UPSERT on registration');
    assert(Boolean(panelUpsert) && panelUpsert?.body?.action === 'UPSERT', 'User-Panel-Dashbord receives S2S UPSERT on registration');

    // Login newly registered user via email + phone + userId
    for (const [label, ident] of [['userId', regUserId], ['email', regRawEmail.trim().toUpperCase()], ['phone', regPhone]]) {
      const lr = await fetch(`${apiBaseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: ident, password: regPass }),
      });
      assert(lr.status === 200, `Multi-identifier login succeeds using ${label}`);
    }

    // 6c. Hardened POST /api/auth/login JIT lookup recovery
    const jitResp = await fetch(`${apiBaseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: jitEmail.toUpperCase(), password: jitPass }),
    });
    const jitBody: any = await jitResp.json();
    assert(jitResp.status === 200 && Boolean(jitBody.token), 'JIT login recovers missing account from Admin-Dashbord without Account not found');
    const jitWallet = await postgresWalletRepository.getWallet(tenantId, jitUserId);
    assert(jitWallet?.available_balance === 42000, 'JIT provisioned wallet with authoritative balance');

    // 6d. End-to-End Deposit, Order, Position Square-Off, Withdraw & History + S2S Webhooks
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${jitBody.token}`,
    };

    const depRes = await fetch(`${apiBaseUrl}/api/wallet/deposit`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ amount: 250000, method: 'UPI Instant' }),
    });
    const depJson: any = await depRes.json();
    assert(depRes.status === 200 && depJson.wallet?.availableBalance === 292000, 'POST /api/wallet/deposit updates PostgreSQL balance accurately (42000 + 250000 = 292000)');

    const ordRes = await fetch(`${apiBaseUrl}/api/orders`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ symbol: 'RELIANCE', side: 'BUY', lots: 1, orderType: 'MARKET', product: 'INTRADAY' }),
    });
    const ordJson: any = await ordRes.json();
    assert(ordRes.status === 200 && ordJson.success === true && ordJson.wallet?.usedMargin > 0, 'POST /api/orders executes market order and locks exact margin');

    const [ordersListRes, tradesListRes, posListRes] = await Promise.all([
      fetch(`${apiBaseUrl}/api/orders`, { headers: authHeaders }).then((r) => r.json()),
      fetch(`${apiBaseUrl}/api/trades`, { headers: authHeaders }).then((r) => r.json()),
      fetch(`${apiBaseUrl}/api/positions`, { headers: authHeaders }).then((r) => r.json()),
    ]);
    assert((ordersListRes.orders || []).length >= 1, 'GET /api/orders returns executed orders from PostgreSQL');
    assert((tradesListRes.trades || []).length >= 1, 'GET /api/trades returns executed trades across tenant aliases');
    assert((posListRes.positions || []).length >= 1, 'GET /api/positions returns open position with live LTP');

    const closePosId = ordJson.position?.id || 'RELIANCE';
    const sqRes = await fetch(`${apiBaseUrl}/api/positions/${encodeURIComponent(closePosId)}/square-off`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ price: (ordJson.trade?.execution_price || 2950) + 10 }),
    });
    const sqJson: any = await sqRes.json();
    const expectedPnL = 10 * (ordJson.position?.qty || 1);
    assert(sqRes.status === 200 && sqJson.wallet?.usedMargin === 0, 'POST /api/positions/:id/square-off releases margin to 0');
    assert(Math.abs((sqJson.wallet?.availableBalance || 0) - (292000 + expectedPnL)) < 0.01, 'Position square-off credits exact realized PnL to availableBalance');

    const wdrRes = await fetch(`${apiBaseUrl}/api/wallet/withdraw`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ amount: 12000, bankName: 'HDFC Bank' }),
    });
    const wdrJson: any = await wdrRes.json();
    assert(wdrRes.status === 200 && Math.abs((wdrJson.wallet?.availableBalance || 0) - (292000 + expectedPnL - 12000)) < 0.01, 'POST /api/wallet/withdraw atomically deducts availableBalance & blocks payout');
    assert(wdrJson.wallet?.blockedBalance === 12000, 'POST /api/wallet/withdraw sets blockedBalance = 12000');

    const txHistJson: any = await fetch(`${apiBaseUrl}/api/wallet/transactions`, { headers: authHeaders }).then((r) => r.json());
    assert((txHistJson.transactions || []).length >= 2, 'GET /api/wallet/transactions returns deposit and withdrawal history');

    // Allow async S2S webhook queue + mirror deliveries to settle
    await new Promise((r) => setTimeout(r, 700));

    for (const targetLabel of ['Admin-Dashbord', 'User-Panel-Dashbord']) {
      const bucket = targetLabel === 'Admin-Dashbord' ? adminS2SEvents : userPanelS2SEvents;
      const hasTrade = bucket.some((e) => e.path === '/api/internal/v1/events/trade-executed' && e.body?.payload?.userId === jitUserId);
      const hasPos = bucket.some((e) => e.path === '/api/internal/v1/events/position-updated' && e.body?.payload?.userId === jitUserId);
      const hasLedger = bucket.some((e) => e.path === '/api/internal/v1/events/ledger-updated' && e.body?.payload?.userId === jitUserId);
      const fundUpd = bucket.filter((e) => e.path === '/api/internal/v1/events/fund-transaction-updated' && e.body?.payload?.userId === jitUserId);
      assert(hasTrade, `${targetLabel} received S2S trade.executed webhook`);
      assert(hasPos, `${targetLabel} received S2S position.updated webhook`);
      assert(hasLedger, `${targetLabel} received S2S ledger.updated webhook`);
      assert(fundUpd.length > 0 && fundUpd.every((e) => typeof e.body?.payload?.availableBalance === 'number'), `${targetLabel} received S2S fund.transaction_updated with numeric availableBalance`);
    }

    assert(pgDb.isConnectionOrQuotaError(new Error('Your account or project has exceeded the quota')), 'Quota error triggers graceful DB failover detection');
    assert(pgDb.isConnectionOrQuotaError(new Error('database "trading" does not exist')), 'Missing DB error triggers graceful DB failover detection');

    // 7. Render OOM Hardening: Transient Pool Retry vs Permanent Failover + S2S Coalescing
    console.log('\n--- TEST 7: Pool Transient Retry, PGlite Singleton & S2S Coalescing ---');
    const transientErrors = [
      'timeout exceeded when trying to connect',
      'Connection terminated unexpectedly',
      'query read timeout',
      'too many clients',
    ];
    for (const msg of transientErrors) {
      assert(
        pgDb.isTransientPoolOrNetworkError(new Error(msg)) && !pgDb.isConnectionOrQuotaError(new Error(msg)),
        `Transient error "${msg}" retries instead of triggering PGlite failover`
      );
    }

    // Exercise transient 250ms retry + multi-statement result array handling without triggering PGlite
    const isolatedDb: any = new (pgDb.constructor as any)();
    const realFailoverToPgLite = isolatedDb.failoverToPgLite.bind(isolatedDb);
    let mockQueryAttempts = 0;
    let mockFailoverCalled = false;
    isolatedDb.initialized = true;
    isolatedDb.isPgLite = false;
    isolatedDb.failoverToPgLite = async () => { mockFailoverCalled = true; };
    isolatedDb.pool = {
      query: async (sql: string) => {
        mockQueryAttempts++;
        if (mockQueryAttempts === 1) {
          throw new Error('timeout exceeded when trying to connect');
        }
        if (sql.includes('ALTER TABLE')) {
          return [{ rows: [], rowCount: 0 }, { rows: [], rowCount: 0 }];
        }
        return { rows: [{ ok: 1 }], rowCount: 1 };
      },
      connect: async () => ({ query: async () => ({ rows: [], rowCount: 0 }), release: () => {} }),
      end: async () => {},
    };
    const retryQueryRes = await isolatedDb.query('SELECT 1 AS ok');
    assert(mockQueryAttempts === 2 && retryQueryRes.rows?.[0]?.ok === 1 && !mockFailoverCalled && !isolatedDb.isUsingPgLite(), 'Transient connect timeout retries once after 250ms without PGlite failover');
    const multiStmtRes = await isolatedDb.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS broker_id VARCHAR(64); ALTER TABLE users ADD COLUMN IF NOT EXISTS master_id VARCHAR(64);');
    assert(Array.isArray(multiStmtRes.rows) && multiStmtRes.rowCount === 0, 'Multi-statement DDL array result normalizes cleanly without undefined.length error');

    // Verify ALLOW_PGLITE_FAILOVER=false blocks PGlite even on quota/db errors
    isolatedDb.failoverToPgLite = realFailoverToPgLite;
    const prevAllow = process.env.ALLOW_PGLITE_FAILOVER;
    process.env.ALLOW_PGLITE_FAILOVER = 'false';
    let blockedFailover = false;
    try {
      await isolatedDb.failoverToPgLite('exceeded the quota');
    } catch {
      blockedFailover = true;
    } finally {
      process.env.ALLOW_PGLITE_FAILOVER = prevAllow;
    }
    assert(blockedFailover, 'ALLOW_PGLITE_FAILOVER=false strictly blocks PGlite activation');

    // Verify S2S single-flight coalescing + 3000ms cache + immediate invalidation on write
    authoritativeTradingDataService.clearReadCache();
    const svcAny: any = authoritativeTradingDataService;
    const origGetPositions = svcAny._getPositions.bind(svcAny);
    let underlyingPosCalls = 0;
    svcAny._getPositions = async (...args: any[]) => {
      underlyingPosCalls++;
      await new Promise((r) => setTimeout(r, 40));
      return origGetPositions(...args);
    };
    try {
      await Promise.all([
        authoritativeTradingDataService.getPositions(tenantId, { status: 'OPEN', limit: 100 }),
        authoritativeTradingDataService.getPositions(tenantId, { status: 'OPEN', limit: 100 }),
        authoritativeTradingDataService.getPositions(tenantId, { status: 'OPEN', limit: 100 }),
        authoritativeTradingDataService.getPositions(tenantId, { status: 'OPEN', limit: 100 }),
      ]);
      assert(underlyingPosCalls === 1, `4 concurrent S2S getPositions requests coalesced into 1 DB read (actual: ${underlyingPosCalls})`);

      // Warm cache hit without hitting DB again
      await authoritativeTradingDataService.getPositions(tenantId, { status: 'OPEN', limit: 100 });
      assert(underlyingPosCalls === 1, '3000ms TTL serves subsequent read from cache without hitting DB');

      // Write invalidation immediately clears cache
      authoritativeTradingDataService.clearReadCache(['positions']);
      await authoritativeTradingDataService.getPositions(tenantId, { status: 'OPEN', limit: 100 });
      assert(underlyingPosCalls === 2, 'clearReadCache immediately invalidates stale positions & snapshot entries');
    } finally {
      svcAny._getPositions = origGetPositions;
    }
    assert(authoritativeTradingDataService.getReadCacheStats().size <= 30, 'Read cache stays within 30-entry cap');
  } finally {
    process.env.ADMIN_PANEL_URL = prevEnv.ADMIN_PANEL_URL;
    process.env.CENTRAL_ADMIN_URL = prevEnv.CENTRAL_ADMIN_URL;
    process.env.CENTRAL_ADMIN_BASE_URL = prevEnv.CENTRAL_ADMIN_BASE_URL;
    process.env.USER_PANEL_URL = prevEnv.USER_PANEL_URL;
    process.env.USER_PANEL_INTERNAL_URL = prevEnv.USER_PANEL_INTERNAL_URL;
    mockAdminServer.close();
    mockUserPanelServer.close();
    apiServer.close();
  }

  console.log('\n================================================================');
  console.log(`INTEGRATION TEST RESULTS: ${passed} PASSED, ${failed} FAILED`);
  console.log('================================================================\n');

  if (failed > 0) {
    process.exit(1);
  } else {
    process.exit(0);
  }
}

runTests().catch((err) => {
  console.error('[FATAL INTEGRATION TEST ERROR]', err);
  process.exit(1);
});
